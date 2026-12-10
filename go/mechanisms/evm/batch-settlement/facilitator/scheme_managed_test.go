package facilitator

import (
	"bytes"
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	x402 "github.com/x402-foundation/x402/go/v2"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
	"github.com/x402-foundation/x402/go/v2/types"
)

func TestScheme_DirectSubmitModeRequiresSubmitter(t *testing.T) {
	_, err := NewBatchSettlementEvmSchemeWithConfig(
		&fakeFacilitatorSigner{addresses: []string{managedFacilitator}},
		managedAuthorizer(),
		&BatchSettlementEvmSchemeConfig{SubmitMode: SubmitModeDirect},
	)
	if err == nil || !strings.Contains(err.Error(), `submitMode "direct" requires authorizerSubmitter`) {
		t.Fatalf("got %v", err)
	}
}

func TestScheme_DirectSubmitModeRejectsMismatchedSubmitter(t *testing.T) {
	_, err := NewBatchSettlementEvmSchemeWithConfig(
		&fakeFacilitatorSigner{addresses: []string{managedFacilitator}},
		managedAuthorizer(),
		&BatchSettlementEvmSchemeConfig{
			SubmitMode:          SubmitModeDirect,
			AuthorizerSubmitter: &fakeFacilitatorSigner{addresses: []string{managedFacilitator}},
		},
	)
	if err == nil || !strings.Contains(err.Error(), "authorizerSubmitter.getAddresses() must be exactly [authorizerSigner.address]") {
		t.Fatalf("got %v", err)
	}
}

func TestScheme_GetExtraAdvertisesVoucherStore(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(
		newManagedSigner(t, nil),
		managedAuthorizer(),
		&BatchSettlementEvmSchemeConfig{
			VoucherStore: &VoucherStoreConfig{Storage: store},
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	got := scheme.GetExtra(x402.Network(managedNetwork))
	managers, _ := got["voucherManager"].([]string)
	if len(managers) != 2 || managers[0] != "server" || managers[1] != "facilitator" {
		t.Fatalf("extra = %+v", got)
	}
	if _, has := got["voucherStore"]; has {
		t.Fatalf("legacy voucherStore must not be advertised: %+v", got)
	}
	if _, has := got["refundAuthorizer"]; has {
		t.Fatalf("refundAuthorizer must be omitted when not configured: %+v", got)
	}
	if got["withdrawDelay"] != 900 {
		t.Fatalf("withdrawDelay = %v", got["withdrawDelay"])
	}
}

func TestScheme_VoucherStoreRequiresAuthorizer(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	_, err := NewBatchSettlementEvmSchemeWithConfig(
		newManagedSigner(t, nil),
		nil,
		&BatchSettlementEvmSchemeConfig{
			VoucherStore: &VoucherStoreConfig{Storage: store},
		},
	)
	if err == nil || !strings.Contains(err.Error(), "voucherStore requires authorizerSigner") {
		t.Fatalf("got %v", err)
	}
}

func TestScheme_VoucherStoreRequiresStorage(t *testing.T) {
	_, err := NewBatchSettlementEvmSchemeWithConfig(
		newManagedSigner(t, nil),
		managedAuthorizer(),
		&BatchSettlementEvmSchemeConfig{
			VoucherStore: &VoucherStoreConfig{LockStorage: storage.NewInMemoryChannelStorage[*FacilitatorChannel]()},
		},
	)
	if err == nil || !strings.Contains(err.Error(), "voucherStore.storage is required") {
		t.Fatalf("got %v", err)
	}
}

func TestScheme_ManagedVerifyUnavailableWithoutStore(t *testing.T) {
	scheme := NewBatchSettlementEvmScheme(newManagedSigner(t, nil), managedAuthorizer())
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	resp, err := scheme.Verify(context.Background(),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""),
		managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.IsValid || resp.InvalidReason != ErrVoucherStoreUnavailable {
		t.Fatalf("got %+v", resp)
	}
}

func TestScheme_ManagedSettleUnavailableWithoutStore(t *testing.T) {
	scheme := NewBatchSettlementEvmScheme(newManagedSigner(t, nil), managedAuthorizer())
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	resp, err := scheme.Settle(context.Background(),
		voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""),
		managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrVoucherStoreUnavailable {
		t.Fatalf("got %+v", resp)
	}
}

func TestScheme_CreateChannelManagerRequiresStore(t *testing.T) {
	scheme := NewBatchSettlementEvmScheme(newManagedSigner(t, nil), managedAuthorizer())
	_, err := scheme.CreateChannelManager(nil)
	if err == nil || !strings.Contains(err.Error(), "voucherStore") {
		t.Fatalf("got %v", err)
	}
}

func TestScheme_CreateChannelManagerWithStore(t *testing.T) {
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(
		newManagedSigner(t, nil),
		managedAuthorizer(),
		&BatchSettlementEvmSchemeConfig{VoucherStore: &VoucherStoreConfig{Storage: store}},
	)
	if err != nil {
		t.Fatal(err)
	}
	mgr, err := scheme.CreateChannelManager(nil)
	if err != nil || mgr == nil {
		t.Fatalf("mgr=%v err=%v", mgr, err)
	}
}

func TestScheme_ManagedClaimAfterClaim(t *testing.T) {
	auth := managedAuthorizer()
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "1000",
		SignedMaxClaimable:      "1000",
		Signature:               "0xcafe",
		ChargeCount:             4,
	}))
	signer := newManagedSigner(t, nil)
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		VoucherStore: &VoucherStoreConfig{Storage: store},
	})
	if err != nil {
		t.Fatal(err)
	}
	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: "0xcafe", TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	payload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:   "claim",
		Claims: []batchsettlement.BatchSettlementVoucherClaim{claim},
	}).ToMap())

	stub := &stubBuilderCode{}
	resp, err := scheme.Settle(context.Background(), payload, managedRequirements(auth.addr), recordingContext(stub))
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.TotalClaimed != "1000" || got.ChargeCount != 0 {
		t.Fatalf("stored %+v", got)
	}
	if counts := stub.chargeCounts(); len(counts) != 1 || counts[0] != 4 {
		t.Fatalf("attested counts = %v", counts)
	}
}

