package idempotency

import "time"

const (
	// DefaultTTL is how long successful settlements are cached by default.
	DefaultTTL = 10 * time.Minute
	// DefaultSettleTimeout bounds a single underlying settle call. It is
	// independent of the caller's context, which may be cancelled earlier.
	DefaultSettleTimeout = 2 * time.Minute
)

// config holds the configuration for IdempotentFacilitator.
type config struct {
	ttl           time.Duration
	settleTimeout time.Duration
	store         SettlementStore
	keyGenerator  KeyGenerator
}

// Option configures an IdempotentFacilitator.
type Option func(*config)

// WithTTL sets the cache TTL for successful settlements.
//
// Only applies when using the default InMemoryStore. If WithStore is also
// specified, this option is ignored (configure TTL on your custom store instead).
//
// Default: 10 minutes
func WithTTL(ttl time.Duration) Option {
	return func(c *config) {
		c.ttl = ttl
	}
}

// WithSettleTimeout sets the timeout for a single underlying settle call.
//
// The underlying settle runs detached from the caller's context so that a
// client disconnect after the transaction is broadcast does not free the
// in-flight slot (which would let a retry settle a second time). This timeout
// is what bounds it instead.
//
// Default: 2 minutes
func WithSettleTimeout(timeout time.Duration) Option {
	return func(c *config) {
		c.settleTimeout = timeout
	}
}

// WithStore sets a custom SettlementStore implementation.
//
// Use this for distributed cache backends like Redis or a database.
// When specified, WithTTL is ignored (configure TTL on your store).
func WithStore(store SettlementStore) Option {
	return func(c *config) {
		c.store = store
	}
}

// WithKeyGenerator sets a custom key generation function.
//
// By default, the payment-identifier extension's ID is used when present,
// falling back to the SHA256 hash of the payload bytes. Regardless of the key,
// each entry is bound to a fingerprint of the full request, so a key collision
// produces a conflict error rather than a wrong cached result.
func WithKeyGenerator(gen KeyGenerator) Option {
	return func(c *config) {
		c.keyGenerator = gen
	}
}
