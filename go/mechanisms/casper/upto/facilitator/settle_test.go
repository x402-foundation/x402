package facilitator

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	casperrpc "github.com/make-software/casper-go-sdk/v2/rpc"
	caspertypes "github.com/make-software/casper-go-sdk/v2/types"
	"github.com/make-software/casper-go-sdk/v2/types/clvalue"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	casperSigners "github.com/x402-foundation/x402/go/v2/signers/casper"
)

var _ x402.SchemeNetworkFacilitator = (*UptoCasperScheme)(nil)

func requireSettleReason(t *testing.T, err error, reason string) *x402.SettleError {
	t.Helper()
	var settleErr *x402.SettleError
	require.ErrorAs(t, err, &settleErr)
	assert.Equal(t, reason, settleErr.ErrorReason, settleErr.ErrorMessage)
	return settleErr
}

func txArg(t *testing.T, tx *caspertypes.TransactionV1, name string) clvalue.CLValue {
	t.Helper()
	arg, err := tx.Payload.Fields.NamedArgs.Args.Find(name)
	require.NoError(t, err)
	value, err := arg.Value()
	require.NoError(t, err)
	return value
}

// dedupeKey is the duplicate-settlement key the fixture's payload settles under.
func (f *fixture) dedupeKey() string {
	return strings.ToLower(testNetwork + ":" + f.auth()["from"].(string) + ":" + f.auth()["nonce"].(string))
}

func TestSettle_Success(t *testing.T) {
	f := newEd25519Fixture(t)
	resp, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)

	tx := f.signer.signedTx
	require.NotNil(t, tx)
	assert.Equal(t, &x402.SettleResponse{
		Success:     true,
		Transaction: tx.Hash.String(),
		Network:     testNetwork,
		Payer:       f.payerAddress,
		Amount:      testAmount,
	}, resp)
	assert.Equal(t, 1, f.signer.putCalls)
	assert.Equal(t, 1, f.signer.waitCalls)

	assert.Equal(t, f.signer.publicKeyHex, tx.Payload.InitiatorAddr.PublicKey.ToHex())
	assert.Equal(t, "casper-test", tx.Payload.ChainName)
	limited := tx.Payload.PricingMode.Limited
	require.NotNil(t, limited)
	assert.Equal(t, defaultUptoPaymentMotes, limited.PaymentAmount)
	assert.True(t, limited.StandardPayment)
	contracts, err := casper.GetUptoContracts(testNetwork)
	require.NoError(t, err)
	stored := tx.Payload.Fields.Target.Stored
	require.NotNil(t, stored)
	require.NotNil(t, stored.ID.ByPackageHash)
	assert.Equal(t, contracts.ProxyPackage, stored.ID.ByPackageHash.Addr.ToHex())
	require.NotNil(t, tx.Payload.Fields.TransactionEntryPoint.Custom)
	assert.Equal(t, "settle", *tx.Payload.Fields.TransactionEntryPoint.Custom)

	// The nonce is consumed on chain; the authorization stays tracked.
	assert.True(t, f.scheme.settlementCache.IsDuplicateUntil(f.dedupeKey(), time.Now().Add(time.Hour)))
}

func TestSettle_LimitedPaymentMotes(t *testing.T) {
	f := newEd25519Fixture(t)
	motes := uint64(7_000_000_000)
	f.scheme.config.LimitedPaymentMotes = &motes
	_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.Equal(t, motes, f.signer.signedTx.Payload.PricingMode.Limited.PaymentAmount)
}

// Review Focus 1: the transaction carries the signed maximum as amount and the
// metered charge as settlement_amount.
func TestSettle_PartialAmount(t *testing.T) {
	f := newEd25519Fixture(t)
	f.permitted()["amount"] = "100000"
	resign(t, f)
	f.requirements.Amount = "1858"

	resp, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.Equal(t, "1858", resp.Amount)
	tx := f.signer.signedTx
	require.NotNil(t, tx)
	assert.Equal(t, "1858", txArg(t, tx, "settlement_amount").UI256.Value().String())
	assert.Equal(t, "100000", txArg(t, tx, "amount").UI256.Value().String())
}

