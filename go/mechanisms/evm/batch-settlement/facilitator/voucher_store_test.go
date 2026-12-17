package facilitator

import (
	"context"
	"errors"
	"math"
	"math/big"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	goethtypes "github.com/ethereum/go-ethereum/core/types"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
	"github.com/x402-foundation/x402/go/v2/types"
)

func TestVerifyManaged_RejectsWhenAdmissionLockHeld(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	ok, err := store.Acquire(context.Background(), channelId, "0xother", 60_000)
	if err != nil || !ok {
		t.Fatalf("acquire: %v %v", ok, err)
	}

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""),
		managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrChannelBusy {
		t.Fatalf("got %+v", resp)
	}
}

func TestVerifyManaged_ConcurrentSameSignatureBusy(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))
	deps := boundManagedDeps(t, store, store, auth, nil, channelId)
	payload := voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), "")
	reqs := managedRequirements(auth.addr)

	var wg sync.WaitGroup
	results := make([]*struct {
		resp *x402.VerifyResponse
		err  error
	}, 2)
	wg.Add(2)
	for i := 0; i < 2; i++ {
		go func() {
			defer wg.Done()
			resp, err := VerifyManaged(context.Background(), deps, payload, reqs, nil)
			results[i] = &struct {
				resp *x402.VerifyResponse
				err  error
			}{resp, err}
		}()
	}
	wg.Wait()

	valid, busy := 0, 0
	for _, r := range results {
		if r.err != nil {
			t.Fatalf("err: %v", r.err)
		}
		if r.resp.IsValid {
			valid++
			if pendingIdFrom(r.resp) == "" {
				t.Fatal("missing pendingId")
			}
		}
		if r.resp.InvalidReason == ErrChannelBusy {
			busy++
		}
	}
	if valid != 1 || busy != 1 {
		t.Fatalf("valid=%d busy=%d", valid, busy)
	}
}

func TestSettleManaged_ReleasesLockWhenPendingIdEchoed(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "2000", dummySig)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))
	deps := boundManagedDeps(t, store, store, auth, nil, channelId)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	verified, err := VerifyManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, ""), reqs, nil)
	if err != nil || !verified.IsValid {
		t.Fatalf("verify: %+v %v", verified, err)
	}
	pendingId := pendingIdFrom(verified)
	held, _ := store.IsHeld(context.Background(), channelId, "")
	if !held {
		t.Fatal("expected held lock")
	}

	settled, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, pendingId), reqs, nil, nil)
	if err != nil || !settled.Success {
		t.Fatalf("settle: %+v %v", settled, err)
	}
	held, _ = store.IsHeld(context.Background(), channelId, "")
	if held {
		t.Fatal("expected lock released")
	}
}

func TestSettleManaged_ZeroActualChargeIncrementsChargeCount(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "2000", dummySig)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		SignedMaxClaimable: "2000",
		ChargeCount:        2,
	}))
	deps := boundManagedDeps(t, store, store, auth, nil, channelId)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	verified, err := VerifyManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, ""), reqs, nil)
	if err != nil || !verified.IsValid {
		t.Fatalf("verify: %+v %v", verified, err)
	}
	reqs.Amount = "0"
	settled, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, pendingIdFrom(verified)), reqs, nil, nil)
	if err != nil || !settled.Success {
		t.Fatalf("settle: %+v %v", settled, err)
	}
	if extraInt(settled, "chargeCount") != 3 {
		t.Fatalf("chargeCount extra = %d", extraInt(settled, "chargeCount"))
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "1000" || got.ChargeCount != 3 {
		t.Fatalf("stored %+v", got)
	}
}

func TestSettleManaged_ZeroPriceVoucherIncrementsChargeCount(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "1000", dummySig)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{ChargeCount: 2}))
	deps := boundManagedDeps(t, store, store, auth, nil, channelId)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "0"
	verifyPayload := voucherEnvelope(cfg, voucher, "")
	verifyPayload.Accepted.Amount = "0"

	verified, err := VerifyManaged(context.Background(), deps, verifyPayload, reqs, nil)
	if err != nil || !verified.IsValid {
		t.Fatalf("verify: %+v %v", verified, err)
	}
	settlePayload := voucherEnvelope(cfg, voucher, pendingIdFrom(verified))
	settlePayload.Accepted.Amount = "0"
	settled, err := SettleManaged(context.Background(), deps, settlePayload, reqs, nil, nil)
	if err != nil || !settled.Success {
		t.Fatalf("settle: %+v %v", settled, err)
	}
	if extraInt(settled, "chargeCount") != 3 {
		t.Fatalf("chargeCount extra = %d", extraInt(settled, "chargeCount"))
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "1000" || got.ChargeCount != 3 {
		t.Fatalf("stored %+v", got)
	}
}

func TestVerifyManaged_RejectsClientCancel(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	payload := cancelEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "")

	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil), payload, managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrUnexpectedCancel {
		t.Fatalf("got %+v", resp)
	}
	held, _ := store.IsHeld(context.Background(), channelId, "")
	if held {
		t.Fatal("lock should not be taken")
	}
}

func TestVerifyManaged_RejectsClientPendingId(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	payload := voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "client-pending")

	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil), payload, managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrUnexpectedPendingId {
		t.Fatalf("got %+v", resp)
	}
	held, _ := store.IsHeld(context.Background(), channelId, "")
	if held {
		t.Fatal("lock should not be taken")
	}
}

func TestVerifyManaged_WrongWithdrawDelay(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	reqs := managedRequirements(auth.addr)
	reqs.Extra["withdrawDelay"] = 600

	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""), reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrWithdrawDelayMismatch {
		t.Fatalf("got %+v", resp)
	}
}

func TestVerifyManaged_UnsupportedPayloadType(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil),
		managedEnvelope(map[string]interface{}{"type": "claim", "claims": []interface{}{}}),
		managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrInvalidPayload {
		t.Fatalf("got %+v", resp)
	}
}

func TestVerifyManaged_StoreReadFailure(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	store := &hookStore{inner: inner, getErr: errors.New("store unavailable")}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""),
		managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrRpcReadFailed {
		t.Fatalf("got %+v", resp)
	}
}

func TestVerifyManaged_StoreReadFailureDeposit(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	store := &hookStore{inner: inner, getErr: errors.New("store unavailable")}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil),
		managedDepositEnvelope(cfg, channelId), reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrRpcReadFailed {
		t.Fatalf("got %+v", resp)
	}
}

func TestVerifyManaged_StoreReadFailureRefund(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	store := &hookStore{inner: inner, getErr: errors.New("store unavailable")}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		refundEnvelope(cfg, voucherFields(channelId, "5000", dummySig), "0", "", ""),
		managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrRpcReadFailed {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_ChargeCommitStorageError(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, inner, storedManagedChannel(cfg, channelId, nil))
	store := &hookStore{inner: inner, updateErr: errors.New("storage write failed")}

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""),
		managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrChannelBusy {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_UnsupportedPayloadType(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	resp, err := SettleManaged(context.Background(), managedDeps(t, store, store, auth, nil),
		managedEnvelope(map[string]interface{}{"type": "settle", "receiver": managedReceiver, "token": managedToken}),
		managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrInvalidPayload {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_InvalidSignatureWithoutLock(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	signer := newManagedSigner(t, &managedRPC{invalidSig: true})

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""),
		managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrVoucherSignatureInvalid {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_RefundWatermarkMismatch(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{ChargedCumulativeAmount: "1000"}))
	deps := managedDeps(t, store, store, auth, nil)
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "svc", nil }
	bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "svc")

	resp, err := SettleManaged(context.Background(), deps,
		refundEnvelope(cfg, voucherFields(channelId, "5000", dummySig), "1000", "", ""),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrCumulativeAmountMismatch {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_HeldPathChannelIdMismatch(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)
	bad := cfg
	bad.Salt = managedSalt("01")

	resp, err := SettleManaged(context.Background(), managedDeps(t, store, store, auth, nil),
		voucherEnvelope(bad, voucher, "0xpending"),
		managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrChannelIdMismatch {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_EmptyStoreBootstrapsFromOnchain(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	rpc := &managedRPC{totalClaimed: bigInt(0)}
	signer := newManagedSigner(t, rpc)

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""),
		managedRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got == nil || got.ChargedCumulativeAmount != "1000" {
		t.Fatalf("stored %+v", got)
	}
}

func TestVerifyManaged_MismatchWithoutRowOmitsVoucherState(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "5000", dummySig), ""), reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrCumulativeAmountMismatch {
		t.Fatalf("got %+v", resp)
	}
	vs, _ := resp.Extra["voucherState"].(map[string]interface{})
	if len(vs) != 0 {
		t.Fatalf("voucherState = %+v", vs)
	}
}

func TestVerifyManaged_CorruptStoredWatermarkIsMismatch(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{ChargedCumulativeAmount: "not-a-number"}))
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrCumulativeAmountMismatch {
		t.Fatalf("corrupt watermark must fail closed, got %+v", resp)
	}
}

func TestVerifyManaged_NonceFailureIsVoucherStoreUnavailable(t *testing.T) {
	oldCreateNonce := createNonce
	createNonce = func() (string, error) { return "", errors.New("rand down") }
	defer func() { createNonce = oldCreateNonce }()

	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""),
		managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrVoucherStoreUnavailable {
		t.Fatalf("nonce failure is not RPC, got %+v", resp)
	}
}

func managedDepositEnvelope(cfg batchsettlement.ChannelConfig, channelId string) types.PaymentPayload {
	p := &batchsettlement.BatchSettlementDepositPayload{
		Type:          "deposit",
		ChannelConfig: cfg,
		Voucher:       voucherFields(channelId, "1000", dummySig),
		Deposit: batchsettlement.BatchSettlementDepositData{
			Amount: "1000",
			Authorization: batchsettlement.BatchSettlementDepositAuthorization{
				Erc3009Authorization: goodErc3009Auth(),
			},
		},
	}
	return managedEnvelope(p.ToMap())
}

func managedDepositSigner(t *testing.T) *fakeFacilitatorSigner {
	t.Helper()
	return depositSignerWithBalances(t, 0, 1000)
}

func depositSignerWithBalances(t *testing.T, prior, newBalance int64) *fakeFacilitatorSigner {
	t.Helper()
	var logs []*goethtypes.Log
	return &fakeFacilitatorSigner{
		addresses: []string{managedFacilitator},
		chainId:   big.NewInt(84532),
		writeContract: func(functionName string, args ...interface{}) (string, error) {
			if functionName != "deposit" {
				return "", errors.New("unexpected write " + functionName)
			}
			cfg := args[0].(ContractChannelConfigTuple)
			amount := args[1].(*big.Int)
			logs = []*goethtypes.Log{depositedReceiptLog(t, channelIDFromContractConfig(t, cfg), amount, big.NewInt(newBalance))}
			return successTxHash, nil
		},
		waitForReceipt: func(txHash string) (*evm.TransactionReceipt, error) {
			return &evm.TransactionReceipt{Status: evm.TxStatusSuccess, TxHash: txHash, Logs: logs}, nil
		},
		getBalance: func(string, string) (*big.Int, error) {
			return big.NewInt(10000), nil
		},
		readContract: func(functionName string, _ ...interface{}) (interface{}, error) {
			if functionName == "deposit" {
				return nil, nil
			}
			if functionName != evm.FunctionTryAggregate {
				return nil, errors.New("unexpected rpc")
			}
			return multicallChannelStateResult(t, big.NewInt(prior), big.NewInt(0), 0, big.NewInt(0)), nil
		},
	}
}

func TestSettleManagedDeposit_IdentityErrorFailsClosed(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	deps := managedDeps(t, store, store, auth, managedDepositSigner(t))
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "", errors.New("idp down") }

	resp, err := SettleManaged(context.Background(), deps,
		managedDepositEnvelope(cfg, channelId),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("identity failure must fail the deposit closed, got %+v", resp)
	}
	if got, _ := store.Get(context.Background(), channelId); got != nil {
		t.Fatal("failed deposit must not commit a channel row")
	}
	if binding, _ := deps.DelegatedAuthStore.Get(context.Background(), channelId, managedNetwork); binding != nil {
		t.Fatal("failed deposit must not leave a binding")
	}
}

// updateFailingStorage fails every channel write.
type updateFailingStorage struct {
	storage.ChannelStorage[*FacilitatorChannel]
}

func (updateFailingStorage) UpdateChannel(context.Context, string, func(*FacilitatorChannel) *FacilitatorChannel) (*storage.ChannelUpdateResult[*FacilitatorChannel], error) {
	return nil, errors.New("storage down")
}

func TestSettleManagedDeposit_VoucherCommitFailureReportsTxAndKeepsBinding(t *testing.T) {
	mem := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	deps := managedDeps(t, updateFailingStorage{ChannelStorage: mem}, mem, auth, managedDepositSigner(t))
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "svc", nil }

	resp, err := SettleManaged(context.Background(), deps,
		signedManagedDeposit(t, cfg, channelId),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrVoucherStoreUnavailable || resp.Transaction != successTxHash {
		t.Fatalf("commit failure must report failure with the deposit tx, got %+v", resp)
	}
	if binding, _ := deps.DelegatedAuthStore.Get(context.Background(), channelId, managedNetwork); binding == nil || binding.CallerIdentity != "svc" {
		t.Fatalf("confirmed deposit must keep the binding, got %+v", binding)
	}
}

func TestSettleManagedDeposit_BindingConflictFailsBeforeBroadcast(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	signer := managedDepositSigner(t)
	deps := managedDeps(t, store, store, auth, signer)
	if _, err := deps.DelegatedAuthStore.Bind(context.Background(), storage.DelegatedAuthBinding{
		ChannelId: channelId, Network: managedNetwork, CallerIdentity: "owner-a",
	}); err != nil {
		t.Fatal(err)
	}
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "owner-b", nil }

	resp, err := SettleManaged(context.Background(), deps,
		signedManagedDeposit(t, cfg, channelId),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("binding conflict must fail before broadcast, got %+v %v", resp, err)
	}
	if signer.writeCalls != 0 {
		t.Fatalf("conflict must not broadcast, writes=%d", signer.writeCalls)
	}
	binding, _ := deps.DelegatedAuthStore.Get(context.Background(), channelId, managedNetwork)
	if binding == nil || binding.CallerIdentity != "owner-a" {
		t.Fatalf("bind conflict must keep the first binding, got %+v", binding)
	}
}

func TestSettleManagedDeposit_SameIdentityRebindsIdempotently(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	deps := managedDeps(t, store, store, auth, managedDepositSigner(t))
	if _, err := deps.DelegatedAuthStore.Bind(context.Background(), storage.DelegatedAuthBinding{
		ChannelId: channelId, Network: managedNetwork, CallerIdentity: "svc",
	}); err != nil {
		t.Fatal(err)
	}
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "svc", nil }

	resp, err := SettleManaged(context.Background(), deps,
		signedManagedDeposit(t, cfg, channelId),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !resp.Success {
		t.Fatalf("same-identity rebind must succeed, got %+v", resp)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got == nil {
		t.Fatal("expected stored channel")
	}
	binding, _ := deps.DelegatedAuthStore.Get(context.Background(), channelId, managedNetwork)
	if binding == nil || binding.CallerIdentity != "svc" {
		t.Fatalf("delegated binding = %+v, want svc", binding)
	}
}

func TestSettleManagedDeposit_ServerRefundKeyBindsIdentity(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	serverEOA := addressOfKey(t, serverRefundKeyHex)
	cfg := managedConfigWithRefundAuthorizer(t, auth.addr, serverEOA)
	channelId := mustChannelId(t, cfg)
	deps := managedDeps(t, store, store, auth, managedDepositSigner(t))
	deps.ResolveCallerIdentity = identityResolver("project-b")
	reqs := managedRequirements(auth.addr)
	reqs.Extra["refundAuthorizer"] = serverEOA

	resp, err := SettleManaged(context.Background(), deps, signedManagedDeposit(t, cfg, channelId), reqs, nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	binding, err := deps.DelegatedAuthStore.Get(context.Background(), channelId, managedNetwork)
	if err != nil || binding == nil || binding.CallerIdentity != "project-b" {
		t.Fatalf("binding = %+v %v, want project-b", binding, err)
	}

	// A different caller (project-a) cannot take over the channel binding or trigger an unsigned
	// managed refund by omitting extra.refundAuthorizer.
	otherDeps := managedDeps(t, store, store, auth, managedDepositSigner(t))
	otherDeps.DelegatedAuthStore = deps.DelegatedAuthStore
	otherDeps.ResolveCallerIdentity = identityResolver("project-a")
	otherDepositResp, otherDepositErr := SettleManaged(context.Background(), otherDeps, signedManagedDeposit(t, cfg, channelId), managedIdentityRequirements(auth.addr), nil, nil)
	if otherDepositErr != nil || otherDepositResp.Success || otherDepositResp.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("other caller deposit = %+v %v, want %s", otherDepositResp, otherDepositErr, ErrDelegatedSettleUnauthenticated)
	}
	refundResp, refundErr := SettleManaged(context.Background(), otherDeps,
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "1000", "", ""),
		managedIdentityRequirements(auth.addr), nil, nil)
	if refundErr != nil || refundResp.Success || refundResp.ErrorReason != ErrRefundAuthorizerSignature {
		t.Fatalf("other caller refund = %+v %v, want %s", refundResp, refundErr, ErrRefundAuthorizerSignature)
	}
}

