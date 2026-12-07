package facilitator

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
	"github.com/x402-foundation/x402/go/v2/types"
)

// fakeFacilitatorSigner is a no-op FacilitatorEvmSigner used when routing should
// fail before any RPC is required. Methods that depend on RPC return errors.
type fakeFacilitatorSigner struct {
	addresses []string
	chainId   *big.Int

	// Optional overrides for signer behavior used by focused execution tests.
	verifyTypedData func(address string) (bool, error)
	readContract    func(functionName string, args ...interface{}) (interface{}, error)
	writeContract   func(functionName string, args ...interface{}) (string, error)
	getCode         func(address string) ([]byte, error)
	getBalance      func(address string, token string) (*big.Int, error)
	sendTransaction func(to string, data []byte) (string, error)
	waitForReceipt  func(txHash string) (*evm.TransactionReceipt, error)
	verifyCalls     int
	verifyAddrs     []string
	writeCalls      int
	writeFns        []string
	lastDataSuffix  []byte
	sendCalls       int
}

func (f *fakeFacilitatorSigner) GetAddresses() []string { return f.addresses }
func (f *fakeFacilitatorSigner) ReadContract(_ context.Context, _ string, _ []byte, functionName string, args ...interface{}) (interface{}, error) {
	if f.readContract != nil {
		return f.readContract(functionName, args...)
	}
	return nil, errors.New("no rpc")
}
func (f *fakeFacilitatorSigner) VerifyTypedData(_ context.Context, address string, _ evm.TypedDataDomain, _ map[string][]evm.TypedDataField, _ string, _ map[string]interface{}, _ []byte) (bool, error) {
	f.verifyCalls++
	f.verifyAddrs = append(f.verifyAddrs, address)
	if f.verifyTypedData != nil {
		return f.verifyTypedData(address)
	}
	return false, errors.New("no rpc")
}
func (f *fakeFacilitatorSigner) WriteContract(_ context.Context, _ string, _ []byte, functionName string, dataSuffix []byte, args ...interface{}) (string, error) {
	f.writeCalls++
	f.writeFns = append(f.writeFns, functionName)
	f.lastDataSuffix = append([]byte(nil), dataSuffix...)
	if f.writeContract != nil {
		return f.writeContract(functionName, args...)
	}
	return "", errors.New("no rpc")
}
func (f *fakeFacilitatorSigner) SendTransaction(_ context.Context, to string, data []byte) (string, error) {
	f.sendCalls++
	if f.sendTransaction != nil {
		return f.sendTransaction(to, data)
	}
	return "", errors.New("no rpc")
}
func (f *fakeFacilitatorSigner) WaitForTransactionReceipt(_ context.Context, txHash string) (*evm.TransactionReceipt, error) {
	if f.waitForReceipt != nil {
		return f.waitForReceipt(txHash)
	}
	return nil, errors.New("no rpc")
}
func (f *fakeFacilitatorSigner) GetBalance(_ context.Context, address string, token string) (*big.Int, error) {
	if f.getBalance != nil {
		return f.getBalance(address, token)
	}
	return big.NewInt(0), nil
}
func (f *fakeFacilitatorSigner) GetChainID(_ context.Context) (*big.Int, error) {
	if f.chainId != nil {
		return f.chainId, nil
	}
	return big.NewInt(8453), nil
}
func (f *fakeFacilitatorSigner) GetCode(_ context.Context, address string) ([]byte, error) {
	if f.getCode != nil {
		return f.getCode(address)
	}
	return nil, nil // default: EOA (no code)
}

// fakeAuthorizerSigner is a no-op AuthorizerSigner.
type fakeAuthorizerSigner struct{ addr string }

func (a *fakeAuthorizerSigner) Address() string { return a.addr }
func (a *fakeAuthorizerSigner) SignClaimBatch(_ context.Context, _ []batchsettlement.BatchSettlementVoucherClaim, _ string) ([]byte, error) {
	return []byte("sig"), nil
}
func (a *fakeAuthorizerSigner) SignRefund(_ context.Context, _ string, _ string, _ string, _ string) ([]byte, error) {
	return []byte("sig"), nil
}