// Review Focus 2: a zero settlement broadcasts nothing and stays tracked until
// deadline, past SettlementTTL.
func TestSettle_ZeroThenReplay(t *testing.T) {
	f := newEd25519Fixture(t)
	clock := time.Now()
	f.scheme.settlementCache = casper.NewSettlementCacheWithClock(func() time.Time { return clock })
	f.requirements.Amount = "0"

	resp, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.Equal(t, &x402.SettleResponse{
		Success:     true,
		Transaction: "",
		Network:     testNetwork,
		Payer:       f.payerAddress,
		Amount:      "0",
	}, resp)
	assert.Equal(t, 0, f.signer.putCalls)

	clock = clock.Add(casper.SettlementTTL + time.Second)
	require.Less(t, clock.Unix(), int64(f.u64(t, f.auth()["deadline"].(string))))
	_, err = f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	requireSettleReason(t, err, ErrDuplicateSettlement)
	assert.Equal(t, 0, f.signer.putCalls)

	// A zero settlement checks no time window, so the entry alone blocks the
	// authorization: it is kept until deadline + SettlementTTL, which also
	// covers chain time lagging the wall clock for a nonzero retry.
	deadline := int64(f.u64(t, f.auth()["deadline"].(string)))
	clock = time.Unix(deadline+1, 0).Add(time.Second)
	_, err = f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	requireSettleReason(t, err, ErrDuplicateSettlement)
	assert.Equal(t, 0, f.signer.putCalls)
	assert.Empty(t, f.readerCalls)
}

// A zero settlement checks no time window, so an expired authorization still
// settles for zero on a cache that has never seen it.
func TestSettle_ZeroExpiredOnFreshCache(t *testing.T) {
	f := newEd25519Fixture(t)
	deadline := int64(f.u64(t, f.auth()["deadline"].(string)))
	clock := time.Unix(deadline, 0).Add(casper.SettlementTTL + time.Second)
	f.scheme.settlementCache = casper.NewSettlementCacheWithClock(func() time.Time { return clock })
	f.requirements.Amount = "0"
	f.view.ChainTime = uint64(clock.Unix())

	resp, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.Equal(t, &x402.SettleResponse{
		Success:     true,
		Transaction: "",
		Network:     testNetwork,
		Payer:       f.payerAddress,
		Amount:      "0",
	}, resp)
	assert.Empty(t, f.readerCalls)
	assert.Equal(t, 0, f.signer.putCalls)
}

// Review Focus 3: an executed revert maps through spec §On-Chain Reverts and
// frees the authorization.
func TestSettle_RevertMapsReason(t *testing.T) {
	f := newEd25519Fixture(t)
	f.signer.waitErr = &casper.TransactionExecutionError{Message: "User error: 40503"}

	_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	settleErr := requireSettleReason(t, err, ErrPermit2InvalidNonce)
	require.NotNil(t, f.signer.signedTx)
	assert.Equal(t, f.signer.signedTx.Hash.String(), settleErr.Transaction)
	assert.Equal(t, f.payerAddress, settleErr.Payer)
	assert.False(t, f.scheme.settlementCache.IsDuplicateUntil(f.dedupeKey(), time.Now().Add(time.Hour)), "dedupe key must be released")
}

// A paused Permit2 reverts before using the nonce, so the authorization is
// released and settles once Permit2 is unpaused.
func TestSettle_Permit2PausedReleasesForRetry(t *testing.T) {
	f := newEd25519Fixture(t)
	f.signer.waitErr = &casper.TransactionExecutionError{Message: "User error: 21001"}

	_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	requireSettleReason(t, err, ErrPermit2Paused)

	// Released: once unpaused, the same authorization broadcasts again instead
	// of being a duplicate. (IsDuplicateUntil would mark the key, so it is not
	// used to check the release here.)
	f.signer.waitErr = nil
	_, err = f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.Equal(t, 2, f.signer.putCalls)
}