func TestSettleManaged_SubstitutedVoucherPendingIdMismatch(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "2000", dummySig)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))
	deps := boundManagedDeps(t, store, store, auth, nil, channelId)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	verified, err := VerifyManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, ""), reqs, nil)
	if err != nil || !verified.IsValid {
		t.Fatalf("verify: %+v %v", verified, err)
	}
	pendingId := pendingIdFrom(verified)
	rpcSigner := newManagedSigner(t, &managedRPC{})
	deps.Signer = rpcSigner

	sub := voucherFields(channelId, "9999", "0xdeadbeef")
	subReqs := managedRequirements(auth.addr)
	subReqs.Amount = "500"
	substituted, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, sub, pendingId), subReqs, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if substituted.Success || substituted.ErrorReason != ErrPendingIdMismatch {
		t.Fatalf("got %+v", substituted)
	}
	held, _ := store.IsHeld(context.Background(), channelId, "")
	if !held {
		t.Fatal("reservation should remain live")
	}
	if rpcSigner.verifyCalls != 0 {
		t.Fatalf("verifyCalls=%d", rpcSigner.verifyCalls)
	}

	genuine, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, pendingId), subReqs, nil, nil)
	if err != nil || !genuine.Success {
		t.Fatalf("genuine: %+v %v", genuine, err)
	}
	held, _ = store.IsHeld(context.Background(), channelId, "")
	if held {
		t.Fatal("expected lock released")
	}
}

func TestSettleManaged_OmittedPendingIdWhileReservationLive(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xother", voucher)
	rpc := &managedRPC{}
	rpcSigner := newManagedSigner(t, rpc)
	deps := boundManagedDeps(t, store, store, auth, rpcSigner, channelId)

	result, err := SettleManaged(context.Background(), deps,
		voucherEnvelope(cfg, voucher, ""),
		managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.Success || result.ErrorReason != ErrPendingIdMismatch {
		t.Fatalf("got %+v", result)
	}
	if rpcSigner.verifyCalls != 0 || rpc.tryAggregate != 0 {
		t.Fatalf("verifyCalls=%d tryAggregate=%d, want 0", rpcSigner.verifyCalls, rpc.tryAggregate)
	}
	held, _ := store.IsHeld(context.Background(), channelId, "")
	if !held {
		t.Fatal("reservation should remain live")
	}
}

func TestSettleManaged_HeldPathRequirementMismatches(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "2000", dummySig)
	payload := voucherEnvelope(cfg, voucher, "0xpending")
	deps := boundManagedDeps(t, store, store, auth, nil, channelId)

	acquireBound(t, store, "0xpending", voucher)
	assetReqs := managedRequirements(auth.addr)
	assetReqs.Asset = managedReceiver
	asset, err := SettleManaged(context.Background(), deps, payload, assetReqs, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if asset.ErrorReason != ErrTokenMismatch {
		t.Fatalf("asset: %+v", asset)
	}

	acquireBound(t, store, "0xpending", voucher)
	payToReqs := managedRequirements(auth.addr)
	payToReqs.PayTo = managedPayer
	payTo, err := SettleManaged(context.Background(), deps, payload, payToReqs, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if payTo.ErrorReason != ErrReceiverMismatch {
		t.Fatalf("payTo: %+v", payTo)
	}

	acquireBound(t, store, "0xpending", voucher)
	authReqs := managedRequirements(auth.addr)
	authReqs.Extra["receiverAuthorizer"] = "0x1111111111111111111111111111111111111111"
	mismatch, err := SettleManaged(context.Background(), deps, payload, authReqs, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if mismatch.ErrorReason != ErrReceiverAuthorizerMismatch {
		t.Fatalf("authorizer: %+v", mismatch)
	}
}

func TestSettleManaged_FallsThroughWhenPendingIdLockGone(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	rpc := &managedRPC{}
	signer := newManagedSigner(t, rpc)

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "0xpending"),
		managedRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if rpc.tryAggregate == 0 {
		t.Fatal("expected onchain verify")
	}
}

func TestSettleManaged_LockLostManagedRequirementMismatch(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	rpc := &managedRPC{}
	signer := newManagedSigner(t, rpc)

	authReqs := managedRequirements(auth.addr)
	authReqs.Extra["receiverAuthorizer"] = "0x1111111111111111111111111111111111111111"
	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "0xstale"),
		authReqs, nil, nil)
	if err != nil || resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if resp.ErrorReason != ErrReceiverAuthorizerMismatch {
		t.Fatalf("authorizer: %+v", resp)
	}
	if rpc.tryAggregate != 0 {
		t.Fatal("expected managedRequirement check before onchain verify")
	}

	delayReqs := managedRequirements(auth.addr)
	delayReqs.Extra["withdrawDelay"] = 600
	delay, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "0xstale"),
		delayReqs, nil, nil)
	if err != nil || delay.Success {
		t.Fatalf("got %+v %v", delay, err)
	}
	if delay.ErrorReason != ErrWithdrawDelayMismatch {
		t.Fatalf("withdrawDelay: %+v", delay)
	}
}

func TestVerifyManaged_SkipsOnchainWhenCachedEOAFresh(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	sig := eoaVoucherSignature(t, channelId, "2000", managedNetwork)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		Balance:            "10000",
		TotalClaimed:       "0",
		OnchainSyncedAt:    time.Now().UnixMilli(),
		SignedMaxClaimable: "1000",
	}))
	rpc := &managedRPC{}
	signer := newManagedSigner(t, rpc)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "2000", sig), ""), reqs, nil)
	if err != nil || !resp.IsValid {
		t.Fatalf("got %+v %v", resp, err)
	}
	if rpc.tryAggregate != 0 {
		t.Fatalf("tryAggregate=%d, want cached path", rpc.tryAggregate)
	}
}

func TestVerifyManaged_StaleCacheFallsBackToOnchain(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	sig := eoaVoucherSignature(t, channelId, "2000", managedNetwork)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		Balance:         "10000",
		TotalClaimed:    "0",
		OnchainSyncedAt: 1,
	}))
	rpc := &managedRPC{}
	signer := newManagedSigner(t, rpc)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "2000", sig), ""), reqs, nil)
	if err != nil || !resp.IsValid {
		t.Fatalf("got %+v %v", resp, err)
	}
	if rpc.tryAggregate == 0 {
		t.Fatal("expected onchain fallback")
	}
}

func TestVerifyManaged_ZeroTtlAlwaysReadsOnchain(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		OnchainSyncedAt: time.Now().UnixMilli(),
	}))
	rpc := &managedRPC{}
	signer := newManagedSigner(t, rpc)
	deps := boundManagedDeps(t, store, store, auth, signer, channelId)
	zero := int64(0)
	deps.OnchainStateTtlMs = &zero
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	resp, err := VerifyManaged(context.Background(), deps,
		voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), reqs, nil)
	if err != nil || !resp.IsValid {
		t.Fatalf("got %+v %v", resp, err)
	}
	if rpc.tryAggregate == 0 {
		t.Fatal("expected onchain read")
	}
}

func TestVerifyManaged_RejectsEOASignatureBeforeLock(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)

	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""),
		managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrVoucherSignatureInvalid {
		t.Fatalf("got %+v", resp)
	}
	held, _ := store.IsHeld(context.Background(), channelId, "")
	if held {
		t.Fatal("lock should not be taken")
	}
}

func TestVerifyManaged_RethrowsLockImplementationError(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	store := &hookStore{inner: inner, acquireErr: syntaxLockErr()}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)

	_, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""),
		managedRequirements(auth.addr), nil)
	if err == nil {
		t.Fatal("expected lock implementation error")
	}
}

func TestSettleManaged_ChargeCommitConflict(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	store := &hookStore{inner: inner, updateConflict: true}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""),
		managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrChannelBusy {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_ChargeExceedsSignedCap(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "500",
	}))
	voucher := voucherFields(channelId, "1000", dummySig)
	acquireBound(t, store, "0xpending", voucher)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"
	payload := voucherEnvelope(cfg, voucher, "0xpending")
	payload.Accepted.Amount = "500"

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		payload, reqs, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrChargeExceedsSignedCumulative {
		t.Fatalf("got %+v", resp)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "500" {
		t.Fatalf("charged = %q", got.ChargedCumulativeAmount)
	}
}

func TestSettleManaged_ReplayUnderDynamicPriceDoesNotDoubleCharge(t *testing.T) {
	store, deps, payload, reqs, channelId := heldDynamicVoucher(t, "100", "0", "100", "40")

	first, err := SettleManaged(context.Background(), deps, payload, reqs, nil, nil)
	if err != nil || !first.Success {
		t.Fatalf("first: %+v %v", first, err)
	}
	voucher := voucherFields(channelId, "100", dummySig)
	acquireBound(t, store, "0xpending", voucher)
	second, err := SettleManaged(context.Background(), deps, payload, reqs, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if second.Success || second.ErrorReason != ErrCumulativeAmountMismatch {
		t.Fatalf("replay: %+v", second)
	}
	if extraString(extraMap(second, "channelState"), "chargedCumulativeAmount") != "40" ||
		extraString(extraMap(second, "voucherState"), "signedMaxClaimable") != "100" {
		t.Fatalf("replay extra = %+v, want corrective channelState and voucherState", second.Extra)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "40" || got.ChargeCount != 1 {
		t.Fatalf("stored charged=%s chargeCount=%d", got.ChargedCumulativeAmount, got.ChargeCount)
	}
}

func TestSettleManaged_ConcurrentSamePayloadChargesOnce(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "0",
		OnchainSyncedAt:         time.Now().UnixMilli(),
	}))
	voucher := voucherFields(channelId, "100", dummySig)
	payload := voucherEnvelope(cfg, voucher, "0xpending")
	payload.Accepted.Amount = "100"
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "40"
	deps := boundManagedDeps(t, store, alwaysHeldLock{}, auth, nil, channelId)

	var wg sync.WaitGroup
	results := make([]*x402.SettleResponse, 2)
	errs := make([]error, 2)
	wg.Add(2)
	for i := 0; i < 2; i++ {
		go func() {
			defer wg.Done()
			results[i], errs[i] = SettleManaged(context.Background(), deps, payload, reqs, nil, nil)
		}()
	}
	wg.Wait()

	success := 0
	for i, resp := range results {
		if errs[i] != nil {
			t.Fatalf("err: %v", errs[i])
		}
		if resp.Success {
			success++
			continue
		}
		if resp.ErrorReason != ErrCumulativeAmountMismatch {
			t.Fatalf("loser: %+v", resp)
		}
	}
	if success != 1 {
		t.Fatalf("success=%d", success)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "40" || got.ChargeCount != 1 {
		t.Fatalf("stored charged=%s chargeCount=%d", got.ChargedCumulativeAmount, got.ChargeCount)
	}
}

func TestSettleManaged_DifferentAcceptedAmountStillCharges(t *testing.T) {
	store, deps, payload, reqs, channelId := heldDynamicVoucher(t, "100", "0", "100", "40")
	if _, err := SettleManaged(context.Background(), deps, payload, reqs, nil, nil); err != nil {
		t.Fatal(err)
	}

	next := voucherEnvelope(cfgFromPayload(t, payload), voucherFields(channelId, "100", dummySig), "0xpending")
	next.Accepted.Amount = "60"
	reqs.Amount = "60"
	acquireBound(t, store, "0xpending", voucherFields(channelId, "100", dummySig))
	resp, err := SettleManaged(context.Background(), deps, next, reqs, nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "100" {
		t.Fatalf("charged = %q", got.ChargedCumulativeAmount)
	}
}

func TestSettleManaged_FixedPriceStillCharges(t *testing.T) {
	_, deps, payload, reqs, channelId := heldDynamicVoucher(t, "100", "0", "100", "100")
	store := deps.Storage
	resp, err := SettleManaged(context.Background(), deps, payload, reqs, nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "100" || got.ChargeCount != 1 {
		t.Fatalf("stored charged=%s chargeCount=%d", got.ChargedCumulativeAmount, got.ChargeCount)
	}
}

func TestSettleManaged_ActualAboveAcceptedRejected(t *testing.T) {
	store, deps, payload, reqs, channelId := heldDynamicVoucher(t, "100", "0", "40", "50")
	resp, err := SettleManaged(context.Background(), deps, payload, reqs, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrChargeExceedsSignedCumulative {
		t.Fatalf("got %+v", resp)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "0" || got.ChargeCount != 0 {
		t.Fatalf("stored charged=%s chargeCount=%d", got.ChargedCumulativeAmount, got.ChargeCount)
	}
}

func TestSettleManaged_AcceptedAboveSignedCapRejected(t *testing.T) {
	_, deps, payload, reqs, _ := heldDynamicVoucher(t, "100", "0", "200", "40")
	resp, err := SettleManaged(context.Background(), deps, payload, reqs, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrInvalidPayload {
		t.Fatalf("got %+v", resp)
	}
}

// heldDynamicVoucher seeds a fresh row and holds the admission lock for one voucher.
func heldDynamicVoucher(t *testing.T, maxClaimable, charged, accepted, actual string) (
	*storage.InMemoryChannelStorage[*FacilitatorChannel],
	VoucherStoreDeps,
	types.PaymentPayload,
	types.PaymentRequirements,
	string,
) {
	t.Helper()
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: charged,
		OnchainSyncedAt:         time.Now().UnixMilli(),
	}))
	voucher := voucherFields(channelId, maxClaimable, dummySig)
	acquireBound(t, store, "0xpending", voucher)
	payload := voucherEnvelope(cfg, voucher, "0xpending")
	payload.Accepted.Amount = accepted
	reqs := managedRequirements(auth.addr)
	reqs.Amount = actual
	return store, boundManagedDeps(t, store, store, auth, nil, channelId), payload, reqs, channelId
}

func cfgFromPayload(t *testing.T, payload types.PaymentPayload) batchsettlement.ChannelConfig {
	t.Helper()
	raw, _ := payload.Payload["channelConfig"].(map[string]interface{})
	cfg, err := batchsettlement.ChannelConfigFromMap(raw)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

type alwaysHeldLock struct{}

func (alwaysHeldLock) Acquire(context.Context, string, string, int64) (bool, error) {
	return true, nil
}
func (alwaysHeldLock) Release(context.Context, string, string) error { return nil }
func (alwaysHeldLock) IsHeld(context.Context, string, string) (bool, error) {
	return true, nil
}

func TestSettleManaged_IncrementsChargeCount(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{ChargeCount: 2}))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), reqs, nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if extraInt(resp, "chargeCount") != 3 {
		t.Fatalf("chargeCount = %d", extraInt(resp, "chargeCount"))
	}
}

func TestSettleManaged_RefundWithoutConsent(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "1000",
	}))

	resp, err := SettleManaged(context.Background(), managedDeps(t, store, store, auth, nil),
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "1000", "", ""),
		managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRefundAuthorizerSignature {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_RefundMalformedAmount(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "nope", "", ""),
		managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRefundAmountInvalid {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_RefundZeroAmount(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "0", "", ""),
		managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRefundAmountInvalid {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_RefundCallerIdentity(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "1000",
	}))
	deps := managedDeps(t, store, store, auth, nil)
	bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "bound-service")
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "bound-service", nil }

	resp, err := SettleManaged(context.Background(), deps,
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "1000", "", ""),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
}

func TestSettleManaged_RefundIdentityMismatch(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))
	deps := managedDeps(t, store, store, auth, nil)
	bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "bound-service")
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "other", nil }

	resp, err := SettleManaged(context.Background(), deps,
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "1000", "", ""),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRefundAuthorizerSignature {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_RefundIdentityResolutionError(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))
	deps := managedDeps(t, store, store, auth, nil)
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "", errors.New("boom") }

	resp, err := SettleManaged(context.Background(), deps,
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "1000", "", ""),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRefundAuthorizerSignature {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_RefundDelegatedAuthLookupFailure(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))
	deps := managedDeps(t, store, store, auth, nil)
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "svc", nil }
	deps.DelegatedAuthStore = failingDelegatedAuth{}

	resp, err := SettleManaged(context.Background(), deps,
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "1000", "", ""),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrVoucherStoreUnavailable {
		t.Fatalf("got %+v, want %s", resp, ErrVoucherStoreUnavailable)
	}
}

func TestSettleManaged_RefundMissingDelegatedAuthBinding(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "5000",
		ChargeCount:             0,
	}))
	deps := managedDeps(t, store, store, auth, nil)
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "service-bound", nil }

	resp, err := SettleManaged(context.Background(), deps,
		refundEnvelope(cfg, voucherFields(channelId, "5000", dummySig), "5000", "", ""),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRefundAuthorizerSignature {
		t.Fatalf("got %+v", resp)
	}
}

