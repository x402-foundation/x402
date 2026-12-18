// Package canton provides the Canton exact scheme signers, built on a
// participant's JSON Ledger API and an SV Scan.
package canton

import (
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math"
	"math/big"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	x402canton "github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/prepared"
)

const (
	transferChoice = "TransferFactory_Transfer"
	memoMetaKey    = "x402.memo"
	// requestedAtLead is how far requestedAt is set before now.
	requestedAtLead = 2 * time.Second
)

// Deadlines are written with a four-digit year: 0000-01-01 to 9999-12-31.
var (
	minDeadlineMs = float64(time.Date(0, time.January, 1, 0, 0, 0, 0, time.UTC).UnixMilli())
	endDeadlineMs = float64(time.Date(10000, time.January, 1, 0, 0, 0, 0, time.UTC).UnixMilli())
)

// ClientSignerConfig configures NewClientSigner.
type ClientSignerConfig struct {
	// Ledger is the payer's participant: it reads the payer's holdings and
	// prepares the transfer.
	Ledger ledger.Config
	// Scan resolves the transfer factory. Its flavor defaults to sv.
	Scan ledger.ScanConfig
	// Party is the payer, an external party.
	Party string
	// PrivateKeyPEM is the payer's Ed25519 private key, PKCS8 PEM.
	PrivateKeyPEM string
}

// ClientSigner implements x402canton.ClientCantonSigner for an external party
// that holds its own key. It is safe for concurrent use.
type ClientSigner struct {
	party  string
	key    ed25519.PrivateKey
	ledger *ledger.Client
	scan   *ledger.ScanClient
	now    func() time.Time
}

var _ x402canton.ClientCantonSigner = (*ClientSigner)(nil)

// NewClientSigner returns a client signer for cfg. It fails when the private
// key is not a PKCS8 Ed25519 key.
func NewClientSigner(cfg ClientSignerConfig) (*ClientSigner, error) {
	key, err := parsePrivateKeyPEM(cfg.PrivateKeyPEM)
	if err != nil {
		return nil, err
	}
	return &ClientSigner{
		party:  cfg.Party,
		key:    key,
		ledger: ledger.NewClient(cfg.Ledger),
		scan:   ledger.NewScanClient(cfg.Scan),
		now:    time.Now,
	}, nil
}

func parsePrivateKeyPEM(s string) (ed25519.PrivateKey, error) {
	block, _ := pem.Decode([]byte(s))
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, errors.New("private key is not a PKCS8 PEM block")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse private key: %w", err)
	}
	key, ok := parsed.(ed25519.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("private key is %T, not Ed25519", parsed)
	}
	return key, nil
}

// Party returns the payer party.
func (s *ClientSigner) Party() string {
	return s.party
}

// PrepareTransfer interactive-prepares a TransferFactory_Transfer from the
// payer to req.Receiver, funded from the payer's unlocked holdings of the
// instrument. The factory is resolved on the instrument admin's token
// registry when one is configured, else on Scan.
func (s *ClientSigner) PrepareTransfer(ctx context.Context, req x402canton.PrepareTransferRequest) ([]byte, error) {
	holdings, err := s.ledger.ReadHoldingsV1(ctx, s.party, req.InstrumentID)
	if err != nil {
		return nil, err
	}
	inputs, err := selectInputHoldings(holdings, req.Amount)
	if err != nil {
		return nil, err
	}
	var meta ledger.Meta
	if req.Memo != "" {
		meta = ledger.Meta{memoMetaKey: req.Memo}
	}
	factory, err := s.scan.ResolveTransferFactory(ctx, ledger.TransferFactoryRequest{
		Sender:           s.party,
		Receiver:         req.Receiver,
		Amount:           req.Amount,
		Instrument:       req.InstrumentID,
		InputHoldingCids: inputs,
		Meta:             meta,
	})
	if err != nil {
		return nil, err
	}
	nowMs := s.now().UnixMilli()
	executeBefore, err := deadline(nowMs, req.ExecuteBeforeSeconds)
	if err != nil {
		return nil, err
	}
	encoded, err := s.ledger.InteractiveSubmissionPrepare(ctx, ledger.PrepareRequest{
		CommandID: "x402-" + uuid.NewString(),
		ActAs:     []string{s.party},
		Commands: []ledger.ExerciseCommand{{
			TemplateID: ledger.TransferFactoryTemplateID,
			ContractID: factory.FactoryID,
			Choice:     transferChoice,
			ChoiceArgument: ledger.TransferChoiceArgument{
				ExpectedAdmin: req.InstrumentID.Admin,
				Transfer: ledger.Transfer{
					Sender:           s.party,
					Receiver:         req.Receiver,
					Amount:           req.Amount,
					InstrumentID:     req.InstrumentID,
					RequestedAt:      ledger.FormatTimestamp(time.UnixMilli(nowMs).Add(-requestedAtLead)),
					ExecuteBefore:    executeBefore,
					InputHoldingCids: inputs,
					Meta:             meta,
				},
				ExtraArgs: ledger.ExtraArgs{Context: factory.ChoiceContextData},
			},
		}},
		DisclosedContracts: factory.DisclosedContracts,
	})
	if err != nil {
		return nil, err
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, fmt.Errorf("prepare returned a preparedTransaction that is not base64: %w", err)
	}
	return raw, nil
}