// A pause seen at settle-time verification broadcasts nothing and releases
// the authorization, so it settles once Permit2 is unpaused.
func TestSettle_Permit2PausedPreflightReleasesForRetry(t *testing.T) {
	f := newEd25519Fixture(t)
	f.view.Paused = true

	_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	requireSettleReason(t, err, ErrPermit2Paused)
	assert.Equal(t, 0, f.signer.putCalls)

	f.view.Paused = false
	_, err = f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.Equal(t, 1, f.signer.putCalls)
}

func TestSettle_UnlistedRevert(t *testing.T) {
	f := newEd25519Fixture(t)
	f.signer.waitErr = &casper.TransactionExecutionError{Message: "Out of gas error"}
	_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	requireSettleReason(t, err, ErrInvalidTransactionState)
}

func TestSettle_ExceedsPermitted(t *testing.T) {
	f := newEd25519Fixture(t)
	f.requirements.Amount = "1000001"
	_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	requireSettleReason(t, err, ErrSettlementExceedsAmount)
	assert.Equal(t, 0, f.signer.putCalls)
	assert.False(t, f.scheme.settlementCache.IsDuplicateUntil(f.dedupeKey(), time.Now().Add(time.Hour)), "dedupe key must be released")
}

func TestSettle_PendingReconcile(t *testing.T) {
	f := newEd25519Fixture(t)
	f.signer.waitErr = errors.New("timed out waiting for transaction")

	_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	settleErr := requireSettleReason(t, err, x402.ErrSettlementPending)
	txHash := f.signer.signedTx.Hash.String()
	assert.Equal(t, txHash, settleErr.Transaction)
	assert.Equal(t, 1, f.signer.putCalls)

	f.signer.waitErr = nil
	resp, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.True(t, resp.Success)
	assert.Equal(t, txHash, resp.Transaction)
	assert.Equal(t, testAmount, resp.Amount)
	assert.Equal(t, f.payerAddress, resp.Payer)
	assert.Equal(t, 1, f.signer.putCalls, "reconcile must not broadcast again")
	assert.Equal(t, 2, f.signer.waitCalls)

	// Reconciled; a third settle is a duplicate, not another reconcile.
	_, err = f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	requireSettleReason(t, err, ErrDuplicateSettlement)
	assert.Equal(t, 1, f.signer.putCalls)
}

// A transport failure on PutTransaction is ambiguous: the node may have
// accepted the transaction, so it is reconciled rather than rebroadcast.
func TestSettle_PutTransportErrorIsPending(t *testing.T) {
	f := newEd25519Fixture(t)
	f.signer.putErr = fmt.Errorf("PutTransaction RPC failed: %w", context.DeadlineExceeded)

	_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	settleErr := requireSettleReason(t, err, x402.ErrSettlementPending)
	require.NotNil(t, f.signer.signedTx)
	txHash := f.signer.signedTx.Hash.String()
	assert.Equal(t, txHash, settleErr.Transaction)
	assert.Equal(t, 0, f.signer.waitCalls)
	pending, ok, err := f.scheme.pendingStore.Get(context.Background(), strings.ToLower(f.payload.Payload["signature"].(string)))
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, txHash, pending)

	f.signer.putErr = nil
	resp, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.Equal(t, txHash, resp.Transaction)
	assert.Equal(t, 1, f.signer.putCalls, "reconcile must not broadcast again")
	assert.Equal(t, 1, f.signer.waitCalls)
}

func TestSettle_PendingReconcileRevert(t *testing.T) {
	f := newEd25519Fixture(t)
	f.signer.waitErr = errors.New("timed out waiting for transaction")
	_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	requireSettleReason(t, err, x402.ErrSettlementPending)

	f.signer.waitErr = &casper.TransactionExecutionError{Message: "User error: 60001"}
	_, err = f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	requireSettleReason(t, err, ErrInsufficientFunds)
	assert.Equal(t, 1, f.signer.putCalls)
	assert.False(t, f.scheme.settlementCache.IsDuplicateUntil(f.dedupeKey(), time.Now().Add(time.Hour)), "dedupe key must be released")
}