func TestSettleManaged_CancelReleasesLock(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		cancelEnvelope(cfg, voucher, "0xpending"),
		managedRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	held, _ := store.IsHeld(context.Background(), channelId, "")
	if held {
		t.Fatal("expected released")
	}
}

func TestSettleManaged_ContinuesWhenLockReleaseFails(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	store := &hookStore{inner: inner, releaseErr: errors.New("release failed")}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, inner, storedManagedChannel(cfg, channelId, nil))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, inner, "0xpending", voucher)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), reqs, nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
}

func TestVerifyManaged_RefundAuthorizerSaltMismatch(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	reqs := managedRequirements(auth.addr)
	reqs.Extra["refundAuthorizer"] = managedPayer

	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""), reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrRefundAuthorizerMismatch {
		t.Fatalf("got %+v", resp)
	}
}

func TestVerifyManaged_NonAddressReceiverAuthorizer(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	reqs := managedRequirements(auth.addr)
	reqs.Extra["receiverAuthorizer"] = "not-an-address"

	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""), reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrReceiverAuthorizerMismatch {
		t.Fatalf("got %+v", resp)
	}
}

func TestVerifyManaged_MismatchIncludesVoucherState(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		SignedMaxClaimable: "1000",
		Signature:          dummySig,
	}))
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "1000"

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "5000", dummySig), ""), reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrCumulativeAmountMismatch {
		t.Fatalf("got %+v", resp)
	}
	vs, _ := resp.Extra["voucherState"].(map[string]interface{})
	if extraString(vs, "signature") != dummySig {
		t.Fatalf("voucherState = %+v", vs)
	}
}

func TestSettleManaged_PartialRefundKeepsRow(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	refundAuth := auth.addr
	packed, err := batchsettlement.PackRefundAuthorizerSalt("0x"+strings.Repeat("11", 12), refundAuth)
	if err != nil {
		t.Fatal(err)
	}
	cfg := managedConfig(auth.addr, "00")
	cfg.Salt = packed
	channelId := mustChannelId(t, cfg)
	_, sig := signRefundConsent(t, channelId, "1000", "0", managedNetwork)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "5000",
		Balance:                 "10000",
		ChargeCount:             1,
	}))
	reqs := managedRequirements(auth.addr)
	reqs.Extra["refundAuthorizer"] = refundAuth

	resp, err := SettleManaged(context.Background(), managedDeps(t, store, store, auth, nil),
		refundEnvelope(cfg, voucherFields(channelId, "5000", dummySig), "1000", "", sig),
		reqs, nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got == nil {
		t.Fatal("expected retained row")
	}
}

func TestSettleManaged_FullRefundDeletesRow(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	refundAuth := auth.addr
	packed, err := batchsettlement.PackRefundAuthorizerSalt("0x"+strings.Repeat("22", 12), refundAuth)
	if err != nil {
		t.Fatal(err)
	}
	cfg := managedConfig(auth.addr, "00")
	cfg.Salt = packed
	channelId := mustChannelId(t, cfg)
	_, sig := signRefundConsent(t, channelId, "10000", "0", managedNetwork)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "0",
		SignedMaxClaimable:      "0",
		Balance:                 "10000",
		ChargeCount:             0,
	}))
	reqs := managedRequirements(auth.addr)
	reqs.Extra["refundAuthorizer"] = refundAuth
	deps := managedDeps(t, store, store, auth, nil)
	bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "svc")

	resp, err := SettleManaged(context.Background(), deps,
		refundEnvelope(cfg, voucherFields(channelId, "0", dummySig), "10000", "", sig),
		reqs, nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got != nil {
		t.Fatalf("expected deleted row, got %+v", got)
	}
	// The binding outlives the voucher row.
	if binding, _ := deps.DelegatedAuthStore.Get(context.Background(), channelId, managedNetwork); binding == nil || binding.CallerIdentity != "svc" {
		t.Fatalf("full refund must keep the delegated binding, got %+v", binding)
	}
}

func TestSettleManaged_KeepFinishedRowsRetainsFullRefund(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	refundAuth := auth.addr
	packed, err := batchsettlement.PackRefundAuthorizerSalt("0x"+strings.Repeat("23", 12), refundAuth)
	if err != nil {
		t.Fatal(err)
	}
	cfg := managedConfig(auth.addr, "00")
	cfg.Salt = packed
	channelId := mustChannelId(t, cfg)
	_, sig := signRefundConsent(t, channelId, "10000", "0", managedNetwork)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "0",
		SignedMaxClaimable:      "0",
		Balance:                 "10000",
	}))
	reqs := managedRequirements(auth.addr)
	reqs.Extra["refundAuthorizer"] = refundAuth
	deps := managedDeps(t, store, store, auth, nil)
	deps.KeepFinishedRows = true

	resp, err := SettleManaged(context.Background(), deps,
		refundEnvelope(cfg, voucherFields(channelId, "0", dummySig), "10000", "", sig),
		reqs, nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, err := store.Get(context.Background(), channelId)
	if err != nil || got == nil {
		t.Fatalf("row = %+v %v", got, err)
	}
}

func TestVerifyManaged_RefundMatchesWatermark(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "1000",
	}))
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "0"

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "", "", ""), reqs, nil)
	if err != nil || !resp.IsValid {
		t.Fatalf("got %+v %v", resp, err)
	}
}

type failingDelegatedAuth struct{}

func (failingDelegatedAuth) Bind(context.Context, storage.DelegatedAuthBinding) (bool, error) {
	return false, nil
}
func (failingDelegatedAuth) Get(_ context.Context, _, _ string) (*storage.DelegatedAuthBinding, error) {
	return nil, errors.New("auth store down")
}
func (failingDelegatedAuth) RevertBind(_ context.Context, _, _, _ string) error { return nil }

type countingChannelStore struct {
	*storage.InMemoryChannelStorage[*FacilitatorChannel]
	updates int
}

func (s *countingChannelStore) UpdateChannel(ctx context.Context, channelId string, update func(*FacilitatorChannel) *FacilitatorChannel) (*storage.ChannelUpdateResult[*FacilitatorChannel], error) {
	s.updates++
	return s.InMemoryChannelStorage.UpdateChannel(ctx, channelId, update)
}

// chainIdFailingSigner makes any typed-data voucher check fail with ErrChannelStateReadFailed.
type chainIdFailingSigner struct {
	*fakeFacilitatorSigner
}

func (chainIdFailingSigner) GetChainID(context.Context) (*big.Int, error) {
	return nil, errors.New("chain id unavailable")
}

func TestSettleManaged_HeldFreshMirrorSkipsRead(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	synced := time.Now().UnixMilli()
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: synced}))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)
	rpc := &managedRPC{balance: bigInt(7777)}

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if rpc.tryAggregate != 0 || got.Balance != "10000" || got.OnchainSyncedAt != synced || got.ChargedCumulativeAmount != "2000" {
		t.Fatalf("tryAggregate=%d stored=%+v", rpc.tryAggregate, got)
	}
}

func TestSettleManaged_HeldFreshMirrorWithPendingWithdrawalReadsChain(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		OnchainSyncedAt:     time.Now().UnixMilli() - 1_000,
		WithdrawRequestedAt: 77,
	}))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)
	rpc := &managedRPC{balance: bigInt(7777)}

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if rpc.tryAggregate != 1 || got.Balance != "7777" {
		t.Fatalf("tryAggregate=%d stored=%+v", rpc.tryAggregate, got)
	}
}

func TestSettleManaged_HeldStaleMirrorReadsOnceAndStampsSample(t *testing.T) {
	store := &countingChannelStore{InMemoryChannelStorage: storage.NewInMemoryChannelStorage[*FacilitatorChannel]()}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store.InMemoryChannelStorage, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store.InMemoryChannelStorage, "0xpending", voucher)
	rpc := &managedRPC{balance: bigInt(7777), totalClaimed: bigInt(300)}

	before := time.Now().UnixMilli()
	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	after := time.Now().UnixMilli()
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if rpc.tryAggregate != 1 || store.updates != 1 {
		t.Fatalf("tryAggregate=%d updates=%d, want 1 and 1", rpc.tryAggregate, store.updates)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.Balance != "7777" || got.TotalClaimed != "300" || got.OnchainSyncedAt < before || got.OnchainSyncedAt > after || got.ChargedCumulativeAmount != "2000" {
		t.Fatalf("stored %+v", got)
	}
}

func TestSettleManaged_HeldZeroTtlReadsEverySettle(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: time.Now().UnixMilli() - 60_000}))
	rpc := &managedRPC{balance: bigInt(7777)}
	deps := boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId)
	zero := int64(0)
	deps.OnchainStateTtlMs = &zero
	reqs := managedRequirements(auth.addr)

	before := time.Now().UnixMilli()
	for _, maxClaimable := range []string{"2000", "3000"} {
		voucher := voucherFields(channelId, maxClaimable, dummySig)
		acquireBound(t, store, "0xpending", voucher)
		resp, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, "0xpending"), reqs, nil, nil)
		if err != nil || !resp.Success {
			t.Fatalf("settle %s: %+v %v", maxClaimable, resp, err)
		}
	}
	after := time.Now().UnixMilli()
	got, _ := store.Get(context.Background(), channelId)
	if rpc.tryAggregate != 2 || got.Balance != "7777" || got.OnchainSyncedAt < before || got.OnchainSyncedAt > after || got.ChargedCumulativeAmount != "3000" {
		t.Fatalf("tryAggregate=%d stored=%+v", rpc.tryAggregate, got)
	}
}

func TestSettleManaged_HeldReadErrorChargesExistingRow(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)
	rpc := &managedRPC{readFail: true}

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.Balance != "10000" || got.OnchainSyncedAt != 1 || got.ChargedCumulativeAmount != "2000" {
		t.Fatalf("stored %+v", got)
	}
}

func TestSettleManaged_HeldReadErrorWithoutRowFails(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "1000", dummySig)
	acquireBound(t, store, "0xpending", voucher)
	rpc := &managedRPC{readFail: true}

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRpcReadFailed {
		t.Fatalf("got %+v", resp)
	}
	if got, _ := store.Get(context.Background(), channelId); got != nil {
		t.Fatalf("stored %+v, want no row", got)
	}
}

func TestSettleManaged_HeldMissingRowCreatedInOneCommit(t *testing.T) {
	store := &countingChannelStore{InMemoryChannelStorage: storage.NewInMemoryChannelStorage[*FacilitatorChannel]()}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "1500", dummySig)
	acquireBound(t, store.InMemoryChannelStorage, "0xpending", voucher)
	rpc := &managedRPC{balance: bigInt(7777), totalClaimed: bigInt(500)}

	before := time.Now().UnixMilli()
	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	after := time.Now().UnixMilli()
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if rpc.tryAggregate != 1 || store.updates != 1 {
		t.Fatalf("tryAggregate=%d updates=%d, want 1 and 1", rpc.tryAggregate, store.updates)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "1500" || got.Balance != "7777" || got.TotalClaimed != "500" ||
		got.OnchainSyncedAt < before || got.OnchainSyncedAt > after || got.ChargeCount != 1 {
		t.Fatalf("stored %+v", got)
	}
}

func TestSettleManaged_HeldReadLosesToNewerRowStamp(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)
	rpc := &managedRPC{balance: bigInt(7777)}
	signer := newManagedSigner(t, rpc)
	read := signer.readContract
	var newer int64
	signer.readContract = func(functionName string, args ...interface{}) (interface{}, error) {
		if functionName == evm.FunctionTryAggregate {
			newer = time.Now().UnixMilli() + 60_000
			seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{Balance: "5555", OnchainSyncedAt: newer}))
		}
		return read(functionName, args...)
	}

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.Balance != "5555" || got.OnchainSyncedAt != newer || got.ChargedCumulativeAmount != "2000" {
		t.Fatalf("stored %+v", got)
	}
}

func TestSettleManaged_UnheldAcquiresFreshOwnerAndMirrorsVerifyRead(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	voucher := voucherFields(channelId, "2000", dummySig)
	rpc := &managedRPC{balance: bigInt(7777)}
	signer := newManagedSigner(t, rpc)
	deps := boundManagedDeps(t, store, store, auth, signer, channelId)
	reqs := managedRequirements(auth.addr)
	probed := false
	var during *x402.VerifyResponse
	read := signer.readContract
	signer.readContract = func(functionName string, args ...interface{}) (interface{}, error) {
		if functionName == evm.FunctionTryAggregate && !probed {
			probed = true
			during, _ = VerifyManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, ""), reqs, nil)
		}
		return read(functionName, args...)
	}

	before := time.Now().UnixMilli()
	resp, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, "0xstale"), reqs, nil, nil)
	after := time.Now().UnixMilli()
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if during == nil || during.InvalidReason != ErrChannelBusy {
		t.Fatalf("verify during settle = %+v, want %s", during, ErrChannelBusy)
	}
	held, _ := store.IsHeld(context.Background(), channelId, "")
	got, _ := store.Get(context.Background(), channelId)
	if held || rpc.tryAggregate != 1 {
		t.Fatalf("held=%v tryAggregate=%d, want released and 1", held, rpc.tryAggregate)
	}
	if got.Balance != "7777" || got.OnchainSyncedAt < before || got.OnchainSyncedAt > after || got.ChargedCumulativeAmount != "2000" {
		t.Fatalf("stored %+v", got)
	}
}

func TestSettleManaged_UnheldAcquireErrorFailsBeforeVerify(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	store := &hookStore{inner: inner, acquireErr: errors.New("lock store down")}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, inner, storedManagedChannel(cfg, channelId, nil))
	rpc := &managedRPC{}

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRpcReadFailed || rpc.tryAggregate != 0 {
		t.Fatalf("got %+v tryAggregate=%d", resp, rpc.tryAggregate)
	}
	got, _ := inner.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "1000" {
		t.Fatalf("charged = %q, want 1000", got.ChargedCumulativeAmount)
	}
}

func TestSettleManagedDeposit_DepositedEventStampsVerifyRead(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "06")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "0", Balance: "500", OnchainSyncedAt: 1,
	}))
	signer := depositSignerWithBalances(t, 500, 1500)
	var broadcastAt int64
	write := signer.writeContract
	signer.writeContract = func(functionName string, args ...interface{}) (string, error) {
		broadcastAt = time.Now().UnixMilli()
		return write(functionName, args...)
	}
	wait := signer.waitForReceipt
	signer.waitForReceipt = func(txHash string) (*evm.TransactionReceipt, error) {
		time.Sleep(20 * time.Millisecond)
		return wait(txHash)
	}
	deps := boundManagedDeps(t, store, store, auth, signer, channelId)

	before := time.Now().UnixMilli()
	resp, err := SettleManaged(context.Background(), deps, signedManagedDeposit(t, cfg, channelId), managedRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.OnchainSyncedAt < before || got.OnchainSyncedAt > broadcastAt || got.Balance != "1500" || got.ChargedCumulativeAmount != "1000" {
		t.Fatalf("stored %+v, want OnchainSyncedAt in [%d, %d]", got, before, broadcastAt)
	}
}

func TestSettleManagedDeposit_KeepsHigherRefundNonceAndWithdrawRequestedAt(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "0a")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "0", Balance: "500", RefundNonce: 5, WithdrawRequestedAt: 77,
	}))
	deps := boundManagedDeps(t, store, store, auth, depositSignerWithBalances(t, 500, 1500), channelId)

	resp, err := SettleManaged(context.Background(), deps, signedManagedDeposit(t, cfg, channelId), managedRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.RefundNonce != 5 || got.WithdrawRequestedAt != 77 || got.Balance != "1500" || got.ChargedCumulativeAmount != "1000" {
		t.Fatalf("stored refundNonce=%d withdrawRequestedAt=%d balance=%q charged=%q", got.RefundNonce, got.WithdrawRequestedAt, got.Balance, got.ChargedCumulativeAmount)
	}
}

