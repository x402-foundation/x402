// Package facilitator is the facilitator side of the Canton exact scheme. Verify
// proves a payer-signed transfer against the payment requirements from the
// signed bytes alone; settle relays it and succeeds once it is committed.
package facilitator

import (
	"context"
	"slices"
	"sync"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/types"
)

// defaultLedgerTimeTolerance is the synchronizer's ledger-time/record-time
// tolerance (60 s by default on Canton) plus a margin.
const defaultLedgerTimeTolerance = 120 * time.Second

// Config configures the facilitator scheme.
type Config struct {
	canton.SchemeConfig
	// SynchronizerID is the Global Synchronizer this facilitator settles on,
	// advertised as extra.synchronizerId. When set, a transfer must be signed
	// for it, and for extra.synchronizerId too when the requirements carry one.
	SynchronizerID string
	// Networks are the Canton networks this scheme serves; requirements on
	// any other network are refused with invalid_network. Required.
	Networks []x402.Network
	// PendingSettlementStore remembers relays whose outcome could not be
	// read, so a retry reconciles instead of relaying again. Defaults to an
	// in-memory store. Replicas need a shared one and one participant (a record
	// holds an offset of its ledger), and every settle of a payment routed to
	// the same replica.
	PendingSettlementStore x402.PendingSettlementStore
	// LedgerTimeTolerance is added to a transaction's deadline to know when it
	// can no longer commit. Zero or less means 120 s.
	LedgerTimeTolerance time.Duration
}

// ExactCantonScheme is the facilitator side of the Canton exact scheme.
type ExactCantonScheme struct {
	signer canton.FacilitatorCantonSigner
	config Config
	store  x402.PendingSettlementStore
	now    func() time.Time
	// settling holds the transactions being settled now: each hash with when
	// (Unix ms, int64) it was verified.
	settling sync.Map
}

var _ x402.SchemeNetworkFacilitator = (*ExactCantonScheme)(nil)

// NewExactCantonScheme returns the facilitator scheme. It panics when
// config.Networks is empty: a scheme registered under the canton:* family
// must still refuse a network it does not settle on.
func NewExactCantonScheme(signer canton.FacilitatorCantonSigner, config Config) *ExactCantonScheme {
	if len(config.Networks) == 0 {
		panic("exact canton facilitator: Networks must name at least one Canton network")
	}
	if config.LedgerTimeTolerance <= 0 {
		config.LedgerTimeTolerance = defaultLedgerTimeTolerance
	}
	store := config.PendingSettlementStore
	if store == nil {
		store = x402.NewInMemoryPendingSettlementStore()
	}
	return &ExactCantonScheme{signer: signer, config: config, store: store, now: time.Now}
}

// SetPendingSettlementStore replaces the store of pending relays. A nil store
// is ignored.
func (s *ExactCantonScheme) SetPendingSettlementStore(store x402.PendingSettlementStore) {
	if store != nil {
		s.store = store
	}
}

// Scheme returns the scheme identifier.
func (s *ExactCantonScheme) Scheme() string {
	return canton.SchemeExact
}

// CaipFamily returns canton:*.
func (s *ExactCantonScheme) CaipFamily() string {
	return canton.CAIPFamily
}

// GetExtra returns the feePayer (the first facilitator party) and the
// synchronizerId, each only when set, or nil when neither is.
func (s *ExactCantonScheme) GetExtra(_ x402.Network) map[string]interface{} {
	extra := map[string]interface{}{}
	if addresses := s.signer.GetAddresses(); len(addresses) > 0 && addresses[0] != "" {
		extra["feePayer"] = addresses[0]
	}
	if s.config.SynchronizerID != "" {
		extra["synchronizerId"] = s.config.SynchronizerID
	}
	if len(extra) == 0 {
		return nil
	}
	return extra
}

// GetSigners returns the facilitator parties that relay and pay the traffic.
func (s *ExactCantonScheme) GetSigners(_ x402.Network) []string {
	return slices.Clone(s.signer.GetAddresses())
}

// Verify proves the payer-signed inline transfer against the requirements. A
// payment whose relay is open stays valid until settle learns the outcome. A
// refusal is a *x402.VerifyError carrying the reason and, once the payload
// names it, the payer.
func (s *ExactCantonScheme) Verify(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	_ *x402.FacilitatorContext,
) (*x402.VerifyResponse, error) {
	asOf, _, err := s.openRelay(ctx, claimedHash(payload))
	if err != nil {
		return nil, x402.NewVerifyError(canton.ErrUnexpectedLedgerError, "", "the pending payments could not be read")
	}
	v, verr := s.verify(ctx, payload, requirements, asOf)
	if verr != nil {
		return nil, verr
	}
	return &x402.VerifyResponse{IsValid: true, Payer: v.payer}, nil
}