func newScheme() *BatchSettlementEvmScheme {
	return NewBatchSettlementEvmScheme(
		&fakeFacilitatorSigner{addresses: []string{"0xfacilitator"}},
		&fakeAuthorizerSigner{addr: "0xauthorizer"},
	)
}

func TestScheme_Identifier(t *testing.T) {
	s := newScheme()
	if s.Scheme() != batchsettlement.SchemeBatched {
		t.Fatalf("scheme = %s", s.Scheme())
	}
	if s.CaipFamily() != "eip155:*" {
		t.Fatalf("caip = %s", s.CaipFamily())
	}
}

func TestScheme_GetExtra(t *testing.T) {
	s := newScheme()
	got := s.GetExtra(x402.Network("eip155:8453"))
	if got["receiverAuthorizer"] != "0xauthorizer" {
		t.Fatalf("extra = %+v", got)
	}
}

func TestScheme_GetSigners(t *testing.T) {
	s := newScheme()
	got := s.GetSigners(x402.Network("eip155:8453"))
	if len(got) != 1 || got[0] != "0xfacilitator" {
		t.Fatalf("signers = %+v", got)
	}
}

func payloadEnvelope(network string, payload map[string]interface{}) types.PaymentPayload {
	return types.PaymentPayload{
		X402Version: 2,
		Payload:     payload,
		Accepted: types.PaymentRequirements{
			Scheme:  batchsettlement.SchemeBatched,
			Network: network,
		},
	}
}