func TestSettle_ConcurrentDuplicate(t *testing.T) {
	f := newEd25519Fixture(t)
	require.False(t, f.scheme.settlementCache.IsDuplicateUntil(f.dedupeKey(), time.Now().Add(time.Hour)))
	_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
	requireSettleReason(t, err, ErrDuplicateSettlement)
	assert.Empty(t, f.readerCalls, "a duplicate must not re-verify")
	assert.Equal(t, 0, f.signer.putCalls)
	assert.True(t, f.scheme.settlementCache.IsDuplicateUntil(f.dedupeKey(), time.Now().Add(time.Hour)), "a duplicate must not release the in-flight entry")
}

func TestSettle_PreBroadcastFailuresReleaseDedupe(t *testing.T) {
	t.Run("node rejects transaction", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.putErr = fmt.Errorf("PutTransaction RPC failed: %w",
			fmt.Errorf("rpc call error ( method: account_put_transaction), details: %w", &casperrpc.RpcError{Code: -32008, Message: "invalid transaction"}))
		_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
		settleErr := requireSettleReason(t, err, ErrInvalidTransactionState)
		require.NotNil(t, f.signer.signedTx)
		assert.Equal(t, f.signer.signedTx.Hash.String(), settleErr.Transaction)
		assert.Equal(t, 0, f.signer.waitCalls)

		// Released: a second settle broadcasts again instead of being a duplicate.
		f.signer.putErr = nil
		_, err = f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
		require.NoError(t, err)
		assert.Equal(t, 2, f.signer.putCalls)
	})
	t.Run("verify fails", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.view.NonceUsed = true
		_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
		settleErr := requireSettleReason(t, err, ErrPermit2InvalidNonce)
		assert.Equal(t, f.payerAddress, settleErr.Payer)
		assert.Empty(t, settleErr.Transaction)
		assert.False(t, f.scheme.settlementCache.IsDuplicateUntil(f.dedupeKey(), time.Now().Add(time.Hour)))
	})
}

// Ruling 4: the settling key must be witness.facilitator; otherwise Permit2
// would reject the call after the facilitator paid for it.
func TestSettle_SettlingAccountMismatch(t *testing.T) {
	other, err := casperSigners.NewPrivateKeyFromSecret(testPayerSecret, "ed25519")
	require.NoError(t, err)

	t.Run("settle", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.publicKeyHex = other.PublicKey().ToHex()
		_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
		requireSettleReason(t, err, ErrFacilitatorMismatch)
		assert.Nil(t, f.signer.signedTx)
		assert.Equal(t, 0, f.signer.putCalls)
		assert.False(t, f.scheme.settlementCache.IsDuplicateUntil(f.dedupeKey(), time.Now().Add(time.Hour)))
	})
	t.Run("simulation", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.publicKeyHex = other.PublicKey().ToHex()
		f.signer.speculativeRpcURL = speculativeServer(t, "", someEffects).URL
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		requireReason(t, err, ErrFacilitatorMismatch)
		assert.Nil(t, f.signer.capturedDeploy)
	})
}

func TestSettle_InvalidPayload(t *testing.T) {
	t.Run("unparseable payload", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.payload.Payload = map[string]interface{}{"permit2Authorization": "nope"}
		_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
		requireSettleReason(t, err, ErrInvalidPayload)
		assert.Empty(t, f.readerCalls)
	})
	t.Run("deadline overflows u64", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.auth()["deadline"] = "18446744073709551616"
		_, err := f.scheme.Settle(context.Background(), f.payload, f.requirements, nil)
		settleErr := requireSettleReason(t, err, ErrInvalidPayload)
		assert.Equal(t, f.payerAddress, settleErr.Payer)
		assert.False(t, f.scheme.settlementCache.IsDuplicateUntil(f.dedupeKey(), time.Now().Add(time.Hour)))
	})
}