func TestSettleManagedDeposit_ReconciledReplayDoesNotDoubleCharge(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "08")
	channelId := mustChannelId(t, cfg)
	signer := depositSignerWithBalances(t, 0, 1000)
	writes := 0
	write := signer.writeContract
	signer.writeContract = func(functionName string, args ...interface{}) (string, error) {
		writes++
		return write(functionName, args...)
	}
	deps := managedDeps(t, store, store, auth, signer)
	payload := signedManagedDeposit(t, cfg, channelId)

	first, err := SettleManaged(context.Background(), deps, payload, managedRequirements(auth.addr), nil, nil)
	if err != nil || !first.Success {
		t.Fatalf("first: %+v %v", first, err)
	}
	dp, err := batchsettlement.DepositPayloadFromMap(payload.Payload)
	if err != nil {
		t.Fatal(err)
	}
	if err := deps.PendingStore.Set(context.Background(), depositSettlementCacheKey(dp, batchsettlement.AssetTransferMethodEip3009, managedNetwork), successTxHash); err != nil {
		t.Fatal(err)
	}

	second, err := SettleManaged(context.Background(), deps, payload, managedRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if second.Success || second.ErrorReason != ErrCumulativeAmountMismatch || second.Transaction != "" {
		t.Fatalf("replay: %+v, want rejected before broadcast", second)
	}
	if extraString(extraMap(second, "channelState"), "chargedCumulativeAmount") != "1000" {
		t.Fatalf("replay extra = %+v, want corrective channelState", second.Extra)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "1000" || writes != 1 {
		t.Fatalf("charged=%s writes=%d", got.ChargedCumulativeAmount, writes)
	}
}

func TestSettleManagedDeposit_ActualAboveAcceptedDoesNotBroadcast(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "09")
	channelId := mustChannelId(t, cfg)
	signer := depositSignerWithBalances(t, 0, 1000)
	writes := 0
	write := signer.writeContract
	signer.writeContract = func(functionName string, args ...interface{}) (string, error) {
		writes++
		return write(functionName, args...)
	}
	deps := managedDeps(t, store, store, auth, signer)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "2000"

	resp, err := SettleManaged(context.Background(), deps, signedManagedDeposit(t, cfg, channelId), reqs, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrChargeExceedsSignedCumulative || writes != 0 {
		t.Fatalf("got %+v writes=%d", resp, writes)
	}
	if got, _ := store.Get(context.Background(), channelId); got != nil {
		t.Fatalf("stored %+v", got)
	}
}

func TestSettleManagedDeposit_ReconcileStampsOnlyAfterItsRead(t *testing.T) {
	cases := []struct {
		name        string
		seedRow     bool
		readFails   bool
		wantStamped bool
		wantBalance string
	}{
		{name: "read stamps an existing row", seedRow: true, wantStamped: true, wantBalance: "1500"},
		{name: "read stamps a new row", wantStamped: true, wantBalance: "1500"},
		{name: "failed read keeps the existing stamp", seedRow: true, readFails: true, wantBalance: "1500"},
		{name: "failed read leaves a new row unstamped", readFails: true, wantBalance: "1500"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			auth := managedAuthorizer()
			cfg := managedConfig(auth.addr, "07")
			channelId := mustChannelId(t, cfg)
			if tc.seedRow {
				seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
					ChargedCumulativeAmount: "0", Balance: "500", TotalClaimed: "25",
					WithdrawRequestedAt: 77, RefundNonce: 3, OnchainSyncedAt: 12_345,
				}))
			}
			payload := signedManagedDeposit(t, cfg, channelId)
			dp, err := batchsettlement.DepositPayloadFromMap(payload.Payload)
			if err != nil {
				t.Fatal(err)
			}
			signer := depositSignerWithBalances(t, 1500, 1500)
			signer.waitForReceipt = func(txHash string) (*evm.TransactionReceipt, error) {
				return depositedReceipt(t, txHash, dp, 1500), nil
			}
			if tc.readFails {
				signer.readContract = func(string, ...interface{}) (interface{}, error) { return nil, errors.New("rpc down") }
			}
			deps := boundManagedDeps(t, store, store, auth, signer, channelId)
			if err := deps.PendingStore.Set(context.Background(), depositSettlementCacheKey(dp, batchsettlement.AssetTransferMethodEip3009, managedNetwork), successTxHash); err != nil {
				t.Fatal(err)
			}

			before := time.Now().UnixMilli()
			resp, err := SettleManaged(context.Background(), deps, payload, managedRequirements(auth.addr), nil, nil)
			if err != nil || !resp.Success {
				t.Fatalf("got %+v %v", resp, err)
			}
			got, _ := store.Get(context.Background(), channelId)
			stamped := got.OnchainSyncedAt >= before
			if stamped != tc.wantStamped || got.Balance != tc.wantBalance {
				t.Fatalf("stored %+v, want stamped=%v balance=%s", got, tc.wantStamped, tc.wantBalance)
			}
			if !tc.wantStamped && tc.seedRow && got.OnchainSyncedAt != 12_345 {
				t.Fatalf("OnchainSyncedAt = %d, want the stored 12345", got.OnchainSyncedAt)
			}
			if tc.readFails && tc.seedRow && (got.TotalClaimed != "25" || got.WithdrawRequestedAt != 77 || got.RefundNonce != 3) {
				t.Fatalf("stored %+v, want the event balance without zeroing unread fields", got)
			}
		})
	}
}

func TestVerifyManaged_ClearedEoaVoucherSkipsTypedDataCheck(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	sig := eoaVoucherSignature(t, channelId, "2000", managedNetwork)
	rpc := &managedRPC{}
	signer := chainIdFailingSigner{newManagedSigner(t, rpc)}

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "2000", sig), ""), managedRequirements(auth.addr), nil)
	if err != nil || !resp.IsValid {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if rpc.tryAggregate != 1 || got.OnchainSyncedAt != 1 {
		t.Fatalf("tryAggregate=%d onchainSyncedAt=%d, want 1 and 1", rpc.tryAggregate, got.OnchainSyncedAt)
	}
}

func TestVerifyManaged_ForgedEoaVoucherRejectedBeforeAcquire(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	store := &hookStore{inner: inner, acquireErr: errors.New("lock store down")}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	forged := voucherFields(channelId, "2000", eoaVoucherSignature(t, channelId, "1000", managedNetwork))
	rpc := &managedRPC{}

	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, newManagedSigner(t, rpc)),
		voucherEnvelope(cfg, forged, ""), managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrVoucherSignatureInvalid || rpc.tryAggregate != 0 {
		t.Fatalf("got %+v tryAggregate=%d", resp, rpc.tryAggregate)
	}
}

func TestVerifyManaged_ForgedAcceptedAmountRejectedBeforeAcquire(t *testing.T) {
	auth := managedAuthorizer()
	reqs := managedRequirements(auth.addr)

	t.Run("voucher", func(t *testing.T) {
		inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		store := &hookStore{inner: inner, acquireErr: errors.New("lock store down")}
		cfg := managedConfig(auth.addr, "00")
		channelId := mustChannelId(t, cfg)
		payload := voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), "")
		payload.Accepted.Amount = "1"

		resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil), payload, reqs, nil)
		if err != nil {
			t.Fatal(err)
		}
		if resp.IsValid || resp.InvalidReason != ErrInvalidPayload {
			t.Fatalf("got %+v", resp)
		}
	})

	t.Run("deposit", func(t *testing.T) {
		inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		store := &hookStore{inner: inner, acquireErr: errors.New("lock store down")}
		cfg := managedConfig(auth.addr, "01")
		channelId := mustChannelId(t, cfg)
		payload := managedDepositEnvelope(cfg, channelId)
		payload.Accepted.Amount = "1"

		resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil), payload, reqs, nil)
		if err != nil {
			t.Fatal(err)
		}
		if resp.IsValid || resp.InvalidReason != ErrInvalidPayload {
			t.Fatalf("got %+v", resp)
		}
	})
}

// A forged channelConfig must be rejected before the lock is taken.
func TestVerifyManaged_ForgedChannelConfigRejectedBeforeAcquire(t *testing.T) {
	auth := managedAuthorizer()
	reqs := managedRequirements(auth.addr)
	cfg := managedConfig(auth.addr, "00")
	otherCfg := managedConfig(auth.addr, "01")
	otherId := mustChannelId(t, otherCfg)

	wrongReceiver := managedConfig(auth.addr, "02")
	wrongReceiver.Receiver = "0x1111111111111111111111111111111111111111"
	wrongReceiverId := mustChannelId(t, wrongReceiver)

	cases := []struct {
		name   string
		cfg    batchsettlement.ChannelConfig
		id     string
		reason string
		build  func(cfg batchsettlement.ChannelConfig, id string) types.PaymentPayload
	}{
		{name: "voucher channelId mismatch", cfg: cfg, id: otherId, reason: ErrChannelIdMismatch, build: func(c batchsettlement.ChannelConfig, id string) types.PaymentPayload {
			return voucherEnvelope(c, voucherFields(id, "1000", dummySig), "")
		}},
		{name: "voucher receiver mismatch", cfg: wrongReceiver, id: wrongReceiverId, reason: ErrReceiverMismatch, build: func(c batchsettlement.ChannelConfig, id string) types.PaymentPayload {
			return voucherEnvelope(c, voucherFields(id, "1000", dummySig), "")
		}},
		{name: "refund channelId mismatch", cfg: cfg, id: otherId, reason: ErrChannelIdMismatch, build: func(c batchsettlement.ChannelConfig, id string) types.PaymentPayload {
			return refundEnvelope(c, voucherFields(id, "1000", dummySig), "", "", "")
		}},
		{name: "deposit channelId mismatch", cfg: cfg, id: otherId, reason: ErrChannelIdMismatch, build: managedDepositEnvelope},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			store := &hookStore{inner: inner}
			payload := tc.build(tc.cfg, tc.id)
			caseReqs := reqs
			if batchsettlement.IsRefundPayload(payload.Payload) {
				caseReqs.Amount = "0"
				payload.Accepted.Amount = "0"
			}
			runForgedConfigCase(t, store, inner, auth, payload, caseReqs, tc.id, tc.reason)
		})
	}
}

func runForgedConfigCase(
	t *testing.T,
	store *hookStore,
	inner *storage.InMemoryChannelStorage[*FacilitatorChannel],
	auth *fakeAuthorizerSigner,
	payload types.PaymentPayload,
	reqs types.PaymentRequirements,
	channelId, wantReason string,
) {
	t.Helper()
	rpc := &managedRPC{}
	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, newManagedSigner(t, rpc)), payload, reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != wantReason {
		t.Fatalf("got %+v, want reason %s", resp, wantReason)
	}
	if store.acquireCalls != 0 || rpc.tryAggregate != 0 {
		t.Fatalf("acquire calls = %d, tryAggregate = %d, want none before stateless validation", store.acquireCalls, rpc.tryAggregate)
	}
	if held, _ := inner.IsHeld(context.Background(), channelId, ""); held {
		t.Fatal("lock must stay free")
	}
}

func TestVerifyManaged_ForgedEoaRefundRejectedBeforeAcquire(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	store := &hookStore{inner: inner}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	forged := voucherFields(channelId, "1000", eoaVoucherSignature(t, channelId, "999", managedNetwork))
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "0"
	payload := refundEnvelope(cfg, forged, "", "", "")
	payload.Accepted.Amount = "0"

	resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil), payload, reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrVoucherSignatureInvalid {
		t.Fatalf("got %+v", resp)
	}
	if store.acquireCalls != 0 {
		t.Fatalf("acquire calls = %d, want 0", store.acquireCalls)
	}
	if held, _ := inner.IsHeld(context.Background(), channelId, ""); held {
		t.Fatal("lock must stay free")
	}
}

func TestVerifyManaged_ClearedEoaRefundSkipsTypedDataCheck(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{ChargedCumulativeAmount: "1000"}))
	sig := eoaVoucherSignature(t, channelId, "1000", managedNetwork)
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "0"
	payload := refundEnvelope(cfg, voucherFields(channelId, "1000", sig), "", "", "")
	payload.Accepted.Amount = "0"
	signer := chainIdFailingSigner{newManagedSigner(t, &managedRPC{})}

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId), payload, reqs, nil)
	if err != nil || !resp.IsValid {
		t.Fatalf("got %+v %v", resp, err)
	}
}

func TestManaged_UnclearedVouchersRunTypedDataCheck(t *testing.T) {
	auth := managedAuthorizer()
	reqs := managedRequirements(auth.addr)
	zeroCfg := managedConfig(auth.addr, "01")
	zeroId := mustChannelId(t, zeroCfg)

	cases := []struct {
		name string
		run  func(deps VoucherStoreDeps) (string, error)
	}{
		{name: "zero authorizer verify", run: func(deps VoucherStoreDeps) (string, error) {
			resp, err := VerifyManaged(context.Background(), deps, voucherEnvelope(zeroCfg, voucherFields(zeroId, "2000", dummySig), ""), reqs, nil)
			if err != nil {
				return "", err
			}
			return resp.InvalidReason, nil
		}},
		{name: "refund verify", run: func(deps VoucherStoreDeps) (string, error) {
			resp, err := VerifyManaged(context.Background(), deps, refundEnvelope(zeroCfg, voucherFields(zeroId, "2000", dummySig), "", "", ""), reqs, nil)
			if err != nil {
				return "", err
			}
			return resp.InvalidReason, nil
		}},
		{name: "unheld settle", run: func(deps VoucherStoreDeps) (string, error) {
			resp, err := SettleManaged(context.Background(), deps, voucherEnvelope(zeroCfg, voucherFields(zeroId, "2000", dummySig), ""), reqs, nil, nil)
			if err != nil {
				return "", err
			}
			return resp.ErrorReason, nil
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			signer := chainIdFailingSigner{newManagedSigner(t, nil)}
			reason, err := tc.run(boundManagedDeps(t, store, store, auth, signer, zeroId))
			if err != nil {
				t.Fatal(err)
			}
			if reason != ErrChannelStateReadFailed {
				t.Fatalf("reason = %q, want %q", reason, ErrChannelStateReadFailed)
			}
		})
	}
}

func TestSettleManaged_RefundReadFailureFailsClosed(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "1000",
		Balance:                 "10000",
		ChargeCount:             3,
	}))
	signer := newManagedSigner(t, &managedRPC{readFail: true})
	deps := managedDeps(t, store, store, auth, signer)
	bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "svc")
	deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "svc", nil }

	resp, err := SettleManaged(context.Background(), deps,
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "1000", "", ""),
		managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp == nil || resp.Success || resp.ErrorReason != ErrRpcReadFailed || resp.Transaction != "" {
		t.Fatalf("got %+v", resp)
	}
	if signer.writeCalls != 0 {
		t.Fatalf("writes = %d", signer.writeCalls)
	}
	got, err := store.Get(context.Background(), channelId)
	if err != nil || got.Balance != "10000" || got.RefundNonce != 0 || got.ChargeCount != 3 || got.PendingClaim != nil {
		t.Fatalf("stored %+v %v", got, err)
	}
}

func TestVerifyManaged_MalformedRequirementsAmountOnCachedPath(t *testing.T) {
	for _, amount := range []string{"", "abc", "-5", "+5", " 5 ", "1.5", "0x10", "1_0"} {
		t.Run(amount, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			auth := managedAuthorizer()
			cfg := managedConfig(auth.addr, "00")
			cfg.PayerAuthorizer = managedPayer
			channelId := mustChannelId(t, cfg)
			sig := eoaVoucherSignature(t, channelId, "2000", managedNetwork)
			seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
				Balance:            "10000",
				TotalClaimed:       "0",
				OnchainSyncedAt:    time.Now().UnixMilli(),
				SignedMaxClaimable: "1000",
			}))
			rpc := &managedRPC{}
			signer := newManagedSigner(t, rpc)
			reqs := managedRequirements(auth.addr)
			reqs.Amount = amount
			payment := voucherEnvelope(cfg, voucherFields(channelId, "2000", sig), "")
			payment.Accepted.Amount = amount

			resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, signer), payment, reqs, nil)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if resp.IsValid || resp.InvalidReason != ErrInvalidVoucherPayload {
				t.Fatalf("got %+v, want %s", resp, ErrInvalidVoucherPayload)
			}
		})
	}
}

func TestReadExtraTotalClaimed(t *testing.T) {
	cases := []struct {
		name  string
		value interface{}
		want  string
		ok    bool
	}{
		{"zero string", "0", "0", true},
		{"plain string", "19200", "19200", true},
		{"leading zeros", "007", "", false},
		{"signed", "+5", "", false},
		{"negative", "-1", "", false},
		{"whitespace", " 5", "", false},
		{"empty", "", "", false},
		{"float64 integer", float64(42), "42", true},
		{"float64 max safe", float64(1<<53 - 1), "9007199254740991", true},
		{"float64 above safe", float64(1 << 53), "", false},
		{"float64 fractional", 1.5, "", false},
		{"float64 negative", float64(-1), "", false},
		{"float64 NaN", math.NaN(), "", false},
		{"float64 Inf", math.Inf(1), "", false},
		{"missing", nil, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			extra := map[string]interface{}{}
			if tc.value != nil {
				extra["totalClaimed"] = tc.value
			}
			got, ok := readExtraTotalClaimed(extra)
			if ok != tc.ok || got != tc.want {
				t.Fatalf("readExtraTotalClaimed(%v) = (%q, %v), want (%q, %v)", tc.value, got, ok, tc.want, tc.ok)
			}
		})
	}
}

// hotRefund drives a client-requested managed refund against a channel with unclaimed charges.
type hotRefund struct {
	t         *testing.T
	store     storage.ChannelStorage[*FacilitatorChannel]
	inner     *storage.InMemoryChannelStorage[*FacilitatorChannel]
	signer    *fakeFacilitatorSigner
	deps      VoucherStoreDeps
	cfg       batchsettlement.ChannelConfig
	channelID string
	charged   string
	reqs      types.PaymentRequirements
	// onWrite runs inside the first onchain write, after the refund was built.
	onWrite func()
	// refundAmount is the amount of the last single refundWithSignature write.
	refundAmount *big.Int
}