func TestScheme_ManagedClaimNoOpRowKeepsChargeCountPending(t *testing.T) {
	auth := managedAuthorizer()
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "1000",
		SignedMaxClaimable:      "1000",
		Signature:               "0xcafe",
		ChargeCount:             4,
	}))
	// The claim lands but its row emits no Claimed event, as if an out-of-band claim won the race.
	signer := newManagedSigner(t, &managedRPC{noopChannels: map[string]struct{}{strings.ToLower(channelId): {}}})
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		VoucherStore: &VoucherStoreConfig{Storage: store},
	})
	if err != nil {
		t.Fatal(err)
	}
	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: "0xcafe", TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	payload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:   "claim",
		Claims: []batchsettlement.BatchSettlementVoucherClaim{claim},
	}).ToMap())

	resp, err := scheme.Settle(context.Background(), payload, managedRequirements(auth.addr), builderContext(nil))
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargeCount != 4 || got.PendingClaim != nil {
		t.Fatalf("no-op row must keep its count pending and clear the marker: %+v", got)
	}
}

func TestScheme_ManagedClaimComposesBuilderSuffix(t *testing.T) {
	auth := managedAuthorizer()
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargeCount: 6, Signature: "0xcafe",
	}))
	signer := newManagedSigner(t, nil)
	var attested int
	origWrite := signer.writeContract
	signer.writeContract = func(functionName string, args ...interface{}) (string, error) {
		row, _ := store.Get(context.Background(), channelId)
		if row != nil && row.PendingClaim != nil {
			attested = row.PendingClaim.AttestedCount
		}
		return origWrite(functionName, args...)
	}
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		VoucherStore: &VoucherStoreConfig{Storage: store},
	})
	if err != nil {
		t.Fatal(err)
	}
	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: "0xcafe", TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	payload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:   "claim",
		Claims: []batchsettlement.BatchSettlementVoucherClaim{claim},
	}).ToMap())
	builder := []byte{0x80, 0x21, 0xab, 0xcd}
	stub := &stubBuilderCode{suffix: builder}

	resp, err := scheme.Settle(context.Background(), payload, managedRequirements(auth.addr), recordingContext(stub))
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if !bytes.Equal(signer.lastDataSuffix, builder) {
		t.Fatalf("suffix = %x, want the single resolved suffix %x", signer.lastDataSuffix, builder)
	}
	counts := stub.chargeCounts()
	if len(counts) != 1 || counts[0] != 6 || attested != 6 {
		t.Fatalf("counts = %v attested = %d", counts, attested)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargeCount != 0 || got.PendingClaim != nil {
		t.Fatalf("stored %+v", got)
	}
}

