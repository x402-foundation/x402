package facilitator

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/encoding/protowire"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/prepared"
	"github.com/x402-foundation/x402/go/v2/types"
)

// MainNet fixtures, shared with the prepared package.
const (
	fxCC       = "mainnet-transfer-preapproval-0.1.21.b64"
	fxUSDCx    = "mainnet-usdcx-transfer-preapproval.b64"
	fxDistinct = "mainnet-preapproval-distinct-provider.b64"
	fxSelf     = "mainnet-preapproval-self-provider.b64"
)

// Parties of the fixtures.
const (
	dso         = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc"
	syncID      = "global-domain::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc"
	cantex      = "Cantex::122090c527c437b93a66a7aa6d44fb641ff7a8386ef95430aed57e59e8e1bba45f53"
	ccSender    = "agent::122028b084b415befd2fc4b82de4caed3dc71c588d861d4d79df8955e1f6964de00a"
	provider    = "Cantex-validator-1::122038c015864f106cfed48bb9106b7c89982368d27956ffcdfda6c38328f0909b8c"
	selfMerch   = "caf5e4e35cfd1669::12209e866b13a9428411eb9db7448726ec31cf0bcf027d0d642a0c38653ba72515a5"
	usdcxAdmin  = "decentralized-usdc-interchain-rep::12208115f1e168dd7e792320be9c4ca720c751a02a3053c7606e1c1cd3dad9bf60ef"
	usdcxSender = "usdcx-merchant::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9"
	usdcxRecv   = "devilXXX::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9"
	operator    = "auth0_007c6643538f2eadd3e573dd05b9::12205bcc106efa0eaa7f18dc491e5c6f5fb9b0cc68dc110ae66f4ed6467475d7c78e"
	bridge      = "Bridge-Operator::1220c8448890a70e65f6906bd48d797ee6551f094e9e6a53e329fd5b2b549334f13f"

	fac     = "facilitator::1220ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
	network = canton.CantonMainnetCAIP2
	hash    = "abababababababababababababababababababababababababababababababab"
)

// usdcxNowMs is a time inside the USDCx fixture's validity window.
const usdcxNowMs = 1787383310000

var stranger = "stranger::1220" + strings.Repeat("44", 32)

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "prepared", "testdata", name))
	require.NoError(t, err)
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(b)))
	require.NoError(t, err)
	return raw
}

func decodeFixture(t *testing.T, raw []byte) *prepared.Strict {
	t.Helper()
	d, err := prepared.DecodeStrict(raw)
	require.NoError(t, err)
	return d
}

// preparedAt is one second after the transaction was prepared, inside its
// ledger window.
func preparedAt(t *testing.T, raw []byte) time.Time {
	t.Helper()
	return time.UnixMilli(int64(*decodeFixture(t, raw).PreparationTime/1000) + 1000)
}

// maxLedgerTime is the transaction's maximum ledger effective time.
func maxLedgerTime(t *testing.T, raw []byte) time.Time {
	t.Helper()
	return time.UnixMilli(int64(*decodeFixture(t, raw).MaxLedgerEffectiveTime / 1000))
}

// inlinePayload carries raw inline, claiming hash and a dummy signature.
func inlinePayload(t *testing.T, raw []byte, claimed string) types.PaymentPayload {
	t.Helper()
	p, err := canton.EncodeInlinePaymentPayload(raw, canton.SignedPrepared{
		PreparedTxHashHex: claimed,
		SignatureB64:      base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, 64)),
	})
	require.NoError(t, err)
	return types.PaymentPayload{
		X402Version: 2,
		Accepted:    types.PaymentRequirements{Scheme: canton.SchemeExact, Network: network},
		Payload:     p.ToMap(),
	}
}

func ccRequirements() types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:            canton.SchemeExact,
		Network:           network,
		Amount:            "100000000",
		Asset:             "CC",
		PayTo:             cantex,
		MaxTimeoutSeconds: 60,
		Extra: map[string]interface{}{
			"assetTransferMethod":  canton.TransferMethod,
			"feePayer":             fac,
			"instrumentId":         map[string]interface{}{"admin": dso, "id": "Amulet"},
			"executeBeforeSeconds": float64(120),
		},
	}
}

