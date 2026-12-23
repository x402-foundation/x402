package facilitator

import (
	"context"
	"encoding/hex"
	"errors"
	"math/big"
	"strconv"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/crypto"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
	"github.com/x402-foundation/x402/go/v2/types"
)

// signCancelCharge signs the CancelCharge digest the way a server-owned refund authorizer does.
func signCancelCharge(t *testing.T, keyHex, channelId, maxClaimable, amount string, commitStamp int64, network string) string {
	t.Helper()
	key, err := crypto.HexToECDSA(keyHex)
	if err != nil {
		t.Fatal(err)
	}
	chainID, err := evm.GetEvmChainId(network)
	if err != nil {
		t.Fatal(err)
	}
	maxClaimableInt, _ := new(big.Int).SetString(maxClaimable, 10)
	amountInt, _ := new(big.Int).SetString(amount, 10)
	hash, err := evm.HashTypedData(
		batchsettlement.GetBatchSettlementEip712Domain(chainID),
		batchsettlement.CancelChargeTypes,
		"CancelCharge",
		map[string]interface{}{
			"channelId":          channelId,
			"maxClaimableAmount": maxClaimableInt,
			"amount":             amountInt,
			"commitStamp":        big.NewInt(commitStamp),
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := crypto.Sign(hash, key)
	if err != nil {
		t.Fatal(err)
	}
	sig[64] += 27
	return "0x" + hex.EncodeToString(sig)
}

func withCancelSignature(payload types.PaymentPayload, signature string) types.PaymentPayload {
	m := copyExtra(payload.Payload)
	m["cancelAuthorizerSignature"] = signature
	out := managedEnvelope(m)
	out.Accepted = payload.Accepted
	return out
}

// chargedChannel seeds a channel whose tail charge (maxClaimable 2000, price 1000), committed
// at testCommitStamp, a rollback targets.
func chargedChannel(t *testing.T, cfg batchsettlement.ChannelConfig, channelId string) *storage.InMemoryChannelStorage[*FacilitatorChannel] {
	t.Helper()
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "2000", SignedMaxClaimable: "2000", ChargeCount: 1, LastRequestTimestamp: testCommitStamp,
	}))
	return store
}

func assertChargeUnchanged(t *testing.T, store *storage.InMemoryChannelStorage[*FacilitatorChannel], channelId string) {
	t.Helper()
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargedCumulativeAmount != "2000" || got.ChargeCount != 1 {
		t.Fatalf("stored %+v, want the charge untouched", got)
	}
}