func TestScheme_ManagedClaimSimulationLeavesStore(t *testing.T) {
	auth := managedAuthorizer()
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{ChargeCount: 4}))
	signer := newManagedSigner(t, &managedRPC{simFail: "claimWithSignature"})
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		VoucherStore: &VoucherStoreConfig{Storage: store},
	})
	if err != nil {
		t.Fatal(err)
	}
	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: dummySig, TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	payload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:   "claim",
		Claims: []batchsettlement.BatchSettlementVoucherClaim{claim},
	}).ToMap())

	resp, err := scheme.Settle(context.Background(), payload, managedRequirements(auth.addr), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success {
		t.Fatalf("expected failure %+v", resp)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.ChargeCount != 4 || got.PendingClaim != nil {
		t.Fatalf("store mutated: %+v", got)
	}
}

func TestScheme_ClaimSimulationFailureCarriesChannelState(t *testing.T) {
	auth := managedAuthorizer()
	claimFor := func(salt string) batchsettlement.BatchSettlementVoucherClaim {
		claim := batchsettlement.BatchSettlementVoucherClaim{Signature: dummySig, TotalClaimed: "160000"}
		claim.Voucher.Channel = managedConfig(auth.addr, salt)
		claim.Voucher.MaxClaimableAmount = "160000"
		return claim
	}
	selfManaged := managedRequirements(auth.addr)
	delete(selfManaged.Extra, "voucherManager")

	cases := []struct {
		name      string
		claims    []batchsettlement.BatchSettlementVoucherClaim
		wantState bool
	}{
		{name: "single claim", claims: []batchsettlement.BatchSettlementVoucherClaim{claimFor("00")}, wantState: true},
		{name: "multi claim", claims: []batchsettlement.BatchSettlementVoucherClaim{claimFor("00"), claimFor("01")}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rpc := &managedRPC{
				simFail:     "claimWithSignature",
				refundNonce: big.NewInt(2),
				resyncView:  &managedChainView{Balance: big.NewInt(110000), TotalClaimed: big.NewInt(110000)},
			}
			scheme, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, rpc), auth, nil)
			if err != nil {
				t.Fatal(err)
			}
			payload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{Type: "claim", Claims: tc.claims}).ToMap())

			resp, err := scheme.Settle(context.Background(), payload, selfManaged, nil)
			if err != nil {
				t.Fatal(err)
			}
			if resp.Success || resp.ErrorReason != ErrClaimSimulationFailed {
				t.Fatalf("resp = %+v", resp)
			}
			state, _ := resp.Extra["channelState"].(map[string]interface{})
			if !tc.wantState {
				if state != nil {
					t.Fatalf("unexpected channelState %+v", state)
				}
				return
			}
			wantId := mustChannelId(t, tc.claims[0].Voucher.Channel)
			if state["channelId"] != wantId || state["balance"] != "110000" || state["totalClaimed"] != "110000" || state["refundNonce"] != "2" {
				t.Fatalf("channelState = %+v", state)
			}
		})
	}
}

func TestScheme_ManagedVoucherSettleIncrementsChargeCount(t *testing.T) {
	auth := managedAuthorizer()
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	serverEOA := addressOfKey(t, serverRefundKeyHex)
	cfg := managedConfigWithRefundAuthorizer(t, auth.addr, serverEOA)
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{ChargeCount: 2}))
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), auth, &BatchSettlementEvmSchemeConfig{
		VoucherStore: &VoucherStoreConfig{Storage: store},
	})
	if err != nil {
		t.Fatal(err)
	}
	voucher := voucherFields(channelId, "2000", dummySig)
	acquireBound(t, store, "0xpending", voucher)
	reqs := managedRequirements(auth.addr)
	reqs.Extra["refundAuthorizer"] = serverEOA
	reqs.Amount = "1000"

	resp, err := scheme.Settle(context.Background(), voucherEnvelope(cfg, voucher, "0xpending"), reqs, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if extraInt(resp, "chargeCount") != 3 {
		t.Fatalf("chargeCount = %d", extraInt(resp, "chargeCount"))
	}
}

