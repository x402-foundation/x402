package facilitator

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	solana "github.com/gagliardetto/solana-go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels"
)

// Exercises the PendingSettlementStore fast path wired into UptoSvmScheme's
// settleDeposit and settleClaim (see scheme.go): a settle attempt whose
// ConfirmTransaction wait fails must populate the store keyed by the
// deposit/settlement cache key; a subsequent settle for the identical
// channel must hit that entry, skip verify/broadcast entirely (via
// awaitPendingUptoSignature), and reconcile against the already-broadcast
// signature. Mirrors the TS/Python SVM upto pending-settlement test suites.
//
// depositCacheKey/settlementCacheKey mirror the key formats inlined in
// settleDeposit/settleClaim (scheme.go); duplicated here (rather than
// exported from production code purely for tests) since the format is an
// internal implementation detail, not part of the store's contract.

func depositCacheKey(network, channelID string) string {
	return fmt.Sprintf("upto:deposit:%s:%s", network, channelID)
}

func settlementCacheKey(network, channelID string) string {
	return fmt.Sprintf("upto:%s:%s", network, channelID)
}

func TestDepositSettle_PendingSettlementStore_CacheMissSuccessLeavesNoEntry(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	signer.onSend = func(*solana.Transaction) {
		stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
	}

	response, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	require.NoError(t, err)
	assert.True(t, response.Success)

	key := depositCacheKey(fixture.requirements.Network, fixture.channelID.String())
	_, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	assert.False(t, ok, "a successful broadcast+confirm must never leave a pending entry")
}

func TestDepositSettle_PendingSettlementStore_TerminalFailureNeverTouchesStore(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	// An existing channel account makes the deposit a terminal
	// ErrChannelAlreadyOpen failure, never reaching broadcast.
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	assert.Equal(t, ErrChannelAlreadyOpen, settleErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions())

	key := depositCacheKey(fixture.requirements.Network, fixture.channelID.String())
	_, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	assert.False(t, ok, "a terminal failure must never populate the pending-settlement store")
}

func TestDepositSettle_PendingSettlementStore_CacheMissConfirmFailurePopulatesStore(t *testing.T) {
	signer := newMockSigner(t, 1)
	signer.confirmErr = errors.New("rpc: confirmation timeout")
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	var se *x402.SettleError
	require.True(t, errors.As(err, &se))
	assert.Equal(t, ErrSettlementPending, se.ErrorReason)
	require.NotEmpty(t, se.Transaction, "the broadcast signature must be preserved on settlement_pending")

	key := depositCacheKey(fixture.requirements.Network, fixture.channelID.String())
	stored, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	require.True(t, ok, "confirm-wait failure must populate the pending-settlement store")
	assert.Equal(t, se.Transaction, stored)
}

func TestDepositSettle_PendingSettlementStore_CacheHitReconcilesWithoutRebroadcast(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	key := depositCacheKey(fixture.requirements.Network, fixture.channelID.String())
	priorSig := "3vZ9Q4mF1x1sVEnTkGqwKN1JcgmXCzXfDMz6WrPPBhKtNBbNaRiJ8CT9jkuoAJyGVUvHNNbCTUmzL6yEsSm4x9wp"
	require.NoError(t, scheme.pendingStore.Set(context.Background(), key, priorSig))

	response, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	require.NoError(t, err)
	assert.True(t, response.Success)
	assert.Equal(t, priorSig, response.Transaction)
	assert.Equal(t, "10000", response.Amount)
	assert.Empty(t, signer.sentTransactions(), "reconciliation must never re-broadcast the open")
	assert.Zero(t, stub.simulations(), "reconciliation skips re-simulation entirely")

	_, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	assert.False(t, ok, "successful reconciliation must clear the pending entry")
}