func TestVerify_BadScheme(t *testing.T) {
	s := newScheme()
	pp := payloadEnvelope("eip155:8453", map[string]interface{}{"type": "voucher"})
	pp.Accepted.Scheme = "exact"
	req := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"}
	resp, err := s.Verify(context.Background(), pp, req, nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if resp.IsValid || resp.InvalidReason != ErrInvalidScheme {
		t.Fatalf("got %+v", resp)
	}
}

func TestVerify_NetworkMismatch(t *testing.T) {
	s := newScheme()
	pp := payloadEnvelope("eip155:1", map[string]interface{}{"type": "voucher"})
	req := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"}
	resp, err := s.Verify(context.Background(), pp, req, nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if resp.IsValid || resp.InvalidReason != ErrNetworkMismatch {
		t.Fatalf("got %+v", resp)
	}
}

func TestVerify_UnknownPayload(t *testing.T) {
	s := newScheme()
	pp := payloadEnvelope("eip155:8453", map[string]interface{}{"type": "mystery"})
	req := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"}
	resp, err := s.Verify(context.Background(), pp, req, nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if resp.IsValid || resp.InvalidReason != ErrInvalidPayload {
		t.Fatalf("got %+v", resp)
	}
}

func TestVerify_MalformedDepositPayload(t *testing.T) {
	s := newScheme()
	// IsDepositPayload requires type=deposit + channelConfig + voucher + deposit.
	// Pass them, but with channelConfig as a non-map so DepositPayloadFromMap errors.
	pp := payloadEnvelope("eip155:8453", map[string]interface{}{
		"type":          "deposit",
		"channelConfig": "not-a-map",
		"voucher":       map[string]interface{}{},
		"deposit":       map[string]interface{}{},
	})
	req := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"}
	_, err := s.Verify(context.Background(), pp, req, nil)
	var ve *x402.VerifyError
	if !errors.As(err, &ve) || ve.InvalidReason != ErrInvalidDepositPayload {
		t.Fatalf("got err = %v", err)
	}
}

func TestVerify_MalformedVoucherPayload(t *testing.T) {
	s := newScheme()
	// IsVoucherPayload requires type=voucher + channelConfig + voucher. Pass them,
	// but with channelConfig as a non-map so VoucherPayloadFromMap errors.
	pp := payloadEnvelope("eip155:8453", map[string]interface{}{
		"type":          "voucher",
		"channelConfig": "not-a-map",
		"voucher": map[string]interface{}{
			"channelId":          "0xabc",
			"maxClaimableAmount": "1",
			"signature":          "0xsig",
		},
	})
	req := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"}
	_, err := s.Verify(context.Background(), pp, req, nil)
	var ve *x402.VerifyError
	if !errors.As(err, &ve) || ve.InvalidReason != ErrInvalidVoucherPayload {
		t.Fatalf("got err = %v", err)
	}
}

func TestSettle_UnknownAction(t *testing.T) {
	s := newScheme()
	pp := payloadEnvelope("eip155:8453", map[string]interface{}{"settleAction": "no-such-thing"})
	req := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"}
	_, err := s.Settle(context.Background(), pp, req, nil)
	var se *x402.SettleError
	if !errors.As(err, &se) || se.ErrorReason != ErrUnknownSettleAction {
		t.Fatalf("got err = %v", err)
	}
}

func TestSettle_MalformedDepositPayload(t *testing.T) {
	s := newScheme()
	pp := payloadEnvelope("eip155:8453", map[string]interface{}{
		"type":          "deposit",
		"channelConfig": "not-a-map",
		"voucher":       map[string]interface{}{},
		"deposit":       map[string]interface{}{},
	})
	req := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"}
	_, err := s.Settle(context.Background(), pp, req, nil)
	var se *x402.SettleError
	if !errors.As(err, &se) || se.ErrorReason != ErrInvalidDepositPayload {
		t.Fatalf("got err = %v", err)
	}
}

func TestSettle_MalformedClaimPayload(t *testing.T) {
	s := newScheme()
	// IsClaimPayload requires type=claim + claims. Pass a non-list claims so
	// ClaimPayloadFromMap errors.
	pp := payloadEnvelope("eip155:8453", map[string]interface{}{
		"type":   "claim",
		"claims": "not-a-list",
	})
	req := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"}
	_, err := s.Settle(context.Background(), pp, req, nil)
	var se *x402.SettleError
	if !errors.As(err, &se) || se.ErrorReason != ErrInvalidClaimPayload {
		t.Fatalf("got err = %v", err)
	}
}

// TestVerify_MalformedRefundPayload ensures refund payloads route to
// VerifyRefundVoucher. A malformed refund must surface as
// `invalid_batch_settlement_evm_refund_payload`, not the generic invalid type.
func TestVerify_MalformedRefundPayload(t *testing.T) {
	s := newScheme()
	pp := payloadEnvelope("eip155:8453", map[string]interface{}{
		"type":          "refund",
		"channelConfig": "not-a-map",
		"voucher": map[string]interface{}{
			"channelId":          "0xabc",
			"maxClaimableAmount": "0",
			"signature":          "0xsig",
		},
	})
	req := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"}
	_, err := s.Verify(context.Background(), pp, req, nil)
	var ve *x402.VerifyError
	if !errors.As(err, &ve) || ve.InvalidReason != ErrInvalidRefundPayload {
		t.Fatalf("got err = %v (want %s)", err, ErrInvalidRefundPayload)
	}
}

func TestSettle_MalformedRefundPayload(t *testing.T) {
	s := newScheme()
	// IsEnrichedRefundPayload requires type=refund + channelConfig + voucher +
	// amount + refundNonce + claims. Pass them, but with channelConfig as a
	// non-map so EnrichedRefundPayloadFromMap errors.
	pp := payloadEnvelope("eip155:8453", map[string]interface{}{
		"type":          "refund",
		"channelConfig": "not-a-map",
		"voucher":       map[string]interface{}{},
		"amount":        "1",
		"refundNonce":   "1",
		"claims":        []interface{}{},
	})
	req := types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"}
	_, err := s.Settle(context.Background(), pp, req, nil)
	var se *x402.SettleError
	if !errors.As(err, &se) || se.ErrorReason != ErrInvalidRefundPayload {
		t.Fatalf("got err = %v", err)
	}
}

func selfManagedDepositPayload(channelId string) *batchsettlement.BatchSettlementDepositPayload {
	return &batchsettlement.BatchSettlementDepositPayload{
		Type:          "deposit",
		ChannelConfig: batchsettlement.ChannelConfig{Payer: "0xpayer"},
		Voucher:       batchsettlement.BatchSettlementVoucherFields{ChannelId: channelId},
		Deposit:       batchsettlement.BatchSettlementDepositData{Amount: "1000"},
	}
}

func selfManagedDepositRequirements() types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:  batchsettlement.SchemeBatched,
		Network: "eip155:84532",
	}
}

func TestResolveDepositDelegatedCaller_SkipsWithoutResolver(t *testing.T) {
	got, err := ResolveDepositDelegatedCaller(context.Background(), nil, nil,
		types.PaymentPayload{}, selfManagedDepositPayload("0xchan"),
		selfManagedDepositRequirements(), nil)
	if err != nil || got != "" {
		t.Fatalf("got (%q, %v)", got, err)
	}
}

func TestResolveDepositDelegatedCaller_ResolutionFailureIsUnauthenticated(t *testing.T) {
	resolve := func(DelegatedSettleContext) (string, error) { return "", errors.New("idp down") }
	_, err := ResolveDepositDelegatedCaller(context.Background(), resolve, storage.NewInMemoryDelegatedAuthStore(),
		types.PaymentPayload{}, selfManagedDepositPayload("0xchan"),
		selfManagedDepositRequirements(), nil)
	var se *x402.SettleError
	if !errors.As(err, &se) || se.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("got err = %v", err)
	}
}