func newHotRefund(t *testing.T, fields *channelFields, planted *PendingClaim, wrap func(*storage.InMemoryChannelStorage[*FacilitatorChannel]) storage.ChannelStorage[*FacilitatorChannel]) *hotRefund {
	t.Helper()
	auth := managedAuthorizer()
	packed, err := batchsettlement.PackRefundAuthorizerSalt("0x"+strings.Repeat("11", 12), auth.addr)
	if err != nil {
		t.Fatal(err)
	}
	cfg := managedConfig(auth.addr, "00")
	cfg.Salt = packed
	channelID := mustChannelId(t, cfg)
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	row := storedManagedChannel(cfg, channelID, fields)
	row.PendingClaim = planted
	seedManagedChannel(t, inner, row)
	var store storage.ChannelStorage[*FacilitatorChannel] = inner
	if wrap != nil {
		store = wrap(inner)
	}
	signer := newManagedSigner(t, nil)
	h := &hotRefund{t: t, store: store, inner: inner, signer: signer, cfg: cfg, channelID: channelID, charged: row.ChargedCumulativeAmount}
	orig := signer.writeContract
	signer.writeContract = func(functionName string, args ...interface{}) (string, error) {
		if functionName == "refundWithSignature" {
			for _, arg := range args {
				if n, ok := arg.(*big.Int); ok {
					h.refundAmount = n
					break
				}
			}
		}
		if h.onWrite != nil {
			h.onWrite()
		}
		return orig(functionName, args...)
	}
	h.deps = managedDeps(t, store, store.(storage.ChannelLockStorage), auth, signer)
	h.deps.SettleTargetStorage = storage.NewInMemorySettleTargetStorage()
	h.reqs = managedRequirements(auth.addr)
	h.reqs.Extra["refundAuthorizer"] = auth.addr
	return h
}

func (h *hotRefund) settle(amount string) (*x402.SettleResponse, error) {
	h.t.Helper()
	return h.settleWithPendingID(amount, "")
}

func (h *hotRefund) settleWithPendingID(amount, pendingID string) (*x402.SettleResponse, error) {
	h.t.Helper()
	_, sig := signRefundConsent(h.t, h.channelID, amount, "0", managedNetwork)
	return SettleManaged(context.Background(), h.deps,
		refundEnvelope(h.cfg, voucherFields(h.channelID, h.charged, dummySig), amount, pendingID, sig),
		h.reqs, nil, nil)
}

func (h *hotRefund) row() *FacilitatorChannel {
	h.t.Helper()
	got, err := h.inner.Get(context.Background(), h.channelID)
	if err != nil || got == nil {
		h.t.Fatalf("row missing: %v", err)
	}
	return got
}

func workerMarker() *PendingClaim {
	return &PendingClaim{AttestedCount: 4, ClaimedTo: "3000", StartedAt: time.Now().UnixMilli()}
}

func unclaimedFields() *channelFields {
	return &channelFields{
		ChargedCumulativeAmount: "5000",
		SignedMaxClaimable:      "5000",
		Balance:                 "10000",
		TotalClaimed:            "1000",
		ChargeCount:             6,
	}
}

func TestSettleManaged_RefundWithLiveWorkerMarkerSendsRefundOnly(t *testing.T) {
	marker := workerMarker()
	h := newHotRefund(t, unclaimedFields(), marker, nil)
	resp, err := h.settle("5000")
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("refund %+v %v", resp, err)
	}
	if !reflect.DeepEqual(h.signer.writeFns, []string{"refundWithSignature"}) {
		t.Fatalf("writes = %v, want the refund alone", h.signer.writeFns)
	}
	got := h.row()
	if got.PendingClaim == nil || *got.PendingClaim != *marker || got.ChargeCount != 6 {
		t.Fatalf("worker marker changed: %+v", got)
	}
	if got.ChargedCumulativeAmount != "5000" || got.Signature != dummySig || got.SignedMaxClaimable != "5000" {
		t.Fatalf("voucher not kept for the worker: %+v", got)
	}
	item := attestedClaim{ChannelID: h.channelID, Count: marker.AttestedCount, ClaimedTo: marker.ClaimedTo, StartedAt: marker.StartedAt}
	if err := finishAttestedClaim(context.Background(), h.inner, h.channelID, "3000", item, true); err != nil {
		t.Fatal(err)
	}
	if got := h.row(); got.PendingClaim != nil || got.ChargeCount != 2 {
		t.Fatalf("after worker finish: %+v", got)
	}
}

func TestSettleManaged_RefundStoresDerivedStateFromOneRead(t *testing.T) {
	cases := []struct {
		name             string
		marker           *PendingClaim
		wantWrites       []string
		wantTotalClaimed string
	}{
		{"refund alone", workerMarker(), []string{"refundWithSignature"}, "1000"},
		{"bundled claim", nil, []string{"multicall"}, "5000"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fields := unclaimedFields()
			fields.OnchainSyncedAt = 1
			h := newHotRefund(t, fields, tc.marker, nil)
			reads := 0
			read := h.signer.readContract
			h.signer.readContract = func(functionName string, args ...interface{}) (interface{}, error) {
				if functionName == evm.FunctionTryAggregate {
					reads++
				}
				return read(functionName, args...)
			}

			before := time.Now().UnixMilli()
			resp, err := h.settle("5000")
			readEnd := time.Now().UnixMilli()
			if err != nil || resp == nil || !resp.Success {
				t.Fatalf("refund %+v %v", resp, err)
			}
			if reads != 1 {
				t.Fatalf("channel reads = %d, want 1", reads)
			}
			if !reflect.DeepEqual(h.signer.writeFns, tc.wantWrites) {
				t.Fatalf("writes = %v, want %v", h.signer.writeFns, tc.wantWrites)
			}
			got := h.row()
			if got.Balance != "5000" || got.TotalClaimed != tc.wantTotalClaimed || got.RefundNonce != 1 || got.WithdrawRequestedAt != 0 {
				t.Fatalf("stored %+v", got)
			}
			if got.OnchainSyncedAt < before || got.OnchainSyncedAt > readEnd {
				t.Fatalf("OnchainSyncedAt = %d, want within [%d, %d]", got.OnchainSyncedAt, before, readEnd)
			}
		})
	}
}

func TestSettleManaged_RefundOmittedBalanceClearsOnchainSyncedAt(t *testing.T) {
	fields := unclaimedFields()
	fields.Balance = "9000"
	fields.OnchainSyncedAt = 12_345
	h := newHotRefund(t, fields, workerMarker(), nil)
	h.signer.waitForReceipt = func(txHash string) (*evm.TransactionReceipt, error) {
		return &evm.TransactionReceipt{
			Status: evm.TxStatusSuccess,
			TxHash: txHash,
			Logs:   []*goethtypes.Log{refundedReceiptLog(t, h.channelID, big.NewInt(20_000))},
		}, nil
	}

	resp, err := h.settle("1000")
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("refund %+v %v", resp, err)
	}
	got := h.row()
	if got.Balance != "9000" || got.OnchainSyncedAt != 0 || got.RefundNonce != 1 {
		t.Fatalf("stored balance=%q onchainSyncedAt=%d refundNonce=%d", got.Balance, got.OnchainSyncedAt, got.RefundNonce)
	}
}

func withPendingWithdrawalRead(t *testing.T, h *hotRefund, balance int64) {
	t.Helper()
	read := h.signer.readContract
	h.signer.readContract = func(functionName string, args ...interface{}) (interface{}, error) {
		if functionName == evm.FunctionTryAggregate {
			return multicallChannelStateResult(t, big.NewInt(balance), big.NewInt(0), 77, big.NewInt(0)), nil
		}
		return read(functionName, args...)
	}
}

func TestSettleManaged_RefundWithPendingWithdrawalOmitsBalance(t *testing.T) {
	fields := unclaimedFields()
	fields.OnchainSyncedAt = 12_345
	h := newHotRefund(t, fields, workerMarker(), nil)
	withPendingWithdrawalRead(t, h, 10_000)

	resp, err := h.settle("5000")
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("refund %+v %v", resp, err)
	}
	state, _ := resp.Extra["channelState"].(map[string]interface{})
	if balance, ok := state["balance"]; ok {
		t.Fatalf("channelState balance = %q, want omitted", balance)
	}
	got := h.row()
	if got.Balance != "10000" || got.OnchainSyncedAt != 0 || got.RefundNonce != 1 {
		t.Fatalf("stored balance=%q onchainSyncedAt=%d refundNonce=%d", got.Balance, got.OnchainSyncedAt, got.RefundNonce)
	}
}

func TestSettleManaged_RefundClosingTheChannelDeletesRowDespitePendingWithdrawal(t *testing.T) {
	h := newHotRefund(t, &channelFields{ChargedCumulativeAmount: "0", SignedMaxClaimable: "0", Balance: "10000"}, nil, nil)
	withPendingWithdrawalRead(t, h, 10_000)
	wait := h.signer.waitForReceipt
	h.signer.waitForReceipt = func(txHash string) (*evm.TransactionReceipt, error) {
		receipt, err := wait(txHash)
		if err != nil {
			return nil, err
		}
		receipt.Logs = append(receipt.Logs, channelClosedReceiptLog(t, h.cfg, h.channelID))
		return receipt, nil
	}

	resp, err := h.settle("6000")
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("refund %+v %v", resp, err)
	}
	state, _ := resp.Extra["channelState"].(map[string]interface{})
	if state["balance"] != "0" || state["totalClaimed"] != "0" || state["withdrawRequestedAt"] != 0 {
		t.Fatalf("channelState = %+v, want a closed channel", state)
	}
	if got, _ := h.inner.Get(context.Background(), h.channelID); got != nil {
		t.Fatalf("expected deleted row, got %+v", got)
	}
}

func TestSettleManagedRefund_KeepsHigherRefundNonce(t *testing.T) {
	fields := unclaimedFields()
	fields.RefundNonce = 5
	h := newHotRefund(t, fields, workerMarker(), nil)
	h.deps.SubmitMode = SubmitModeDirect
	h.deps.AuthorizerSubmitter = h.signer
	_, sig := signRefundConsent(t, h.channelID, "1000", "5", managedNetwork)

	resp, err := SettleManaged(context.Background(), h.deps,
		refundEnvelope(h.cfg, voucherFields(h.channelID, h.charged, dummySig), "1000", "", sig),
		h.reqs, nil, nil)
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("refund %+v %v", resp, err)
	}
	state, _ := resp.Extra["channelState"].(map[string]interface{})
	if state["refundNonce"] != "1" {
		t.Fatalf("channelState refundNonce = %v, want 1", state["refundNonce"])
	}
	if got := h.row(); got.RefundNonce != 5 {
		t.Fatalf("stored refundNonce = %d, want 5", got.RefundNonce)
	}
}

func TestSettleManaged_RefundOnlyCapsPartialAmountAtUnchargedBalance(t *testing.T) {
	h := newHotRefund(t, unclaimedFields(), workerMarker(), nil)
	resp, err := h.settle("9000")
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("refund %+v %v", resp, err)
	}
	if h.refundAmount == nil || h.refundAmount.String() != "5000" {
		t.Fatalf("refund amount = %v, want balance - charged = 5000", h.refundAmount)
	}
}

func TestSettleManaged_RefundWithoutUnchargedBalanceFails(t *testing.T) {
	fields := unclaimedFields()
	fields.ChargedCumulativeAmount = "10000"
	fields.SignedMaxClaimable = "10000"
	h := newHotRefund(t, fields, nil, nil)
	resp, err := h.settle("100")
	if err != nil || resp == nil || resp.Success || resp.ErrorReason != ErrRefundNoBalance {
		t.Fatalf("refund %+v %v", resp, err)
	}
	if len(h.signer.writeFns) != 0 || h.row().PendingClaim != nil {
		t.Fatalf("writes=%v row=%+v", h.signer.writeFns, h.row())
	}
}

func TestSettleManaged_RefundBundlesClaimWhenIdle(t *testing.T) {
	h := newHotRefund(t, unclaimedFields(), nil, nil)
	resp, err := h.settle("5000")
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("refund %+v %v", resp, err)
	}
	if !reflect.DeepEqual(h.signer.writeFns, []string{"multicall"}) {
		t.Fatalf("writes = %v, want one multicall", h.signer.writeFns)
	}
	if got := h.row(); got.PendingClaim != nil || got.ChargeCount != 0 || got.TotalClaimed != "5000" {
		t.Fatalf("after bundled claim: %+v", got)
	}
}

func TestSettleManaged_RefundAttestsChargeCountInMetadata(t *testing.T) {
	h := newHotRefund(t, unclaimedFields(), nil, nil)
	stub := &stubBuilderCode{}
	_, sig := signRefundConsent(h.t, h.channelID, "5000", "0", managedNetwork)
	resp, err := SettleManaged(context.Background(), h.deps,
		refundEnvelope(h.cfg, voucherFields(h.channelID, h.charged, dummySig), "5000", "", sig),
		h.reqs, recordingContext(stub), nil)
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("refund %+v %v", resp, err)
	}
	if counts := stub.chargeCounts(); !reflect.DeepEqual(counts, []uint64{6}) {
		t.Fatalf("counts = %v, want [6]", counts)
	}
	if got := h.row(); got.PendingClaim != nil || got.ChargeCount != 0 {
		t.Fatalf("after bundled claim: %+v", got)
	}
}

func TestSettleManaged_RefundNoOpClaimLegKeepsChargeCountPending(t *testing.T) {
	h := newHotRefund(t, unclaimedFields(), nil, nil)
	orig := h.signer.waitForReceipt
	h.signer.waitForReceipt = func(txHash string) (*evm.TransactionReceipt, error) {
		receipt, err := orig(txHash)
		if receipt == nil {
			return receipt, err
		}
		// The claim leg emitted no Claimed event. Keep the Refunded log.
		return withoutClaimedLogs(receipt), err
	}
	resp, err := h.settle("5000")
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("refund %+v %v", resp, err)
	}
	if got := h.row(); got.PendingClaim != nil || got.ChargeCount != 6 {
		t.Fatalf("a no-op claim leg must keep its count pending: %+v", got)
	}
}

// commitBeforeBegin commits a voucher the first time the refund touches the row.
type commitBeforeBegin struct {
	*storage.InMemoryChannelStorage[*FacilitatorChannel]
	once   sync.Once
	commit func()
}

func (s *commitBeforeBegin) UpdateChannel(ctx context.Context, channelID string, update func(*FacilitatorChannel) *FacilitatorChannel) (*storage.ChannelUpdateResult[*FacilitatorChannel], error) {
	s.once.Do(s.commit)
	return s.InMemoryChannelStorage.UpdateChannel(ctx, channelID, update)
}

func TestSettleManaged_RefundRejectsVoucherCommittedBeforeBegin(t *testing.T) {
	var h *hotRefund
	h = newHotRefund(t, unclaimedFields(), nil, func(inner *storage.InMemoryChannelStorage[*FacilitatorChannel]) storage.ChannelStorage[*FacilitatorChannel] {
		return &commitBeforeBegin{InMemoryChannelStorage: inner, commit: func() {
			commitVoucher(t, inner, h.channelID, "6000", "0xnewer")
		}}
	})
	resp, err := h.settle("5000")
	if err != nil || resp == nil || resp.Success || resp.ErrorReason != ErrCumulativeAmountMismatch {
		t.Fatalf("refund %+v %v", resp, err)
	}
	if len(h.signer.writeFns) != 0 {
		t.Fatalf("writes = %v, want none", h.signer.writeFns)
	}
	if got := h.row(); got.PendingClaim != nil || got.ChargeCount != 7 {
		t.Fatalf("row = %+v", got)
	}
}