func TestDepositSettle_PendingSettlementStore_CacheHitStillPendingReturnsAgainWithoutRebroadcast(t *testing.T) {
	signer := newMockSigner(t, 1)
	signer.confirmErr = errors.New("still pending")
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	key := depositCacheKey(fixture.requirements.Network, fixture.channelID.String())
	priorSig := "3vZ9Q4mF1x1sVEnTkGqwKN1JcgmXCzXfDMz6WrPPBhKtNBbNaRiJ8CT9jkuoAJyGVUvHNNbCTUmzL6yEsSm4x9wp"
	require.NoError(t, scheme.pendingStore.Set(context.Background(), key, priorSig))

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	var se *x402.SettleError
	require.True(t, errors.As(err, &se))
	assert.Equal(t, ErrSettlementPending, se.ErrorReason)
	assert.Equal(t, priorSig, se.Transaction)
	assert.Empty(t, signer.sentTransactions(), "reconciliation must never re-broadcast the open")

	stored, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	require.True(t, ok)
	assert.Equal(t, priorSig, stored)
}

func TestClaimSettle_PendingSettlementStore_CacheMissSuccessLeavesNoEntry(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	response, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	require.NoError(t, err)
	assert.True(t, response.Success)

	key := settlementCacheKey(fixture.requirements.Network, fixture.channelID.String())
	_, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	assert.False(t, ok, "a successful broadcast+confirm must never leave a pending entry")
}

func TestClaimSettle_PendingSettlementStore_TerminalFailureNeverTouchesStore(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	// 10001 exceeds the fixture's signed ceiling (deposit of 10000), so this
	// fails ErrSettlementExceedsAmount before ever dispatching to settleClaim.
	_, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 10001), fixture.claimRequirements(10001), nil,
	)
	assert.Equal(t, ErrSettlementExceedsAmount, settleErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions())

	key := settlementCacheKey(fixture.requirements.Network, fixture.channelID.String())
	_, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	assert.False(t, ok, "a terminal failure must never populate the pending-settlement store")
}

func TestClaimSettle_PendingSettlementStore_CacheMissConfirmFailurePopulatesStore(t *testing.T) {
	signer := newMockSigner(t, 1)
	signer.confirmErr = errors.New("rpc: confirmation timeout")
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	_, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	var se *x402.SettleError
	require.True(t, errors.As(err, &se))
	assert.Equal(t, ErrSettlementPending, se.ErrorReason)
	require.NotEmpty(t, se.Transaction)

	key := settlementCacheKey(fixture.requirements.Network, fixture.channelID.String())
	stored, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	require.True(t, ok, "confirm-wait failure must populate the pending-settlement store")
	assert.Equal(t, se.Transaction, stored)
}

func TestClaimSettle_PendingSettlementStore_CacheHitReconcilesWithoutRebroadcast(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
	key := settlementCacheKey(fixture.requirements.Network, fixture.channelID.String())
	priorSig := "3vZ9Q4mF1x1sVEnTkGqwKN1JcgmXCzXfDMz6WrPPBhKtNBbNaRiJ8CT9jkuoAJyGVUvHNNbCTUmzL6yEsSm4x9wp"
	require.NoError(t, scheme.pendingStore.Set(context.Background(), key, priorSig))

	response, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	require.NoError(t, err)
	assert.True(t, response.Success)
	assert.Equal(t, priorSig, response.Transaction)
	assert.Equal(t, "1858", response.Amount)
	assert.Empty(t, signer.sentTransactions(), "reconciliation must never re-submit settle_and_seal + distribute")

	_, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	assert.False(t, ok, "successful reconciliation must clear the pending entry")
}

func TestClaimSettle_PendingSettlementStore_CacheHitStillPendingReturnsAgainWithoutRebroadcast(t *testing.T) {
	signer := newMockSigner(t, 1)
	signer.confirmErr = errors.New("still pending")
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
	key := settlementCacheKey(fixture.requirements.Network, fixture.channelID.String())
	priorSig := "3vZ9Q4mF1x1sVEnTkGqwKN1JcgmXCzXfDMz6WrPPBhKtNBbNaRiJ8CT9jkuoAJyGVUvHNNbCTUmzL6yEsSm4x9wp"
	require.NoError(t, scheme.pendingStore.Set(context.Background(), key, priorSig))

	_, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	var se *x402.SettleError
	require.True(t, errors.As(err, &se))
	assert.Equal(t, ErrSettlementPending, se.ErrorReason)
	assert.Equal(t, priorSig, se.Transaction)
	assert.Empty(t, signer.sentTransactions())

	stored, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	require.True(t, ok)
	assert.Equal(t, priorSig, stored)
}