func TestResolveDepositDelegatedCaller_EmptyIdentityIsUnauthenticated(t *testing.T) {
	resolve := func(DelegatedSettleContext) (string, error) { return "", nil }
	_, err := ResolveDepositDelegatedCaller(context.Background(), resolve, storage.NewInMemoryDelegatedAuthStore(),
		types.PaymentPayload{}, selfManagedDepositPayload("0xchan"),
		selfManagedDepositRequirements(), nil)
	var se *x402.SettleError
	if !errors.As(err, &se) || se.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("got err = %v", err)
	}
}

func TestSettle_SelfManagedDepositBindingConflictFailsBeforeBroadcast(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "09")
	channelId := mustChannelId(t, cfg)
	delegated := storage.NewInMemoryDelegatedAuthStore()
	if _, err := delegated.Bind(context.Background(), storage.DelegatedAuthBinding{
		ChannelId: channelId, Network: managedNetwork, CallerIdentity: "owner-a",
	}); err != nil {
		t.Fatal(err)
	}
	signer := newManagedSigner(t, nil)
	signer.getBalance = func(string, string) (*big.Int, error) { return big.NewInt(10000), nil }
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: func(DelegatedSettleContext) (string, error) { return "owner-b", nil },
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}

	_, err = scheme.Settle(context.Background(),
		managedDepositEnvelope(cfg, channelId), types.PaymentRequirements{
			Scheme:  batchsettlement.SchemeBatched,
			Network: managedNetwork,
			Amount:  "1000",
			Asset:   managedToken,
			PayTo:   managedReceiver,
			Extra: map[string]interface{}{
				"receiverAuthorizer": auth.addr,
				"name":               "USDC",
				"version":            "2",
			},
		}, nil)
	var se *x402.SettleError
	if !errors.As(err, &se) || se.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("binding conflict must fail before broadcast, got err = %v", err)
	}
	if signer.writeCalls != 0 || signer.sendCalls != 0 {
		t.Fatalf("conflict broadcast writes=%d sends=%d", signer.writeCalls, signer.sendCalls)
	}
	got, _ := delegated.Get(context.Background(), channelId, managedNetwork)
	if got == nil || got.CallerIdentity != "owner-a" {
		t.Fatalf("bind conflict must keep first writer, got %+v", got)
	}
}

func selfManagedReqs(receiverAuthorizer string) types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:  batchsettlement.SchemeBatched,
		Network: managedNetwork,
		Amount:  "1000",
		Asset:   managedToken,
		PayTo:   managedReceiver,
		Extra: map[string]interface{}{
			"receiverAuthorizer": receiverAuthorizer,
			"name":               "USDC",
			"version":            "2",
		},
	}
}

