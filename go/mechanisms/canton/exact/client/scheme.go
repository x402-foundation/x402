// Package client is the payer side of the Canton exact scheme. The payer's
// participant prepares the transfer; the client checks the prepared bytes
// against the payment requirements before the payer signs them, then carries
// them inline in the payment payload.
package client

import (
	"context"
	"errors"
	"strings"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/prepared"
	"github.com/x402-foundation/x402/go/v2/types"
)

const (
	// defaultExecuteBeforeSeconds is the transfer deadline when the
	// requirements carry no positive extra.executeBeforeSeconds.
	defaultExecuteBeforeSeconds = 60
	// defaultMaxExecuteBeforeSeconds is the longest deadline the payer signs
	// by default: until it passes, whoever holds the signed transfer can
	// execute it.
	defaultMaxExecuteBeforeSeconds = 600
	// deadlineAllowanceMs is how much later than asked the deadline may be: the
	// signer may prepare the transfer by another clock.
	deadlineAllowanceMs = 60_000
)

var (
	_ x402.SchemeNetworkClient = (*ExactCantonScheme)(nil)
	_ x402.DefaultAssetFinder  = (*ExactCantonScheme)(nil)
)

// ExactCantonScheme is the client side of the Canton exact scheme. Register
// it for every Canton network with canton.CAIPFamily.
type ExactCantonScheme struct {
	signer                  canton.ClientCantonSigner
	registryTrustedParties  map[string][]string
	maxExecuteBeforeSeconds int64
	now                     func() time.Time
}

// NewExactCantonScheme returns the client scheme for signer. config may be nil.
// Two of its fields are used: RegistryTrustedParties, so that a registry token's
// transfer may name the registry parties trusted for its admin, and
// MaxExecuteBeforeSeconds, 600 when zero.
func NewExactCantonScheme(signer canton.ClientCantonSigner, config *canton.SchemeConfig) *ExactCantonScheme {
	s := &ExactCantonScheme{signer: signer, maxExecuteBeforeSeconds: defaultMaxExecuteBeforeSeconds, now: time.Now}
	if config != nil {
		s.registryTrustedParties = config.RegistryTrustedParties
		if config.MaxExecuteBeforeSeconds > 0 {
			s.maxExecuteBeforeSeconds = config.MaxExecuteBeforeSeconds
		}
	}
	return s
}

// Scheme returns the scheme identifier.
func (s *ExactCantonScheme) Scheme() string {
	return canton.SchemeExact
}

// FindDefaultAsset returns Canton Coin for its symbol, alias or instrument on a
// Canton network, and nil otherwise.
func (s *ExactCantonScheme) FindDefaultAsset(asset string, network x402.Network) *x402.DefaultAsset {
	return findDefaultAsset(asset, network)
}

func findDefaultAsset(asset string, network x402.Network) *x402.DefaultAsset {
	if !canton.IsCantonNetwork(string(network)) || !canton.IsCantonCoin(asset) {
		return nil
	}
	return &x402.DefaultAsset{
		Asset:    canton.CantonCoinSymbol,
		Decimals: canton.CantonCoinDecimals,
		Symbol:   canton.CantonCoinSymbol,
	}
}

