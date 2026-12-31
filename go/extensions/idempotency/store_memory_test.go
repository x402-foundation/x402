package idempotency

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
)

func TestDefaultKeyGenerator_PayloadHash(t *testing.T) {
	payload1 := []byte(`{"x402Version":2,"payload":{"nonce":"123"},"accepted":{"scheme":"exact","network":"eip155:8453"}}`)
	payload2 := []byte(`{"x402Version":2,"payload":{"nonce":"456"},"accepted":{"scheme":"exact","network":"eip155:8453"}}`)

	key1 := DefaultKeyGenerator(payload1)
	key2 := DefaultKeyGenerator(payload2)

	if key1 != DefaultKeyGenerator(payload1) {
		t.Error("Expected same payload to produce same key")
	}
	if key1 == key2 {
		t.Error("Expected different payloads to produce different keys")
	}
	if !strings.HasPrefix(key1, "sha256:") || len(key1) != len("sha256:")+64 {
		t.Errorf("Expected sha256:<64 hex>, got %s", key1)
	}
}

func TestDefaultKeyGenerator_PaymentIdentifier(t *testing.T) {
	id := "pay_7d5d747be160e280504c099d984bcfe0"
	payload := func(nonce string) []byte {
		return []byte(`{"x402Version":2,"payload":{"nonce":"` + nonce + `"},"accepted":{"scheme":"exact","network":"eip155:8453"},` +
			`"extensions":{"payment-identifier":{"info":{"required":false,"id":"` + id + `"}}}}`)
	}

	key1 := DefaultKeyGenerator(payload("1"))
	key2 := DefaultKeyGenerator(payload("2"))

	if key1 != "pid:"+id {
		t.Errorf("Expected pid:%s, got %s", id, key1)
	}
	if key1 != key2 {
		t.Error("Expected payment identifier to determine the key regardless of payload")
	}
}

func TestDefaultKeyGenerator_InvalidPaymentIdentifierFallsBack(t *testing.T) {
	payload := []byte(`{"x402Version":2,"payload":{},"accepted":{"scheme":"exact","network":"eip155:8453"},` +
		`"extensions":{"payment-identifier":{"info":{"required":false,"id":"short"}}}}`)

	if key := DefaultKeyGenerator(payload); !strings.HasPrefix(key, "sha256:") {
		t.Errorf("Expected fallback to payload hash for invalid ID, got %s", key)
	}
}

func TestFingerprint(t *testing.T) {
	if Fingerprint([]byte("a"), []byte("b")) == Fingerprint([]byte("a"), []byte("c")) {
		t.Error("Expected requirements to affect fingerprint")
	}
	// Length prefix keeps the payload/requirements boundary unambiguous.
	if Fingerprint([]byte("ab"), []byte("c")) == Fingerprint([]byte("a"), []byte("bc")) {
		t.Error("Expected boundary-shifted inputs to differ")
	}
}

func TestInMemoryStore_Conflict(t *testing.T) {
	store := NewInMemoryStore(5 * time.Minute)
	key := "pid:shared"

	status, _, done := store.CheckAndMark(key, "fp-a")
	if status != StatusNotFound {
		t.Fatalf("Expected StatusNotFound, got %v", status)
	}

	// Different request while in flight
	if status, _, ch := store.CheckAndMark(key, "fp-b"); status != StatusConflict || ch != nil {
		t.Errorf("Expected StatusConflict with nil channel while in flight, got %v", status)
	}

	store.Complete(key, &x402.SettleResponse{Success: true, Transaction: "0xa"}, done)

	// Different request after completion must not see the cached result
	status, result, _ := store.CheckAndMark(key, "fp-b")
	if status != StatusConflict || result != nil {
		t.Errorf("Expected StatusConflict and no result, got %v %v", status, result)
	}

	// Same request still gets the cached result
	if status, result, _ := store.CheckAndMark(key, "fp-a"); status != StatusCached || result.Transaction != "0xa" {
		t.Errorf("Expected cached 0xa, got %v %v", status, result)
	}
}