func TestScheme_SelfManagedRefundIdentityMismatch(t *testing.T) {
	auth := managedAuthorizer()
	delegated := storage.NewInMemoryDelegatedAuthStore()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	if _, err := delegated.Bind(context.Background(), storage.DelegatedAuthBinding{
		ChannelId: channelId, Network: managedNetwork, CallerIdentity: "bound-service",
	}); err != nil {
		t.Fatal(err)
	}
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: func(DelegatedSettleContext) (string, error) { return "other-service", nil },
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	payload := managedEnvelope((&batchsettlement.BatchSettlementEnrichedRefundPayload{
		Type:          "refund",
		ChannelConfig: cfg,
		Voucher:       voucherFields(channelId, "0", dummySig),
		Amount:        "1000",
		RefundNonce:   "0",
	}).ToMap())
	reqs := types.PaymentRequirements{
		Scheme:  batchsettlement.SchemeBatched,
		Network: managedNetwork,
		Amount:  "1000",
		Asset:   managedToken,
		PayTo:   managedReceiver,
		Extra:   map[string]interface{}{"receiverAuthorizer": auth.addr},
	}

	resp, err := scheme.Settle(context.Background(), payload, reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRefundAuthorizerSignature {
		t.Fatalf("got %+v", resp)
	}
}

func TestScheme_SelfManagedRefundRejectsConfigForAnotherChannel(t *testing.T) {
	auth := managedAuthorizer()
	delegated := storage.NewInMemoryDelegatedAuthStore()
	owned := managedConfig(auth.addr, "00")
	ownedId := mustChannelId(t, owned)
	if _, err := delegated.Bind(context.Background(), storage.DelegatedAuthBinding{
		ChannelId: ownedId, Network: managedNetwork, CallerIdentity: "svc",
	}); err != nil {
		t.Fatal(err)
	}
	signer := newManagedSigner(t, nil)
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: func(DelegatedSettleContext) (string, error) { return "svc", nil },
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	otherCfg := managedConfig(auth.addr, "01")
	payload := managedEnvelope((&batchsettlement.BatchSettlementEnrichedRefundPayload{
		Type:          "refund",
		ChannelConfig: otherCfg,
		Voucher:       voucherFields(ownedId, "0", dummySig),
		Amount:        "1000",
		RefundNonce:   "0",
	}).ToMap())
	reqs := types.PaymentRequirements{
		Scheme:  batchsettlement.SchemeBatched,
		Network: managedNetwork,
		Extra:   map[string]interface{}{"receiverAuthorizer": auth.addr},
	}

	resp, err := scheme.Settle(context.Background(), payload, reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrChannelIdMismatch {
		t.Fatalf("got %+v", resp)
	}
	if signer.writeCalls != 0 {
		t.Fatalf("writes = %d, want none", signer.writeCalls)
	}
}

func TestScheme_SelfManagedRefundMissingBinding(t *testing.T) {
	auth := managedAuthorizer()
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: func(DelegatedSettleContext) (string, error) { return "svc", nil },
		DelegatedAuthStore:    storage.NewInMemoryDelegatedAuthStore(),
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	payload := managedEnvelope((&batchsettlement.BatchSettlementEnrichedRefundPayload{
		Type:          "refund",
		ChannelConfig: cfg,
		Voucher:       voucherFields(channelId, "0", dummySig),
		Amount:        "1000",
		RefundNonce:   "0",
	}).ToMap())
	reqs := types.PaymentRequirements{
		Scheme:  batchsettlement.SchemeBatched,
		Network: managedNetwork,
		Extra:   map[string]interface{}{"receiverAuthorizer": auth.addr},
	}
	resp, err := scheme.Settle(context.Background(), payload, reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRefundAuthorizerSignature {
		t.Fatalf("got %+v", resp)
	}
}

func TestScheme_SelfManagedRefundMalformedAmount(t *testing.T) {
	auth := managedAuthorizer()
	delegated := storage.NewInMemoryDelegatedAuthStore()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	if _, err := delegated.Bind(context.Background(), storage.DelegatedAuthBinding{ChannelId: channelId, Network: managedNetwork, CallerIdentity: "svc"}); err != nil {
		t.Fatal(err)
	}
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: func(DelegatedSettleContext) (string, error) { return "svc", nil },
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	payload := managedEnvelope((&batchsettlement.BatchSettlementEnrichedRefundPayload{
		Type:          "refund",
		ChannelConfig: cfg,
		Voucher:       voucherFields(channelId, "0", dummySig),
		Amount:        "nope",
		RefundNonce:   "0",
	}).ToMap())
	reqs := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: managedNetwork}
	resp, err := scheme.Settle(context.Background(), payload, reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Success || resp.ErrorReason != ErrRefundAmountInvalid {
		t.Fatalf("got %+v", resp)
	}
}

func TestScheme_SelfManagedRefundRequiresConsent(t *testing.T) {
	auth := managedAuthorizer()
	sellerKeyCfg := managedConfigWithRefundAuthorizer(t, auth.addr, addressOfKey(t, serverRefundKeyHex))
	cases := []struct {
		name       string
		cfg        batchsettlement.ChannelConfig
		managedRow bool
		getErr     error
		identity   bool
		signature  string
		wantReason string
	}{
		{name: "managed row without caller auth", cfg: sellerKeyCfg, managedRow: true, wantReason: ErrVoucherStoreModeMismatch},
		{name: "managed row with caller bound to the payer", cfg: sellerKeyCfg, managedRow: true, identity: true, wantReason: ErrVoucherStoreModeMismatch},
		{name: "managed row with refund signature", cfg: sellerKeyCfg, managedRow: true, signature: dummySig, wantReason: ErrVoucherStoreModeMismatch},
		{name: "voucher store lookup fails", cfg: sellerKeyCfg, getErr: errors.New("down"), identity: true, wantReason: ErrVoucherStoreUnavailable},
		{name: "unsigned without caller auth", cfg: managedConfig(auth.addr, "00"), wantReason: ErrRefundAuthorizerSignature},
		{name: "signed without caller auth", cfg: managedConfig(auth.addr, "00"), signature: dummySig},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			channelId := mustChannelId(t, tc.cfg)
			store := &hookStore{inner: storage.NewInMemoryChannelStorage[*FacilitatorChannel](), getErr: tc.getErr}
			if tc.managedRow {
				seedManagedChannel(t, store.inner, storedManagedChannel(tc.cfg, channelId, &channelFields{ChargedCumulativeAmount: "1000"}))
			}
			config := &BatchSettlementEvmSchemeConfig{VoucherStore: &VoucherStoreConfig{Storage: store}}
			if tc.identity {
				config.DelegatedAuthStore = storage.NewInMemoryDelegatedAuthStore()
				bindManagedIdentity(t, config.DelegatedAuthStore, channelId, "payer")
				config.ResolveCallerIdentity = func(DelegatedSettleContext) (string, error) { return "payer", nil }
			}
			signer := newManagedSigner(t, nil)
			scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, config)
			if err != nil {
				t.Fatal(err)
			}
			payload := managedEnvelope((&batchsettlement.BatchSettlementEnrichedRefundPayload{
				Type:                      "refund",
				ChannelConfig:             tc.cfg,
				Voucher:                   voucherFields(channelId, "0", dummySig),
				Amount:                    "1000",
				RefundNonce:               "0",
				RefundAuthorizerSignature: tc.signature,
			}).ToMap())
			reqs := managedRequirements(auth.addr)
			delete(reqs.Extra, "voucherManager")

			resp, err := scheme.Settle(context.Background(), payload, reqs, nil)
			if err != nil {
				t.Fatal(err)
			}
			if tc.wantReason == "" {
				if !resp.Success {
					t.Fatalf("got %+v", resp)
				}
				return
			}
			if resp.Success || resp.ErrorReason != tc.wantReason {
				t.Fatalf("got %+v", resp)
			}
			if signer.writeCalls != 0 {
				t.Fatalf("writes = %d, want none", signer.writeCalls)
			}
		})
	}
}

