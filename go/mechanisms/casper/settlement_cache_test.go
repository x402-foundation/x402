package casper

import (
	"testing"
	"time"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time { return c.t }

func TestSettlementCache_IsDuplicateUntil(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	cache := NewSettlementCacheWithClock(clock.now)

	if cache.IsDuplicateUntil("long", clock.t.Add(300*time.Second)) {
		t.Fatal("first IsDuplicateUntil must record the key, not report a duplicate")
	}
	if cache.IsDuplicate("short") {
		t.Fatal("first IsDuplicate must record the key, not report a duplicate")
	}

	clock.t = clock.t.Add(SettlementTTL + time.Second)
	if !cache.IsDuplicateUntil("long", clock.t.Add(300*time.Second)) {
		t.Fatal("entry with its own expiry must outlive SettlementTTL")
	}
	if cache.IsDuplicate("short") {
		t.Fatal("IsDuplicate entry must expire after SettlementTTL")
	}

	clock.t = time.Unix(1_700_000_000, 0).Add(300*time.Second + time.Second)
	if cache.IsDuplicateUntil("long", clock.t.Add(time.Second)) {
		t.Fatal("expired entry must be pruned")
	}
}

func TestSettlementCache_Delete(t *testing.T) {
	cache := NewSettlementCache()
	if cache.IsDuplicateUntil("k", time.Now().Add(time.Hour)) {
		t.Fatal("unexpected duplicate")
	}
	cache.Delete("k")
	if cache.IsDuplicateUntil("k", time.Now().Add(time.Hour)) {
		t.Fatal("deleted key must not be a duplicate")
	}
}