func TestParseManagedCancel_ActionFieldCombinations(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	voucher := voucherFields(channelId, "2000", dummySig)

	mutate := func(payload types.PaymentPayload, edit func(map[string]interface{})) types.PaymentPayload {
		m := copyExtra(payload.Payload)
		edit(m)
		out := managedEnvelope(m)
		out.Accepted = payload.Accepted
		return out
	}
	cases := []struct {
		name    string
		payload types.PaymentPayload
		reqs    types.PaymentRequirements
		want    string
	}{
		{"unknown action", mutate(cancelEnvelope(cfg, voucher, "0xpending"), func(m map[string]interface{}) { m["cancelAction"] = "refund" }), managedRequirements(auth.addr), ErrInvalidPayload},
		{"non-string action", mutate(cancelEnvelope(cfg, voucher, "0xpending"), func(m map[string]interface{}) { m["cancelAction"] = 1 }), managedRequirements(auth.addr), ErrInvalidPayload},
		{"release without pendingId", mutate(cancelEnvelope(cfg, voucher, ""), func(m map[string]interface{}) { m["cancelAction"] = "release" }), managedRequirements(auth.addr), ErrInvalidPayload},
		{"release carrying a consent signature", mutate(cancelEnvelope(cfg, voucher, "0xpending"), func(m map[string]interface{}) { m["cancelAuthorizerSignature"] = "0xaa" }), managedRequirements(auth.addr), ErrInvalidPayload},
		{"release carrying a commitStamp", mutate(cancelEnvelope(cfg, voucher, "0xpending"), func(m map[string]interface{}) { m["cancelCommitStamp"] = "1" }), managedRequirements(auth.addr), ErrInvalidPayload},
		{"rollback without a commitStamp", mutate(rollbackEnvelope(cfg, voucher), func(m map[string]interface{}) { delete(m, "cancelCommitStamp") }), upfrontCancelRequirements(auth.addr), ErrInvalidPayload},
		{"rollback with a non-string commitStamp", mutate(rollbackEnvelope(cfg, voucher), func(m map[string]interface{}) { m["cancelCommitStamp"] = testCommitStamp }), upfrontCancelRequirements(auth.addr), ErrInvalidPayload},
		{"rollback with a zero commitStamp", mutate(rollbackEnvelope(cfg, voucher), func(m map[string]interface{}) { m["cancelCommitStamp"] = "0" }), upfrontCancelRequirements(auth.addr), ErrInvalidPayload},
		{"rollback with a non-canonical commitStamp", mutate(rollbackEnvelope(cfg, voucher), func(m map[string]interface{}) { m["cancelCommitStamp"] = "0" + strconv.FormatInt(testCommitStamp, 10) }), upfrontCancelRequirements(auth.addr), ErrInvalidPayload},
		{"rollback with an out-of-range commitStamp", mutate(rollbackEnvelope(cfg, voucher), func(m map[string]interface{}) { m["cancelCommitStamp"] = "18446744073709551616" }), upfrontCancelRequirements(auth.addr), ErrInvalidPayload},
		{"rollback carrying a pendingId", mutate(rollbackEnvelope(cfg, voucher), func(m map[string]interface{}) { m["pendingId"] = "0xpending" }), upfrontCancelRequirements(auth.addr), ErrInvalidPayload},
		{"rollback carrying an empty pendingId", mutate(rollbackEnvelope(cfg, voucher), func(m map[string]interface{}) { m["pendingId"] = "" }), upfrontCancelRequirements(auth.addr), ErrInvalidPayload},
		{"rollback carrying a non-string pendingId", mutate(rollbackEnvelope(cfg, voucher), func(m map[string]interface{}) { m["pendingId"] = 123 }), upfrontCancelRequirements(auth.addr), ErrInvalidPayload},
		{"rollback under the authorization flow", rollbackEnvelope(cfg, voucher), managedRequirements(auth.addr), ErrInvalidPayload},
		{"rollback of a refund payload", mutate(refundEnvelope(cfg, voucher, "100", "", ""), func(m map[string]interface{}) {
			m["cancel"] = true
			m["cancelAction"] = "rollback"
		}), upfrontCancelRequirements(auth.addr), ErrInvalidPayload},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := chargedChannel(t, cfg, channelId)
			resp, err := SettleManaged(context.Background(), boundManagedDeps(t, store, store, auth, nil, channelId), tc.payload, tc.reqs, nil, nil)
			if err != nil || resp.Success || resp.ErrorReason != tc.want {
				t.Fatalf("got %+v %v, want %s", resp, err, tc.want)
			}
			assertChargeUnchanged(t, store, channelId)
		})
	}
}

func TestVerifyManaged_RejectsClientCancelFields(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	for _, field := range []string{"cancel", "cancelAction", "cancelAuthorizerSignature", "cancelCommitStamp"} {
		t.Run(field, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			m := copyExtra(voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "").Payload)
			m[field] = "rollback"
			resp, err := VerifyManaged(context.Background(), managedDeps(t, store, store, auth, nil), managedEnvelope(m), upfrontRequirements(auth.addr), nil)
			if err != nil || resp.IsValid || resp.InvalidReason != ErrUnexpectedCancel {
				t.Fatalf("got %+v %v", resp, err)
			}
		})
	}
}