// SignPrepared signs the V2 hash of preparedTransaction with the payer's key.
// The hash is recomputed from these bytes, never taken from the participant.
func (s *ClientSigner) SignPrepared(_ context.Context, preparedTransaction []byte) (x402canton.SignedPrepared, error) {
	hash, err := hashV2(preparedTransaction)
	if err != nil {
		return x402canton.SignedPrepared{}, err
	}
	return x402canton.SignedPrepared{
		PreparedTxHashHex:    hex.EncodeToString(hash[:]),
		SignatureB64:         base64.StdEncoding.EncodeToString(ed25519.Sign(s.key, hash[:])),
		HashingSchemeVersion: x402canton.HashingSchemeVersionV2,
	}, nil
}

func hashV2(raw []byte) ([32]byte, error) {
	p, err := prepared.Decode(raw)
	if err != nil {
		return [32]byte{}, err
	}
	return p.HashV2()
}

// deadline is nowMs plus seconds, truncated to the millisecond.
func deadline(nowMs int64, seconds float64) (string, error) {
	// The conversion rounds the product before the sum: no fused multiply-add.
	ms := float64(nowMs) + float64(seconds*1000)
	if math.IsNaN(ms) || ms < minDeadlineMs || ms >= endDeadlineMs {
		return "", fmt.Errorf("executeBeforeSeconds %v puts the deadline out of range", seconds)
	}
	return ledger.FormatTimestamp(time.UnixMilli(int64(ms))), nil
}

// decimal is a non-negative ledger Decimal; an empty part reads as zero.
type decimal struct {
	whole, frac string
}

func parseDecimal(s string) (decimal, bool) {
	whole, frac, _ := strings.Cut(s, ".")
	return decimal{whole, frac}, isDigits(whole) && isDigits(frac)
}

// scaled is d times 10^scale; scale is at least len(d.frac).
func (d decimal) scaled(scale int) *big.Int {
	n, _ := new(big.Int).SetString("0"+d.whole+d.frac+strings.Repeat("0", scale-len(d.frac)), 10)
	return n
}

func isDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// selectInputHoldings picks the smallest holding that covers want alone, else
// holdings largest first until they cover it, else all of them; ties keep the
// holdings' order. Holdings are keyed by contract id: a repeated id keeps its
// first place and its last amount. Amounts compare exactly.
func selectInputHoldings(holdings []ledger.Holding, want string) ([]string, error) {
	type candidate struct {
		cid    string
		amount string
		value  *big.Int
	}
	var all []candidate
	index := map[string]int{}
	for _, h := range holdings {
		if i, seen := index[h.ContractID]; seen {
			all[i].amount = h.Amount
			continue
		}
		index[h.ContractID] = len(all)
		all = append(all, candidate{cid: h.ContractID, amount: h.Amount})
	}

	target, ok := parseDecimal(want)
	if !ok {
		return nil, fmt.Errorf("transfer amount %q is not a decimal", want)
	}
	scale := len(target.frac)
	amounts := make([]decimal, len(all))
	for i, c := range all {
		if amounts[i], ok = parseDecimal(c.amount); !ok {
			return nil, fmt.Errorf("holding %s has amount %q, not a decimal", c.cid, c.amount)
		}
		scale = max(scale, len(amounts[i].frac))
	}
	wanted := target.scaled(scale)
	for i := range all {
		all[i].value = amounts[i].scaled(scale)
	}

	var single *candidate
	for i := range all {
		if c := &all[i]; c.value.Cmp(wanted) >= 0 && (single == nil || c.value.Cmp(single.value) < 0) {
			single = c
		}
	}
	if single != nil {
		return []string{single.cid}, nil
	}
	slices.SortStableFunc(all, func(a, b candidate) int { return b.value.Cmp(a.value) })
	var chosen []string
	sum := new(big.Int)
	for _, c := range all {
		chosen = append(chosen, c.cid)
		if sum.Add(sum, c.value).Cmp(wanted) >= 0 {
			break
		}
	}
	return chosen, nil
}
