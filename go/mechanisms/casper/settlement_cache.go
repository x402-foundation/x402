package casper

import (
	"sync"
	"time"
)

// SettlementCache is a thread-safe in-memory cache for deduplicating concurrent
// settlement requests for the same authorization. Without it, two concurrent
// settles both pass verify (the nonce is still unused on chain) and both
// broadcast, with the facilitator paying gas for the one that fails.
type SettlementCache struct {
	mu sync.Mutex
	// entries maps each tracked key to the time it expires.
	entries map[string]time.Time
	now     func() time.Time
}

// NewSettlementCache creates a new, empty SettlementCache.
func NewSettlementCache() *SettlementCache {
	return NewSettlementCacheWithClock(time.Now)
}

// NewSettlementCacheWithClock creates a new, empty SettlementCache that reads
// the current time from now.
func NewSettlementCacheWithClock(now func() time.Time) *SettlementCache {
	return &SettlementCache{
		entries: make(map[string]time.Time),
		now:     now,
	}
}

// Delete removes a pending settlement key so a settle that failed before
// broadcasting can be retried before the entry expires.
func (c *SettlementCache) Delete(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.entries, key)
}

// IsDuplicate returns true if key is already pending settlement (duplicate).
// Otherwise it records the key as pending for SettlementTTL and returns false.
// Callers should reject the settlement when this returns true.
func (c *SettlementCache) IsDuplicate(key string) bool {
	return c.IsDuplicateUntil(key, c.now().Add(SettlementTTL))
}

// IsDuplicateUntil is IsDuplicate with the entry tracked until expiresAt
// instead of for SettlementTTL. An existing entry keeps its own expiry.
func (c *SettlementCache) IsDuplicateUntil(key string, expiresAt time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.prune()

	if _, exists := c.entries[key]; exists {
		return true
	}
	c.entries[key] = expiresAt
	return false
}

// prune removes expired entries. Caller must hold mu.
func (c *SettlementCache) prune() {
	now := c.now()
	for key, expiresAt := range c.entries {
		if now.After(expiresAt) {
			delete(c.entries, key)
		}
	}
}