func TestScheme_SelfManagedDelegatedCallerGate_CrossProjectAttackBlocked(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "a1")
	channelId := mustChannelId(t, cfg)
	delegated := storage.NewInMemoryDelegatedAuthStore()

	depositSigner := managedDepositSigner(t)
	schemeA, err := NewBatchSettlementEvmSchemeWithConfig(depositSigner, auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: identityResolver("project-a"),
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	depositPayload := signedManagedDeposit(t, cfg, channelId)
	reqs := selfManagedReqs(auth.addr)
	settled, err := schemeA.Settle(context.Background(), depositPayload, reqs, nil)
	if err != nil || !settled.Success {
		t.Fatalf("project-a deposit settle: %+v %v", settled, err)
	}

	var gotStep DelegatedSettleStep
	schemeB, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: func(c DelegatedSettleContext) (string, error) {
			gotStep = c.Step
			return "project-b", nil
		},
		DelegatedAuthStore: delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	voucherPayload := voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "")
	respB, err := schemeB.Verify(context.Background(), voucherPayload, reqs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if respB.IsValid || respB.InvalidReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("project-b verify = %+v, want %s", respB, ErrDelegatedSettleUnauthenticated)
	}
	if gotStep != DelegatedSettleStepVerify {
		t.Fatalf("step = %q, want %q", gotStep, DelegatedSettleStepVerify)
	}

	schemeAVerify, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: identityResolver("project-a"),
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	respA, err := schemeAVerify.Verify(context.Background(), voucherPayload, reqs, nil)
	if err != nil || !respA.IsValid {
		t.Fatalf("project-a verify = %+v %v, want valid", respA, err)
	}
}

func TestScheme_SelfManagedDelegatedCallerGate_UnboundAndStoreError(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "a2")
	channelId := mustChannelId(t, cfg)
	reqs := selfManagedReqs(auth.addr)

	scheme, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: identityResolver("project-a"),
		DelegatedAuthStore:    storage.NewInMemoryDelegatedAuthStore(),
	})
	if err != nil {
		t.Fatal(err)
	}

	vResp, err := scheme.Verify(context.Background(), voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""), reqs, nil)
	if err != nil || vResp.IsValid || vResp.InvalidReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("unbound voucher verify = %+v %v", vResp, err)
	}

	rResp, err := scheme.Verify(context.Background(), refundEnvelope(cfg, voucherFields(channelId, "1000", dummySig), "", "", ""), reqs, nil)
	if err != nil || rResp.IsValid || rResp.InvalidReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("unbound refund verify = %+v %v", rResp, err)
	}

	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: "0xcafe", TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	claimPayload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:   "claim",
		Claims: []batchsettlement.BatchSettlementVoucherClaim{claim},
	}).ToMap())
	cResp, err := scheme.Settle(context.Background(), claimPayload, reqs, nil)
	if err != nil || cResp.Success || cResp.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("unbound claim settle = %+v %v", cResp, err)
	}

	failingScheme, err := NewBatchSettlementEvmSchemeWithConfig(newManagedSigner(t, nil), auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: identityResolver("project-a"),
		DelegatedAuthStore:    failingDelegatedAuth{},
	})
	if err != nil {
		t.Fatal(err)
	}
	vErrResp, err := failingScheme.Verify(context.Background(), voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""), reqs, nil)
	if err != nil || vErrResp.IsValid || vErrResp.InvalidReason != ErrVoucherStoreUnavailable {
		t.Fatalf("store error verify = %+v %v", vErrResp, err)
	}
	cErrResp, err := failingScheme.Settle(context.Background(), claimPayload, reqs, nil)
	if err != nil || cErrResp.Success || cErrResp.ErrorReason != ErrVoucherStoreUnavailable {
		t.Fatalf("store error claim = %+v %v", cErrResp, err)
	}
}