func TestScheme_SelfManagedRefundVerifyRejectsVoucherStoreChannel(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	cases := []struct {
		name       string
		noStore    bool
		managedRow bool
		getErr     error
		wantReason string
	}{
		{name: "managed row", managedRow: true, wantReason: ErrVoucherStoreModeMismatch},
		{name: "voucher store lookup fails", getErr: errors.New("down"), wantReason: ErrVoucherStoreUnavailable},
		{name: "no managed row"},
		{name: "no voucher store", noStore: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			config := &BatchSettlementEvmSchemeConfig{}
			if !tc.noStore {
				store := &hookStore{inner: storage.NewInMemoryChannelStorage[*FacilitatorChannel](), getErr: tc.getErr}
				if tc.managedRow {
					seedManagedChannel(t, store.inner, storedManagedChannel(cfg, channelId, &channelFields{ChargedCumulativeAmount: "1000"}))
				}
				config.VoucherStore = &VoucherStoreConfig{Storage: store}
			}
			scheme, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), auth, config)
			if err != nil {
				t.Fatal(err)
			}
			payload := managedEnvelope((&batchsettlement.BatchSettlementRefundPayload{
				Type:          "refund",
				ChannelConfig: cfg,
				Voucher:       voucherFields(channelId, "1000", dummySig),
			}).ToMap())
			reqs := managedRequirements(auth.addr)
			delete(reqs.Extra, "voucherManager")

			resp, err := scheme.Verify(context.Background(), payload, reqs, nil)
			if err != nil {
				t.Fatal(err)
			}
			if resp.IsValid != (tc.wantReason == "") || resp.InvalidReason != tc.wantReason {
				t.Fatalf("got %+v", resp)
			}
		})
	}
}

func TestScheme_DirectModeDispatchesUnsignedClaim(t *testing.T) {
	auth := managedAuthorizer()
	submitter := newManagedSigner(t, nil)
	submitter.addresses = []string{auth.addr}
	relay := newManagedSigner(t, nil)
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(relay, auth, &BatchSettlementEvmSchemeConfig{
		SubmitMode:          SubmitModeDirect,
		AuthorizerSubmitter: submitter,
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg := managedConfig(auth.addr, "00")
	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: dummySig, TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	payload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:   "claim",
		Claims: []batchsettlement.BatchSettlementVoucherClaim{claim},
	}).ToMap())
	reqs := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: managedNetwork}

	resp, err := scheme.Settle(context.Background(), payload, reqs, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if submitter.writeCalls == 0 {
		t.Fatal("expected authorizer submitter write")
	}
	if relay.writeCalls != 0 {
		t.Fatalf("relay writes = %d", relay.writeCalls)
	}
	if got := submitter.writeFns; len(got) == 0 || got[0] != "claim" {
		t.Fatalf("writeFns = %v", got)
	}
}

func TestScheme_DirectModeRelaysPresignedClaim(t *testing.T) {
	auth := managedAuthorizer()
	submitter := newManagedSigner(t, nil)
	submitter.addresses = []string{auth.addr}
	relay := newManagedSigner(t, nil)
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(relay, auth, &BatchSettlementEvmSchemeConfig{
		SubmitMode:          SubmitModeDirect,
		AuthorizerSubmitter: submitter,
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg := managedConfig(auth.addr, "00")
	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: dummySig, TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	payload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:                     "claim",
		Claims:                   []batchsettlement.BatchSettlementVoucherClaim{claim},
		ClaimAuthorizerSignature: "0x" + strings.Repeat("ab", 65),
	}).ToMap())
	reqs := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: managedNetwork}

	resp, err := scheme.Settle(context.Background(), payload, reqs, nil)
	if err != nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	if relay.writeCalls == 0 {
		t.Fatal("expected relay write")
	}
	if submitter.writeCalls != 0 {
		t.Fatalf("submitter writes = %d", submitter.writeCalls)
	}
}