func TestSettleManaged_RejectsStrayCancelFieldsWithoutCancelTrue(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	cases := []struct {
		name  string
		field string
		value interface{}
	}{
		{"cancel false", "cancel", false},
		{"cancelAction without cancel", "cancelAction", "rollback"},
		{"cancelAuthorizerSignature without cancel", "cancelAuthorizerSignature", "0xaa"},
		{"cancelCommitStamp without cancel", "cancelCommitStamp", "1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			m := copyExtra(voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "").Payload)
			m[tc.field] = tc.value
			resp, err := SettleManaged(context.Background(), managedDeps(t, store, store, auth, nil), managedEnvelope(m), upfrontRequirements(auth.addr), nil, nil)
			if err != nil || resp.Success || resp.ErrorReason != ErrInvalidPayload {
				t.Fatalf("got %+v %v, want %s", resp, err, ErrInvalidPayload)
			}
		})
	}
}

// The rollback decrement is read from payload.accepted.amount, which the payer controls.
// Without the server's consent over that amount, a payer could zero its own charge.
func TestSettleManaged_UpfrontCancelRollbackConsentBySignature(t *testing.T) {
	serverEOA := addressOfKey(t, serverRefundKeyHex)
	auth := managedAuthorizer()
	cfg := managedConfigWithRefundAuthorizer(t, auth.addr, serverEOA)
	channelId := mustChannelId(t, cfg)
	otherChannel := "0x" + strings.Repeat("11", 32)

	reqs := func() types.PaymentRequirements {
		r := upfrontCancelRequirements(auth.addr)
		r.Extra["refundAuthorizer"] = serverEOA
		return r
	}
	sign := func(t *testing.T, key, channel, maxClaimable, amount string) string {
		return signCancelCharge(t, key, channel, maxClaimable, amount, testCommitStamp, managedNetwork)
	}
	_, refundTypedSig := signRefundWithKey(t, serverRefundKeyHex, channelId, "1000", "0", managedNetwork)

	cases := []struct {
		name          string
		signature     func(t *testing.T) string
		accepted      string
		announced     string
		wantReason    string
		wantRevert    bool
		omitSignature bool
	}{
		{name: "server consent signature", signature: func(t *testing.T) string { return sign(t, serverRefundKeyHex, channelId, "2000", "1000") }, wantRevert: true},
		{name: "no signature", omitSignature: true, wantReason: ErrRefundAuthorizerSignature},
		{name: "signature from the facilitator key", signature: func(t *testing.T) string { return sign(t, managedAuthKeyHex, channelId, "2000", "1000") }, wantReason: ErrRefundAuthorizerSignature},
		{name: "inflated accepted amount", accepted: "2000", signature: func(t *testing.T) string { return sign(t, serverRefundKeyHex, channelId, "2000", "1000") }, wantReason: ErrRefundAuthorizerSignature},
		{name: "signed for another amount", signature: func(t *testing.T) string { return sign(t, serverRefundKeyHex, channelId, "2000", "500") }, wantReason: ErrRefundAuthorizerSignature},
		{name: "signed for another maxClaimableAmount", signature: func(t *testing.T) string { return sign(t, serverRefundKeyHex, channelId, "3000", "1000") }, wantReason: ErrRefundAuthorizerSignature},
		{name: "signed for another channel", signature: func(t *testing.T) string { return sign(t, serverRefundKeyHex, otherChannel, "2000", "1000") }, wantReason: ErrRefundAuthorizerSignature},
		{name: "signed for another commitStamp", signature: func(t *testing.T) string {
			return signCancelCharge(t, serverRefundKeyHex, channelId, "2000", "1000", testCommitStamp-1, managedNetwork)
		}, wantReason: ErrRefundAuthorizerSignature},
		{name: "refund-typed signature is not cancel consent", signature: func(*testing.T) string { return refundTypedSig }, wantReason: ErrRefundAuthorizerSignature},
		{name: "spoofed requirements refundAuthorizer", announced: addressOfKey(t, managedAuthKeyHex), signature: func(t *testing.T) string { return sign(t, managedAuthKeyHex, channelId, "2000", "1000") }, wantReason: ErrRefundAuthorizerMismatch},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := chargedChannel(t, cfg, channelId)
			payload := rollbackEnvelope(cfg, voucherFields(channelId, "2000", dummySig))
			if tc.accepted != "" {
				payload.Accepted.Amount = tc.accepted
			}
			if !tc.omitSignature {
				payload = withCancelSignature(payload, tc.signature(t))
			}
			r := reqs()
			if tc.announced != "" {
				r.Extra["refundAuthorizer"] = tc.announced
			}

			resp, err := SettleManaged(context.Background(), managedDeps(t, store, store, auth, nil), payload, r, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			if tc.wantRevert {
				if !resp.Success {
					t.Fatalf("got %+v, want the rollback to succeed", resp)
				}
				got, _ := store.Get(context.Background(), channelId)
				if got.ChargedCumulativeAmount != "1000" || got.ChargeCount != 0 {
					t.Fatalf("stored %+v, want the charge rolled back", got)
				}
				return
			}
			if resp.Success || resp.ErrorReason != tc.wantReason {
				t.Fatalf("got %+v, want reason %s", resp, tc.wantReason)
			}
			assertChargeUnchanged(t, store, channelId)
		})
	}
}