// CreatePaymentPayload has the signer prepare the transfer the requirements
// ask for, refuses prepared bytes that do not make exactly that transfer,
// then has the signer sign those bytes and returns them inline.
func (s *ExactCantonScheme) CreatePaymentPayload(
	ctx context.Context,
	requirements types.PaymentRequirements,
	_ x402.PaymentPayloadContext,
) (types.PaymentPayload, error) {
	extra := canton.ReadRequirementsExtra(requirements.Extra)
	instrument := extra.InstrumentID
	if instrument.Admin == "" || instrument.ID == "" {
		return types.PaymentPayload{}, errors.New(
			"paymentRequirements.extra.instrumentId {admin,id} is required for the Canton exact scheme")
	}
	if err := assertAssetNamesInstrument(requirements, instrument); err != nil {
		return types.PaymentPayload{}, err
	}
	amount, err := canton.WireAmountToLedgerDecimal(requirements.Scheme, requirements.Amount)
	if err != nil {
		return types.PaymentPayload{}, err
	}
	executeBeforeSeconds := float64(defaultExecuteBeforeSeconds)
	if extra.ExecuteBeforeSeconds > 0 {
		executeBeforeSeconds = extra.ExecuteBeforeSeconds
	}
	executeBeforeSeconds = min(executeBeforeSeconds, float64(s.maxExecuteBeforeSeconds))

	raw, err := s.signer.PrepareTransfer(ctx, canton.PrepareTransferRequest{
		Receiver:             requirements.PayTo,
		Amount:               amount,
		InstrumentID:         instrument,
		ExecuteBeforeSeconds: executeBeforeSeconds,
		Memo:                 extra.Memo,
	})
	if err != nil {
		return types.PaymentPayload{}, err
	}

	// The participant or a relay built these bytes: pin them to the intent
	// before signing.
	d, err := prepared.DecodeStrict(raw)
	if err != nil {
		return types.PaymentPayload{}, err
	}
	now := s.now()
	transfer, err := d.AssertTransfer(prepared.Expectation{
		Sender:                 s.signer.Party(),
		Receiver:               requirements.PayTo,
		Amount:                 amount,
		InstrumentID:           instrument.ID,
		InstrumentAdmin:        instrument.Admin,
		RequireInputHoldings:   true,
		Memo:                   extra.Memo,
		SynchronizerID:         extra.SynchronizerID,
		HasSynchronizerID:      extra.HasSynchronizerID,
		TrustedRegistryParties: s.registryTrustedParties[instrument.Admin],
		Now:                    now,
	})
	if err != nil {
		return types.PaymentPayload{}, err
	}
	// The payer trusts the registrar whose token it agreed to pay in.
	if _, err := d.ProveSettlementPath(transfer, true, now); err != nil {
		return types.PaymentPayload{}, err
	}
	latestMs := float64(now.UnixMilli()) + executeBeforeSeconds*1000 + deadlineAllowanceMs
	if transfer.ExecuteBeforeMs == nil || float64(*transfer.ExecuteBeforeMs) > latestMs {
		return types.PaymentPayload{}, errors.New("the prepared transfer has a later deadline than the asked one")
	}

	// The signer hashes the bytes just checked, so a relay cannot substitute
	// the hash of another transaction.
	signed, err := s.signer.SignPrepared(ctx, raw)
	if err != nil {
		return types.PaymentPayload{}, err
	}
	payload, err := canton.EncodeInlinePaymentPayload(raw, signed)
	if err != nil {
		return types.PaymentPayload{}, err
	}
	return types.PaymentPayload{X402Version: 2, Payload: payload.ToMap()}, nil
}

// assertAssetNamesInstrument refuses an asset naming another instrument than
// extra.instrumentId: spend controls key on asset, so a 402 naming one asset
// while paying another would slip past them. asset may be "<admin>::<id>",
// Canton Coin's symbol when the instrument is Amulet, or a registry token's
// symbol, its instrument id.
func assertAssetNamesInstrument(requirements types.PaymentRequirements, instrument canton.InstrumentID) error {
	asset := requirements.Asset
	structured := instrument.Admin + "::" + instrument.ID
	var matches bool
	switch {
	case strings.Contains(asset, "::"):
		matches = asset == structured
	case findDefaultAsset(asset, x402.Network(requirements.Network)) != nil:
		matches = instrument.ID == canton.CantonCoinInstrumentID
	default:
		matches = asset == instrument.ID
	}
	if !matches {
		return errors.New(`paymentRequirements.asset "` + asset + `" does not name extra.instrumentId ("` +
			structured + `")`)
	}
	return nil
}
