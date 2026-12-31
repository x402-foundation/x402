package idempotency

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/extensions/paymentidentifier"
)

// SettlementStatus represents the result of checking the store.
type SettlementStatus int

const (
	// StatusNotFound means no cached result and no in-flight request.
	// The caller now owns the in-flight slot for the key.
	StatusNotFound SettlementStatus = iota
	// StatusCached means a cached result was found for the same request.
	StatusCached
	// StatusInFlight means another request is currently settling the same request.
	StatusInFlight
	// StatusConflict means the key is already in use (cached or in flight)
	// by a request with a different fingerprint, e.g. a payment identifier
	// reused with a different payload.
	StatusConflict
)

// SettlementStore defines the interface for settlement idempotency storage.
// Implementations must be safe for concurrent use.
//
// The interface is designed to support both in-memory and distributed backends
// (Redis, database, etc.) for different deployment scenarios.
type SettlementStore interface {
	// CheckAndMark atomically checks the store and marks the key as in-flight if needed.
	//
	// The fingerprint identifies the exact request (payload + requirements). An entry
	// whose fingerprint differs from the given one must yield StatusConflict, so a
	// reused key can never return another request's result.
	//
	// Returns:
	//   - StatusCached + result + nil: A cached result exists, return it immediately
	//   - StatusInFlight + nil + done: Another request is processing, wait on done channel
	//   - StatusNotFound + nil + done: This request should proceed (now marked in-flight)
	//   - StatusConflict + nil + nil: The key belongs to a different request
	//
	// The done channel must be passed to Complete() or Fail() when the operation finishes.
	CheckAndMark(key string, fingerprint string) (SettlementStatus, *x402.SettleResponse, chan struct{})

	// WaitForResult waits for an in-flight request to complete, respecting context cancellation.
	//
	// Returns:
	//   - The cached result if the in-flight request succeeded
	//   - nil if the in-flight request failed (caller may retry)
	//   - Error if context was cancelled
	WaitForResult(ctx context.Context, key string, done chan struct{}) (*x402.SettleResponse, error)

	// Complete caches the response and signals any waiting goroutines via the done channel.
	Complete(key string, response *x402.SettleResponse, done chan struct{})

	// Fail removes the in-flight marker without caching a result,
	// signaling waiters that they may retry.
	Fail(key string, done chan struct{})
}

// KeyGenerator generates the deduplication key for a settlement.
type KeyGenerator func(payloadBytes []byte) string

// DefaultKeyGenerator returns the key used to deduplicate a settlement.
//
// If the payload carries a valid payment-identifier extension, the client's
// payment ID is used ("pid:<id>"). Otherwise the key is the SHA256 hash of the
// payload bytes ("sha256:<hex>"); the payload contains the signed authorization
// and nonce, so it is unique per payment attempt.
func DefaultKeyGenerator(payloadBytes []byte) string {
	if id, err := paymentidentifier.ExtractPaymentIdentifierFromBytes(payloadBytes, true); err == nil && id != "" {
		return "pid:" + id
	}
	hash := sha256.Sum256(payloadBytes)
	return "sha256:" + hex.EncodeToString(hash[:])
}

// Fingerprint identifies an exact settle request (payload and requirements).
// It is stored alongside each key so a key reused for a different request is
// detected as a conflict rather than served a cached result.
func Fingerprint(payloadBytes []byte, requirementsBytes []byte) string {
	h := sha256.New()
	var n [8]byte
	binary.BigEndian.PutUint64(n[:], uint64(len(payloadBytes)))
	h.Write(n[:])
	h.Write(payloadBytes)
	h.Write(requirementsBytes)
	return hex.EncodeToString(h.Sum(nil))
}