// A payer who replays its own payload with cancel fields added, without the server's
// consent, must not be able to roll its charge back to zero.
func TestSettleManaged_UpfrontCancelRollbackRejectsForgedClientCancel(t *testing.T) {
	serverEOA := addressOfKey(t, serverRefundKeyHex)
	auth := managedAuthorizer()
	cfg := managedConfigWithRefundAuthorizer(t, auth.addr, serverEOA)
	channelId := mustChannelId(t, cfg)
	store := chargedChannel(t, cfg, channelId)
	reqs := upfrontCancelRequirements(auth.addr)
	reqs.Extra["refundAuthorizer"] = serverEOA

	payload := rollbackEnvelope(cfg, voucherFields(channelId, "2000", dummySig))
	payload.Accepted.Amount = "2000"
	resp, err := SettleManaged(context.Background(), managedDeps(t, store, store, auth, nil), payload, reqs, nil, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrRefundAuthorizerSignature {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrRefundAuthorizerSignature)
	}
	assertChargeUnchanged(t, store, channelId)
}

// A rollback leaves the voucher signature and watermark in place, so the same voucher can be
// committed again. The first rollback's consent must not revert that later charge.
func TestSettleManaged_UpfrontCancelRollbackRejectsReplayAfterRecommit(t *testing.T) {
	serverEOA := addressOfKey(t, serverRefundKeyHex)
	auth := managedAuthorizer()
	cfg := managedConfigWithRefundAuthorizer(t, auth.addr, serverEOA)
	channelId := mustChannelId(t, cfg)
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{OnchainSyncedAt: 1}))
	deps := managedDeps(t, store, store, auth, nil)
	chargeReqs := upfrontRequirements(auth.addr)
	chargeReqs.Extra["refundAuthorizer"] = serverEOA
	cancelReqs := upfrontCancelRequirements(auth.addr)
	cancelReqs.Extra["refundAuthorizer"] = serverEOA
	payload := voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), "")

	commit := func() string {
		t.Helper()
		settled, err := SettleManaged(context.Background(), deps, payload, chargeReqs, nil, nil)
		if err != nil || !settled.Success {
			t.Fatalf("settle: %+v %v", settled, err)
		}
		return extraString(settled.Extra, "commitStamp")
	}
	rollback := func(stamp string) *x402.SettleResponse {
		t.Helper()
		parsed, ok := batchsettlement.ParseCommitStamp(stamp)
		if !ok {
			t.Fatalf("commitStamp %q", stamp)
		}
		sig := signCancelCharge(t, serverRefundKeyHex, channelId, "2000", "1000", parsed, managedNetwork)
		resp, err := SettleManaged(context.Background(), deps, withCancelSignature(withCancel(payload, stamp), sig), cancelReqs, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	firstStamp := commit()
	if resp := rollback(firstStamp); !resp.Success {
		t.Fatalf("first rollback: %+v", resp)
	}
	secondStamp := commit()
	if secondStamp == firstStamp {
		t.Fatalf("recommit reused commitStamp %s", firstStamp)
	}
	if resp := rollback(firstStamp); resp.Success || resp.ErrorReason != ErrChargeNotRevertible {
		t.Fatalf("replayed rollback: %+v, want %s", resp, ErrChargeNotRevertible)
	}
	assertChargeUnchanged(t, store, channelId)
	if resp := rollback(secondStamp); !resp.Success {
		t.Fatalf("rollback of the recommit: %+v", resp)
	}
}

type failingBindingGetStore struct {
	storage.DelegatedAuthStore
}

func (failingBindingGetStore) Get(context.Context, string, string) (*storage.DelegatedAuthBinding, error) {
	return nil, errors.New("binding store down")
}

func TestSettleManaged_UpfrontCancelRollbackConsentByCallerIdentity(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)

	cases := []struct {
		name       string
		deps       func(t *testing.T, store *storage.InMemoryChannelStorage[*FacilitatorChannel]) VoucherStoreDeps
		wantReason string
	}{
		{
			name: "bound caller",
			deps: func(t *testing.T, store *storage.InMemoryChannelStorage[*FacilitatorChannel]) VoucherStoreDeps {
				return boundManagedDeps(t, store, store, auth, nil, channelId)
			},
		},
		{
			name: "channel has no binding",
			deps: func(t *testing.T, store *storage.InMemoryChannelStorage[*FacilitatorChannel]) VoucherStoreDeps {
				return managedDeps(t, store, store, auth, nil)
			},
			wantReason: ErrDelegatedSettleUnauthenticated,
		},
		{
			name: "caller differs from the bound identity",
			deps: func(t *testing.T, store *storage.InMemoryChannelStorage[*FacilitatorChannel]) VoucherStoreDeps {
				deps := boundManagedDeps(t, store, store, auth, nil, channelId)
				deps.ResolveCallerIdentity = identityResolver("someone-else")
				return deps
			},
			wantReason: ErrDelegatedSettleUnauthenticated,
		},
		{
			name: "caller identity cannot be resolved",
			deps: func(t *testing.T, store *storage.InMemoryChannelStorage[*FacilitatorChannel]) VoucherStoreDeps {
				deps := boundManagedDeps(t, store, store, auth, nil, channelId)
				deps.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "", nil }
				return deps
			},
			wantReason: ErrDelegatedSettleUnauthenticated,
		},
		{
			name: "facilitator resolves no caller identity",
			deps: func(t *testing.T, store *storage.InMemoryChannelStorage[*FacilitatorChannel]) VoucherStoreDeps {
				deps := boundManagedDeps(t, store, store, auth, nil, channelId)
				deps.ResolveCallerIdentity = nil
				return deps
			},
			wantReason: ErrRefundAuthorizerSignature,
		},
		{
			name: "binding store outage",
			deps: func(t *testing.T, store *storage.InMemoryChannelStorage[*FacilitatorChannel]) VoucherStoreDeps {
				deps := boundManagedDeps(t, store, store, auth, nil, channelId)
				deps.DelegatedAuthStore = failingBindingGetStore{deps.DelegatedAuthStore}
				return deps
			},
			wantReason: ErrVoucherStoreUnavailable,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := chargedChannel(t, cfg, channelId)
			payload := rollbackEnvelope(cfg, voucherFields(channelId, "2000", dummySig))
			// A client-supplied signature is no substitute for caller authentication.
			payload = withCancelSignature(payload, "0xdeadbeef")

			resp, err := SettleManaged(context.Background(), tc.deps(t, store), payload, upfrontCancelRequirements(auth.addr), nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			if tc.wantReason == "" {
				if !resp.Success {
					t.Fatalf("got %+v, want the rollback to succeed", resp)
				}
				return
			}
			if resp.Success || resp.ErrorReason != tc.wantReason {
				t.Fatalf("got %+v, want reason %s", resp, tc.wantReason)
			}
			assertChargeUnchanged(t, store, channelId)
		})
	}
}