// A malformed pending-store entry (e.g. corrupted by a non-conforming custom
// PendingSettlementStore implementation) must not permanently wedge the
// channel: awaitPendingUptoSignature drops it and surfaces a terminal error
// so a fresh settle attempt can proceed instead of retrying forever.
func TestClaimSettle_PendingSettlementStore_MalformedSignatureDropsEntry(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
	key := settlementCacheKey(fixture.requirements.Network, fixture.channelID.String())
	require.NoError(t, scheme.pendingStore.Set(context.Background(), key, "not-valid-base58-!!!"))

	_, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	var se *x402.SettleError
	require.True(t, errors.As(err, &se))
	assert.Equal(t, ErrChannelBroadcast, se.ErrorReason)

	_, ok, getErr := scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	assert.False(t, ok, "a malformed entry must be dropped, not retried forever")
}

func TestDepositSettle_PendingSettlementStore_DelegatedRejectsDifferentCallerAndPreservesPending(t *testing.T) {
	caller := "project-a"
	d := newDelegatedFixture(t, func(DelegatedSettleContext) (string, error) {
		return caller, nil
	})
	d.signer.confirmErr = errors.New("rpc: confirmation timeout")

	// Project A's delegated deposit times out into pendingStore, leaving
	// channelStorage bound to project-a.
	_, err := d.scheme.Settle(context.Background(), d.depositPayload(), d.fixture.requirements, nil)
	var se *x402.SettleError
	require.True(t, errors.As(err, &se))
	require.Equal(t, ErrSettlementPending, se.ErrorReason)
	pendingSig := se.Transaction
	require.NotEmpty(t, pendingSig)

	// Confirmation now succeeds onchain.
	d.signer.confirmErr = nil

	// Project B tries to reconcile Project A's pending deposit.
	caller = "project-b"
	_, err = d.scheme.Settle(context.Background(), d.depositPayload(), d.fixture.requirements, nil)
	assert.Equal(t, ErrDelegatedSettleUnauthenticated, settleErrorReason(t, err))

	// Pending entry must remain intact for Project A.
	key := depositCacheKey(d.fixture.requirements.Network, d.fixture.channelID.String())
	stored, ok, getErr := d.scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	require.True(t, ok)
	assert.Equal(t, pendingSig, stored)

	// A non-delegated downgrade attempt (dropping extra.receiverAuthorizer)
	// must also be rejected without evicting Project A's pending entry.
	downgradedReqs := d.fixture.requirements
	downgradedReqs.Extra = map[string]interface{}{
		"feePayer":   d.fixture.requirements.Extra["feePayer"],
		"recentSlot": d.fixture.requirements.Extra["recentSlot"],
	}
	_, err = d.scheme.Settle(context.Background(), d.depositPayload(), downgradedReqs, nil)
	assert.Equal(t, ErrDelegatedSettleUnauthenticated, settleErrorReason(t, err))
	stored, ok, getErr = d.scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	require.True(t, ok)
	assert.Equal(t, pendingSig, stored)

	// Project A retries and reconciles cleanly.
	caller = "project-a"
	resp, err := d.scheme.Settle(context.Background(), d.depositPayload(), d.fixture.requirements, nil)
	require.NoError(t, err)
	assert.True(t, resp.Success)
	assert.Equal(t, pendingSig, resp.Transaction)
	_, ok, getErr = d.scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	assert.False(t, ok)
}