func TestInMemoryStore_CheckAndMark_Cached(t *testing.T) {
	store := NewInMemoryStore(5 * time.Minute)
	key := "test-key"
	response := &x402.SettleResponse{
		Success:     true,
		Transaction: "0x123",
		Payer:       "0xabc",
		Network:     "eip155:1",
	}

	// First call should return NotFound and mark in-flight
	status, result, done := store.CheckAndMark(key, "fp")
	if status != StatusNotFound {
		t.Errorf("Expected StatusNotFound, got %v", status)
	}
	if result != nil {
		t.Error("Expected nil result for NotFound")
	}

	// Complete the settlement
	store.Complete(key, response, done)

	// Second call should return Cached
	status, result, _ = store.CheckAndMark(key, "fp")
	if status != StatusCached {
		t.Errorf("Expected StatusCached, got %v", status)
	}
	if result == nil || result.Transaction != "0x123" {
		t.Errorf("Expected cached result with transaction 0x123")
	}
}

func TestInMemoryStore_CheckAndMark_InFlight(t *testing.T) {
	store := NewInMemoryStore(5 * time.Minute)
	key := "inflight-test"

	// First call marks in-flight
	status1, _, done1 := store.CheckAndMark(key, "fp")
	if status1 != StatusNotFound {
		t.Errorf("Expected StatusNotFound, got %v", status1)
	}

	// Second call should see in-flight
	status2, _, done2 := store.CheckAndMark(key, "fp")
	if status2 != StatusInFlight {
		t.Errorf("Expected StatusInFlight, got %v", status2)
	}

	// Both should have the same channel
	if done1 != done2 {
		t.Error("Expected same done channel for in-flight requests")
	}
}

func TestInMemoryStore_Expiry(t *testing.T) {
	store := NewInMemoryStore(50 * time.Millisecond)
	key := "expiry-test"
	response := &x402.SettleResponse{Success: true, Transaction: "0x999"}

	status, _, done := store.CheckAndMark(key, "fp")
	if status != StatusNotFound {
		t.Fatalf("Expected StatusNotFound, got %v", status)
	}
	store.Complete(key, response, done)

	// Should be cached immediately
	status, result, _ := store.CheckAndMark(key, "fp")
	if status != StatusCached {
		t.Error("Expected StatusCached immediately after complete")
	}
	if result == nil {
		t.Error("Expected non-nil result")
	}

	// Wait for expiry
	time.Sleep(60 * time.Millisecond)

	// Should be expired (treated as NotFound)
	status, _, done = store.CheckAndMark(key, "fp")
	if status != StatusNotFound {
		t.Errorf("Expected StatusNotFound after expiry, got %v", status)
	}
	store.Fail(key, done) // Clean up
}

func TestInMemoryStore_Fail(t *testing.T) {
	store := NewInMemoryStore(5 * time.Minute)
	key := "fail-test"

	// Mark as in-flight
	status, _, done := store.CheckAndMark(key, "fp")
	if status != StatusNotFound {
		t.Fatalf("Expected StatusNotFound, got %v", status)
	}

	// Fail the settlement
	store.Fail(key, done)

	// Should be able to retry (not cached, not in-flight)
	status, _, done2 := store.CheckAndMark(key, "fp")
	if status != StatusNotFound {
		t.Errorf("Expected StatusNotFound after fail (retry allowed), got %v", status)
	}
	store.Fail(key, done2) // Clean up
}