// An upfront deposit skips /verify, so the requirements must be checked at /settle before
// the admission lock or any onchain write.
func TestSettleManaged_UpfrontDepositChecksRequirementsBeforeOnchainWrite(t *testing.T) {
	cases := []struct {
		name       string
		edit       func(reqs *types.PaymentRequirements)
		wantReason string
	}{
		{"receiverAuthorizer is not this facilitator", func(r *types.PaymentRequirements) {
			r.Extra["receiverAuthorizer"] = addressOfKey(t, serverRefundKeyHex)
		}, ErrReceiverAuthorizerMismatch},
		{"withdrawDelay differs", func(r *types.PaymentRequirements) { r.Extra["withdrawDelay"] = 901 }, ErrWithdrawDelayMismatch},
		{"refundAuthorizer differs from the salt", func(r *types.PaymentRequirements) {
			r.Extra["refundAuthorizer"] = addressOfKey(t, serverRefundKeyHex)
		}, ErrRefundAuthorizerMismatch},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
			auth := managedAuthorizer()
			cfg := managedConfig(auth.addr, "0d")
			channelId := mustChannelId(t, cfg)
			signer := depositSignerWithBalances(t, 0, 1000)
			reqs := upfrontRequirements(auth.addr)
			tc.edit(&reqs)

			resp, err := SettleManaged(context.Background(), managedDeps(t, store, store, auth, signer), signedManagedDeposit(t, cfg, channelId), reqs, nil, nil)
			if err != nil || resp.Success || resp.ErrorReason != tc.wantReason {
				t.Fatalf("got %+v %v, want %s", resp, err, tc.wantReason)
			}
			if signer.writeCalls != 0 {
				t.Fatalf("writes = %d, want none", signer.writeCalls)
			}
			if held, _ := store.IsHeld(context.Background(), channelId, ""); held {
				t.Fatal("a rejected deposit must not take the admission lock")
			}
		})
	}
}