func TestSettleManaged_RefundDoesNotLowerConcurrentTotalClaimed(t *testing.T) {
	h := newHotRefund(t, unclaimedFields(), workerMarker(), nil)
	h.onWrite = func() {
		_, err := h.inner.UpdateChannel(context.Background(), h.channelID, func(current *FacilitatorChannel) *FacilitatorChannel {
			next := current.Clone()
			next.TotalClaimed = "4000"
			return next
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	resp, err := h.settle("5000")
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("refund %+v %v", resp, err)
	}
	if got := h.row(); got.TotalClaimed != "4000" {
		t.Fatalf("totalClaimed = %s, want 4000 kept", got.TotalClaimed)
	}
}

const pendingWithdrawAt = 1_700_000_000

func depositSignerWithWithdrawAt(t *testing.T, withdrawAt *int64) *fakeFacilitatorSigner {
	t.Helper()
	signer := depositSignerWithBalances(t, 500, 1500)
	read := signer.readContract
	signer.readContract = func(functionName string, args ...interface{}) (interface{}, error) {
		if functionName == evm.FunctionTryAggregate {
			return multicallChannelStateResult(t, big.NewInt(500), big.NewInt(0), *withdrawAt, big.NewInt(0)), nil
		}
		return read(functionName, args...)
	}
	return signer
}

func TestVerifyManaged_PendingWithdrawalRejectsMirrorsAndRecovers(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	cases := []struct {
		name    string
		charged string
		payload func(t *testing.T) types.PaymentPayload
		signer  func(t *testing.T, withdrawAt *int64) *fakeFacilitatorSigner
	}{
		{
			name:    "voucher",
			charged: "1000",
			payload: func(*testing.T) types.PaymentPayload {
				return voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), "")
			},
			signer: func(t *testing.T, withdrawAt *int64) *fakeFacilitatorSigner {
				rpc := &managedRPC{}
				signer := newManagedSigner(t, rpc)
				read := signer.readContract
				signer.readContract = func(functionName string, args ...interface{}) (interface{}, error) {
					rpc.withdrawAt = *withdrawAt
					return read(functionName, args...)
				}
				return signer
			},
		},
		{
			name:    "deposit",
			charged: "0",
			payload: func(t *testing.T) types.PaymentPayload { return signedManagedDeposit(t, cfg, channelId) },
			signer:  depositSignerWithWithdrawAt,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
				ChargedCumulativeAmount: tc.charged, Balance: "500", ChargeCount: 2,
			}))
			withdrawAt := int64(pendingWithdrawAt)
			signer := tc.signer(t, &withdrawAt)
			deps := boundManagedDeps(t, store, store, auth, signer, channelId)

			resp, err := VerifyManaged(context.Background(), deps, tc.payload(t), managedRequirements(auth.addr), nil)
			if err != nil || resp.IsValid || resp.InvalidReason != ErrWithdrawalPending || pendingIdFrom(resp) != "" {
				t.Fatalf("got %+v %v", resp, err)
			}
			if at, _ := extraNumber(resp.Extra["withdrawRequestedAt"]); at != pendingWithdrawAt {
				t.Fatalf("extra = %+v, want the channel snapshot", resp.Extra)
			}
			got, _ := store.Get(context.Background(), channelId)
			if got.WithdrawRequestedAt != pendingWithdrawAt || got.ChargedCumulativeAmount != tc.charged || got.ChargeCount != 2 {
				t.Fatalf("stored %+v, want only withdrawRequestedAt mirrored", got)
			}
			if held, _ := store.IsHeld(context.Background(), channelId, ""); held {
				t.Fatal("admission lock must be released")
			}
			if signer.writeCalls != 0 {
				t.Fatalf("writes = %v, want none", signer.writeFns)
			}

			withdrawAt = 0
			resp, err = VerifyManaged(context.Background(), deps, tc.payload(t), managedRequirements(auth.addr), nil)
			if err != nil || !resp.IsValid {
				t.Fatalf("after the withdrawal cleared: got %+v %v", resp, err)
			}
		})
	}
}

func TestVerifyManaged_RefundAllowedWithPendingWithdrawal(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))
	reqs := managedRequirements(auth.addr)
	reqs.Amount = "0"

	resp, err := VerifyManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, &managedRPC{withdrawAt: pendingWithdrawAt}), channelId),
		refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "", "", ""), reqs, nil)
	if err != nil || !resp.IsValid {
		t.Fatalf("got %+v %v", resp, err)
	}
	if at, _ := extraNumber(resp.Extra["withdrawRequestedAt"]); at != pendingWithdrawAt {
		t.Fatalf("extra = %+v", resp.Extra)
	}
}

func TestSettleManagedVoucher_UnheldRejectsPendingWithdrawal(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, &managedRPC{withdrawAt: pendingWithdrawAt}), channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), managedRequirements(auth.addr), nil, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrWithdrawalPending {
		t.Fatalf("got %+v %v", resp, err)
	}
	if state, _ := resp.Extra["channelState"].(map[string]interface{}); state["withdrawRequestedAt"] != pendingWithdrawAt {
		t.Fatalf("extra = %+v, want channelState with withdrawRequestedAt=%d", resp.Extra, pendingWithdrawAt)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.WithdrawRequestedAt != pendingWithdrawAt || got.ChargedCumulativeAmount != "1000" {
		t.Fatalf("stored %+v, want the charge rejected and withdrawRequestedAt mirrored", got)
	}
}

func TestSettleManagedVoucher_HeldStaleMirrorRejectsPendingWithdrawal(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, &managedRPC{withdrawAt: pendingWithdrawAt}), channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrWithdrawalPending {
		t.Fatalf("got %+v %v", resp, err)
	}
	if state, _ := resp.Extra["channelState"].(map[string]interface{}); state["withdrawRequestedAt"] != pendingWithdrawAt {
		t.Fatalf("extra = %+v, want channelState with withdrawRequestedAt=%d", resp.Extra, pendingWithdrawAt)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.WithdrawRequestedAt != pendingWithdrawAt || got.ChargedCumulativeAmount != "1000" {
		t.Fatalf("stored %+v, want the charge rejected and withdrawRequestedAt mirrored", got)
	}
}

func TestSettleManagedVoucher_HeldPendingWithdrawalFailsClosedOnReadError(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{WithdrawRequestedAt: pendingWithdrawAt}))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, &managedRPC{readFail: true}), channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	if err != nil || resp == nil || resp.Success || resp.ErrorReason != ErrRpcReadFailed {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrRpcReadFailed)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "1000" || got.WithdrawRequestedAt != pendingWithdrawAt {
		t.Fatalf("stored %+v, want charge rejected and pending withdrawal kept", got)
	}
}

func TestSettleManagedVoucher_HeldStaleBalanceShortfallRejected(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)

	// Onchain balance fell below the new charge (e.g. withdrawal already finalized, so withdrawAt=0).
	signer := newManagedSigner(t, &managedRPC{balance: big.NewInt(1500), totalClaimed: big.NewInt(0)})
	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	if err != nil || resp == nil || resp.Success || resp.ErrorReason != ErrMaxClaimableExceedsBal {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrMaxClaimableExceedsBal)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "1000" {
		t.Fatalf("stored %+v, want charge rejected when onchain balance is insufficient", got)
	}
}

func TestSettleManagedVoucher_HeldFreshInsufficientCachedBalanceRefreshesOnchain(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		Balance:                 "1500",
		ChargedCumulativeAmount: "1000",
		OnchainSyncedAt:         time.Now().UnixMilli() - 1_000,
	}))
	voucher := voucherFields(channelId, "2000", dummySig)
	rpc := &managedRPC{balance: big.NewInt(10_000), totalClaimed: big.NewInt(0)}
	deps := boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId)
	reqs := managedRequirements(auth.addr)

	verified, err := VerifyManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, ""), reqs, nil)
	if err != nil || verified == nil || !verified.IsValid {
		t.Fatalf("verify got %+v %v", verified, err)
	}
	if verified.Extra["balance"] != "10000" {
		t.Fatalf("verify balance = %v, want 10000", verified.Extra["balance"])
	}
	pendingId, _ := verified.Extra["pendingId"].(string)
	if pendingId == "" {
		t.Fatalf("verify missing pendingId: %+v", verified.Extra)
	}

	resp, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, pendingId), reqs, nil, nil)
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("settle got %+v %v, want success", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got == nil || got.ChargedCumulativeAmount != "2000" || got.Balance != "10000" {
		t.Fatalf("stored %+v, want charged=2000 balance=10000", got)
	}
}

func TestSettleManagedVoucher_HeldFreshInsufficientCachedBalanceRpcFailureReturnsRpcError(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		Balance:                 "1500",
		ChargedCumulativeAmount: "1000",
		OnchainSyncedAt:         time.Now().UnixMilli() - 1_000,
	}))
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)

	deps := boundManagedDeps(t, store, store, auth, newManagedSigner(t, &managedRPC{readFail: true}), channelId)
	resp, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	if err != nil || resp == nil || resp.Success || resp.ErrorReason != ErrRpcReadFailed {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrRpcReadFailed)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got == nil || got.ChargedCumulativeAmount != "1000" || got.Balance != "1500" {
		t.Fatalf("stored %+v, want unchanged row on rpc failure", got)
	}
}

func TestSettleManagedDeposit_PendingWithdrawalFailsBeforeBindingOrBroadcast(t *testing.T) {
	auth := managedAuthorizer()
	withdrawAt := int64(pendingWithdrawAt)

	// Unseeded channel with a pending withdrawal fails with ErrWithdrawalPending without binding or broadcasting.
	emptyStore := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	cfgNew := managedIdentityConfig(auth.addr)
	channelIdNew := mustChannelId(t, cfgNew)
	signerNew := depositSignerWithWithdrawAt(t, &withdrawAt)
	depsNew := managedDeps(t, emptyStore, emptyStore, auth, signerNew)

	respNew, err := SettleManaged(context.Background(), depsNew, signedManagedDeposit(t, cfgNew, channelIdNew), managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil || respNew.Success || respNew.ErrorReason != ErrWithdrawalPending {
		t.Fatalf("got %+v %v, want %s", respNew, err, ErrWithdrawalPending)
	}
	if state, _ := respNew.Extra["channelState"].(map[string]interface{}); state["withdrawRequestedAt"] == nil {
		t.Fatalf("extra = %+v, want channelState with withdrawRequestedAt", respNew.Extra)
	}
	if signerNew.writeCalls != 0 {
		t.Fatalf("writes = %v, want no broadcast", signerNew.writeFns)
	}
	if binding, _ := depsNew.DelegatedAuthStore.Get(context.Background(), channelIdNew, managedNetwork); binding != nil {
		t.Fatal("rejected deposit must not bind the channel")
	}

	// Existing bound channel with a pending withdrawal fails with ErrWithdrawalPending and mirrors withdrawRequestedAt.
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{ChargedCumulativeAmount: "0"}))
	signer := depositSignerWithWithdrawAt(t, &withdrawAt)
	deps := boundManagedDeps(t, store, store, auth, signer, channelId)

	resp, err := SettleManaged(context.Background(), deps, signedManagedDeposit(t, cfg, channelId), managedIdentityRequirements(auth.addr), nil, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrWithdrawalPending {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrWithdrawalPending)
	}
	if signer.writeCalls != 0 {
		t.Fatalf("writes = %v, want no broadcast", signer.writeFns)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.WithdrawRequestedAt != pendingWithdrawAt || got.ChargedCumulativeAmount != "0" || got.ChargeCount != 0 {
		t.Fatalf("stored %+v, want the charge rejected and withdrawRequestedAt mirrored", got)
	}
}

func TestVerifyManaged_DelegatedCallerGate(t *testing.T) {
	t.Run("unbound voucher and refund rejected before lock when refundAuthorizer omitted", func(t *testing.T) {
		inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		store := &hookStore{inner: inner}
		auth := managedAuthorizer()
		cfg := managedConfig(auth.addr, "c1")
		channelId := mustChannelId(t, cfg)
		seedManagedChannel(t, inner, storedManagedChannel(cfg, channelId, nil))
		deps := managedDeps(t, store, store, auth, nil)
		reqs := managedRequirements(auth.addr)

		vResp, err := VerifyManaged(context.Background(), deps, voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), reqs, nil)
		if err != nil || vResp.IsValid || vResp.InvalidReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("unbound voucher verify = %+v %v", vResp, err)
		}
		reqs.Amount = "0"
		rResp, err := VerifyManaged(context.Background(), deps, refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "", "", ""), reqs, nil)
		if err != nil || rResp.IsValid || rResp.InvalidReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("unbound refund verify = %+v %v", rResp, err)
		}
		if store.acquireCalls != 0 {
			t.Fatalf("acquireCalls = %d, want 0", store.acquireCalls)
		}
	})

	t.Run("wrong project deposit verify rejected before lock", func(t *testing.T) {
		inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		store := &hookStore{inner: inner}
		auth := managedAuthorizer()
		cfg := managedConfig(auth.addr, "c2")
		channelId := mustChannelId(t, cfg)
		deps := managedDeps(t, store, store, auth, managedDepositSigner(t))
		bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "project-a")
		deps.ResolveCallerIdentity = identityResolver("project-b")

		resp, err := VerifyManaged(context.Background(), deps, signedManagedDeposit(t, cfg, channelId), managedRequirements(auth.addr), nil)
		if err != nil || resp.IsValid || resp.InvalidReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("wrong project deposit verify = %+v %v", resp, err)
		}
		if store.acquireCalls != 0 {
			t.Fatalf("acquireCalls = %d, want 0", store.acquireCalls)
		}
	})

	t.Run("server refundAuthorizer allows unbound but rejects conflicting binding", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		refundAuth := "0x3333333333333333333333333333333333333333"
		cfg := managedConfigWithRefundAuthorizer(t, auth.addr, refundAuth)
		channelId := mustChannelId(t, cfg)
		seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))

		reqs := managedRequirements(auth.addr)
		reqs.Extra["refundAuthorizer"] = refundAuth

		deps := managedDeps(t, store, store, auth, nil)
		deps.ResolveCallerIdentity = identityResolver("project-b")

		okResp, err := VerifyManaged(context.Background(), deps, voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), reqs, nil)
		if err != nil || !okResp.IsValid {
			t.Fatalf("server refundAuthorizer unbound verify = %+v %v, want valid", okResp, err)
		}
		_ = store.Release(context.Background(), channelId, boundAdmissionOwner(pendingIdFrom(okResp), voucherFields(channelId, "2000", dummySig)))

		bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "project-a")
		badResp, err := VerifyManaged(context.Background(), deps, voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), reqs, nil)
		if err != nil || badResp.IsValid || badResp.InvalidReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("server refundAuthorizer conflict verify = %+v %v", badResp, err)
		}
	})

	t.Run("delegated auth store error fails closed", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		cfg := managedConfig(auth.addr, "c3")
		channelId := mustChannelId(t, cfg)
		deps := managedDeps(t, store, store, auth, nil)
		deps.DelegatedAuthStore = failingDelegatedAuth{}

		resp, err := VerifyManaged(context.Background(), deps, voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), managedRequirements(auth.addr), nil)
		if err != nil || resp.IsValid || resp.InvalidReason != ErrVoucherStoreUnavailable {
			t.Fatalf("store error verify = %+v %v", resp, err)
		}
	})
}

