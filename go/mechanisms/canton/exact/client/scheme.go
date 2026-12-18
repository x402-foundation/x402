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
	// amuletInstrumentID is Canton Coin's instrument id.
	amuletInstrumentID = "Amulet"
)

var (
	_ x402.SchemeNetworkClient = (*ExactCantonScheme)(nil)
	_ x402.DefaultAssetFinder  = (*ExactCantonScheme)(nil)
)

// ExactCantonScheme is the client side of the Canton exact scheme. Register
// it for every Canton network with canton.CAIPFamily.
type ExactCantonScheme struct {
	signer                 canton.ClientCantonSigner
	registryTrustedParties map[string][]string
	now                    func() time.Time
}

// NewExactCantonScheme returns the client scheme for signer. config may be
// nil; only its RegistryTrustedParties is used, so that a registry token's
// transfer may name the registry parties trusted for its admin.
func NewExactCantonScheme(signer canton.ClientCantonSigner, config *canton.SchemeConfig) *ExactCantonScheme {
	s := &ExactCantonScheme{signer: signer, now: time.Now}
	if config != nil {
		s.registryTrustedParties = config.RegistryTrustedParties
	}
	return s
}

// Scheme returns the scheme identifier.
func (s *ExactCantonScheme) Scheme() string {
	return canton.SchemeExact
}

// FindDefaultAsset returns Canton Coin for "CC" and "canton-coin" on a Canton
// network, and nil otherwise.
func (s *ExactCantonScheme) FindDefaultAsset(asset string, network x402.Network) *x402.DefaultAsset {
	return findDefaultAsset(asset, network)
}

func findDefaultAsset(asset string, network x402.Network) *x402.DefaultAsset {
	if !canton.IsCantonNetwork(string(network)) {
		return nil
	}
	if asset != canton.CantonCoinSymbol && asset != canton.CantonCoinAlias {
		return nil
	}
	return &x402.DefaultAsset{
		Asset:    canton.CantonCoinSymbol,
		Decimals: canton.CantonCoinDecimals,
		Symbol:   canton.CantonCoinSymbol,
	}
}

// CreatePaymentPayload has the signer prepare the transfer the requirements
// ask for, refuses prepared bytes that do not carry exactly that transfer,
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
	_, err = prepared.AssertTransferMatches(raw, prepared.Expectation{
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
		Now:                    s.now(),
	})
	if err != nil {
		return types.PaymentPayload{}, err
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
		matches = instrument.ID == amuletInstrumentID
	default:
		matches = asset == instrument.ID
	}
	if !matches {
		return errors.New(`paymentRequirements.asset "` + asset + `" does not name extra.instrumentId ("` +
			structured + `")`)
	}
	return nil
}