type countingAuthorizer struct {
	fakeAuthorizerSigner
	refunds int
}

func (a *countingAuthorizer) SignRefund(ctx context.Context, channelId, amount, nonce, network string) ([]byte, error) {
	a.refunds++
	return a.fakeAuthorizerSigner.SignRefund(ctx, channelId, amount, nonce, network)
}

func TestScheme_CallerIdentityRefundReadsBeforeSigning(t *testing.T) {
	auth := &countingAuthorizer{fakeAuthorizerSigner: fakeAuthorizerSigner{addr: managedAuthorizer().Address()}}
	cfg := managedConfig(auth.Address(), "00")
	channelId := mustChannelId(t, cfg)
	delegated := storage.NewInMemoryDelegatedAuthStore()
	if _, err := delegated.Bind(context.Background(), storage.DelegatedAuthBinding{
		ChannelId: channelId, Network: managedNetwork, CallerIdentity: "svc",
	}); err != nil {
		t.Fatal(err)
	}
	payload := managedEnvelope((&batchsettlement.BatchSettlementEnrichedRefundPayload{
		Type:          "refund",
		ChannelConfig: cfg,
		Voucher:       voucherFields(channelId, "0", dummySig),
		Amount:        "1000",
		RefundNonce:   "0",
	}).ToMap())
	reqs := types.PaymentRequirements{
		Scheme:  batchsettlement.SchemeBatched,
		Network: managedNetwork,
		Amount:  "1000",
		Asset:   managedToken,
		PayTo:   managedReceiver,
		Extra:   map[string]interface{}{"receiverAuthorizer": auth.Address(), "withdrawDelay": 900},
	}
	newScheme := func(read func(string, ...interface{}) (interface{}, error)) *BatchSettlementEvmScheme {
		t.Helper()
		scheme, err := NewBatchSettlementEvmSchemeWithConfig(
			&fakeFacilitatorSigner{addresses: []string{"0xfacilitator"}, readContract: read},
			auth,
			&BatchSettlementEvmSchemeConfig{
				ResolveCallerIdentity: identityResolver("svc"),
				DelegatedAuthStore:    delegated,
			},
		)
		if err != nil {
			t.Fatal(err)
		}
		return scheme
	}

	t.Run("failed read", func(t *testing.T) {
		_, err := newScheme(func(string, ...interface{}) (interface{}, error) {
			return nil, errors.New("rpc down")
		}).Settle(context.Background(), payload, reqs, nil)
		var se *x402.SettleError
		if !errors.As(err, &se) || se.ErrorReason != ErrRpcReadFailed || auth.refunds != 0 {
			t.Fatalf("err=%v refunds=%d", err, auth.refunds)
		}
	})
	t.Run("nothing to refund", func(t *testing.T) {
		before := auth.refunds
		resp, err := newScheme(func(functionName string, _ ...interface{}) (interface{}, error) {
			if functionName == "tryAggregate" {
				return multicallChannelStateResult(t, big.NewInt(0), big.NewInt(0), 0, big.NewInt(0)), nil
			}
			return nil, errors.New("unexpected rpc")
		}).Settle(context.Background(), payload, reqs, nil)
		if err != nil || resp.Success || resp.ErrorReason != ErrRefundNoBalance || auth.refunds != before {
			t.Fatalf("resp=%+v err=%v refunds=%d", resp, err, auth.refunds-before)
		}
	})
}