func usdcxRequirements() types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:            canton.SchemeExact,
		Network:           network,
		Amount:            "10000000",
		Asset:             "USDCx",
		PayTo:             usdcxRecv,
		MaxTimeoutSeconds: 60,
		Extra: map[string]interface{}{
			"assetTransferMethod":  canton.TransferMethod,
			"feePayer":             fac,
			"instrumentId":         map[string]interface{}{"admin": usdcxAdmin, "id": "USDCx"},
			"executeBeforeSeconds": float64(120),
		},
	}
}

// withExtra copies r with extra keys set; a nil value deletes the key.
func withExtra(r types.PaymentRequirements, kv map[string]interface{}) types.PaymentRequirements {
	extra := map[string]interface{}{}
	for k, v := range r.Extra {
		extra[k] = v
	}
	for k, v := range kv {
		if v == nil {
			delete(extra, k)
			continue
		}
		extra[k] = v
	}
	r.Extra = extra
	return r
}

// stubSigner is a FacilitatorCantonSigner whose behaviour each test sets. By
// default its signature check authenticates the claimed hash, a relay
// commits and a lookup finds nothing.
type stubSigner struct {
	addresses []string
	verify    func(canton.VerifySignatureRequest) (canton.VerifySignatureResult, error)
	execute   func(canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error)
	lookup    func(canton.LookupSubmissionRequest) (canton.SubmissionLookup, error)

	mu       sync.Mutex
	executed []string
	lookups  []canton.LookupSubmissionRequest
}

func newStub() *stubSigner {
	return &stubSigner{addresses: []string{fac}}
}

func (s *stubSigner) GetAddresses() []string {
	return s.addresses
}

func (s *stubSigner) VerifySignature(_ context.Context, req canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
	if s.verify != nil {
		return s.verify(req)
	}
	return canton.VerifySignatureResult{Verified: true, PreparedTxHashHex: req.ClaimedPreparedTxHash}, nil
}

func (s *stubSigner) ExecuteSubmission(_ context.Context, req canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
	s.mu.Lock()
	s.executed = append(s.executed, req.SubmissionID)
	s.mu.Unlock()
	if s.execute != nil {
		return s.execute(req)
	}
	return canton.ExecuteResult{UpdateID: "1220-settled"}, nil
}

func (s *stubSigner) LookupSubmission(_ context.Context, req canton.LookupSubmissionRequest) (canton.SubmissionLookup, error) {
	s.mu.Lock()
	s.lookups = append(s.lookups, req)
	s.mu.Unlock()
	if s.lookup != nil {
		return s.lookup(req)
	}
	return canton.SubmissionLookup{Status: canton.SubmissionAbsent}, nil
}

func signatureRefused(canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
	return canton.VerifySignatureResult{}, nil
}

func keysUnreadable(canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
	return canton.VerifySignatureResult{}, errors.New("topology unavailable")
}

// clock is a settable time source.
type clock struct {
	mu sync.Mutex
	at time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.at
}

func (c *clock) set(at time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.at = at
}

// newScheme builds the scheme on the main network unless cfg names others,
// with its clock at now.
func newScheme(signer canton.FacilitatorCantonSigner, cfg Config, now *clock) *ExactCantonScheme {
	if cfg.Networks == nil {
		cfg.Networks = []x402.Network{network}
	}
	s := NewExactCantonScheme(signer, cfg)
	s.now = now.now
	return s
}

func at(t time.Time) *clock {
	return &clock{at: t}
}

// verifyReason runs Verify and returns the refusal reason and payer, or ""
// and the payer when the payload is valid.
func verifyReason(t *testing.T, s *ExactCantonScheme, payload types.PaymentPayload, req types.PaymentRequirements) (string, string) {
	t.Helper()
	resp, err := s.Verify(context.Background(), payload, req, nil)
	if err != nil {
		var ve *x402.VerifyError
		require.True(t, errors.As(err, &ve), "want a *x402.VerifyError, got %T", err)
		require.Nil(t, resp)
		return ve.InvalidReason, ve.Payer
	}
	require.True(t, resp.IsValid)
	return "", resp.Payer
}

// settleOutcome is a settle response or refusal, flattened.
type settleOutcome struct {
	success     bool
	reason      string
	message     string
	transaction string
	payer       string
	network     x402.Network
}