func TestScheme_SelfManagedDelegatedCallerGate_SelfAuthorizingSeller(t *testing.T) {
	auth := managedAuthorizer()
	selfAuthAddr := "0x2222222222222222222222222222222222222222"
	cfg := managedConfig(selfAuthAddr, "a3")
	channelId := mustChannelId(t, cfg)
	reqs := selfManagedReqs(selfAuthAddr)
	delegated := storage.NewInMemoryDelegatedAuthStore()

	signer := newManagedSigner(t, nil)
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: identityResolver("seller-b"),
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}

	vResp, err := scheme.Verify(context.Background(), voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""), reqs, nil)
	if err != nil || !vResp.IsValid {
		t.Fatalf("self-auth verify = %+v %v, want valid", vResp, err)
	}

	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: "0xcafe", TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	claimPayload := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:                     "claim",
		Claims:                   []batchsettlement.BatchSettlementVoucherClaim{claim},
		ClaimAuthorizerSignature: "0x" + strings.Repeat("11", 65),
	}).ToMap())
	cResp, err := scheme.Settle(context.Background(), claimPayload, reqs, nil)
	if err != nil || !cResp.Success {
		t.Fatalf("self-auth signed claim = %+v %v, want success", cResp, err)
	}

	bindManagedIdentity(t, delegated, channelId, "project-a")
	vConflict, err := scheme.Verify(context.Background(), voucherEnvelope(cfg, voucherFields(channelId, "1000", dummySig), ""), reqs, nil)
	if err != nil || vConflict.IsValid || vConflict.InvalidReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("self-auth conflicting verify = %+v %v", vConflict, err)
	}
	cConflict, err := scheme.Settle(context.Background(), claimPayload, reqs, nil)
	if err != nil || cConflict.Success || cConflict.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("self-auth conflicting claim = %+v %v", cConflict, err)
	}
}

func TestScheme_SelfManagedDelegatedCallerGate_DepositVerifyTopUp(t *testing.T) {
	auth := managedAuthorizer()
	cfg := managedConfig(auth.addr, "a4")
	channelId := mustChannelId(t, cfg)
	reqs := selfManagedReqs(auth.addr)
	delegated := storage.NewInMemoryDelegatedAuthStore()
	depositPayload := signedManagedDeposit(t, cfg, channelId)

	schemeA, err := NewBatchSettlementEvmSchemeWithConfig(managedDepositSigner(t), auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: identityResolver("project-a"),
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	newResp, err := schemeA.Verify(context.Background(), depositPayload, reqs, nil)
	if err != nil || !newResp.IsValid {
		t.Fatalf("brand-new deposit verify = %+v %v", newResp, err)
	}

	bindManagedIdentity(t, delegated, channelId, "project-a")

	sameResp, err := schemeA.Verify(context.Background(), depositPayload, reqs, nil)
	if err != nil || !sameResp.IsValid {
		t.Fatalf("same-project top-up verify = %+v %v", sameResp, err)
	}

	schemeB, err := NewBatchSettlementEvmSchemeWithConfig(managedDepositSigner(t), auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: identityResolver("project-b"),
		DelegatedAuthStore:    delegated,
	})
	if err != nil {
		t.Fatal(err)
	}
	wrongResp, err := schemeB.Verify(context.Background(), depositPayload, reqs, nil)
	if err != nil || wrongResp.IsValid || wrongResp.InvalidReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("wrong-project top-up verify = %+v %v", wrongResp, err)
	}
}

func TestScheme_SelfManagedClaimMultiBatchRejectsIfAnyChannelUnauthorized(t *testing.T) {
	auth := managedAuthorizer()
	cfgA := managedConfig(auth.addr, "a5")
	cfgB := managedConfig(auth.addr, "a6")
	chanA := mustChannelId(t, cfgA)
	chanB := mustChannelId(t, cfgB)
	reqs := selfManagedReqs(auth.addr)

	delegated := storage.NewInMemoryDelegatedAuthStore()
	bindManagedIdentity(t, delegated, chanA, "project-a")
	bindManagedIdentity(t, delegated, chanB, "project-b")

	signer := newManagedSigner(t, nil)
	var gotStep DelegatedSettleStep
	resolveCalls := 0
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: func(c DelegatedSettleContext) (string, error) {
			resolveCalls++
			gotStep = c.Step
			return "project-a", nil
		},
		DelegatedAuthStore: delegated,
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

	resp, err := scheme.Settle(context.Background(), payload, reqs, nil)
	if err != nil || resp.Success || resp.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("multi-claim got %+v %v, want %s", resp, err, ErrDelegatedSettleUnauthenticated)
	}
	if signer.writeCalls != 0 {
		t.Fatalf("writeCalls = %d, want 0", signer.writeCalls)
	}
	if gotStep != DelegatedSettleStepClaim || resolveCalls != 1 {
		t.Fatalf("step=%q resolveCalls=%d, want claim and 1", gotStep, resolveCalls)
	}
}

