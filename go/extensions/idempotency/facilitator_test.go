package idempotency

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
)

// fakeFacilitator is a controllable inner facilitator.
type fakeFacilitator struct {
	calls   atomic.Int32
	release chan struct{} // if non-nil, Settle blocks until closed
	fail    atomic.Bool
	sawCtx  chan context.Context
}

func newFake() *fakeFacilitator {
	return &fakeFacilitator{sawCtx: make(chan context.Context, 16)}
}

func (f *fakeFacilitator) Verify(ctx context.Context, p, r []byte) (*x402.VerifyResponse, error) {
	return &x402.VerifyResponse{IsValid: true}, nil
}

func (f *fakeFacilitator) Settle(ctx context.Context, p, r []byte) (*x402.SettleResponse, error) {
	n := f.calls.Add(1)
	f.sawCtx <- ctx
	if f.release != nil {
		select {
		case <-f.release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if f.fail.Load() {
		return nil, x402.NewSettleError("transaction_failed", "", "", "", "boom")
	}
	return &x402.SettleResponse{Success: true, Transaction: "0xtx" + string(rune('0'+n))}, nil
}

func (f *fakeFacilitator) GetSupported() x402.SupportedResponse { return x402.SupportedResponse{} }

var (
	payload      = []byte(`{"x402Version":2,"payload":{"nonce":"1"},"accepted":{"scheme":"exact","network":"eip155:8453"}}`)
	requirements = []byte(`{"scheme":"exact"}`)
)

func settleErrReason(t *testing.T, err error) string {
	t.Helper()
	var se *x402.SettleError
	if !errors.As(err, &se) {
		t.Fatalf("Expected *x402.SettleError, got %T: %v", err, err)
	}
	return se.ErrorReason
}

func TestWrap_Defaults(t *testing.T) {
	base := x402.Newx402Facilitator()
	wrapped := Wrap(base)

	if wrapped.Inner() != Facilitator(base) {
		t.Error("Expected inner to be the base facilitator")
	}
	store, ok := wrapped.store.(*InMemoryStore)
	if !ok || store.ttl != DefaultTTL {
		t.Errorf("Expected InMemoryStore with default TTL")
	}
	if wrapped.settleTimeout != DefaultSettleTimeout {
		t.Errorf("Expected default settle timeout, got %v", wrapped.settleTimeout)
	}
}

func TestWrap_Options(t *testing.T) {
	custom := NewInMemoryStore(time.Second)
	wrapped := Wrap(newFake(),
		WithStore(custom),
		WithSettleTimeout(5*time.Second),
		WithKeyGenerator(func([]byte) string { return "k" }),
	)
	if wrapped.store != custom {
		t.Error("Expected custom store")
	}
	if wrapped.settleTimeout != 5*time.Second {
		t.Error("Expected custom settle timeout")
	}
	if wrapped.keyGenerator(nil) != "k" {
		t.Error("Expected custom key generator")
	}

	if s := Wrap(newFake(), WithTTL(30*time.Minute)).store.(*InMemoryStore); s.ttl != 30*time.Minute {
		t.Errorf("Expected TTL 30m, got %v", s.ttl)
	}
}

func TestSettle_RepeatReturnsCachedResult(t *testing.T) {
	inner := newFake()
	wrapped := Wrap(inner)

	r1, err := wrapped.Settle(context.Background(), payload, requirements)
	if err != nil {
		t.Fatal(err)
	}
	r2, err := wrapped.Settle(context.Background(), payload, requirements)
	if err != nil {
		t.Fatal(err)
	}
	if inner.calls.Load() != 1 {
		t.Errorf("Expected 1 underlying settle, got %d", inner.calls.Load())
	}
	if r1.Transaction != r2.Transaction {
		t.Errorf("Expected same transaction, got %s and %s", r1.Transaction, r2.Transaction)
	}
}

func TestSettle_ConcurrentDuplicatesShareOneSettlement(t *testing.T) {
	inner := newFake()
	inner.release = make(chan struct{})
	wrapped := Wrap(inner)

	const n = 10
	var wg sync.WaitGroup
	results := make([]*x402.SettleResponse, n)
	errs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = wrapped.Settle(context.Background(), payload, requirements)
		}(i)
	}

	<-inner.sawCtx
	time.Sleep(20 * time.Millisecond)
	close(inner.release)
	wg.Wait()

	if inner.calls.Load() != 1 {
		t.Errorf("Expected 1 underlying settle, got %d", inner.calls.Load())
	}
	for i := 0; i < n; i++ {
		if errs[i] != nil || results[i].Transaction != results[0].Transaction {
			t.Errorf("Request %d: got %v, %v", i, results[i], errs[i])
		}
	}
}