func TestClaimSettle_PendingSettlementStore_DelegatedRejectsForgedVoucherBypass(t *testing.T) {
	caller := "project-a"
	d := newDelegatedFixture(t, func(DelegatedSettleContext) (string, error) {
		return caller, nil
	})
	d.openOnSend(t)

	// Project A opens the delegated channel.
	resp, err := d.scheme.Settle(context.Background(), d.depositPayload(), d.fixture.requirements, nil)
	require.NoError(t, err)
	require.True(t, resp.Success)

	// Seed a pending claim for Project A's channel.
	key := settlementCacheKey(d.fixture.requirements.Network, d.fixture.channelID.String())
	priorSig := "3vZ9Q4mF1x1sVEnTkGqwKN1JcgmXCzXfDMz6WrPPBhKtNBbNaRiJ8CT9jkuoAJyGVUvHNNbCTUmzL6yEsSm4x9wp"
	require.NoError(t, d.scheme.pendingStore.Set(context.Background(), key, priorSig))

	// Another caller supplies a dummy voucherSignature to skip
	// authenticateDelegatedClaim and attempt to reconcile Project A's claim.
	caller = "project-b"
	forgedClaim := d.fixture.withPayload(map[string]interface{}{
		"type":             "claim",
		"voucherSignature": "forged-voucher-sig",
	})
	_, err = d.scheme.Settle(context.Background(), forgedClaim, d.fixture.claimRequirements(1858), nil)
	assert.Equal(t, ErrDelegatedSettleUnauthenticated, settleErrorReason(t, err))

	// Pending entry must remain intact for Project A.
	stored, ok, getErr := d.scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	require.True(t, ok)
	assert.Equal(t, priorSig, stored)

	// Project A retries without voucherSignature and reconciles cleanly.
	caller = "project-a"
	resp, err = d.scheme.Settle(context.Background(), d.claimPayload(), d.fixture.claimRequirements(1858), nil)
	require.NoError(t, err)
	assert.True(t, resp.Success)
	assert.Equal(t, priorSig, resp.Transaction)
	_, ok, getErr = d.scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	assert.False(t, ok)
}

func TestClaimSettle_PendingSettlementStore_DelegatedWithVoucherRejectsMissingBinding(t *testing.T) {
	caller := "project-a"
	d := newDelegatedFixture(t, func(DelegatedSettleContext) (string, error) {
		return caller, nil
	})

	// Seed a pending claim without any stored channel binding.
	key := settlementCacheKey(d.fixture.requirements.Network, d.fixture.channelID.String())
	priorSig := "3vZ9Q4mF1x1sVEnTkGqwKN1JcgmXCzXfDMz6WrPPBhKtNBbNaRiJ8CT9jkuoAJyGVUvHNNbCTUmzL6yEsSm4x9wp"
	require.NoError(t, d.scheme.pendingStore.Set(context.Background(), key, priorSig))

	claimWithVoucher := d.fixture.withPayload(map[string]interface{}{
		"type":             "claim",
		"voucherSignature": "dummy-voucher-sig",
	})
	_, err := d.scheme.Settle(context.Background(), claimWithVoucher, d.fixture.claimRequirements(1858), nil)
	assert.Equal(t, ErrDelegatedSettleUnauthenticated, settleErrorReason(t, err))

	// Pending entry must remain untouched when binding is missing.
	stored, ok, getErr := d.scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	require.True(t, ok)
	assert.Equal(t, priorSig, stored)
}

func TestClaimSettle_PendingSettlementStore_DelegatedReconcilesAfterExpiry(t *testing.T) {
	caller := "project-a"
	d := newDelegatedFixture(t, func(DelegatedSettleContext) (string, error) {
		return caller, nil
	})

	// Store an already-expired delegated channel binding owned by project-a.
	_, err := d.scheme.channelStorage.RecordOpen(context.Background(), paymentchannels.PaymentChannelRecord{
		Network:        d.fixture.requirements.Network,
		ChannelID:      d.fixture.channelID.String(),
		PayTo:          d.fixture.requirements.PayTo,
		TokenProgram:   solana.TokenProgramID.String(),
		ExpiresAt:      time.Now().Unix() - 60,
		CallerIdentity: "project-a",
	})
	require.NoError(t, err)

	key := settlementCacheKey(d.fixture.requirements.Network, d.fixture.channelID.String())
	priorSig := "3vZ9Q4mF1x1sVEnTkGqwKN1JcgmXCzXfDMz6WrPPBhKtNBbNaRiJ8CT9jkuoAJyGVUvHNNbCTUmzL6yEsSm4x9wp"
	require.NoError(t, d.scheme.pendingStore.Set(context.Background(), key, priorSig))

	// Wrong caller is rejected without touching the pending entry.
	caller = "project-b"
	_, err = d.scheme.Settle(context.Background(), d.claimPayload(), d.fixture.claimRequirements(1858), nil)
	assert.Equal(t, ErrDelegatedSettleUnauthenticated, settleErrorReason(t, err))
	stored, ok, getErr := d.scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	require.True(t, ok)
	assert.Equal(t, priorSig, stored)

	// Owner can still reconcile the in-flight pending claim after expiry.
	caller = "project-a"
	resp, err := d.scheme.Settle(context.Background(), d.claimPayload(), d.fixture.claimRequirements(1858), nil)
	require.NoError(t, err)
	assert.True(t, resp.Success)
	assert.Equal(t, priorSig, resp.Transaction)
	_, ok, getErr = d.scheme.pendingStore.Get(context.Background(), key)
	require.NoError(t, getErr)
	assert.False(t, ok)

	// Without a pending entry, the expired record is rejected before any RPC.
	_, err = d.scheme.Settle(context.Background(), d.claimPayload(), d.fixture.claimRequirements(1858), nil)
	assert.Equal(t, ErrDelegatedSettleUnauthenticated, settleErrorReason(t, err))
}

