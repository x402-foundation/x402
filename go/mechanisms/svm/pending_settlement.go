package svm

import (
	"context"
	"errors"
	"fmt"

	x402 "github.com/x402-foundation/x402/go/v2"
)

// RecordPendingOrTerminal stores sigStr and returns settlement_pending, unless waitErr is a confirmed onchain failure or the store write fails.
// Those cases return terminalReason; a confirmed onchain failure also deletes key, and a nil store skips persistence.
func RecordPendingOrTerminal(
	ctx context.Context,
	store x402.PendingSettlementStore,
	key string,
	sigStr string,
	payer string,
	network x402.Network,
	terminalReason string,
	waitErr error,
) error {
	var onchain *TransactionOnchainFailureError
	if errors.As(waitErr, &onchain) {
		if store != nil {
			_ = store.Delete(ctx, key)
		}
		return x402.NewSettleError(terminalReason, payer, network, sigStr, waitErr.Error())
	}
	if store != nil {
		if setErr := store.Set(ctx, key, sigStr); setErr != nil {
			return x402.NewSettleError(terminalReason, payer, network, sigStr,
				fmt.Sprintf("settlement_pending, but failed to persist for retry: %s", setErr.Error()))
		}
	}
	return x402.NewSettleError(x402.ErrSettlementPending, payer, network, sigStr, waitErr.Error())
}