func TestSettleManaged_DelegatedCallerGate(t *testing.T) {
	t.Run("wrong project voucher settle rejected without releasing live lock", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		cfg := managedConfig(auth.addr, "c4")
		channelId := mustChannelId(t, cfg)
		seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))
		voucher := voucherFields(channelId, "2000", dummySig)
		acquireBound(t, store, "0xpending", voucher)

		var gotStep DelegatedSettleStep
		deps := managedDeps(t, store, store, auth, nil)
		bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "project-a")
		deps.ResolveCallerIdentity = func(c DelegatedSettleContext) (string, error) {
			gotStep = c.Step
			return "project-b", nil
		}

		resp, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
		if err != nil || resp.Success || resp.ErrorReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("wrong project voucher settle = %+v %v", resp, err)
		}
		if gotStep != DelegatedSettleStepVoucher {
			t.Fatalf("step = %q, want %q", gotStep, DelegatedSettleStepVoucher)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, boundAdmissionOwner("0xpending", voucher)); !held {
			t.Fatal("unauthorized settle must not release legitimate owner's lock")
		}
		got, _ := store.Get(context.Background(), channelId)
		if got.ChargedCumulativeAmount != "1000" {
			t.Fatalf("charged = %q, want 1000", got.ChargedCumulativeAmount)
		}
	})

	t.Run("wrong project cancel rejected without releasing live lock", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		cfg := managedConfig(auth.addr, "c5")
		channelId := mustChannelId(t, cfg)
		voucher := voucherFields(channelId, "2000", dummySig)
		acquireBound(t, store, "0xpending", voucher)

		deps := managedDeps(t, store, store, auth, nil)
		bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "project-a")
		deps.ResolveCallerIdentity = identityResolver("project-b")

		resp, err := SettleManaged(context.Background(), deps, cancelEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
		if err != nil || resp.Success || resp.ErrorReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("wrong project cancel = %+v %v", resp, err)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, boundAdmissionOwner("0xpending", voucher)); !held {
			t.Fatal("unauthorized cancel must not release legitimate owner's lock")
		}
	})

	t.Run("wrong project refund rejected without releasing live lock", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		cfg := managedIdentityConfig(auth.addr)
		channelId := mustChannelId(t, cfg)
		voucher := voucherFields(channelId, "1000", dummySig)
		seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))
		acquireBound(t, store, "0xpending", voucher)

		deps := managedDeps(t, store, store, auth, nil)
		bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "project-a")
		deps.ResolveCallerIdentity = identityResolver("project-b")

		resp, err := SettleManaged(context.Background(), deps,
			refundEnvelope(cfg, voucher, "1000", "0xpending", ""),
			managedIdentityRequirements(auth.addr), nil, nil)
		if err != nil || resp.Success || resp.ErrorReason != ErrRefundAuthorizerSignature {
			t.Fatalf("wrong project refund = %+v %v, want %s", resp, err, ErrRefundAuthorizerSignature)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, boundAdmissionOwner("0xpending", voucher)); !held {
			t.Fatal("unauthorized refund must not release legitimate owner's lock")
		}
	})

	t.Run("wrong project deposit rejected without releasing live lock", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		cfg := managedIdentityConfig(auth.addr)
		channelId := mustChannelId(t, cfg)
		depositEnv := managedDepositEnvelope(cfg, channelId)
		depositEnv.Payload["pendingId"] = "0xpending"
		voucher := voucherFields(channelId, "1000", dummySig)
		acquireBound(t, store, "0xpending", voucher)

		deps := managedDeps(t, store, store, auth, nil)
		bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "project-a")
		deps.ResolveCallerIdentity = identityResolver("project-b")

		resp, err := SettleManaged(context.Background(), deps, depositEnv, managedIdentityRequirements(auth.addr), nil, nil)
		if err != nil || resp.Success || resp.ErrorReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("wrong project deposit = %+v %v, want %s", resp, err, ErrDelegatedSettleUnauthenticated)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, boundAdmissionOwner("0xpending", voucher)); !held {
			t.Fatal("unauthorized deposit must not release legitimate owner's lock")
		}
	})

	t.Run("unbound deposit cancel allowed for authenticated caller", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		cfg := managedConfig(auth.addr, "c6")
		channelId := mustChannelId(t, cfg)
		depositEnv := managedDepositEnvelope(cfg, channelId)
		depositEnv.Payload["cancel"] = true
		depositEnv.Payload["pendingId"] = "0xpending"
		voucher := voucherFields(channelId, "1000", dummySig)
		acquireBound(t, store, "0xpending", voucher)

		deps := managedDeps(t, store, store, auth, nil)
		resp, err := SettleManaged(context.Background(), deps, depositEnv, managedRequirements(auth.addr), nil, nil)
		if err != nil || !resp.Success {
			t.Fatalf("unbound deposit cancel = %+v %v, want success", resp, err)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, ""); held {
			t.Fatal("expected lock released")
		}
	})

	t.Run("bounds rejection from authenticated caller releases live lock", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		cfg := managedConfig(auth.addr, "c7")
		channelId := mustChannelId(t, cfg)
		voucher := voucherFields(channelId, "2000", dummySig)
		acquireBound(t, store, "0xpending", voucher)

		deps := managedDeps(t, store, store, auth, nil)
		bindManagedIdentity(t, deps.DelegatedAuthStore, channelId, "project-a")
		deps.ResolveCallerIdentity = identityResolver("project-a")

		reqs := managedRequirements(auth.addr)
		reqs.Amount = "9999" // exceeds Accepted.Amount ("1000")
		resp, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, "0xpending"), reqs, nil, nil)
		if err != nil || resp.Success || resp.ErrorReason != ErrChargeExceedsSignedCumulative {
			t.Fatalf("bounds rejection = %+v %v, want %s", resp, err, ErrChargeExceedsSignedCumulative)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, boundAdmissionOwner("0xpending", voucher)); held {
			t.Fatal("bounds rejection from authenticated caller must release the admission lock")
		}
	})

	t.Run("unbound managed top-up deposit rejected on verify and settle without adopting channel", func(t *testing.T) {
		auth := managedAuthorizer()
		reqs := managedIdentityRequirements(auth.addr)

		// Case 1: channel already present in voucher store (no delegated binding).
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		cfg := managedConfig(auth.addr, "c8")
		channelId := mustChannelId(t, cfg)
		seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))

		signer := depositSignerWithBalances(t, 1000, 2000)
		deps := managedDeps(t, store, store, auth, signer)
		deps.ResolveCallerIdentity = identityResolver("project-b")
		depositEnv := signedManagedDeposit(t, cfg, channelId)

		vResp, err := VerifyManaged(context.Background(), deps, depositEnv, reqs, nil)
		if err != nil || vResp.IsValid || vResp.InvalidReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("unbound stored top-up verify = %+v %v, want %s", vResp, err, ErrDelegatedSettleUnauthenticated)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, ""); held {
			t.Fatal("unbound stored top-up verify must release lock")
		}
		sResp, err := SettleManaged(context.Background(), deps, depositEnv, reqs, nil, nil)
		if err != nil || sResp.Success || sResp.ErrorReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("unbound stored top-up settle = %+v %v, want %s", sResp, err, ErrDelegatedSettleUnauthenticated)
		}
		if signer.writeCalls != 0 {
			t.Fatalf("unbound stored top-up must not broadcast, writeCalls=%d", signer.writeCalls)
		}
		if binding, _ := deps.DelegatedAuthStore.Get(context.Background(), channelId, managedNetwork); binding != nil {
			t.Fatalf("unbound stored top-up must not adopt channel, got %+v", binding)
		}

		// Case 2: voucher store empty, but onchain channel state is already open (prior > 0).
		emptyStore := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		cfg2 := managedConfig(auth.addr, "c9")
		channelId2 := mustChannelId(t, cfg2)
		signer2 := depositSignerWithBalances(t, 500, 1500)
		deps2 := managedDeps(t, emptyStore, emptyStore, auth, signer2)
		deps2.ResolveCallerIdentity = identityResolver("project-b")
		depositEnv2 := signedManagedDeposit(t, cfg2, channelId2)

		vResp2, err := VerifyManaged(context.Background(), deps2, depositEnv2, reqs, nil)
		if err != nil || vResp2.IsValid || vResp2.InvalidReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("unbound onchain-open top-up verify = %+v %v, want %s", vResp2, err, ErrDelegatedSettleUnauthenticated)
		}
		if held, _ := emptyStore.IsHeld(context.Background(), channelId2, ""); held {
			t.Fatal("unbound onchain-open top-up verify must release lock")
		}
		_, sErr2 := SettleManaged(context.Background(), deps2, depositEnv2, reqs, nil, nil)
		var se *x402.SettleError
		if !errors.As(sErr2, &se) || se.ErrorReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("unbound onchain-open top-up settle err = %v, want %s", sErr2, ErrDelegatedSettleUnauthenticated)
		}
		if signer2.writeCalls != 0 {
			t.Fatalf("unbound onchain-open top-up must not broadcast, writeCalls=%d", signer2.writeCalls)
		}
		if binding, _ := deps2.DelegatedAuthStore.Get(context.Background(), channelId2, managedNetwork); binding != nil {
			t.Fatalf("unbound onchain-open top-up must not adopt channel, got %+v", binding)
		}
	})

	t.Run("spoofed extra.refundAuthorizer cannot bypass requireExisting or release lock on unbound channel", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		// Channel opened without a server refundAuthorizer (raw salt).
		cfg := managedConfig(auth.addr, "ca")
		channelId := mustChannelId(t, cfg)
		seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))

		voucher := voucherFields(channelId, "2000", dummySig)
		owner := boundAdmissionOwner("0xpending", voucher)
		acquireBound(t, store, "0xpending", voucher)

		deps := managedDeps(t, store, store, auth, nil)
		deps.ResolveCallerIdentity = identityResolver("project-b")

		spoofedReqs := managedRequirements(auth.addr)
		spoofedReqs.Extra["refundAuthorizer"] = "0x3333333333333333333333333333333333333333"

		// Cancel with spoofed extra.refundAuthorizer must fail without releasing the lock.
		cancelEnv := voucherEnvelope(cfg, voucher, "0xpending")
		cancelEnv.Payload["cancel"] = true
		cResp, err := SettleManaged(context.Background(), deps, cancelEnv, spoofedReqs, nil, nil)
		if err != nil || cResp.Success || cResp.ErrorReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("spoofed refundAuthorizer cancel = %+v %v, want %s", cResp, err, ErrDelegatedSettleUnauthenticated)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, owner); !held {
			t.Fatal("spoofed refundAuthorizer cancel must not release live admission lock")
		}

		// Deposit-shaped cancel on an existing unbound channel must also fail without releasing the lock.
		depositCancelEnv := managedDepositEnvelope(cfg, channelId)
		depositCancelEnv.Payload["cancel"] = true
		depositCancelEnv.Payload["pendingId"] = "0xpending"
		dcResp, err := SettleManaged(context.Background(), deps, depositCancelEnv, managedRequirements(auth.addr), nil, nil)
		if err != nil || dcResp.Success || dcResp.ErrorReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("deposit-shaped cancel on existing unbound channel = %+v %v, want %s", dcResp, err, ErrDelegatedSettleUnauthenticated)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, owner); !held {
			t.Fatal("deposit-shaped cancel on existing unbound channel must not release live admission lock")
		}

		// Voucher settle with spoofed extra.refundAuthorizer must fail without releasing the lock.
		vResp, err := SettleManaged(context.Background(), deps, voucherEnvelope(cfg, voucher, "0xpending"), spoofedReqs, nil, nil)
		if err != nil || vResp.Success || vResp.ErrorReason != ErrDelegatedSettleUnauthenticated {
			t.Fatalf("spoofed refundAuthorizer voucher = %+v %v, want %s", vResp, err, ErrDelegatedSettleUnauthenticated)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, owner); !held {
			t.Fatal("spoofed refundAuthorizer voucher must not release live admission lock")
		}

		// Refund settle with spoofed extra.refundAuthorizer must fail without releasing the lock.
		rResp, err := SettleManaged(context.Background(), deps, refundEnvelope(cfg, voucher, "1000", "", "0xpending"), spoofedReqs, nil, nil)
		if err != nil || rResp.Success || rResp.ErrorReason != ErrRefundAuthorizerMismatch {
			t.Fatalf("spoofed refundAuthorizer refund = %+v %v, want %s", rResp, err, ErrRefundAuthorizerMismatch)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, owner); !held {
			t.Fatal("spoofed refundAuthorizer refund must not release live admission lock")
		}
	})
}

func upfrontRequirements(authorizer string) types.PaymentRequirements {
	reqs := managedRequirements(authorizer)
	reqs.Extra["paymentFlow"] = string(x402.PaymentFlowUpfront)
	return reqs
}

// upfrontCancelRequirements is what the server sends on cancel: the route with amount zeroed.
func upfrontCancelRequirements(authorizer string) types.PaymentRequirements {
	reqs := upfrontRequirements(authorizer)
	reqs.Amount = "0"
	return reqs
}

// testCommitStamp is the LastRequestTimestamp of a seeded charged row, and the
// cancelCommitStamp rollbackEnvelope names.
const testCommitStamp int64 = 1_700_000_000_000

// withCancel turns a charge payload into the server's rollback cancel of the commit
// stamped commitStamp. Rollback consent comes from the caller identity unless a
// cancelAuthorizerSignature is added.
func withCancel(payload types.PaymentPayload, commitStamp string) types.PaymentPayload {
	m := copyExtra(payload.Payload)
	m["cancel"] = true
	m["cancelAction"] = batchsettlement.CancelActionRollback
	m["cancelCommitStamp"] = commitStamp
	return managedEnvelope(m)
}

func rollbackEnvelope(cfg batchsettlement.ChannelConfig, voucher batchsettlement.BatchSettlementVoucherFields) types.PaymentPayload {
	return withCancel(voucherEnvelope(cfg, voucher, ""), strconv.FormatInt(testCommitStamp, 10))
}

func TestSettleManaged_UpfrontVoucherWithoutPendingIdVerifiesAndCommits(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	rpc := &managedRPC{}
	deps := boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId)

	resp, err := SettleManaged(context.Background(), deps,
		voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), upfrontRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if rpc.tryAggregate != 1 {
		t.Fatalf("tryAggregate = %d, want the voucher re-verified onchain", rpc.tryAggregate)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "2000" || got.ChargeCount != 1 {
		t.Fatalf("stored %+v", got)
	}
}

func TestSettleManaged_UpfrontVoucherSkipsOnchainWhenCachedEOAFresh(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	synced := time.Now().UnixMilli()
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		Balance:         "10000",
		TotalClaimed:    "0",
		OnchainSyncedAt: synced,
	}))
	sig := eoaVoucherSignature(t, channelId, "2000", managedNetwork)
	rpc := &managedRPC{balance: bigInt(7777)}
	deps := boundManagedDeps(t, store, store, auth, chainIdFailingSigner{newManagedSigner(t, rpc)}, channelId)

	resp, err := SettleManaged(context.Background(), deps,
		voucherEnvelope(cfg, voucherFields(channelId, "2000", sig), ""), upfrontRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if rpc.tryAggregate != 0 || got.Balance != "10000" || got.OnchainSyncedAt != synced || got.ChargedCumulativeAmount != "2000" || got.ChargeCount != 1 {
		t.Fatalf("tryAggregate=%d stored=%+v", rpc.tryAggregate, got)
	}
}

func TestSettleManaged_UpfrontVoucherStaleCacheReadsOnchainAndSkipsTypedData(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	sig := eoaVoucherSignature(t, channelId, "2000", managedNetwork)
	rpc := &managedRPC{balance: bigInt(7777)}
	deps := boundManagedDeps(t, store, store, auth, chainIdFailingSigner{newManagedSigner(t, rpc)}, channelId)

	before := time.Now().UnixMilli()
	resp, err := SettleManaged(context.Background(), deps,
		voucherEnvelope(cfg, voucherFields(channelId, "2000", sig), ""), upfrontRequirements(auth.addr), nil, nil)
	after := time.Now().UnixMilli()
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if rpc.tryAggregate != 1 || got.Balance != "7777" || got.OnchainSyncedAt < before || got.OnchainSyncedAt > after || got.ChargedCumulativeAmount != "2000" {
		t.Fatalf("tryAggregate=%d stored=%+v", rpc.tryAggregate, got)
	}
}

func TestSettleManaged_UpfrontVoucherCacheBypassesReadOnchain(t *testing.T) {
	zero := int64(0)
	cases := []struct {
		name              string
		payerAuthorizer   string
		withdrawRequested int
		ttlMs             *int64
	}{
		{name: "zero ttl", payerAuthorizer: managedPayer, ttlMs: &zero},
		{name: "pending withdrawal", payerAuthorizer: managedPayer, withdrawRequested: 77},
		{name: "smart wallet", payerAuthorizer: zeroAddress},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			auth := managedAuthorizer()
			cfg := managedConfig(auth.addr, "00")
			cfg.PayerAuthorizer = tc.payerAuthorizer
			channelId := mustChannelId(t, cfg)
			seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
				OnchainSyncedAt:     time.Now().UnixMilli() - 1_000,
				WithdrawRequestedAt: tc.withdrawRequested,
			}))
			sig := dummySig
			if tc.payerAuthorizer == managedPayer {
				sig = eoaVoucherSignature(t, channelId, "2000", managedNetwork)
			}
			rpc := &managedRPC{balance: bigInt(7777)}
			deps := boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId)
			deps.OnchainStateTtlMs = tc.ttlMs

			resp, err := SettleManaged(context.Background(), deps,
				voucherEnvelope(cfg, voucherFields(channelId, "2000", sig), ""), upfrontRequirements(auth.addr), nil, nil)
			if err != nil || !resp.Success {
				t.Fatalf("got %+v %v", resp, err)
			}
			got, _ := store.Get(context.Background(), channelId)
			if rpc.tryAggregate != 1 || got.Balance != "7777" || got.ChargedCumulativeAmount != "2000" {
				t.Fatalf("tryAggregate=%d stored=%+v", rpc.tryAggregate, got)
			}
		})
	}
}

func TestSettleManaged_UpfrontForgedEOARejectedBeforeAcquire(t *testing.T) {
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	store := &hookStore{inner: inner, acquireErr: errors.New("lock store down")}
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, inner, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: time.Now().UnixMilli()}))
	forged := voucherFields(channelId, "2000", eoaVoucherSignature(t, channelId, "1000", managedNetwork))
	rpc := &managedRPC{}

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId),
		voucherEnvelope(cfg, forged, ""), upfrontRequirements(auth.addr), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrVoucherSignatureInvalid || rpc.tryAggregate != 0 {
		t.Fatalf("got %+v tryAggregate=%d", resp, rpc.tryAggregate)
	}
}

func TestSettleManaged_UpfrontVoucherFreshInsufficientCachedBalanceRefreshesOnchain(t *testing.T) {
	cases := []struct {
		name           string
		onchainBalance int64
		wantSuccess    bool
		wantReason     string
		wantBalance    string
		wantCharged    string
	}{
		{name: "topup succeeds", onchainBalance: 10000, wantSuccess: true, wantBalance: "10000", wantCharged: "2000"},
		{name: "shortfall rejects", onchainBalance: 1500, wantSuccess: false, wantReason: ErrMaxClaimableExceedsBal, wantBalance: "1500", wantCharged: "1000"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			auth := managedAuthorizer()
			cfg := managedConfig(auth.addr, "00")
			cfg.PayerAuthorizer = managedPayer
			channelId := mustChannelId(t, cfg)
			seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
				Balance:                 "1500",
				ChargedCumulativeAmount: "1000",
				OnchainSyncedAt:         time.Now().UnixMilli() - 1_000,
			}))
			sig := eoaVoucherSignature(t, channelId, "2000", managedNetwork)
			rpc := &managedRPC{balance: bigInt(tc.onchainBalance)}
			deps := boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId)

			resp, err := SettleManaged(context.Background(), deps,
				voucherEnvelope(cfg, voucherFields(channelId, "2000", sig), ""), upfrontRequirements(auth.addr), nil, nil)
			if err != nil || resp.Success != tc.wantSuccess || resp.ErrorReason != tc.wantReason {
				t.Fatalf("got %+v %v, want success=%v reason=%q", resp, err, tc.wantSuccess, tc.wantReason)
			}
			got, _ := store.Get(context.Background(), channelId)
			if rpc.tryAggregate == 0 || got.Balance != tc.wantBalance || got.ChargedCumulativeAmount != tc.wantCharged {
				t.Fatalf("tryAggregate=%d stored=%+v", rpc.tryAggregate, got)
			}
		})
	}
}