type stepCaptureDelegatedAuthStore struct {
	storage.DelegatedAuthStore
	steps []DelegatedSettleStep
}

func (s *stepCaptureDelegatedAuthStore) Get(ctx context.Context, channelId, network string) (*storage.DelegatedAuthBinding, error) {
	if step, ok := DelegatedSettleStepFromContext(ctx); ok {
		s.steps = append(s.steps, step)
	}
	return s.DelegatedAuthStore.Get(ctx, channelId, network)
}

func TestScheme_SelfManagedNonDelegatedUnauthenticatedCallerAndStepContext(t *testing.T) {
	auth := managedAuthorizer()
	sellerKey := "0x2222222222222222222222222222222222222222"
	cfg := managedConfig(sellerKey, "a7")
	channelId := mustChannelId(t, cfg)
	reqs := selfManagedReqs(sellerKey)

	spyStore := &stepCaptureDelegatedAuthStore{DelegatedAuthStore: storage.NewInMemoryDelegatedAuthStore()}
	signer := newManagedSigner(t, nil)
	scheme, err := NewBatchSettlementEvmSchemeWithConfig(signer, auth, &BatchSettlementEvmSchemeConfig{
		ResolveCallerIdentity: func(DelegatedSettleContext) (string, error) { return "", nil },
		DelegatedAuthStore:    spyStore,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Unbound non-delegated channel allows unauthenticated verify and signed claim.
	vResp, err := scheme.Verify(context.Background(), voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), reqs, nil)
	if err != nil || vResp.InvalidReason == ErrDelegatedSettleUnauthenticated {
		t.Fatalf("unauthenticated unbound non-delegated verify = %+v %v", vResp, err)
	}
	claim := batchsettlement.BatchSettlementVoucherClaim{Signature: "0xcafe", TotalClaimed: "1000"}
	claim.Voucher.Channel = cfg
	claim.Voucher.MaxClaimableAmount = "1000"
	signedClaim := managedEnvelope((&batchsettlement.BatchSettlementClaimPayload{
		Type:                     "claim",
		Claims:                   []batchsettlement.BatchSettlementVoucherClaim{claim},
		ClaimAuthorizerSignature: "0x" + strings.Repeat("aa", 65),
	}).ToMap())
	cResp, err := scheme.Settle(context.Background(), signedClaim, reqs, nil)
	if err != nil || cResp.ErrorReason == ErrDelegatedSettleUnauthenticated {
		t.Fatalf("unauthenticated unbound signed claim = %+v %v", cResp, err)
	}

	if len(spyStore.steps) != 2 || spyStore.steps[0] != DelegatedSettleStepVerify || spyStore.steps[1] != DelegatedSettleStepClaim {
		t.Fatalf("captured steps = %v, want [verify claim]", spyStore.steps)
	}

	// Once bound to a caller, an unauthenticated caller is rejected even on non-delegated receiverAuthorizer.
	bindManagedIdentity(t, spyStore.DelegatedAuthStore, channelId, "project-a")
	vConflict, err := scheme.Verify(context.Background(), voucherEnvelope(cfg, voucherFields(channelId, "2000", dummySig), ""), reqs, nil)
	if err != nil || vConflict.IsValid || vConflict.InvalidReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("unauthenticated bound verify = %+v %v", vConflict, err)
	}
	cConflict, err := scheme.Settle(context.Background(), signedClaim, reqs, nil)
	if err != nil || cConflict.Success || cConflict.ErrorReason != ErrDelegatedSettleUnauthenticated {
		t.Fatalf("unauthenticated bound claim = %+v %v", cConflict, err)
	}
}
