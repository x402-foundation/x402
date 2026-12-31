package idempotency

import (
	"context"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
)

// ErrIdempotencyKeyConflict is returned when a key (e.g. a payment identifier)
// is reused for a different payload or requirements.
const ErrIdempotencyKeyConflict = "idempotency_key_conflict"

// Facilitator is the subset of the x402 facilitator that IdempotentFacilitator
// wraps. The value returned by x402.Newx402Facilitator() satisfies it.
type Facilitator interface {
	Verify(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error)
	Settle(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error)
	GetSupported() x402.SupportedResponse
}

// IdempotentFacilitator wraps a facilitator with settlement idempotency.
//
// Settle() is deduplicated: concurrent and repeated calls for the same payment
// share one underlying settlement. Verify and GetSupported pass through.
//
// This is a wrapper rather than a set of hooks because a before-settle hook can
// only abort with an error; it cannot short-circuit with a cached successful
// SettleResponse, which is what a duplicate request must receive.
type IdempotentFacilitator struct {
	inner         Facilitator
	store         SettlementStore
	keyGenerator  KeyGenerator
	settleTimeout time.Duration
}

var _ Facilitator = (*IdempotentFacilitator)(nil)

// Wrap creates an IdempotentFacilitator around the given facilitator.
//
// Register schemes, extensions and hooks on the base facilitator; they keep
// working through the wrapper.
//
// Default configuration:
//   - InMemoryStore with a 10-minute TTL
//   - Key: payment-identifier ID when present, else SHA256 of the payload
//   - 2-minute timeout per underlying settle call
func Wrap(facilitator Facilitator, opts ...Option) *IdempotentFacilitator {
	cfg := &config{
		ttl:           DefaultTTL,
		settleTimeout: DefaultSettleTimeout,
		keyGenerator:  DefaultKeyGenerator,
	}
	for _, opt := range opts {
		opt(cfg)
	}

	store := cfg.store
	if store == nil {
		store = NewInMemoryStore(cfg.ttl)
	}

	return &IdempotentFacilitator{
		inner:         facilitator,
		store:         store,
		keyGenerator:  cfg.keyGenerator,
		settleTimeout: cfg.settleTimeout,
	}
}

type settleOutcome struct {
	result *x402.SettleResponse
	err    error
}

// Settle settles a payment with idempotency protection.
//
//  1. Derives a key (payment identifier, or payload hash) and a request fingerprint
//  2. Returns a cached result if this exact request already settled
//  3. Joins an in-flight settlement of the same request instead of starting another
//  4. Otherwise settles, detached from ctx, and caches a successful result
//
// Failed settlements are not cached, so they can be retried. If ctx ends while
// the settlement is in flight, Settle returns x402.ErrSettlementPending; the
// settlement continues and a retry receives its result.
func (f *IdempotentFacilitator) Settle(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
	key := f.keyGenerator(payloadBytes)
	fingerprint := Fingerprint(payloadBytes, requirementsBytes)

	for {
		status, result, done := f.store.CheckAndMark(key, fingerprint)

		switch status {
		case StatusCached:
			return result, nil

		case StatusConflict:
			return nil, x402.NewSettleError(ErrIdempotencyKeyConflict, "", "", "",
				"idempotency key is already used by a different payment")

		case StatusNotFound:
			// We own the slot. Settle in the background, detached from ctx, so a
			// cancelled caller can't release the slot while the tx is in flight.
			outcome := make(chan settleOutcome, 1)
			go f.settle(ctx, key, done, payloadBytes, requirementsBytes, outcome)

			select {
			case o := <-outcome:
				return o.result, o.err
			case <-ctx.Done():
				return nil, pendingError(ctx.Err())
			}

		case StatusInFlight:
			result, err := f.store.WaitForResult(ctx, key, done)
			if err != nil {
				return nil, pendingError(err)
			}
			if result != nil {
				return result, nil
			}
			// The in-flight settlement failed; loop to try for the slot ourselves.
		}
	}
}

// settle runs the underlying settlement and records the outcome in the store.
func (f *IdempotentFacilitator) settle(ctx context.Context, key string, done chan struct{}, payloadBytes, requirementsBytes []byte, outcome chan<- settleOutcome) {
	settleCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), f.settleTimeout)
	defer cancel()

	result, err := f.inner.Settle(settleCtx, payloadBytes, requirementsBytes)
	if err == nil && result != nil && result.Success {
		f.store.Complete(key, result, done)
	} else {
		f.store.Fail(key, done)
	}
	outcome <- settleOutcome{result: result, err: err}
}

// pendingError reports that the caller stopped waiting while the settlement
// continues. It carries no transaction hash, so the resource server's automatic
// settlement_pending retry does not fire; a client retry joins the settlement.
func pendingError(cause error) error {
	return x402.NewSettleError(x402.ErrSettlementPending, "", "", "",
		"settlement still in progress, retry with the same payment to get its result: "+cause.Error())
}

// Verify delegates to the wrapped facilitator.
func (f *IdempotentFacilitator) Verify(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
	return f.inner.Verify(ctx, payloadBytes, requirementsBytes)
}

// GetSupported delegates to the wrapped facilitator.
func (f *IdempotentFacilitator) GetSupported() x402.SupportedResponse {
	return f.inner.GetSupported()
}

// Inner returns the wrapped facilitator.
func (f *IdempotentFacilitator) Inner() Facilitator {
	return f.inner
}