func TestInMemoryStore_WaitForResult_Success(t *testing.T) {
	store := NewInMemoryStore(5 * time.Minute)
	key := "wait-test"
	response := &x402.SettleResponse{Success: true, Transaction: "0xwaited"}

	// First request marks in-flight
	_, _, done := store.CheckAndMark(key, "fp")

	var wg sync.WaitGroup
	var waitResult *x402.SettleResponse
	var waitErr error

	// Second request waits
	wg.Add(1)
	go func() {
		defer wg.Done()
		ctx := context.Background()
		waitResult, waitErr = store.WaitForResult(ctx, key, done)
	}()

	// Give waiter time to start
	time.Sleep(10 * time.Millisecond)

	// Complete the settlement
	store.Complete(key, response, done)

	wg.Wait()

	if waitErr != nil {
		t.Errorf("Expected no error, got %v", waitErr)
	}
	if waitResult == nil || waitResult.Transaction != "0xwaited" {
		t.Errorf("Expected result with transaction 0xwaited, got %v", waitResult)
	}
}

func TestInMemoryStore_WaitForResult_ContextCancelled(t *testing.T) {
	store := NewInMemoryStore(5 * time.Minute)
	key := "cancel-test"

	// Mark in-flight
	_, _, done := store.CheckAndMark(key, "fp")

	ctx, cancel := context.WithCancel(context.Background())

	var wg sync.WaitGroup
	var waitErr error

	wg.Add(1)
	go func() {
		defer wg.Done()
		_, waitErr = store.WaitForResult(ctx, key, done)
	}()

	// Give waiter time to start
	time.Sleep(10 * time.Millisecond)

	// Cancel context
	cancel()

	wg.Wait()

	if !errors.Is(waitErr, context.Canceled) {
		t.Errorf("Expected context.Canceled, got %v", waitErr)
	}

	// Clean up
	store.Fail(key, done)
}

func TestInMemoryStore_ConcurrentWaiters(t *testing.T) {
	store := NewInMemoryStore(5 * time.Minute)
	key := "concurrent-test"

	// First request marks in-flight
	status, _, done := store.CheckAndMark(key, "fp")
	if status != StatusNotFound {
		t.Fatalf("Expected StatusNotFound, got %v", status)
	}

	var wg sync.WaitGroup
	results := make([]*x402.SettleResponse, 3)
	errors := make([]error, 3)

	// Start 3 goroutines that wait for the result
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ctx := context.Background()
			results[idx], errors[idx] = store.WaitForResult(ctx, key, done)
		}(i)
	}

	// Give waiters time to start
	time.Sleep(10 * time.Millisecond)

	// Complete with a result
	response := &x402.SettleResponse{Success: true, Transaction: "0xshared"}
	store.Complete(key, response, done)

	wg.Wait()

	// All should have the same result
	for i := 0; i < 3; i++ {
		if errors[i] != nil {
			t.Errorf("Goroutine %d got error: %v", i, errors[i])
			continue
		}
		if results[i] == nil {
			t.Errorf("Goroutine %d got nil result", i)
			continue
		}
		if results[i].Transaction != "0xshared" {
			t.Errorf("Goroutine %d got wrong transaction: %s", i, results[i].Transaction)
		}
	}
}

func TestInMemoryStore_AtomicCheckAndMark(t *testing.T) {
	store := NewInMemoryStore(5 * time.Minute)
	key := "atomic-test"

	var wg sync.WaitGroup
	notFoundCount := 0
	inFlightCount := 0
	var mu sync.Mutex

	// Launch 10 goroutines simultaneously
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			status, _, _ := store.CheckAndMark(key, "fp")
			mu.Lock()
			switch status {
			case StatusNotFound:
				notFoundCount++
			case StatusInFlight:
				inFlightCount++
			}
			mu.Unlock()
		}()
	}

	wg.Wait()

	// Exactly one should have gotten NotFound (owns the slot)
	if notFoundCount != 1 {
		t.Errorf("Expected exactly 1 NotFound, got %d", notFoundCount)
	}

	// Rest should have gotten InFlight
	if inFlightCount != 9 {
		t.Errorf("Expected 9 InFlight, got %d", inFlightCount)
	}
}