func TestScheme_CallerIdentityRefundChecksChannelConfig(t *testing.T) {
	auth := &countingAuthorizer{fakeAuthorizerSigner: fakeAuthorizerSigner{addr: managedAuthorizer().Address()}}
	cfg := managedConfig(auth.Address(), "00")
	channelId := mustChannelId(t, cfg)
	delegated := storage.NewInMemoryDelegatedAuthStore()
	if _, err := delegated.Bind(context.Background(), storage.DelegatedAuthBinding{
		ChannelId: channelId, Network: managedNetwork, CallerIdentity: "svc",
	}); err != nil {
		t.Fatal(err)
	}
	signer := &fakeFacilitatorSigner{
		addresses:    []string{"0xfacilitator"},
		readContract: func(string, ...interface{}) (interface{}, error) { return nil, errors.New("rpc down") },
	}
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: func(DelegatedSettleContext) (string, error) { return "svc", nil },
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	payload := managedEnvelope((&batchsettlement.BatchSettlementEnrichedRefundPayload{
		Type:          "refund",
		ChannelConfig: cfg,
		Voucher:       voucherFields(channelId, "0", dummySig),
		Amount:        "1000",
		RefundNonce:   "0",
	}).ToMap())
	reqs := types.PaymentRequirements{
		Scheme:  batchsettlement.SchemeBatched,
		Network: managedNetwork,
		Amount:  "1000",
		Asset:   managedToken,
		PayTo:   managedPayer,
		Extra:   map[string]interface{}{"receiverAuthorizer": auth.Address(), "withdrawDelay": 900},
	}
	resp, err := scheme.Settle(context.Background(), payload, reqs, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrReceiverMismatch || auth.refunds != 0 {
		t.Fatalf("resp=%+v err=%v refunds=%d", resp, err, auth.refunds)
	}
}

func TestScheme_GetExtraDelegatedRefundTracksCallerIdentity(t *testing.T) {
	cases := []struct {
		name   string
		config *BatchSettlementEvmSchemeConfig
		want   bool
	}{
		{
			name: "caller identity configured",
			config: &BatchSettlementEvmSchemeConfig{
				ResolveCallerIdentity: identityResolver("svc"),
				DelegatedAuthStore:    storage.NewInMemoryDelegatedAuthStore(),
			},
			want: true,
		},
		{name: "no caller identity", config: &BatchSettlementEvmSchemeConfig{}, want: false},
		{name: "nil config", config: nil, want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			scheme, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), managedAuthorizer(), tc.config)
			if err != nil {
				t.Fatal(err)
			}
			got := scheme.GetExtra(x402.Network(managedNetwork))
			if got["delegatedRefund"] != tc.want {
				t.Fatalf("delegatedRefund = %v, want %v", got["delegatedRefund"], tc.want)
			}
			if _, has := got["refundAuthorizer"]; has {
				t.Fatalf("refundAuthorizer must never be advertised: %+v", got)
			}
			if _, has := got["refundAuth"]; has {
				t.Fatalf("legacy refundAuth must not be advertised: %+v", got)
			}
		})
	}
}

func TestScheme_ResolveCallerIdentityRequiresDelegatedAuthStore(t *testing.T) {
	_, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), managedAuthorizer(), &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: func(DelegatedSettleContext) (string, error) { return "svc", nil },
	})
	if err == nil {
		t.Fatal("expected constructor error without a DelegatedAuthStore")
	}
}

func TestScheme_ManagedClaimFinishFailureKeepsMarker(t *testing.T) {
	auth := managedAuthorizer()
	inner := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	seedManagedChannel(t, inner, storedManagedChannel(cfg, channelId, &channelFields{
		ChargeCount: 4, Signature: "0xcafe",
	}))
	store := &allowNUpdates{InMemoryChannelStorage: inner, allow: 2}
	signer := newManagedSigner(t, nil)
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		VoucherStore: &VoucherStoreConfig{Storage: store},
	})
	if err != nil {
		t.Fatal(err)
	}
	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: "0xcafe", TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	payload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:   "claim",
		Claims: []batchsettlement.BatchSettlementVoucherClaim{claim},
	}).ToMap())

	resp, err := scheme.Settle(context.Background(), payload, managedRequirements(auth.addr), nil)
	if err != nil || resp == nil || !resp.Success {
		t.Fatalf("got %+v %v", resp, err)
	}
	got, err := inner.Get(context.Background(), channelId)
	if err != nil || got.ChargeCount != 4 || got.PendingClaim == nil || got.PendingClaim.AttestedCount != 4 || got.PendingClaim.ClaimedTo != "1000" {
		t.Fatalf("marker = %+v err=%v", got, err)
	}

	repairRPC := &managedRPC{totalClaimed: big.NewInt(1000), balance: big.NewInt(10000)}
	repair := newTestManager(t, newManagedSigner(t, repairRPC), inner, auth, false, nil)
	results, err := repair.Claim(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 0 || repair.signer.(*fakeFacilitatorSigner).writeCalls != 0 {
		t.Fatalf("repair results=%+v", results)
	}
	got, err = inner.Get(context.Background(), channelId)
	if err != nil || got.ChargeCount != 0 || got.PendingClaim != nil || got.TotalClaimed != "1000" {
		t.Fatalf("repaired %+v %v", got, err)
	}
}