// Regression for #786: the caller's context is cancelled after the transaction
// has been submitted, and the client retries. The retry must join the original
// settlement, not start a second one.
func TestSettle_CancelledCallerDoesNotAllowDoubleSettle(t *testing.T) {
	inner := newFake()
	inner.release = make(chan struct{})
	wrapped := Wrap(inner)

	ctx, cancel := context.WithCancel(context.Background())
	firstErr := make(chan error, 1)
	go func() {
		_, err := wrapped.Settle(ctx, payload, requirements)
		firstErr <- err
	}()

	innerCtx := <-inner.sawCtx // tx is "in flight"
	cancel()

	if reason := settleErrReason(t, <-firstErr); reason != x402.ErrSettlementPending {
		t.Errorf("Expected %s, got %s", x402.ErrSettlementPending, reason)
	}
	if innerCtx.Err() != nil {
		t.Fatal("Underlying settle context must not be cancelled with the caller's")
	}

	// Client retries with the same payment.
	retry := make(chan *x402.SettleResponse, 1)
	go func() {
		r, err := wrapped.Settle(context.Background(), payload, requirements)
		if err != nil {
			t.Errorf("Retry failed: %v", err)
		}
		retry <- r
	}()

	time.Sleep(20 * time.Millisecond)
	close(inner.release)

	r := <-retry
	if r == nil || !r.Success {
		t.Fatalf("Expected retry to receive original result, got %v", r)
	}
	if inner.calls.Load() != 1 {
		t.Errorf("Expected exactly 1 underlying settle, got %d", inner.calls.Load())
	}
}

func TestSettle_SettleTimeoutBoundsDetachedSettle(t *testing.T) {
	inner := newFake()
	inner.release = make(chan struct{}) // never released
	wrapped := Wrap(inner, WithSettleTimeout(30*time.Millisecond))

	_, err := wrapped.Settle(context.Background(), payload, requirements)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Expected deadline exceeded, got %v", err)
	}

	// Slot was released, so a later attempt settles again.
	close(inner.release)
	if _, err := wrapped.Settle(context.Background(), payload, requirements); err != nil {
		t.Fatal(err)
	}
	if inner.calls.Load() != 2 {
		t.Errorf("Expected 2 underlying settles, got %d", inner.calls.Load())
	}
}

func TestSettle_FailureIsNotCached(t *testing.T) {
	inner := newFake()
	inner.fail.Store(true)
	wrapped := Wrap(inner)

	if _, err := wrapped.Settle(context.Background(), payload, requirements); settleErrReason(t, err) != "transaction_failed" {
		t.Fatalf("Expected underlying error, got %v", err)
	}

	inner.fail.Store(false)
	r, err := wrapped.Settle(context.Background(), payload, requirements)
	if err != nil || !r.Success {
		t.Fatalf("Expected retry to succeed, got %v %v", r, err)
	}
	if inner.calls.Load() != 2 {
		t.Errorf("Expected 2 underlying settles, got %d", inner.calls.Load())
	}
}

func TestSettle_PaymentIdentifierReuseWithDifferentPayloadConflicts(t *testing.T) {
	inner := newFake()
	wrapped := Wrap(inner)

	withID := func(nonce string) []byte {
		return []byte(`{"x402Version":2,"payload":{"nonce":"` + nonce + `"},"accepted":{"scheme":"exact","network":"eip155:8453"},` +
			`"extensions":{"payment-identifier":{"info":{"required":true,"id":"pay_7d5d747be160e280504c099d984bcfe0"}}}}`)
	}

	if _, err := wrapped.Settle(context.Background(), withID("1"), requirements); err != nil {
		t.Fatal(err)
	}

	// Same ID, different payment: must not receive the first payment's result.
	r, err := wrapped.Settle(context.Background(), withID("2"), requirements)
	if r != nil {
		t.Errorf("Expected no result on conflict, got %v", r)
	}
	if reason := settleErrReason(t, err); reason != ErrIdempotencyKeyConflict {
		t.Errorf("Expected %s, got %s", ErrIdempotencyKeyConflict, reason)
	}

	// Same ID, same payment: cached.
	if _, err := wrapped.Settle(context.Background(), withID("1"), requirements); err != nil {
		t.Fatal(err)
	}
	if inner.calls.Load() != 1 {
		t.Errorf("Expected 1 underlying settle, got %d", inner.calls.Load())
	}
}

func TestSettle_SamePayloadDifferentRequirementsConflicts(t *testing.T) {
	wrapped := Wrap(newFake())

	if _, err := wrapped.Settle(context.Background(), payload, requirements); err != nil {
		t.Fatal(err)
	}
	_, err := wrapped.Settle(context.Background(), payload, []byte(`{"scheme":"exact","payTo":"0xother"}`))
	if reason := settleErrReason(t, err); reason != ErrIdempotencyKeyConflict {
		t.Errorf("Expected %s, got %s", ErrIdempotencyKeyConflict, reason)
	}
}

func TestVerifyAndGetSupportedPassThrough(t *testing.T) {
	wrapped := Wrap(newFake())
	v, err := wrapped.Verify(context.Background(), payload, requirements)
	if err != nil || !v.IsValid {
		t.Errorf("Expected passthrough verify, got %v %v", v, err)
	}
	_ = wrapped.GetSupported()
}
