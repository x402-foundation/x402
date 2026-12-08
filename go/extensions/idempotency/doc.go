// Package idempotency provides opt-in settlement idempotency for x402 facilitators.
//
// # Overview
//
// Blockchain-level replay protection (e.g. the EIP-3009 nonce) only takes effect
// once a settlement transaction is confirmed. While it is pending, a client that
// timed out and retried can cause the facilitator to submit the same payment a
// second time. This package deduplicates Settle() calls at the application level
// to close that window.
//
// The core x402 protocol stays stateless; facilitators opt in by wrapping their
// facilitator and choosing a store that fits their deployment (in-memory for a
// single instance, Redis or a database for load-balanced or serverless setups).
//
// # Keys
//
// When the payment carries the payment-identifier extension, its client-provided
// ID is the deduplication key. Otherwise the key is the SHA256 hash of the
// payment payload. Every entry is also bound to a fingerprint of the full request
// (payload and requirements): reusing a key for a different payment returns an
// "idempotency_key_conflict" error rather than another payment's cached result.
//
// # Usage
//
//	base := x402.Newx402Facilitator()
//	base.Register(networks, evmScheme)
//
//	facilitator := idempotency.Wrap(base)
//
// Options:
//
//	idempotency.Wrap(base,
//	    idempotency.WithTTL(30*time.Minute),
//	    idempotency.WithSettleTimeout(time.Minute),
//	    idempotency.WithStore(myRedisStore),
//	)
//
// # Behaviour
//
//  1. A successful result for the same request is returned from the cache.
//  2. A concurrent duplicate waits for the in-flight settlement and shares its result.
//  3. The underlying settle runs detached from the caller's context (bounded by
//     the settle timeout). If the caller's context ends first, Settle returns a
//     "settlement_pending" error and the settlement continues; a retry with the
//     same payment joins it instead of submitting a second transaction.
//  4. Failed settlements are not cached, so they can be retried.
//
// The in-memory store only deduplicates within one process. On restart, or
// across instances without a shared store, the on-chain nonce check remains the
// final guard.
package idempotency