func settle(t *testing.T, s *ExactCantonScheme, payload types.PaymentPayload, req types.PaymentRequirements) settleOutcome {
	t.Helper()
	resp, err := s.Settle(context.Background(), payload, req, nil)
	if err != nil {
		var se *x402.SettleError
		require.True(t, errors.As(err, &se), "want a *x402.SettleError, got %T", err)
		require.Nil(t, resp)
		return settleOutcome{reason: se.ErrorReason, message: se.ErrorMessage, transaction: se.Transaction, payer: se.Payer, network: se.Network}
	}
	return settleOutcome{success: resp.Success, transaction: resp.Transaction, payer: resp.Payer, network: resp.Network}
}

// wireField is one field of a protobuf message, for surgery on fixtures.
type wireField struct {
	num protowire.Number
	typ protowire.Type
	val []byte
}

func parseMessage(t *testing.T, b []byte) []wireField {
	t.Helper()
	var out []wireField
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		require.GreaterOrEqual(t, n, 0)
		b = b[n:]
		m := protowire.ConsumeFieldValue(num, typ, b)
		require.GreaterOrEqual(t, m, 0)
		val := b[:m]
		if typ == protowire.BytesType {
			v, _ := protowire.ConsumeBytes(b)
			val = v
		}
		out = append(out, wireField{num, typ, val})
		b = b[m:]
	}
	return out
}

func encodeMessage(fields []wireField) []byte {
	var b []byte
	for _, f := range fields {
		b = protowire.AppendTag(b, f.num, f.typ)
		if f.typ == protowire.BytesType {
			b = protowire.AppendBytes(b, f.val)
		} else {
			b = append(b, f.val...)
		}
	}
	return b
}

// step selects the index-th length-delimited occurrence of field num.
type step struct {
	num   protowire.Number
	index int
}

// edit rewrites the fields of the message at path inside msg.
func edit(t *testing.T, msg []byte, path []step, f func([]wireField) []wireField) []byte {
	t.Helper()
	fields := parseMessage(t, msg)
	if len(path) == 0 {
		return encodeMessage(f(fields))
	}
	n := 0
	for i := range fields {
		if fields[i].num != path[0].num || fields[i].typ != protowire.BytesType {
			continue
		}
		if n == path[0].index {
			fields[i].val = edit(t, fields[i].val, path[1:], f)
			return encodeMessage(fields)
		}
		n++
	}
	t.Fatalf("no occurrence %d of field %d", path[0].index, path[0].num)
	return nil
}

// Paths into a PreparedTransaction.
var (
	submitterInfo = []step{{2, 0}, {2, 0}}
	metadata      = []step{{2, 0}}
)

// rootExercise is the path to the exercise of the root node.
func rootExercise(t *testing.T, raw []byte) []step {
	t.Helper()
	d := decodeFixture(t, raw)
	for i, n := range d.Nodes {
		if n.ID == d.Roots[0] {
			return []step{{1, 0}, {3, i}, {1000, 0}, {3, 0}}
		}
	}
	t.Fatal("no root node")
	return nil
}

// inputArgumentFields is the path to the record fields of input contract i.
func inputArgumentFields(i int) []step {
	return []step{{2, 0}, {7, i}, {1, 0}, {5, 0}, {14, 0}}
}

// inputIndex is the position of the input contract of template among the inputs.
func inputIndex(t *testing.T, raw []byte, template string) int {
	t.Helper()
	for i, c := range decodeFixture(t, raw).InputContracts {
		if c.TemplateQualifiedName == template {
			return i
		}
	}
	t.Fatalf("no input contract of %s", template)
	return -1
}

// relabel renames the label of record field position, keeping its value.
func relabel(t *testing.T, raw []byte, path []step, position int, label string) []byte {
	t.Helper()
	return edit(t, raw, append(slices.Clone(path), step{2, position}), func(fs []wireField) []wireField {
		out := []wireField{{1, protowire.BytesType, []byte(label)}}
		for _, f := range fs {
			if f.num != 1 {
				out = append(out, f)
			}
		}
		return out
	})
}

// stringField is a length-delimited field holding s.
func stringField(num protowire.Number, s string) wireField {
	return wireField{num, protowire.BytesType, []byte(s)}
}

// without drops the fields numbered num.
func without(num protowire.Number) func([]wireField) []wireField {
	return func(fs []wireField) []wireField {
		var out []wireField
		for _, f := range fs {
			if f.num != num {
				out = append(out, f)
			}
		}
		return out
	}
}
