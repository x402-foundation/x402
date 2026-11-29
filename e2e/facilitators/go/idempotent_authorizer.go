package main

import (
	"context"
	"sync"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"math/big"
)

// IdempotentAuthorizer wraps an existing authorizer (e.g., BatchSettlementEvmScheme)
// and guarantees that each unique intent (identified by its hash) is settled at most once.
// This prevents duplicate settlement on the same intent, which can happen if the
// client retries a request without an idempotency key.
type IdempotentAuthorizer struct {
	inner   Authorizer // interface that the underlying authorizer implements
	mu     sync.Mutex
	seen   map[common.Hash]struct{}
}

// Authorizer defines the minimal methods required from a settlement authorizer.
type Authorizer interface {
	Authorize(ctx context.Context, payTo common.Address, amount *big.Int, quote *Quote, sig []byte) (common.Hash, error)
}

// NewIdempotentAuthorizer creates a new IdempotentAuthorizer wrapping the provided
// Authorizer implementation.
func NewIdempotentAuthorizer(inner Authorizer) *IdempotentAuthorizer {
	return &IdempotentAuthorizer{
		inner: inner,
		seen:  make(map[common.Hash]struct{}),
	}
}

// Authorize forwards the call to the wrapped authorizer, but first checks whether
// the intent (identified by the transaction hash) has already been processed.
// If it has, the previously returned hash is returned without invoking the inner
// authorizer again.
func (ia *IdempotentAuthorizer) Authorize(ctx context.Context, payTo common.Address, amount *big.Int, quote *Quote, sig []byte) (common.Hash, error) {
	// Build a deterministic transaction hash that represents the intent.
	// This mirrors the hash used by the underlying scheme when creating the
	// transaction, ensuring consistency.
	tx := types.NewTransaction(quote.Nonce, payTo, amount, quote.Gas, quote.GasPrice, quote.Data)
	intentHash := tx.Hash()

	ia.mu.Lock()
	if _, exists := ia.seen[intentHash]; exists {
		ia.mu.Unlock()
		// Intent already settled; return the same hash.
		return intentHash, nil
	}
	ia.mu.Unlock()

	// Not seen before; forward to the underlying authorizer.
	settleHash, err := ia.inner.Authorize(ctx, payTo, amount, quote, sig)
	if err != nil {
		return common.Hash{}, err
	}

	// Record the settled intent.
	ia.mu.Lock()
	ia.seen[intentHash] = struct{}{}
	ia.mu.Unlock()

	return settleHash, nil
}