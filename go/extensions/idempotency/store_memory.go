package idempotency

import (
	"context"
	"sync"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
)

// InMemoryStore provides an in-memory implementation of SettlementStore.
//
// This implementation is suitable for single-instance deployments where
// cache state doesn't need to be shared across processes. For distributed
// deployments (load-balanced clusters, serverless, etc.), implement
// SettlementStore with a shared backend like Redis.
type InMemoryStore struct {
	mu       sync.Mutex
	results  map[string]cachedEntry
	inFlight map[string]inFlightEntry
	ttl      time.Duration
}

type cachedEntry struct {
	response    *x402.SettleResponse
	fingerprint string
	expiry      time.Time
}

type inFlightEntry struct {
	done        chan struct{}
	fingerprint string
}

// NewInMemoryStore creates a new in-memory settlement store with the specified TTL.
//
// The TTL determines how long successful settlement results are cached.
func NewInMemoryStore(ttl time.Duration) *InMemoryStore {
	return &InMemoryStore{
		results:  make(map[string]cachedEntry),
		inFlight: make(map[string]inFlightEntry),
		ttl:      ttl,
	}
}

// CheckAndMark atomically checks the cache and marks the key as in-flight if needed.
func (s *InMemoryStore) CheckAndMark(key string, fingerprint string) (SettlementStatus, *x402.SettleResponse, chan struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if entry, exists := s.results[key]; exists {
		if time.Now().Before(entry.expiry) {
			if entry.fingerprint != fingerprint {
				return StatusConflict, nil, nil
			}
			return StatusCached, entry.response, nil
		}
		delete(s.results, key)
	}

	if entry, exists := s.inFlight[key]; exists {
		if entry.fingerprint != fingerprint {
			return StatusConflict, nil, nil
		}
		return StatusInFlight, nil, entry.done
	}

	done := make(chan struct{})
	s.inFlight[key] = inFlightEntry{done: done, fingerprint: fingerprint}
	return StatusNotFound, nil, done
}

// WaitForResult waits for an in-flight request to complete, respecting context cancellation.
func (s *InMemoryStore) WaitForResult(ctx context.Context, key string, done chan struct{}) (*x402.SettleResponse, error) {
	select {
	case <-done:
		return s.get(key), nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// get retrieves a cached settlement response if it exists and hasn't expired.
func (s *InMemoryStore) get(key string) *x402.SettleResponse {
	s.mu.Lock()
	defer s.mu.Unlock()

	entry, exists := s.results[key]
	if !exists {
		return nil
	}
	if time.Now().After(entry.expiry) {
		delete(s.results, key)
		return nil
	}
	return entry.response
}

// Complete caches the response and signals any waiting goroutines.
func (s *InMemoryStore) Complete(key string, response *x402.SettleResponse, done chan struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()

	fingerprint := s.inFlight[key].fingerprint
	s.results[key] = cachedEntry{
		response:    response,
		fingerprint: fingerprint,
		expiry:      time.Now().Add(s.ttl),
	}
	delete(s.inFlight, key)
	close(done)

	s.cleanupExpiredLocked()
}

// Fail removes the in-flight marker without caching a result.
func (s *InMemoryStore) Fail(key string, done chan struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()

	delete(s.inFlight, key)
	close(done)
}

// cleanupExpiredLocked removes expired entries. Must be called with lock held.
func (s *InMemoryStore) cleanupExpiredLocked() {
	now := time.Now()
	for key, entry := range s.results {
		if now.After(entry.expiry) {
			delete(s.results, key)
		}
	}
}

var _ SettlementStore = (*InMemoryStore)(nil)