func TestScheme_ManagedClaimSupersededReturnsChannelBusy(t *testing.T) {
	auth := managedAuthorizer()
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	cfg := managedConfig(auth.addr, "00")
	channelId := mustChannelId(t, cfg)
	// The row already holds a newer voucher than the one in the claim payload.
	seedManagedChannel(t, store, storedManagedChannel(cfg, channelId, &channelFields{
		ChargedCumulativeAmount: "1500",
		SignedMaxClaimable:      "1500",
		Signature:               "0xnewer",
		ChargeCount:             5,
	}))
	signer := newManagedSigner(t, nil)
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		VoucherStore: &VoucherStoreConfig{Storage: store},
	})
	if err != nil {
		t.Fatal(err)
	}
	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: "0xcafe", TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	payload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:   "claim",
		Claims: []batchsettlement.BatchSettlementVoucherClaim{claim},
	}).ToMap())

	resp, err := scheme.Settle(context.Background(), payload, managedRequirements(auth.addr), nil)
	if err != nil || resp == nil || resp.Success || resp.ErrorReason != ErrChannelBusy {
		t.Fatalf("got %+v %v", resp, err)
	}
	if signer.writeCalls != 0 {
		t.Fatalf("writeCalls = %d, want none", signer.writeCalls)
	}
	got, _ := store.Get(context.Background(), channelId)
	if got.PendingClaim != nil || got.ChargeCount != 5 || got.TotalClaimed != "0" {
		t.Fatalf("stored %+v", got)
	}
}

func TestScheme_ManagedDelegatedCallerGate_CrossProjectCallerRejected(t *testing.T) {
	auth := managedAuthorizer()
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	delegated := storage.NewInMemoryDelegatedAuthStore()
	cfg := managedIdentityConfig(auth.addr)
	channelId := mustChannelId(t, cfg)
	reqs := managedIdentityRequirements(auth.addr)

	schemeA, err := NewBatchSettlementEvmSchemeWithConfig(managedDepositSigner(t), auth, &BatchSettlementEvmSchemeConfig{
		VoucherStore:          &VoucherStoreConfig{Storage: store},
		ResolveCallerIdentity: identityResolver("project-a"),
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	depositPayload := signedManagedDeposit(t, cfg, channelId)
	settled, err := schemeA.Settle(context.Background(), depositPayload, reqs, nil)
	if err != nil || !settled.Success {
		t.Fatalf("project-a managed deposit settle: %+v %v", settled, err)
	}

	schemeB, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), auth, &BatchSettlementEvmSchemeConfig{
		VoucherStore:          &VoucherStoreConfig{Storage: store},
		ResolveCallerIdentity: identityResolver("project-b"),
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	respB, err := schemeB.Verify(context.Background(), voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if respB.IsValid || respB.InvalidReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("project-b managed verify = %+v, want %s", respB, ErrDelegatedSettleUnauthenticated)
	}
	if held, _ := store.IsHeld(context.Background(), channelId, ""); held {
		t.Fatal("unauthorized verify must not hold channel lock")
	}
}

func TestScheme_ManagedClaimMultiBatchRejectsBeforeAttestation(t *testing.T) {
	auth := managedAuthorizer()
	store := storage.NewInMemoryChannelStorage[*FacilitatorChannel]()
	delegated := storage.NewInMemoryDelegatedAuthStore()
	cfgA := managedConfig(auth.addr, "b1")
	cfgB := managedConfig(auth.addr, "b2")
	chanA := mustChannelId(t, cfgA)
	chanB := mustChannelId(t, cfgB)
	seedManagedChannel(t, store, storedManagedChannel(cfgA, chanA, &channelFields{
		ChargedCumulativeAmount: "1000",
		SignedMaxClaimable:      "1000",
		ChargeCount:             2,
	}))
	seedManagedChannel(t, store, storedManagedChannel(cfgB, chanB, &channelFields{
		ChargedCumulativeAmount: "1000",
		SignedMaxClaimable:      "1000",
		ChargeCount:             3,
	}))
	bindManagedIdentity(t, delegated, chanA, "project-a")

	signer := newManagedSigner(t, nil)
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		VoucherStore:          &VoucherStoreConfig{Storage: store},
		ResolveCallerIdentity: identityResolver("project-a"),
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	claimA := batchsettlement.BatchSettlementVoucherClaim{Signature: "0xcafe", TotalClaimed: "1000"}
	claimA.Voucher.Channel = cfgA
	claimA.Voucher.MaxClaimableAmount = "1000"
	claimB := batchsettlement.BatchSettlementVoucherClaim{Signature: "0xbeef", TotalClaimed: "1000"}
	claimB.Voucher.Channel = cfgB
	claimB.Voucher.MaxClaimableAmount = "1000"
	payload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:   "claim",
		Claims: []batchsettlement.BatchSettlementVoucherClaim{claimA, claimB},
	}).ToMap())

	resp, err := scheme.Settle(context.Background(), payload, managedRequirements(auth.addr), nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("managed multi-claim got %+v %v, want %s", resp, err, ErrDelegatedSettleUnauthenticated)
	}
	if signer.writeCalls != 0 {
		t.Fatalf("writeCalls = %d, want 0", signer.writeCalls)
	}
	gotA, _ := store.Get(context.Background(), chanA)
	gotB, _ := store.Get(context.Background(), chanB)
	if gotA.PendingClaim != nil || gotB.PendingClaim != nil {
		t.Fatalf("unauthorized claim must not attest markers: A=%+v B=%+v", gotA.PendingClaim, gotB.PendingClaim)
	}
}