// readErrorPendingStore models a transient read failure independently of writes.
type readErrorPendingStore struct {
	x402.PendingSettlementStore
	readErr    error
	partialHit bool
	deletes    int
	writes     int
}

func (s *readErrorPendingStore) Get(ctx context.Context, key string) (string, bool, error) {
	if s.readErr != nil {
		if s.partialHit {
			signature, hit, _ := s.PendingSettlementStore.Get(ctx, key)
			return signature, hit, s.readErr
		}
		return "", false, s.readErr
	}
	return s.PendingSettlementStore.Get(ctx, key)
}

func (s *readErrorPendingStore) Set(ctx context.Context, key, signature string) error {
	s.writes++
	return s.PendingSettlementStore.Set(ctx, key, signature)
}

func (s *readErrorPendingStore) Delete(ctx context.Context, key string) error {
	s.deletes++
	return s.PendingSettlementStore.Delete(ctx, key)
}

func TestUptoSettle_PendingStoreReadError(t *testing.T) {
	for _, claim := range []bool{false, true} {
		name := "deposit"
		if claim {
			name = "claim"
		}
		t.Run(name, func(t *testing.T) {
			for _, partialHit := range []bool{false, true} {
				name := "no result"
				if partialHit {
					name = "partial result with error"
				}
				t.Run(name, func(t *testing.T) {
					ctx := context.Background()
					signer := newMockSigner(t, 1)
					stub := newStubRPC(t)
					fixture := newPaymentFixture(t, signer)
					scheme := newScheme(signer, stub, nil)
					payload, requirements := fixture.payload, fixture.requirements
					key := depositCacheKey(requirements.Network, fixture.channelID.String())
					if claim {
						payload, requirements = fixture.claimPayload(t, 1858), fixture.claimRequirements(1858)
						key = settlementCacheKey(requirements.Network, fixture.channelID.String())
					}
					readErr := errors.New("pending store unavailable")
					backing := x402.NewInMemoryPendingSettlementStore()
					store := &readErrorPendingStore{PendingSettlementStore: backing, readErr: readErr, partialHit: partialHit}
					scheme.pendingStore = store
					prior := "3vZ9Q4mF1x1sVEnTkGqwKN1JcgmXCzXfDMz6WrPPBhKtNBbNaRiJ8CT9jkuoAJyGVUvHNNbCTUmzL6yEsSm4x9wp"
					require.NoError(t, backing.Set(ctx, key, prior))

					response, err := scheme.Settle(ctx, payload, requirements, nil)
					assert.ErrorIs(t, err, readErr)
					assert.Nil(t, response)
					assert.Empty(t, signer.sentTransactions())
					assert.Zero(t, stub.simulations())
					assert.Zero(t, store.deletes)
					assert.Zero(t, store.writes)
					signature, hit, err := backing.Get(ctx, key)
					require.NoError(t, err)
					assert.True(t, hit)
					assert.Equal(t, prior, signature)

					store.readErr = nil
					response, err = scheme.Settle(ctx, payload, requirements, nil)
					require.NoError(t, err)
					require.NotNil(t, response)
					assert.True(t, response.Success)
					assert.Equal(t, prior, response.Transaction)
					assert.Empty(t, signer.sentTransactions())
					assert.Zero(t, stub.simulations())
				})
			}
		})
	}
}