func TestSettleManaged_UpfrontCancelRollbackRejectsInFlightPendingClaim(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "0e")
	channelId := mustChannelId(t, cfg)
	store := chargedChannel(t, cfg, channelId)
	_, err := store.UpdateChannel(context.Background(), channelId, func(current *FacilitatorChannel) *FacilitatorChannel {
		next := current.Clone()
		next.PendingClaim = &PendingClaim{AttestedCount: 1, ClaimedTo: "2000", StartedAt: 1}
		return next
	})
	if err != nil {
		t.Fatal(err)
	}

	payload := rollbackEnvelope(cfg, voucherFields(channelId, "2000", dummySig))
	resp, err := SettleManaged(
		context.Background(),
		boundManagedDeps(t, store, store, auth, nil, channelId),
		payload,
		upfrontCancelRequirements(auth.addr),
		nil,
		nil,
	)
	if err != nil || resp == nil || resp.Success || resp.ErrorReason != ErrChargeNotRevertible {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrChargeNotRevertible)
	}
	if extraString(extraMap(resp, "channelState"), "chargedCumulativeAmount") != "2000" ||
		extraString(extraMap(resp, "voucherState"), "signedMaxClaimable") != "2000" ||
		extraString(extraMap(resp, "voucherState"), "signature") != dummySig {
		t.Fatalf("extra = %+v, want corrective channelState and voucherState", resp.Extra)
	}
	assertChargeUnchanged(t, store, channelId)
	got, _ := store.Get(context.Background(), channelId)
	if got.PendingClaim == nil || got.PendingClaim.AttestedCount != 1 || got.PendingClaim.ClaimedTo != "2000" {
		t.Fatalf("PendingClaim mutated: %+v", got.PendingClaim)
	}
}

func TestSettleManaged_UpfrontCancelRollbackRejectsDecrementExceedingCommitted(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "0f")
	channelId := mustChannelId(t, cfg)
	store := chargedChannel(t, cfg, channelId)

	payload := rollbackEnvelope(cfg, voucherFields(channelId, "2000", dummySig))
	payload.Accepted.Amount = "2500"
	resp, err := SettleManaged(
		context.Background(),
		boundManagedDeps(t, store, store, auth, nil, channelId),
		payload,
		upfrontCancelRequirements(auth.addr),
		nil,
		nil,
	)
	if err != nil || resp == nil || resp.Success || resp.ErrorReason != ErrInvalidPayload {
		t.Fatalf("got %+v %v, want %s", resp, err, ErrInvalidPayload)
	}
	assertChargeUnchanged(t, store, channelId)
}