func TestSettleManaged_UpfrontVoucherFreshBelowClaimedRejectsWithoutRPC(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		Balance:                 "10000",
		TotalClaimed:            "5000",
		ChargedCumulativeAmount: "5000",
		SignedMaxClaimable:      "5000",
		OnchainSyncedAt:         time.Now().UnixMilli(),
	}))
	sig := eoaVoucherSignature(t, channelId, "2000", managedNetwork)
	rpc := &managedRPC{}
	deps := boundManagedDeps(t, store, store, auth, newManagedSigner(t, rpc), channelId)

	resp, err := SettleManaged(context.Background(), deps,
		voucherEnvelope(cfg, voucherFields(channelId, "2000", sig), ""), upfrontRequirements(auth.addr), nil, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrMaxClaimableTooLow {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrMaxClaimableTooLow)
	}
	if rpc.tryAggregate != 0 {
		t.Fatalf("tryAggregate = %d, want 0", rpc.tryAggregate)
	}
	if extraString(extraMap(resp, "channelState"), "chargedCumulativeAmount") != "5000" ||
		extraString(extraMap(resp, "voucherState"), "signedMaxClaimable") != "5000" {
		t.Fatalf("extra = %+v, want stored channelState and voucherState", resp.Extra)
	}
}

func TestSettleManaged_UpfrontVoucherMismatchReturnsCorrectiveExtras(t *testing.T) {
	cases := []struct {
		name         string
		rpc          *managedRPC
		maxClaimable string
		wantReason   string
	}{
		{name: "watermark mismatch", rpc: &managedRPC{}, maxClaimable: "3000", wantReason: ErrCumulativeAmountMismatch},
		{name: "below claimed", rpc: &managedRPC{totalClaimed: bigInt(5000)}, maxClaimable: "3000", wantReason: ErrMaxClaimableTooLow},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			auth := managedAuthorizer()
			cfg := managedConfig(auth.addr, "00")
			channelId := mustChannelId(t, cfg)
			seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
			deps := boundManagedDeps(t, store, store, auth, newManagedSigner(t, tc.rpc), channelId)

			resp, err := SettleManaged(context.Background(), deps,
				voucherEnvelope(cfg, voucherFields(channelId, tc.maxClaimable, dummySig), ""), upfrontRequirements(auth.addr), nil, nil)
			if err != nil || resp.Success || resp.ErrorReason != tc.wantReason {
				t.Fatalf("got %+v %v, want %s", resp, err, tc.wantReason)
			}
			if resp.Payer != strings.ToLower(cfg.Payer) {
				t.Fatalf("payer = %q", resp.Payer)
			}
			if extraString(extraMap(resp, "channelState"), "chargedCumulativeAmount") != "1000" ||
				extraString(extraMap(resp, "voucherState"), "signedMaxClaimable") != "1000" ||
				extraString(extraMap(resp, "voucherState"), "signature") != dummySig {
				t.Fatalf("extra = %+v, want stored channelState and voucherState", resp.Extra)
			}
			got, _ := store.Get(context.Background(), channelId)
			if got.ChargedCumulativeAmount != "1000" || got.ChargeCount != 0 {
				t.Fatalf("stored %+v, want unchanged", got)
			}
		})
	}
}

func TestSettleManagedDeposit_UpfrontMismatchRejectsBeforeBroadcast(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "0b")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{ChargedCumulativeAmount: "500"}))
	signer := depositSignerWithBalances(t, 10000, 11000)
	writes := 0
	write := signer.writeContract
	signer.writeContract = func(functionName string, args ...interface{}) (string, error) {
		writes++
		return write(functionName, args...)
	}

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		signedManagedDeposit(t, cfg, channelId), upfrontRequirements(auth.addr), nil, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrCumulativeAmountMismatch {
		t.Fatalf("got %+v %v", resp, err)
	}
	if writes != 0 || resp.Transaction != "" {
		t.Fatalf("writes=%d tx=%q, want no broadcast", writes, resp.Transaction)
	}
	if extraString(extraMap(resp, "channelState"), "chargedCumulativeAmount") != "500" ||
		extraString(extraMap(resp, "voucherState"), "signedMaxClaimable") != "1000" {
		t.Fatalf("extra = %+v, want stored channelState and voucherState", resp.Extra)
	}
}

func TestSettleManagedDeposit_UpfrontColdMismatchRejectsBeforeBroadcast(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "0c")
	channelId := mustChannelId(t, cfg)
	signer := depositSignerWithBalances(t, 0, 10000)
	writes := 0
	write := signer.writeContract
	signer.writeContract = func(functionName string, args ...interface{}) (string, error) {
		writes++
		return write(functionName, args...)
	}

	payload := signedManagedDeposit(t, cfg, channelId)
	voucherMap := payload.Payload["voucher"].(map[string]interface{})
	voucherMap["maxClaimableAmount"] = "5000"

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, signer, channelId),
		payload, upfrontRequirements(auth.addr), nil, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrCumulativeAmountMismatch {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrCumulativeAmountMismatch)
	}
	if writes != 0 || resp.Transaction != "" {
		t.Fatalf("writes=%d tx=%q, want no broadcast", writes, resp.Transaction)
	}
	if extraString(extraMap(resp, "channelState"), "chargedCumulativeAmount") != "0" {
		t.Fatalf("extra = %+v, want onchain totalClaimed 0", resp.Extra)
	}
}

func TestSettleManaged_UpfrontConcurrentVoucherReturnsChannelBusy(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "0d")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{ChargedCumulativeAmount: "1000"}))
	if acquired, err := store.Acquire(context.Background(), channelId, "other-holder", 60_000); err != nil || !acquired {
		t.Fatalf("acquire: %v %v", acquired, err)
	}

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), upfrontRequirements(auth.addr), nil, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrChannelBusy {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrChannelBusy)
	}
}

func TestSettleManaged_UpfrontFixedPriceRejectsActualBelowAccepted(t *testing.T) {
	auth := managedAuthorizer()
	reqs := upfrontRequirements(auth.addr)
	reqs.Amount = "500"

	t.Run("voucher", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		cfg := managedConfig(auth.addr, "00")
		channelId := mustChannelId(t, cfg)
		seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, nil))
		resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
			voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), reqs, nil, nil)
		if err != nil || resp.Success || resp.ErrorReason != ErrInvalidPayload {
			t.Fatalf("got %+v %v", resp, err)
		}
		if got, _ := store.Get(context.Background(), channelId); got.ChargedCumulativeAmount != "1000" {
			t.Fatalf("stored %+v, want unchanged", got)
		}
	})

	t.Run("deposit", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		cfg := managedConfig(auth.addr, "0c")
		channelId := mustChannelId(t, cfg)
		signer := depositSignerWithBalances(t, 0, 1000)
		writes := 0
		write := signer.writeContract
		signer.writeContract = func(functionName string, args ...interface{}) (string, error) {
			writes++
			return write(functionName, args...)
		}
		resp, err := SettleManaged(context.Background(), managedDeps(t, store, store, auth, signer),
			signedManagedDeposit(t, cfg, channelId), reqs, nil, nil)
		if err != nil || resp.Success || resp.ErrorReason != ErrInvalidPayload || writes != 0 {
			t.Fatalf("got %+v %v writes=%d", resp, err, writes)
		}
	})
}

func TestSettleManaged_UpfrontCancelRevertsVoucherCharge(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	deps := boundManagedDeps(t, store, store, auth, nil, channelId)
	payload := voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), "")

	settled, err := SettleManaged(context.Background(), deps, payload, upfrontRequirements(auth.addr), nil, nil)
	if err != nil || !settled.Success {
		t.Fatalf("settle: %+v %v", settled, err)
	}
	committed, _ := store.Get(context.Background(), channelId)
	if stamp := extraString(settled.Extra, "commitStamp"); stamp != strconv.FormatInt(committed.LastRequestTimestamp, 10) {
		t.Fatalf("commitStamp = %q, want the committed row's %d", stamp, committed.LastRequestTimestamp)
	}

	resp, err := SettleManaged(context.Background(), deps, withCancel(payload, extraString(settled.Extra, "commitStamp")), upfrontCancelRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("cancel: %+v %v", resp, err)
	}
	if resp.Transaction != "" || resp.Amount != "" || resp.Payer != strings.ToLower(cfg.Payer) {
		t.Fatalf("cancel receipt = %+v", resp)
	}
	if extraString(resp.Extra, "chargedAmount") != "0" ||
		extraString(extraMap(resp, "channelState"), "chargedCumulativeAmount") != "1000" ||
		extraInt(resp, "chargeCount") != 0 {
		t.Fatalf("cancel extra = %+v", resp.Extra)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "1000" || got.ChargeCount != 0 {
		t.Fatalf("stored %+v, want charge rolled back", got)
	}
}

func TestSettleManaged_UpfrontCancelFloorsChargeCountAtZero(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "2000", SignedMaxClaimable: "2000", LastRequestTimestamp: testCommitStamp,
	}))

	resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
		rollbackEnvelope(cfg, voucherFields(channelId, "2000", dummySig)), upfrontCancelRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success || extraInt(resp, "chargeCount") != 0 {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "1000" || got.ChargeCount != 0 {
		t.Fatalf("stored %+v", got)
	}
}

func TestSettleManaged_UpfrontCancelRevertsDepositAndKeepsEscrow(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "0d")
	channelId := mustChannelId(t, cfg)
	deps := managedDeps(t, store, store, auth, depositSignerWithBalances(t, 0, 1000))
	payload := signedManagedDeposit(t, cfg, channelId)

	settled, err := SettleManaged(context.Background(), deps, payload, upfrontRequirements(auth.addr), nil, nil)
	if err != nil || !settled.Success || settled.Transaction != successTxHash {
		t.Fatalf("settle: %+v %v", settled, err)
	}
	resp, err := SettleManaged(context.Background(), deps, withCancel(payload, extraString(settled.Extra, "commitStamp")), upfrontCancelRequirements(auth.addr), nil, nil)
	if err != nil || !resp.Success {
		t.Fatalf("cancel: %+v %v", resp, err)
	}
	if resp.Transaction != "" || resp.Amount != "" {
		t.Fatalf("cancel receipt tx=%q amount=%q, want the resource server to fill the deposit funds", resp.Transaction, resp.Amount)
	}
	if extraString(resp.Extra, "chargedAmount") != "0" ||
		extraString(extraMap(resp, "channelState"), "chargedCumulativeAmount") != "0" ||
		extraInt(resp, "chargeCount") != 0 {
		t.Fatalf("cancel extra = %+v", resp.Extra)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "0" || got.ChargeCount != 0 || got.Balance != "1000" {
		t.Fatalf("stored %+v, want charge rolled back and escrow kept", got)
	}
}

func TestSettleManaged_UpfrontCancelRejectsWhenNotRevertible(t *testing.T) {
	cases := []struct {
		name   string
		stored channelFields
	}{
		{name: "concurrent advance", stored: channelFields{ChargedCumulativeAmount: "3000", SignedMaxClaimable: "3000", Signature: "0xlater", ChargeCount: 2, LastRequestTimestamp: testCommitStamp + 1}},
		{name: "replayed cancel", stored: channelFields{ChargedCumulativeAmount: "1000", SignedMaxClaimable: "2000", ChargeCount: 1, LastRequestTimestamp: testCommitStamp + 1}},
		{name: "already claimed", stored: channelFields{ChargedCumulativeAmount: "2000", SignedMaxClaimable: "2000", TotalClaimed: "1500", ChargeCount: 1, LastRequestTimestamp: testCommitStamp}},
		{name: "same voucher committed again after a rollback", stored: channelFields{ChargedCumulativeAmount: "2000", SignedMaxClaimable: "2000", ChargeCount: 1, LastRequestTimestamp: testCommitStamp + 2}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			auth := managedAuthorizer()
			cfg := managedConfig(auth.addr, "00")
			channelId := mustChannelId(t, cfg)
			fields := tc.stored
			seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &fields))
			before, _ := store.Get(context.Background(), channelId)

			resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
				rollbackEnvelope(cfg, voucherFields(channelId, "2000", dummySig)), upfrontCancelRequirements(auth.addr), nil, nil)
			if err != nil || resp.Success || resp.ErrorReason != ErrChargeNotRevertible {
				t.Fatalf("got %+v %v, want %s", resp, err, ErrChargeNotRevertible)
			}
			if resp.Payer != strings.ToLower(cfg.Payer) {
				t.Fatalf("payer = %q", resp.Payer)
			}
			got, _ := store.Get(context.Background(), channelId)
			if got.ChargedCumulativeAmount != before.ChargedCumulativeAmount || got.ChargeCount != before.ChargeCount {
				t.Fatalf("stored %+v, want unchanged from %+v", got, before)
			}
		})
	}
}

func TestSettleManaged_AuthorizationCancelLeavesChargeUntouched(t *testing.T) {
	t.Run("with pendingId releases the lock", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		cfg := managedConfig(auth.addr, "00")
		channelId := mustChannelId(t, cfg)
		seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
			ChargedCumulativeAmount: "2000", SignedMaxClaimable: "2000", ChargeCount: 1,
		}))
		voucher := voucherFields(channelId, "2000", dummySig)
		acquireBound(t, store, "0xpending", voucher)
		reqs := managedRequirements(auth.addr)
		reqs.Amount = "0"

		resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
			cancelEnvelope(cfg, voucher, "0xpending"), reqs, nil, nil)
		if err != nil || !resp.Success || resp.Extra != nil {
			t.Fatalf("got %+v %v", resp, err)
		}
		if held, _ := store.IsHeld(context.Background(), channelId, ""); held {
			t.Fatal("expected released")
		}
		got, _ := store.Get(context.Background(), channelId)
		if got.ChargedCumulativeAmount != "2000" || got.ChargeCount != 1 {
			t.Fatalf("stored %+v, want unchanged", got)
		}
	})

	t.Run("without pendingId is rejected", func(t *testing.T) {
		store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
		auth := managedAuthorizer()
		cfg := managedConfig(auth.addr, "00")
		channelId := mustChannelId(t, cfg)
		seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
			ChargedCumulativeAmount: "2000", SignedMaxClaimable: "2000", ChargeCount: 1,
		}))
		reqs := managedRequirements(auth.addr)
		reqs.Amount = "0"

		resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId),
			cancelEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), reqs, nil, nil)
		if err != nil || resp.Success || resp.ErrorReason != ErrInvalidPayload {
			t.Fatalf("got %+v %v, want %s", resp, err, ErrInvalidPayload)
		}
		got, _ := store.Get(context.Background(), channelId)
		if got.ChargedCumulativeAmount != "2000" || got.ChargeCount != 1 {
			t.Fatalf("stored %+v, want unchanged", got)
		}
	})
}

type failingGetChannelStore struct {
	*storage.InMemoryChannelStorage[*FacilitatorChannel]
}

func (failingGetChannelStore) Get(context.Context, string) (*FacilitatorChannel, error) {
	return nil, errors.New("store read down")
}

func TestSettleManaged_UpfrontVoucherStorageReadFailureReturnsUnavailable(t *testing.T) {
	mem := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	cfg.PayerAuthorizer = managedPayer
	channelId := mustChannelId(t, cfg)
	sig := eoaVoucherSignature(t, channelId, "2000", managedNetwork)
	rpc := &managedRPC{balance: bigInt(10000)}
	deps := boundManagedDeps(t, failingGetChannelStore{mem}, mem, auth, newManagedSigner(t, rpc), channelId)

	resp, err := SettleManaged(context.Background(), deps,
		voucherEnvelope(cfg, voucherFields(channelId, "2000", sig), ""), upfrontRequirements(auth.addr), nil, nil)
	if err != nil || resp == nil || resp.Success || resp.ErrorReason != ErrVoucherStoreUnavailable {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrVoucherStoreUnavailable)
	}
	if rpc.tryAggregate != 0 {
		t.Fatalf("tryAggregate = %d, want 0", rpc.tryAggregate)
	}
}

func TestSettleManaged_HeldVoucherStorageReadFailureReturnsUnavailable(t *testing.T) {
	mem := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, mem, "0xpending", voucher)
	rpc := &managedRPC{balance: bigInt(10000)}
	deps := boundManagedDeps(t, failingGetChannelStore{mem}, mem, auth, newManagedSigner(t, rpc), channelId)

	resp, err := SettleManaged(context.Background(), deps,
		voucherEnvelope(cfg, voucher, "0xpending"), managedRequirements(auth.addr), nil, nil)
	if err != nil || resp == nil || resp.Success || resp.ErrorReason != ErrVoucherStoreUnavailable {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrVoucherStoreUnavailable)
	}
	if rpc.tryAggregate != 0 {
		t.Fatalf("tryAggregate = %d, want 0", rpc.tryAggregate)
	}
}
