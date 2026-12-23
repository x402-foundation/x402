package server

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/crypto"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	bsclient "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/client"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/facilitator"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
	evmsigners "github.com/x402-foundation/x402/go/v2/signers/evm"
	"github.com/x402-foundation/x402/go/v2/types"
)

// stubPayload satisfies types.PaymentPayloadView with a mutable underlying map.
type stubPayload struct{ data map[string]interface{} }

func (s *stubPayload) GetVersion() int                    { return 2 }
func (s *stubPayload) GetScheme() string                  { return batchsettlement.SchemeBatched }
func (s *stubPayload) GetNetwork() string                 { return "eip155:8453" }
func (s *stubPayload) GetPayload() map[string]interface{} { return s.data }

type stubRequirements struct {
	scheme  string
	network string
	asset   string
	amount  string
	payTo   string
	extra   map[string]interface{}
}

func (s stubRequirements) GetScheme() string                { return s.scheme }
func (s stubRequirements) GetNetwork() string               { return s.network }
func (s stubRequirements) GetAsset() string                 { return s.asset }
func (s stubRequirements) GetAmount() string                { return s.amount }
func (s stubRequirements) GetPayTo() string                 { return s.payTo }
func (s stubRequirements) GetMaxTimeoutSeconds() int        { return 60 }
func (s stubRequirements) GetExtra() map[string]interface{} { return s.extra }

func batchedReqs() stubRequirements {
	cfg := testConfig()
	return stubRequirements{
		scheme:  batchsettlement.SchemeBatched,
		network: "eip155:8453",
		asset:   cfg.Token,
		amount:  "10",
		payTo:   cfg.Receiver,
		extra: map[string]interface{}{
			"receiverAuthorizer": cfg.ReceiverAuthorizer,
			"withdrawDelay":      cfg.WithdrawDelay,
		},
	}
}

type recordingLockStorage struct {
	inner    ChannelLockStorage
	acquires int
}

func (r *recordingLockStorage) Acquire(ctx context.Context, channelId, pendingId string, ttlMs int64) (bool, error) {
	r.acquires++
	return r.inner.Acquire(ctx, channelId, pendingId, ttlMs)
}
func (r *recordingLockStorage) Release(ctx context.Context, channelId, pendingId string) error {
	return r.inner.Release(ctx, channelId, pendingId)
}
func (r *recordingLockStorage) IsHeld(ctx context.Context, channelId, pendingId string) (bool, error) {
	return r.inner.IsHeld(ctx, channelId, pendingId)
}

type signedVoucherFixture struct {
	cfg       batchsettlement.ChannelConfig
	channelId string
	signer    evm.ClientEvmSigner
}

func newSignedVoucherFixture(t *testing.T) *signedVoucherFixture {
	t.Helper()
	priv, err := crypto.GenerateKey()
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	signer, err := evmsigners.NewClientSignerFromPrivateKey(hex.EncodeToString(crypto.FromECDSA(priv)))
	if err != nil {
		t.Fatalf("client signer: %v", err)
	}
	cfg := testConfig()
	cfg.PayerAuthorizer = signer.Address()
	channelId, err := batchsettlement.ComputeChannelId(cfg, "eip155:8453")
	if err != nil {
		t.Fatalf("compute channel id: %v", err)
	}
	return &signedVoucherFixture{cfg: cfg, channelId: channelId, signer: signer}
}

func (f *signedVoucherFixture) payload(t *testing.T, maxClaimable string) map[string]interface{} {
	t.Helper()
	voucher, err := bsclient.SignVoucher(context.Background(), f.signer, f.channelId, maxClaimable, "eip155:8453")
	if err != nil {
		t.Fatalf("sign voucher: %v", err)
	}
	return map[string]interface{}{
		"type":          "voucher",
		"channelConfig": batchsettlement.ChannelConfigToMap(f.cfg),
		"voucher": map[string]interface{}{
			"channelId":          f.channelId,
			"maxClaimableAmount": maxClaimable,
			"signature":          voucher.Signature,
		},
	}
}

func voucherPayload(channelId, maxClaimable, sig string) map[string]interface{} {
	return map[string]interface{}{
		"type":          "voucher",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId":          channelId,
			"maxClaimableAmount": maxClaimable,
			"signature":          sig,
		},
	}
}

func refundPayload(channelId, maxClaimable, sig string) map[string]interface{} {
	return map[string]interface{}{
		"type":          "refund",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId":          channelId,
			"maxClaimableAmount": maxClaimable,
			"signature":          sig,
		},
	}
}

func depositPayloadFor(channelId, maxClaimable, sig string) map[string]interface{} {
	return depositPayloadWithAmount(channelId, maxClaimable, sig, "1000")
}

func depositPayloadWithAmount(channelId, maxClaimable, sig, amount string) map[string]interface{} {
	cfg := testConfig()
	return map[string]interface{}{
		"type":          "deposit",
		"channelConfig": batchsettlement.ChannelConfigToMap(cfg),
		"deposit": map[string]interface{}{
			"amount":        amount,
			"authorization": map[string]interface{}{},
		},
		"voucher": map[string]interface{}{
			"channelId":          channelId,
			"maxClaimableAmount": maxClaimable,
			"signature":          sig,
		},
	}
}

func testConfig() batchsettlement.ChannelConfig {
	return batchsettlement.ChannelConfig{
		Payer:              "0x1111111111111111111111111111111111111111",
		PayerAuthorizer:    "0x2222222222222222222222222222222222222222",
		Receiver:           "0x3333333333333333333333333333333333333333",
		ReceiverAuthorizer: "0xauth",
		Token:              "0x5555555555555555555555555555555555555555",
		WithdrawDelay:      900,
		Salt:               "0x01",
	}
}

func testChannelId(t *testing.T) string {
	t.Helper()
	id, err := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func validVerifyResult() *x402.VerifyResponse {
	return &x402.VerifyResponse{
		IsValid: true, Payer: "0xpayer",
		Extra: map[string]interface{}{"balance": "1000", "totalClaimed": "0"},
	}
}

func runBeforeVerify(t *testing.T, s *BatchSettlementEvmScheme, payload x402.PaymentPayloadView) *x402.BeforeHookResult {
	t.Helper()
	res, err := s.BeforeVerifyHook()(x402.VerifyContext{Payload: payload, Requirements: batchedReqs()})
	if err != nil {
		t.Fatalf("BeforeVerify err: %v", err)
	}
	return res
}

func runAfterVerify(t *testing.T, s *BatchSettlementEvmScheme, payload x402.PaymentPayloadView, result *x402.VerifyResponse) *x402.AfterVerifyResult {
	t.Helper()
	res, err := s.AfterVerifyHook()(x402.VerifyResultContext{
		VerifyContext: x402.VerifyContext{Payload: payload, Requirements: batchedReqs()},
		Result:        result,
	})
	if err != nil {
		t.Fatalf("AfterVerify err: %v", err)
	}
	return res
}

func mustAcquire(t *testing.T, s *BatchSettlementEvmScheme, id, pendingId string) {
	t.Helper()
	ok, err := s.GetLockStorage().Acquire(context.Background(), id, pendingId, 600_000)
	if err != nil || !ok {
		t.Fatalf("Acquire: ok=%v err=%v", ok, err)
	}
}

func lockHeld(t *testing.T, s *BatchSettlementEvmScheme, id, pendingId string) bool {
	t.Helper()
	held, err := s.GetLockStorage().IsHeld(context.Background(), id, pendingId)
	if err != nil {
		t.Fatalf("IsHeld: %v", err)
	}
	return held
}

type throwingLockStorage struct{}

func (throwingLockStorage) Acquire(_ context.Context, _, _ string, _ int64) (bool, error) {
	return false, errors.New("lock down")
}
func (throwingLockStorage) Release(_ context.Context, _, _ string) error {
	return errors.New("lock down")
}
func (throwingLockStorage) IsHeld(_ context.Context, _, _ string) (bool, error) {
	return false, errors.New("lock down")
}

type errLockStorage struct {
	acquireErr error
	releaseErr error
	isHeldErr  error
}

func (s errLockStorage) Acquire(_ context.Context, _, _ string, _ int64) (bool, error) {
	if s.acquireErr != nil {
		return false, s.acquireErr
	}
	return true, nil
}
func (s errLockStorage) Release(_ context.Context, _, _ string) error { return s.releaseErr }
func (s errLockStorage) IsHeld(_ context.Context, _, _ string) (bool, error) {
	if s.isHeldErr != nil {
		return false, s.isHeldErr
	}
	return false, nil
}

func corruptHoldError() error { return &json.SyntaxError{} }

func requireSyntaxError(t *testing.T, err error) {
	t.Helper()
	var syn *json.SyntaxError
	if !errors.As(err, &syn) {
		t.Fatalf("expected *json.SyntaxError, got %v", err)
	}
}

func requireAfterSettleAbort(t *testing.T, err error, reason string) {
	t.Helper()
	var abort *x402.AfterSettleAbortError
	if !errors.As(err, &abort) || abort.Reason != reason {
		t.Fatalf("got %v want AfterSettleAbort reason %s", err, reason)
	}
}

type sessionHookStorage struct {
	inner       *InMemoryChannelStorage
	updateErr   error
	forceResult *ChannelUpdateResult
}

func (s *sessionHookStorage) Get(ctx context.Context, channelId string) (*ChannelSession, error) {
	return s.inner.Get(ctx, channelId)
}
func (s *sessionHookStorage) List(ctx context.Context) ([]*ChannelSession, error) {
	return s.inner.List(ctx)
}
func (s *sessionHookStorage) UpdateChannel(ctx context.Context, channelId string, update func(*ChannelSession) *ChannelSession) (*ChannelUpdateResult, error) {
	if s.updateErr != nil {
		return nil, s.updateErr
	}
	if s.forceResult != nil {
		return s.forceResult, nil
	}
	return s.inner.UpdateChannel(ctx, channelId, update)
}

func depositAfterSettleCtx(id string) (x402.SettleResultContext, *stubPayload) {
	payload := depositPayloadFor(id, "100", "0xsig")
	stub := &stubPayload{data: payload}
	return x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "10000",
					"totalClaimed": "0",
					"refundNonce":  "0",
				},
			},
		},
	}, stub
}

// ----- BeforeVerifyHook -----

func TestBeforeVerifyHook_NonBatchedSchemeIgnored(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	req := batchedReqs()
	req.scheme = "exact"
	res, err := s.BeforeVerifyHook()(x402.VerifyContext{
		Payload:      &stubPayload{data: map[string]interface{}{}},
		Requirements: req,
	})
	if err != nil || res != nil {
		t.Fatalf("expected pass-through, got %v / %v", res, err)
	}
}

func TestBeforeVerifyHook_NonVoucherIgnored(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	res, err := s.BeforeVerifyHook()(x402.VerifyContext{
		Payload:      &stubPayload{data: map[string]interface{}{"type": "deposit"}},
		Requirements: batchedReqs(),
	})
	if err != nil || res != nil {
		t.Fatalf("expected pass-through, got %v / %v", res, err)
	}
}

func TestBeforeVerifyHook_RefundWithoutSessionPassesThrough(t *testing.T) {
	// When no local session exists for a refund voucher, BeforeVerify must
	// pass through so the facilitator can verify against onchain state and
	// AfterVerify can rebuild the session.
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	res := runBeforeVerify(t, s, &stubPayload{data: refundPayload(id, "0", "0xsig")})
	if res != nil {
		t.Fatalf("expected pass-through, got %+v", res)
	}
	if !lockHeld(t, s, id, "") {
		t.Fatal("expected admission lock after BeforeVerify")
	}
}

func TestBeforeVerifyHook_NoSessionNonRefundPasses(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	res := runBeforeVerify(t, s, &stubPayload{data: fx.payload(t, "10")})
	if res != nil {
		t.Fatalf("expected pass-through, got %+v", res)
	}
	if !lockHeld(t, s, fx.channelId, "") {
		t.Fatal("expected admission lock after BeforeVerify")
	}
}

func TestBeforeVerifyHook_DoesNotRejectDepositBelowMinWhenEnforcementDisabled(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	reqs := batchedReqs()
	reqs.amount = "1000"
	reqs.extra["minDeposit"] = "10000"
	res, err := s.BeforeVerifyHook()(x402.VerifyContext{
		Payload:      &stubPayload{data: depositPayloadWithAmount(id, "1000", "0xsig", "5000")},
		Requirements: reqs,
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if res != nil {
		t.Fatalf("expected pass-through, got %+v", res)
	}
}

func TestBeforeVerifyHook_RejectsDepositBelowMinWhenEnforcementEnabled(t *testing.T) {
	storage := NewInMemoryChannelStorage()
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		Storage:           storage,
		EnforceMinDeposit: true,
	})
	id := testChannelId(t)
	reqs := batchedReqs()
	reqs.amount = "1000"
	reqs.extra["minDeposit"] = "10000"

	below, err := s.BeforeVerifyHook()(x402.VerifyContext{
		Payload:      &stubPayload{data: depositPayloadWithAmount(id, "1000", "0xsig", "5000")},
		Requirements: reqs,
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if below == nil || !below.Abort || below.Reason != batchsettlement.ErrDepositBelowMinDeposit {
		t.Fatalf("below min: got %+v", below)
	}

	atMin, err := s.BeforeVerifyHook()(x402.VerifyContext{
		Payload:      &stubPayload{data: depositPayloadWithAmount(id, "1000", "0xsig", "10000")},
		Requirements: reqs,
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if atMin != nil {
		t.Fatalf("at min expected pass-through, got %+v", atMin)
	}
}

func TestBeforeVerifyHook_EnforcesDefault10xMinDepositWhenOmitted(t *testing.T) {
	storage := NewInMemoryChannelStorage()
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		Storage:           storage,
		EnforceMinDeposit: true,
	})
	id := testChannelId(t)
	reqs := stubRequirements{
		scheme:  batchsettlement.SchemeBatched,
		network: "eip155:8453",
		amount:  "1000",
	}
	res, err := s.BeforeVerifyHook()(x402.VerifyContext{
		Payload:      &stubPayload{data: depositPayloadWithAmount(id, "1000", "0xsig", "5000")},
		Requirements: reqs,
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrDepositBelowMinDeposit {
		t.Fatalf("got %+v", res)
	}
}

func TestBeforeVerifyHook_StaleCumulativeAborts(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	seedSession(t, s, fx.channelId, sampleSession(fx.channelId, "10"))
	res := runBeforeVerify(t, s, &stubPayload{data: fx.payload(t, "999")})
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrCumulativeAmountMismatch {
		t.Fatalf("got %+v", res)
	}
	if lockHeld(t, s, fx.channelId, "") {
		t.Fatal("cumulative mismatch must not leave a hold")
	}
}

func TestBeforeVerifyHook_StaleCumulativeCapturesSnapshot(t *testing.T) {
	// When the payload is a real *types.PaymentPayload (not a stub), aborting
	// must also stash the current session as a snapshot so the resource server
	// can echo ChannelState in the corrective 402.
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	sess := sampleSession(fx.channelId, "10")
	seedSession(t, s, fx.channelId, sess)

	pp := &types.PaymentPayload{
		X402Version: 2,
		Payload:     fx.payload(t, "999"),
		Accepted:    types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"},
	}
	res := runBeforeVerify(t, s, pp)
	if res == nil || !res.Abort {
		t.Fatalf("expected abort, got %+v", res)
	}
	got := s.TakeChannelSnapshot(pp)
	if got == nil || got.ChargedCumulativeAmount != "10" {
		t.Fatalf("expected snapshot for payload, got %+v", got)
	}
	if lockHeld(t, s, fx.channelId, "") {
		t.Fatal("cumulative mismatch must not leave a hold")
	}
}

func TestBeforeVerifyHook_FreshCumulativePasses(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	seedSession(t, s, fx.channelId, sampleSession(fx.channelId, "10"))
	// expected = 10 + 10 (req amount) = 20
	res := runBeforeVerify(t, s, &stubPayload{data: fx.payload(t, "20")})
	if res != nil {
		t.Fatalf("expected pass-through, got %+v", res)
	}
	if !lockHeld(t, s, fx.channelId, "") {
		t.Fatal("expected admission lock after BeforeVerify")
	}
}

// TestBeforeVerifyHook_LocalVerifyRejectsOverEscrow pins that a voucher whose
// cumulative maxClaimable exceeds the cached (real) escrow balance is not
// locally approved. With an inflated cached balance (e.g. SettleDeposit
// double-count), the same voucher would incorrectly pass the local fast path.
func TestBeforeVerifyHook_LocalVerifyRejectsOverEscrow(t *testing.T) {
	s, channelId, res := beforeVerifyOverEscrowVoucher(t, 0)
	if res == nil || !res.Skip || res.SkipVerifyResult == nil {
		t.Fatalf("expected local verify skip result, got %+v", res)
	}
	if res.SkipVerifyResult.IsValid {
		t.Fatal("expected local verify to reject over-escrow voucher")
	}
	if res.SkipVerifyResult.InvalidReason != facilitator.ErrMaxClaimableExceedsBal {
		t.Fatalf("InvalidReason = %q, want %q", res.SkipVerifyResult.InvalidReason, facilitator.ErrMaxClaimableExceedsBal)
	}
	if lockHeld(t, s, channelId, "") {
		t.Fatal("invalid local verify must release the admission lock")
	}
}

func beforeVerifyOverEscrowVoucher(t *testing.T, withdrawRequestedAt int) (*BatchSettlementEvmScheme, string, *x402.BeforeHookResult) {
	t.Helper()
	priv, err := crypto.GenerateKey()
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	voucherSigner, err := evmsigners.NewClientSignerFromPrivateKey(hex.EncodeToString(crypto.FromECDSA(priv)))
	if err != nil {
		t.Fatalf("client signer: %v", err)
	}
	payerAuthorizer := voucherSigner.Address()

	cfg := testConfig()
	cfg.PayerAuthorizer = payerAuthorizer
	channelId, err := batchsettlement.ComputeChannelId(cfg, "eip155:8453")
	if err != nil {
		t.Fatalf("compute channel id: %v", err)
	}

	// charged=100, reqAmount=10 → expected maxClaimable=110 > Balance=100.
	const maxClaimable = "110"
	voucher, err := bsclient.SignVoucher(context.Background(), voucherSigner, channelId, maxClaimable, "eip155:8453")
	if err != nil {
		t.Fatalf("sign voucher: %v", err)
	}

	s := NewBatchSettlementEvmScheme(cfg.Receiver, nil)
	sess := sampleSession(channelId, "100")
	sess.ChannelConfig = cfg
	sess.Balance = "100"
	sess.TotalClaimed = "0"
	sess.WithdrawRequestedAt = withdrawRequestedAt
	sess.OnchainSyncedAt = time.Now().UnixMilli()
	seedSession(t, s, channelId, sess)

	reqs := stubRequirements{
		scheme:  batchsettlement.SchemeBatched,
		network: "eip155:8453",
		asset:   cfg.Token,
		amount:  "10",
		payTo:   cfg.Receiver,
		extra: map[string]interface{}{
			"receiverAuthorizer": cfg.ReceiverAuthorizer,
		},
	}
	payload := map[string]interface{}{
		"type":          "voucher",
		"channelConfig": batchsettlement.ChannelConfigToMap(cfg),
		"voucher": map[string]interface{}{
			"channelId":          channelId,
			"maxClaimableAmount": maxClaimable,
			"signature":          voucher.Signature,
		},
	}

	res, err := s.BeforeVerifyHook()(x402.VerifyContext{
		Payload:      &stubPayload{data: payload},
		Requirements: reqs,
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	return s, channelId, res
}

func TestBeforeVerifyHook_PendingWithdrawalBypassesCachedState(t *testing.T) {
	_, _, res := beforeVerifyOverEscrowVoucher(t, int(time.Now().Unix()))
	if res != nil {
		t.Fatalf("expected fallback to the facilitator, got %+v", res)
	}
}

func TestBeforeVerifyHook_RefundFreshCumulativePasses(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	sess := sampleSession(id, "10")
	seedSession(t, s, id, sess)
	// Refund: expected = prevCharged (10), no req amount added.
	res := runBeforeVerify(t, s, &stubPayload{data: refundPayload(id, "10", "0xsig")})
	if res != nil {
		t.Fatalf("expected pass-through, got %+v", res)
	}
	if !lockHeld(t, s, id, "") {
		t.Fatal("expected admission lock after BeforeVerify")
	}
}

func TestBeforeVerifyHook_LivePendingRejectsBusy(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	seedSession(t, s, fx.channelId, sampleSession(fx.channelId, "10"))
	mustAcquire(t, s, fx.channelId, "p-live")

	res := runBeforeVerify(t, s, &stubPayload{data: fx.payload(t, "20")})
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrChannelBusy {
		t.Fatalf("got %+v", res)
	}
}

func TestBeforeVerifyHook_ReplacesExpiredAdmissionLock(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	seedSession(t, s, fx.channelId, sampleSession(fx.channelId, "10"))
	ok, err := s.GetLockStorage().Acquire(context.Background(), fx.channelId, "expired", 1)
	if err != nil || !ok {
		t.Fatalf("Acquire: ok=%v err=%v", ok, err)
	}
	time.Sleep(5 * time.Millisecond)

	res := runBeforeVerify(t, s, &stubPayload{data: fx.payload(t, "20")})
	if res != nil {
		t.Fatalf("got %+v", res)
	}
	if lockHeld(t, s, fx.channelId, "expired") {
		t.Fatal("expired lock should have been replaced")
	}
	if !lockHeld(t, s, fx.channelId, "") {
		t.Fatal("expected a live admission lock")
	}
}

func TestBeforeVerifyHook_NeverAcquiresOnCheapReject(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	rec := &recordingLockStorage{inner: inner}
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		Storage:     inner,
		LockStorage: rec,
	})

	bind := runBeforeVerify(t, s, &stubPayload{data: voucherPayload(testChA, "10", "0xsig")})
	if bind == nil || !bind.Abort || bind.Reason != batchsettlement.ErrChannelIdMismatch {
		t.Fatalf("bind: %+v", bind)
	}

	id := testChannelId(t)
	sig := runBeforeVerify(t, s, &stubPayload{data: voucherPayload(id, "10", "0xsig")})
	if sig == nil || !sig.Abort || sig.Reason != facilitator.ErrVoucherSignatureInvalid {
		t.Fatalf("sig: %+v", sig)
	}
	if rec.acquires != 0 {
		t.Fatalf("cheap rejects must not acquire, got %d", rec.acquires)
	}
}

func TestBeforeVerifyHook_ContinuesWhenLockAcquireThrows(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		LockStorage: throwingLockStorage{},
	})
	fx := newSignedVoucherFixture(t)
	stub := &stubPayload{data: fx.payload(t, "10")}
	res := runBeforeVerify(t, s, stub)
	if res != nil {
		t.Fatalf("got %+v", res)
	}
	if reservationCommitted(s.ReadRequestContext(stub)) {
		t.Fatalf("lock-down must not commit a reservation: %+v", s.ReadRequestContext(stub))
	}
}

func TestBeforeVerifyHook_AcquireSyntaxErrorFailsClosed(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		LockStorage: errLockStorage{acquireErr: corruptHoldError()},
	})
	fx := newSignedVoucherFixture(t)
	stub := &stubPayload{data: fx.payload(t, "10")}
	res := runBeforeVerify(t, s, stub)
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrVerificationStateUnavailable {
		t.Fatalf("got %+v want verification_state_unavailable abort", res)
	}
	if rc := s.ReadRequestContext(stub); rc != nil {
		t.Fatalf("fail-closed abort must drop the request context: %+v", rc)
	}
}

func TestBeforeVerifyHook_NonCanonicalChannelIdAborts(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	res := runBeforeVerify(t, s, &stubPayload{data: voucherPayload("0xabcd", "10", "0xsig")})
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrInvalidChannelId {
		t.Fatalf("got %+v", res)
	}
	list, err := s.storage.List(context.Background())
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(list) != 0 {
		t.Fatalf("expected no storage mutation, got %d sessions", len(list))
	}
}

func TestBeforeVerifyHook_ChannelIdMismatchAborts(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	res := runBeforeVerify(t, s, &stubPayload{data: voucherPayload(testChA, "10", "0xsig")})
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrChannelIdMismatch {
		t.Fatalf("got %+v", res)
	}
}

func TestBeforeVerifyHook_RejectsClientPendingIdBeforeLock(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	rec := &recordingLockStorage{inner: inner}
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		Storage:     inner,
		LockStorage: rec,
	})
	fx := newSignedVoucherFixture(t)
	raw := fx.payload(t, "10")
	raw["pendingId"] = "0xclient"
	res := runBeforeVerify(t, s, &stubPayload{data: raw})
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrUnexpectedPendingId {
		t.Fatalf("got %+v", res)
	}
	if rec.acquires != 0 {
		t.Fatalf("pendingId reject must not acquire, got %d", rec.acquires)
	}
}

func TestBeforeVerifyHook_RejectsClientCancelBeforeLock(t *testing.T) {
	for _, field := range []string{"cancel", "cancelAction", "cancelAuthorizerSignature", "cancelCommitStamp"} {
		t.Run(field, func(t *testing.T) {
			inner := NewInMemoryChannelStorage()
			rec := &recordingLockStorage{inner: inner}
			s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
				Storage:     inner,
				LockStorage: rec,
			})
			fx := newSignedVoucherFixture(t)
			raw := fx.payload(t, "10")
			raw[field] = true
			res := runBeforeVerify(t, s, &stubPayload{data: raw})
			if res == nil || !res.Abort || res.Reason != batchsettlement.ErrUnexpectedCancel {
				t.Fatalf("got %+v", res)
			}
			if rec.acquires != 0 {
				t.Fatalf("cancel reject must not acquire, got %d", rec.acquires)
			}
		})
	}
}

// ----- AfterVerifyHook -----

func TestAfterVerifyHook_NonBatchedIgnored(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	req := batchedReqs()
	req.scheme = "exact"
	res, err := s.AfterVerifyHook()(x402.VerifyResultContext{
		VerifyContext: x402.VerifyContext{
			Payload:      &stubPayload{data: voucherPayload(testChannelId(t), "10", "0xsig")},
			Requirements: req,
		},
		Result: &x402.VerifyResponse{IsValid: true, Payer: "0xpayer"},
	})
	if err != nil || res != nil {
		t.Fatalf("expected pass-through, got %v / %v", res, err)
	}
}

func TestAfterVerifyHook_InvalidResultIgnored(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	stub := &stubPayload{data: voucherPayload(id, "10", "0xsig")}
	_ = runBeforeVerify(t, s, stub)
	res := runAfterVerify(t, s, stub, &x402.VerifyResponse{IsValid: false})
	if res != nil {
		t.Fatalf("expected pass-through, got %+v", res)
	}
	got, _ := s.GetSession(id)
	if got != nil {
		t.Fatalf("invalid result must not mutate storage: %+v", got)
	}
}

func TestAfterVerifyHook_WithoutBeforeVerifyContextAborts(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	res := runAfterVerify(t, s, &stubPayload{data: voucherPayload(id, "10", "0xsig")}, validVerifyResult())
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrVerificationStateUnavailable {
		t.Fatalf("got %+v", res)
	}
}

func TestAfterVerifyHook_VoucherStoresSession(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	stub := &stubPayload{data: fx.payload(t, "10")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	res := runAfterVerify(t, s, stub, validVerifyResult())
	if res != nil {
		t.Fatalf("got res=%+v", res)
	}
	got, _ := s.GetSession(fx.channelId)
	if got != nil {
		t.Fatalf("after-verify must not persist a channel row: %+v", got)
	}
	if !lockHeld(t, s, fx.channelId, "") {
		t.Fatal("expected admission lock from BeforeVerify")
	}
	rc := s.ReadRequestContext(stub)
	if rc == nil || rc.ChannelSnapshot == nil || rc.ChannelSnapshot.Balance != "1000" {
		t.Fatalf("snapshot = %+v", rc)
	}
	if rc.ChannelSnapshot.ChargedCumulativeAmount != "0" {
		t.Fatalf("expected baseline from onchain totalClaimed=0, got charged=%s", rc.ChannelSnapshot.ChargedCumulativeAmount)
	}
	if rc.ChannelSnapshot.Network != "eip155:8453" {
		t.Fatalf("expected verify snapshot bound to the request network, got %q", rc.ChannelSnapshot.Network)
	}
}

func verifyResultWithTotalClaimed(totalClaimed string) *x402.VerifyResponse {
	return &x402.VerifyResponse{
		IsValid: true, Payer: "0xpayer",
		Extra: map[string]interface{}{"balance": "1000", "totalClaimed": totalClaimed},
	}
}

func TestAfterVerifyHook_NoRecordUsesOnchainTotalClaimedAsBaseline(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	// price=10, onchain totalClaimed=500: honest voucher is exactly 510.
	stub := &stubPayload{data: fx.payload(t, "510")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	if res := runAfterVerify(t, s, stub, verifyResultWithTotalClaimed("500")); res != nil {
		t.Fatalf("AfterVerify: %+v", res)
	}
	rc := s.ReadRequestContext(stub)
	if rc == nil || rc.ChannelSnapshot == nil ||
		rc.ChannelSnapshot.ChargedCumulativeAmount != "500" || rc.ChannelSnapshot.TotalClaimed != "500" {
		t.Fatalf("snapshot = %+v", rc)
	}
}

func TestAfterVerifyHook_NoRecordRejectsVoucherAdvancingByLessThanPrice(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	id := fx.channelId
	stub := &stubPayload{data: fx.payload(t, "501")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify must defer the check without a local record: %+v", res)
	}
	res := runAfterVerify(t, s, stub, verifyResultWithTotalClaimed("500"))
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrCumulativeAmountMismatch {
		t.Fatalf("expected cumulative mismatch abort, got %+v", res)
	}
	if got, _ := s.GetSession(id); got != nil {
		t.Fatalf("no session should be stored on mismatch, got %+v", got)
	}
	snap := s.TakeChannelSnapshot(stub)
	if snap == nil || snap.ChargedCumulativeAmount != "500" || snap.TotalClaimed != "500" || snap.Balance != "1000" {
		t.Fatalf("corrective snapshot must carry onchain state, got %+v", snap)
	}
	if snap.Network != "eip155:8453" {
		t.Fatalf("provisional snapshot must be bound to the request network, got %q", snap.Network)
	}
}

func TestAfterVerifyHook_NoRecordRefundVoucherBaselineIsOnchainTotalClaimed(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	stub := &stubPayload{data: refundPayload(id, "500", "0xsig")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	res := runAfterVerify(t, s, stub, verifyResultWithTotalClaimed("500"))
	if res == nil || !res.SkipHandler {
		t.Fatalf("expected SkipHandler, got %+v", res)
	}
	rc := s.ReadRequestContext(stub)
	if rc == nil || rc.ChannelSnapshot == nil || rc.ChannelSnapshot.ChargedCumulativeAmount != "500" {
		t.Fatalf("snapshot = %+v", rc)
	}
}

func TestAfterVerifyHook_NoRecordMissingOrMalformedTotalClaimedFailsClosed(t *testing.T) {
	cases := map[string]map[string]interface{}{
		"missing":   {"balance": "1000"},
		"malformed": {"balance": "1000", "totalClaimed": "abc"},
		"negative":  {"balance": "1000", "totalClaimed": "-5"},
	}
	for name, extra := range cases {
		t.Run(name, func(t *testing.T) {
			s := NewBatchSettlementEvmScheme("0xreceiver", nil)
			fx := newSignedVoucherFixture(t)
			stub := &stubPayload{data: fx.payload(t, "10")}
			if res := runBeforeVerify(t, s, stub); res != nil {
				t.Fatalf("BeforeVerify: %+v", res)
			}
			res := runAfterVerify(t, s, stub, &x402.VerifyResponse{IsValid: true, Payer: "0xpayer", Extra: extra})
			if res == nil || !res.Abort || res.Reason != batchsettlement.ErrVerificationStateUnavailable {
				t.Fatalf("expected verification_state_unavailable, got %+v", res)
			}
		})
	}
}

func TestAfterVerifyHook_DepositStoresSession(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	stub := &stubPayload{data: depositPayloadFor(id, "10", "0xsig")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	if res := runAfterVerify(t, s, stub, validVerifyResult()); res != nil {
		t.Fatalf("AfterVerify: %+v", res)
	}
	got, _ := s.GetSession(id)
	if got != nil {
		t.Fatalf("after-verify must not persist a channel row: %+v", got)
	}
	if !lockHeld(t, s, id, "") {
		t.Fatal("expected admission lock from BeforeVerify")
	}
	rc := s.ReadRequestContext(stub)
	if rc == nil || rc.ChannelSnapshot == nil || rc.ChannelSnapshot.SignedMaxClaimable != "10" {
		t.Fatalf("snapshot = %+v", rc)
	}
}

func TestAfterVerifyHook_RefundReturnsSkipHandler(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	stub := &stubPayload{data: refundPayload(id, "0", "0xsig")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	res := runAfterVerify(t, s, stub, validVerifyResult())
	if res == nil || !res.SkipHandler || res.Response == nil {
		t.Fatalf("got %+v", res)
	}
}

const pendingWithdrawAt = 1700000000

func withdrawalPendingExtra() map[string]interface{} {
	return map[string]interface{}{
		"balance": "900", "totalClaimed": "100", "withdrawRequestedAt": pendingWithdrawAt, "refundNonce": "0",
	}
}

func TestAfterVerifyHook_WithdrawalPendingMirrorsAndReleases(t *testing.T) {
	signedVoucher := func(t *testing.T) (string, map[string]interface{}) {
		fx := newSignedVoucherFixture(t)
		return fx.channelId, fx.payload(t, "110")
	}
	deposit := func(t *testing.T) (string, map[string]interface{}) {
		id := testChannelId(t)
		return id, depositPayloadFor(id, "110", "0xsig")
	}
	cases := map[string]struct {
		payload   func(t *testing.T) (string, map[string]interface{})
		result    *x402.VerifyResponse
		wantAbort bool
	}{
		"voucher rejected by facilitator": {
			payload: signedVoucher,
			result:  &x402.VerifyResponse{IsValid: false, InvalidReason: batchsettlement.ErrWithdrawalPending, Extra: withdrawalPendingExtra()},
		},
		"voucher admitted by facilitator": {
			payload:   signedVoucher,
			result:    &x402.VerifyResponse{IsValid: true, Payer: "0xpayer", Extra: withdrawalPendingExtra()},
			wantAbort: true,
		},
		"deposit admitted by facilitator": {
			payload:   deposit,
			result:    &x402.VerifyResponse{IsValid: true, Payer: "0xpayer", Extra: withdrawalPendingExtra()},
			wantAbort: true,
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			s := NewBatchSettlementEvmScheme("0xreceiver", nil)
			id, raw := tc.payload(t)
			seedSession(t, s, id, sampleSession(id, "100"))
			stub := &stubPayload{data: raw}
			if res := runBeforeVerify(t, s, stub); res != nil {
				t.Fatalf("BeforeVerify: %+v", res)
			}
			res := runAfterVerify(t, s, stub, tc.result)
			if tc.wantAbort != (res != nil && res.Abort && res.Reason == batchsettlement.ErrWithdrawalPending) {
				t.Fatalf("got %+v", res)
			}
			got, _ := s.GetSession(id)
			if got == nil || got.WithdrawRequestedAt != pendingWithdrawAt || got.ChargedCumulativeAmount != "100" {
				t.Fatalf("expected only withdrawRequestedAt mirrored, got %+v", got)
			}
			if lockHeld(t, s, id, "") {
				t.Fatal("admission lock must be released")
			}
		})
	}
}

func TestOnSettleFailureHook_MirrorsPendingWithdrawalOnFailedDeposit(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	seedSession(t, s, id, sampleSession(id, "100"))
	stub := &stubPayload{data: depositPayloadFor(id, "110", "0xsig")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	_, err := s.OnSettleFailureHook()(x402.SettleFailureContext{
		SettleContext: x402.SettleContext{
			Ctx:          context.Background(),
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Error: x402.NewSettleError(batchsettlement.ErrWithdrawalPending, "0xpayer", x402.Network(batchedReqs().GetNetwork()), "", "pending"),
		Result: &x402.SettleResponse{
			Success:     false,
			ErrorReason: batchsettlement.ErrWithdrawalPending,
			Extra:       map[string]interface{}{"channelState": withdrawalPendingExtra()},
		},
	})
	if err != nil {
		t.Fatalf("OnSettleFailure: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.WithdrawRequestedAt != pendingWithdrawAt || got.ChargedCumulativeAmount != "100" {
		t.Fatalf("expected withdrawRequestedAt mirrored, got %+v", got)
	}
	if s.ReadRequestContext(stub) != nil {
		t.Fatal("expected request context cleared on settle failure")
	}
}

func TestOnSettleFailureHook_MirrorsPendingWithdrawalFromSettleError(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	seedSession(t, s, id, sampleSession(id, "100"))
	stub := &stubPayload{data: depositPayloadFor(id, "110", "0xsig")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	settleErr := x402.NewSettleError(batchsettlement.ErrWithdrawalPending, "0xpayer", x402.Network(batchedReqs().GetNetwork()), "", "pending")
	settleErr.Extra = map[string]interface{}{"channelState": withdrawalPendingExtra()}
	_, err := s.OnSettleFailureHook()(x402.SettleFailureContext{
		SettleContext: x402.SettleContext{
			Ctx:          context.Background(),
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Error: settleErr,
	})
	if err != nil {
		t.Fatalf("OnSettleFailure: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.WithdrawRequestedAt != pendingWithdrawAt || got.OnchainSyncedAt == 0 {
		t.Fatalf("expected withdrawRequestedAt mirrored with OnchainSyncedAt, got %+v", got)
	}
	if s.ReadRequestContext(stub) != nil {
		t.Fatal("expected request context cleared on settle failure")
	}
}

func TestBeforeSettle_FreshVerifyClearsFinalizedWithdrawalAndStaleDoesNot(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	id := fx.channelId
	sess := sampleSession(id, "100")
	sess.WithdrawRequestedAt = pendingWithdrawAt
	sess.OnchainSyncedAt = time.Now().UnixMilli() - 10_000
	seedSession(t, s, id, sess)

	// Fresh remote verify after finalizeWithdraw returns withdrawRequestedAt=0.
	stub := &stubPayload{data: fx.payload(t, "110")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	if res, err := s.AfterVerifyHook()(x402.VerifyResultContext{
		VerifyContext: x402.VerifyContext{Ctx: context.Background(), Payload: stub, Requirements: batchedReqs()},
		Result: &x402.VerifyResponse{
			IsValid: true,
			Payer:   "0xpayer",
			Extra: map[string]interface{}{
				"channelId":           id,
				"balance":             "5000",
				"totalClaimed":        "100",
				"withdrawRequestedAt": 0,
				"refundNonce":         "0",
			},
		},
	}); err != nil || (res != nil && res.Abort) {
		t.Fatalf("AfterVerify: res=%+v err=%v", res, err)
	}
	if res, err := s.BeforeSettleHook()(x402.SettleContext{
		Ctx: context.Background(), Payload: stub, Requirements: batchedReqs(),
	}); err != nil || (res != nil && res.Abort) {
		t.Fatalf("BeforeSettle: res=%+v err=%v", res, err)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.WithdrawRequestedAt != 0 {
		t.Fatalf("expected withdrawRequestedAt cleared to 0, got %+v", got)
	}

	// Expire cache so the next verify goes remote, then mirror a new pending withdrawal
	// while it is in flight and ensure the stale verify snapshot does not clear it.
	_, _ = s.GetStorage().UpdateChannel(context.Background(), id, func(current *ChannelSession) *ChannelSession {
		next := current.Clone()
		next.OnchainSyncedAt = 1
		return next
	})
	stub2 := &stubPayload{data: fx.payload(t, "120")}
	if res := runBeforeVerify(t, s, stub2); res != nil {
		t.Fatalf("BeforeVerify2: %+v", res)
	}
	time.Sleep(2 * time.Millisecond)
	if err := storage.RaiseWithdrawRequestedAt(context.Background(), s.GetStorage(), id, pendingWithdrawAt+10); err != nil {
		t.Fatalf("RaiseWithdrawRequestedAt: %v", err)
	}
	if res, err := s.AfterVerifyHook()(x402.VerifyResultContext{
		VerifyContext: x402.VerifyContext{Ctx: context.Background(), Payload: stub2, Requirements: batchedReqs()},
		Result: &x402.VerifyResponse{
			IsValid: true,
			Payer:   "0xpayer",
			Extra: map[string]interface{}{
				"channelId":           id,
				"balance":             "5000",
				"totalClaimed":        "100",
				"withdrawRequestedAt": 0,
				"refundNonce":         "0",
			},
		},
	}); err != nil || (res != nil && res.Abort) {
		t.Fatalf("AfterVerify2: res=%+v err=%v", res, err)
	}
	if res, err := s.BeforeSettleHook()(x402.SettleContext{
		Ctx: context.Background(), Payload: stub2, Requirements: batchedReqs(),
	}); err != nil || (res != nil && res.Abort) {
		t.Fatalf("BeforeSettle2: res=%+v err=%v", res, err)
	}
	got2, _ := s.GetSession(id)
	if got2 == nil || got2.WithdrawRequestedAt != pendingWithdrawAt+10 {
		t.Fatalf("expected stale verify not to clear mirrored withdrawRequestedAt, got %+v", got2)
	}
}

func TestBeforeSettle_ConcurrentResyncDuringVerifyNotClobbered(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	id := fx.channelId
	seedSession(t, s, id, sampleSession(id, "100"))
	stub := &stubPayload{data: fx.payload(t, "110")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}

	// Simulate a concurrent syncUnclaimableChannel (e.g. after finalizeWithdraw,
	// refundNonce unchanged) landing while remote /verify is in flight.
	time.Sleep(2 * time.Millisecond)
	resyncedAt := time.Now().UnixMilli()
	_, err := s.GetStorage().UpdateChannel(context.Background(), id, func(current *ChannelSession) *ChannelSession {
		next := current.Clone()
		next.Balance = "100"
		next.OnchainSyncedAt = resyncedAt
		return next
	})
	if err != nil {
		t.Fatalf("UpdateChannel: %v", err)
	}

	if res, err := s.AfterVerifyHook()(x402.VerifyResultContext{
		VerifyContext: x402.VerifyContext{
			Ctx:          context.Background(),
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.VerifyResponse{
			IsValid: true,
			Payer:   "0xpayer",
			Extra: map[string]interface{}{
				"channelId":           id,
				"balance":             "1000",
				"totalClaimed":        "0",
				"withdrawRequestedAt": 0,
				"refundNonce":         "0",
			},
		},
	}); err != nil || (res != nil && res.Abort) {
		t.Fatalf("AfterVerify: res=%+v err=%v", res, err)
	}

	res, err := s.BeforeSettleHook()(x402.SettleContext{
		Ctx:          context.Background(),
		Payload:      stub,
		Requirements: batchedReqs(),
	})
	if err != nil || res == nil || !res.Abort || res.Reason != batchsettlement.ErrCumulativeExceedsBalance {
		t.Fatalf("BeforeSettle: res=%+v err=%v, want abort %s", res, err, batchsettlement.ErrCumulativeExceedsBalance)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.Balance != "100" || got.ChargedCumulativeAmount != "100" {
		t.Fatalf("stored session clobbered by stale verify snapshot: %+v", got)
	}
}

func TestEvaluateVoucherAgainstCachedState_DisablesCacheWhenTtlNonPositive(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	s.onchainStateTtlMs = 0
	fx := newSignedVoucherFixture(t)
	now := int64(1_700_000_000_000)
	session := sampleSession(fx.channelId, "100")
	session.OnchainSyncedAt = now
	if got := s.evaluateVoucherAgainstCachedState(batchedReqs(), fx.payload(t, "110"), session, now); got != nil {
		t.Fatalf("expected nil (fall back to facilitator) when onchainStateTtlMs == 0, got %+v", got)
	}
}

func TestAfterVerifyHook_RefundAllowedWithPendingWithdrawal(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	stub := &stubPayload{data: refundPayload(id, "100", "0xsig")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	res := runAfterVerify(t, s, stub, &x402.VerifyResponse{IsValid: true, Payer: "0xpayer", Extra: withdrawalPendingExtra()})
	if res == nil || res.Abort || !res.SkipHandler {
		t.Fatalf("got %+v", res)
	}
	if rc := s.ReadRequestContext(stub); rc == nil || rc.ChannelSnapshot == nil || rc.ChannelSnapshot.WithdrawRequestedAt != pendingWithdrawAt {
		t.Fatalf("snapshot = %+v", rc)
	}
}

func TestOnVerifyFailureHook_ClearsPendingRequest(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	sess := sampleSession(id, "10")
	seedSession(t, s, id, sess)
	mustAcquire(t, s, id, "p-verify")
	stub := &stubPayload{data: voucherPayload(id, "20", "0xsig")}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-verify",
		ChannelSnapshot:      sess,
		ReservationCommitted: reservationFlag(true),
	})

	res, err := s.OnVerifyFailureHook()(x402.VerifyFailureContext{
		VerifyContext: x402.VerifyContext{Payload: stub, Requirements: batchedReqs()},
	})
	if err != nil || res != nil {
		t.Fatalf("got res=%+v err=%v", res, err)
	}
	got, _ := s.GetSession(id)
	if got == nil {
		t.Fatal("expected durable row to remain")
	}
	if lockHeld(t, s, id, "") {
		t.Fatal("admission lock not released")
	}
	if s.requestContextCount() != 0 {
		t.Fatalf("expected request context map empty, got %d", s.requestContextCount())
	}
}

func TestAfterVerifyHook_FacilitatorRejectionReleasesAdmissionLock(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	stub := &stubPayload{data: fx.payload(t, "10")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	if !lockHeld(t, s, fx.channelId, "") {
		t.Fatal("expected BeforeVerify to hold the admission lock")
	}

	rejected := &x402.VerifyResponse{IsValid: false, InvalidReason: "invalid_signature"}
	if res := runAfterVerify(t, s, stub, rejected); res != nil {
		t.Fatalf("AfterVerify: %+v", res)
	}
	if lockHeld(t, s, fx.channelId, "") {
		t.Fatal("admission lock not released after facilitator rejection")
	}
	if s.requestContextCount() != 0 {
		t.Fatalf("expected request context map empty, got %d", s.requestContextCount())
	}
}

func TestOnVerifiedPaymentCanceled_AfterVerifyAbortedClearsPending(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	stub := &stubPayload{data: fx.payload(t, "10")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	if res := runAfterVerify(t, s, stub, validVerifyResult()); res != nil {
		t.Fatalf("AfterVerify: %+v", res)
	}
	if !lockHeld(t, s, fx.channelId, "") {
		t.Fatal("expected committed admission lock")
	}

	err := s.OnVerifiedPaymentCanceledHook()(x402.VerifiedPaymentCanceledContext{
		SettleContext: x402.SettleContext{Payload: stub, Requirements: batchedReqs()},
		Reason:        x402.CancellationReasonAfterVerifyAborted,
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if lockHeld(t, s, fx.channelId, "") {
		t.Fatal("admission lock not released")
	}
	if s.requestContextCount() != 0 {
		t.Fatalf("expected request context map empty, got %d", s.requestContextCount())
	}
}

// Preflight settle failures never fire OnSettleFailure, so the cancel hook must release the lock.
func TestOnVerifiedPaymentCanceled_SettlementPreflightFailedClearsPending(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	stub := &stubPayload{data: fx.payload(t, "10")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	if res := runAfterVerify(t, s, stub, validVerifyResult()); res != nil {
		t.Fatalf("AfterVerify: %+v", res)
	}
	if !lockHeld(t, s, fx.channelId, "") {
		t.Fatal("expected committed admission lock")
	}

	err := s.OnVerifiedPaymentCanceledHook()(x402.VerifiedPaymentCanceledContext{
		SettleContext: x402.SettleContext{Payload: stub, Requirements: batchedReqs()},
		Reason:        x402.CancellationReasonSettlementPreflightFailed,
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if lockHeld(t, s, fx.channelId, "") {
		t.Fatal("admission lock not released")
	}
	if s.requestContextCount() != 0 {
		t.Fatalf("expected request context map empty, got %d", s.requestContextCount())
	}
}

// ----- BeforeSettleHook -----

// TestBeforeSettleHook_DepositPassThrough pins the new BeforeSettleHook
// behavior for deposits: pass through to the facilitator with no payload
// mutation. Server-owned deposit enrichment lives in EnrichSettlementResponse
// (which adds chargedCumulativeAmount + chargedAmount additively post-settle).
func TestBeforeSettleHook_DepositPassThrough(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	seedSession(t, s, id, sampleSession(id, "5"))
	payload := depositPayloadFor(id, "100", "0xsig")
	res, err := s.BeforeSettleHook()(x402.SettleContext{
		Payload:      &stubPayload{data: payload},
		Requirements: batchedReqs(),
	})
	if err != nil || res != nil {
		t.Fatalf("got %v / %v", res, err)
	}
	if _, ok := payload["responseExtra"]; ok {
		t.Fatalf("BeforeSettleHook must not annotate responseExtra anymore: %+v", payload)
	}
}

func TestBeforeSettleHook_MissingSessionWithoutVerifyContextAbortsBusy(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	res, err := s.BeforeSettleHook()(x402.SettleContext{
		Payload:      &stubPayload{data: voucherPayload(id, "10", "0xsig")},
		Requirements: batchedReqs(),
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrChannelBusy {
		t.Fatalf("got %+v", res)
	}
}

func TestBeforeSettleHook_VoucherSkipsAndUpdates(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	seedSession(t, s, fx.channelId, sampleSession(fx.channelId, "10"))
	stub := &stubPayload{data: fx.payload(t, "20")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	if res := runAfterVerify(t, s, stub, validVerifyResult()); res != nil {
		t.Fatalf("AfterVerify: %+v", res)
	}
	res, err := s.BeforeSettleHook()(x402.SettleContext{
		Payload:      stub,
		Requirements: batchedReqs(),
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if res == nil || !res.Skip || res.SkipResult == nil || !res.SkipResult.Success {
		t.Fatalf("got %+v", res)
	}
	got, _ := s.GetSession(fx.channelId)
	if got == nil || got.ChargedCumulativeAmount != "20" {
		t.Fatalf("session not updated: %+v", got)
	}
	if s.requestContextCount() != 0 {
		t.Fatalf("expected request context map empty after voucher settle, got %d", s.requestContextCount())
	}
}

func TestBeforeSettleHook_RepeatedSettleDoesNotChargeTwice(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	sess := sampleSession(fx.channelId, "0")
	sess.Balance = "100000"
	seedSession(t, s, fx.channelId, sess)
	stub := &stubPayload{data: fx.payload(t, "10000")}
	verifyReqs := batchedReqs()
	verifyReqs.amount = "10000"
	if res, err := s.BeforeVerifyHook()(x402.VerifyContext{Payload: stub, Requirements: verifyReqs}); err != nil || res != nil {
		t.Fatalf("BeforeVerify: res=%+v err=%v", res, err)
	}
	verified := validVerifyResult()
	verified.Extra["balance"] = "100000"
	if res, err := s.AfterVerifyHook()(x402.VerifyResultContext{
		VerifyContext: x402.VerifyContext{Payload: stub, Requirements: verifyReqs},
		Result:        verified,
	}); err != nil || res != nil {
		t.Fatalf("AfterVerify: res=%+v err=%v", res, err)
	}

	settleReqs := batchedReqs()
	settleReqs.amount = "700"
	res, err := s.BeforeSettleHook()(x402.SettleContext{Payload: stub, Requirements: settleReqs})
	if err != nil || res == nil || !res.Skip {
		t.Fatalf("first settle: res=%+v err=%v", res, err)
	}
	got, _ := s.GetSession(fx.channelId)
	if got == nil || got.ChargedCumulativeAmount != "700" {
		t.Fatalf("charged = %+v", got)
	}

	// A repeated settle of the same payload must not charge a second time.
	repeat, err := s.BeforeSettleHook()(x402.SettleContext{Payload: stub, Requirements: settleReqs})
	if err != nil || repeat == nil || !repeat.Abort || repeat.Reason != batchsettlement.ErrChannelBusy {
		t.Fatalf("repeat: res=%+v err=%v", repeat, err)
	}
	after, _ := s.GetSession(fx.channelId)
	if after == nil || after.ChargedCumulativeAmount != "700" {
		t.Fatalf("charged after repeat = %+v", after)
	}
}

func TestBeforeSettleHook_AbortsWithoutVerifyContext(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	sess := sampleSession(id, "0")
	seedSession(t, s, id, sess)
	res, err := s.BeforeSettleHook()(x402.SettleContext{
		Payload:      &stubPayload{data: voucherPayload(id, "100", "0xsig")},
		Requirements: batchedReqs(),
	})
	if err != nil || res == nil || !res.Abort || res.Reason != batchsettlement.ErrChannelBusy {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.ChargedCumulativeAmount != "0" {
		t.Fatalf("charged = %+v", got)
	}
}

func TestBeforeSettleHook_AbortsWhenChargedWatermarkChangedSinceVerify(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	sess := sampleSession(fx.channelId, "0")
	sess.Balance = "10000"
	seedSession(t, s, fx.channelId, sess)
	stub := &stubPayload{data: fx.payload(t, "1000")}
	verifyReqs := batchedReqs()
	verifyReqs.amount = "1000"
	if res, err := s.BeforeVerifyHook()(x402.VerifyContext{Payload: stub, Requirements: verifyReqs}); err != nil || res != nil {
		t.Fatalf("BeforeVerify: res=%+v err=%v", res, err)
	}
	verified := validVerifyResult()
	verified.Extra["balance"] = "10000"
	if res, err := s.AfterVerifyHook()(x402.VerifyResultContext{
		VerifyContext: x402.VerifyContext{Payload: stub, Requirements: verifyReqs},
		Result:        verified,
	}); err != nil || res != nil {
		t.Fatalf("AfterVerify: res=%+v err=%v", res, err)
	}

	cur, _ := s.GetSession(fx.channelId)
	if cur == nil {
		t.Fatal("expected session after verify")
	}
	cur.ChargedCumulativeAmount = "500"
	seedSession(t, s, fx.channelId, cur)

	settleReqs := batchedReqs()
	settleReqs.amount = "100"
	res, err := s.BeforeSettleHook()(x402.SettleContext{Payload: stub, Requirements: settleReqs})
	if err != nil || res == nil || !res.Abort || res.Reason != batchsettlement.ErrCumulativeAmountMismatch {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	got, _ := s.GetSession(fx.channelId)
	if got == nil || got.ChargedCumulativeAmount != "500" {
		t.Fatalf("charged = %+v", got)
	}
}

func TestBeforeSettleHook_VoucherExceedsSignedCapAborts(t *testing.T) {
	// Settle amount exceeds the signed cap while the verified watermark still matches.
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	seedSession(t, s, fx.channelId, sampleSession(fx.channelId, "10"))
	stub := &stubPayload{data: fx.payload(t, "20")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	if res := runAfterVerify(t, s, stub, validVerifyResult()); res != nil {
		t.Fatalf("AfterVerify: %+v", res)
	}
	settleReqs := batchedReqs()
	settleReqs.amount = "11"
	res, err := s.BeforeSettleHook()(x402.SettleContext{
		Payload:      stub,
		Requirements: settleReqs,
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrChargeExceedsSignedCumulative {
		t.Fatalf("got %+v", res)
	}
	if lockHeld(t, s, fx.channelId, "") {
		t.Fatal("admission lock not released after cap abort")
	}
}

func TestBeforeSettleHook_SnapshotOnlyLockDownMissingChannel(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		LockStorage: throwingLockStorage{},
	})
	fx := newSignedVoucherFixture(t)
	stub := &stubPayload{data: fx.payload(t, "10")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	if res := runAfterVerify(t, s, stub, validVerifyResult()); res != nil {
		t.Fatalf("AfterVerify: %+v", res)
	}
	res, err := s.BeforeSettleHook()(x402.SettleContext{
		Payload:      stub,
		Requirements: batchedReqs(),
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if res == nil || !res.Abort || res.Reason != batchsettlement.ErrMissingChannel {
		t.Fatalf("got %+v", res)
	}
	if got, _ := s.GetSession(fx.channelId); got != nil {
		t.Fatalf("must not upsert durable row without admission self: %+v", got)
	}
}

func TestBeforeSettleHook_UpsertsFirstSeenChannelAtSettle(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := newSignedVoucherFixture(t)
	stub := &stubPayload{data: fx.payload(t, "10")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	if res := runAfterVerify(t, s, stub, validVerifyResult()); res != nil {
		t.Fatalf("AfterVerify: %+v", res)
	}
	got, _ := s.GetSession(fx.channelId)
	if got != nil {
		t.Fatalf("expected no durable row after verify: %+v", got)
	}

	res, err := s.BeforeSettleHook()(x402.SettleContext{
		Payload:      stub,
		Requirements: batchedReqs(),
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if res == nil || !res.Skip {
		t.Fatalf("got %+v", res)
	}
	created, _ := s.GetSession(fx.channelId)
	if created == nil || created.ChargedCumulativeAmount != "10" || created.Balance != "1000" {
		t.Fatalf("session = %+v", created)
	}
	if created.OnchainSyncedAt == 0 {
		t.Fatal("expected onchainSyncedAt at settle")
	}
	if lockHeld(t, s, fx.channelId, "") {
		t.Fatal("admission lock not released")
	}
}

func TestBeforeSettleHook_OptimisticLockStoreOneChargeWins(t *testing.T) {
	storage := NewInMemoryChannelStorage()
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		Storage:     storage,
		LockStorage: throwingLockStorage{},
	})
	fx := newSignedVoucherFixture(t)
	seedSession(t, s, fx.channelId, sampleSession(fx.channelId, "0"))

	first := &stubPayload{data: fx.payload(t, "10")}
	second := &stubPayload{data: fx.payload(t, "10")}
	if res := runBeforeVerify(t, s, first); res != nil {
		t.Fatalf("BeforeVerify first: %+v", res)
	}
	if res := runBeforeVerify(t, s, second); res != nil {
		t.Fatalf("BeforeVerify second: %+v", res)
	}
	if res := runAfterVerify(t, s, first, validVerifyResult()); res != nil {
		t.Fatalf("AfterVerify first: %+v", res)
	}
	if res := runAfterVerify(t, s, second, validVerifyResult()); res != nil {
		t.Fatalf("AfterVerify second: %+v", res)
	}

	type settleOut struct {
		res *x402.BeforeHookResult
		err error
	}
	ch := make(chan settleOut, 2)
	go func() {
		res, err := s.BeforeSettleHook()(x402.SettleContext{Payload: first, Requirements: batchedReqs()})
		ch <- settleOut{res, err}
	}()
	go func() {
		res, err := s.BeforeSettleHook()(x402.SettleContext{Payload: second, Requirements: batchedReqs()})
		ch <- settleOut{res, err}
	}()
	a, b := <-ch, <-ch
	if a.err != nil || b.err != nil {
		t.Fatalf("err a=%v b=%v", a.err, b.err)
	}
	skips, aborts := 0, 0
	for _, out := range []settleOut{a, b} {
		if out.res != nil && out.res.Skip {
			skips++
		}
		if out.res != nil && out.res.Abort {
			aborts++
		}
	}
	if skips != 1 || aborts != 1 {
		t.Fatalf("expected 1 skip and 1 abort, got skips=%d aborts=%d a=%+v b=%+v", skips, aborts, a.res, b.res)
	}
	got, _ := storage.Get(context.Background(), fx.channelId)
	if got == nil || got.ChargedCumulativeAmount != "10" {
		t.Fatalf("charged = %+v", got)
	}
}

func TestReleasePendingRequest_IgnoresLockStoreErrors(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		Storage:     inner,
		LockStorage: throwingLockStorage{},
	})
	id := testChannelId(t)
	stub := &stubPayload{data: voucherPayload(id, "10", "0xsig")}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p1",
		ReservationCommitted: reservationFlag(true),
	})
	if err := s.ReleasePendingRequest(stub); err != nil {
		t.Fatalf("err: %v", err)
	}
	rc := s.ReadRequestContext(stub)
	if reservationCommitted(rc) {
		t.Fatalf("expected reservationCommitted=false, got %+v", rc)
	}
}

func TestAfterVerifyHook_StashesWhenLockStoreIsDown(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		LockStorage: throwingLockStorage{},
	})
	fx := newSignedVoucherFixture(t)
	stub := &stubPayload{data: fx.payload(t, "10")}
	if res := runBeforeVerify(t, s, stub); res != nil {
		t.Fatalf("BeforeVerify: %+v", res)
	}
	res := runAfterVerify(t, s, stub, validVerifyResult())
	if res != nil {
		t.Fatalf("got %+v", res)
	}
	got, _ := s.GetSession(fx.channelId)
	if got != nil {
		t.Fatalf("expected no durable row: %+v", got)
	}
	rc := s.ReadRequestContext(stub)
	if rc == nil || rc.ChannelSnapshot == nil || rc.ChannelSnapshot.Balance != "1000" {
		t.Fatalf("snapshot = %+v", rc)
	}
}

func TestReleasePendingRequest_ReleaseSyntaxErrorFailsClosed(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		LockStorage: errLockStorage{releaseErr: corruptHoldError()},
	})
	id := testChannelId(t)
	stub := &stubPayload{data: voucherPayload(id, "10", "0xsig")}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p1",
		ReservationCommitted: reservationFlag(true),
	})
	requireSyntaxError(t, s.ReleasePendingRequest(stub))
	rc := s.ReadRequestContext(stub)
	if !reservationCommitted(rc) {
		t.Fatalf("expected reservationCommitted still true, got %+v", rc)
	}
}

// reserveRefundPending acquires an admission lock and stamps voucher fields so
// EnrichSettlementPayload's holder check and signature match pass.
func reserveRefundPending(t *testing.T, s *BatchSettlementEvmScheme, id, pendingId, signedMax, sig string) {
	t.Helper()
	sess, _ := s.GetSession(id)
	if sess == nil {
		t.Fatalf("expected session for %s", id)
	}
	sess.SignedMaxClaimable = signedMax
	sess.Signature = sig
	seedSession(t, s, id, sess)
	mustAcquire(t, s, id, pendingId)
}

// TestEnrichSettlementPayload_RefundReturnsAdditiveFields pins the new
// EnrichSettlementPayload behavior for refund payloads: returns additive
// `{amount, refundNonce, claims}` (plus signatures when an authorizer signer
// is configured) and never mutates the input payload.
func TestEnrichSettlementPayload_RefundReturnsAdditiveFields(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "10")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	seedSession(t, s, id, sess)
	reserveRefundPending(t, s, id, "p-refund", "10", "0xsig")
	payload := refundPayload(id, "10", "0xsig")
	stub := &stubPayload{data: payload}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{ChannelId: id, PendingId: "p-refund"})

	out, err := s.EnrichSettlementPayload(x402.SettleContext{
		Payload:      stub,
		Requirements: batchedReqs(),
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if out["refundNonce"] == nil || out["claims"] == nil {
		t.Fatalf("missing additive fields: %+v", out)
	}
	// Original payload must NOT be mutated by EnrichSettlementPayload.
	if _, exists := payload["claims"]; exists {
		t.Fatalf("EnrichSettlementPayload mutated input payload: %+v", payload)
	}
}

func TestEnrichSettlementPayload_RefundNoBalanceErrors(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "1000")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	seedSession(t, s, id, sess)
	reserveRefundPending(t, s, id, "p-refund", "1000", "0xsig")
	stub := &stubPayload{data: refundPayload(id, "1000", "0xsig")}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{ChannelId: id, PendingId: "p-refund"})

	_, err := s.EnrichSettlementPayload(x402.SettleContext{Payload: stub, Requirements: batchedReqs()})
	if err == nil || err.Error() != batchsettlement.ErrRefundNoBalance {
		t.Fatalf("got %v", err)
	}
}

func TestEnrichSettlementPayload_RefundAmountInvalidErrors(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "10")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	seedSession(t, s, id, sess)
	reserveRefundPending(t, s, id, "p-refund", "10", "0xsig")
	payload := refundPayload(id, "10", "0xsig")
	payload["amount"] = "not-a-number"
	stub := &stubPayload{data: payload}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{ChannelId: id, PendingId: "p-refund"})

	_, err := s.EnrichSettlementPayload(x402.SettleContext{Payload: stub, Requirements: batchedReqs()})
	if err == nil || err.Error() != batchsettlement.ErrRefundAmountInvalid {
		t.Fatalf("got %v", err)
	}
}

func TestEnrichSettlementPayload_RefundAmountExceedsRemainderErrors(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "10")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	seedSession(t, s, id, sess)
	reserveRefundPending(t, s, id, "p-refund", "10", "0xsig")
	payload := refundPayload(id, "10", "0xsig")
	payload["amount"] = "9999"
	stub := &stubPayload{data: payload}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{ChannelId: id, PendingId: "p-refund"})

	_, err := s.EnrichSettlementPayload(x402.SettleContext{Payload: stub, Requirements: batchedReqs()})
	if err == nil || err.Error() != batchsettlement.ErrRefundAmountExceedsBalance {
		t.Fatalf("got %v", err)
	}
}

func TestOnSettleFailureHook_ClearsPendingRequest(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id := testChannelId(t)
	sess := sampleSession(id, "10")
	seedSession(t, s, id, sess)
	mustAcquire(t, s, id, "p-settle")
	stub := &stubPayload{data: voucherPayload(id, "20", "0xsig")}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-settle",
		ChannelSnapshot:      sess,
		ReservationCommitted: reservationFlag(true),
	})

	res, err := s.OnSettleFailureHook()(x402.SettleFailureContext{
		SettleContext: x402.SettleContext{Payload: stub, Requirements: batchedReqs()},
	})
	if err != nil || res != nil {
		t.Fatalf("got res=%+v err=%v", res, err)
	}
	if lockHeld(t, s, id, "") {
		t.Fatal("admission lock not released")
	}
}

// ----- AfterSettleHook -----

func TestAfterSettleHook_NonBatchedIgnored(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	req := batchedReqs()
	req.scheme = "exact"
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      &stubPayload{data: depositPayloadFor(testChannelId(t), "100", "0xsig")},
			Requirements: req,
		},
		Result: &x402.SettleResponse{Success: true},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
}

func TestAfterSettleHook_FailedResultIgnored(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      &stubPayload{data: depositPayloadFor(testChannelId(t), "100", "0xsig")},
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{Success: false},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
}

// reserveDepositPending acquires an admission lock so AfterSettleHook's
// holder check treats this request as the lock owner.
func reserveDepositPending(t *testing.T, s *BatchSettlementEvmScheme, id, pendingId string) {
	t.Helper()
	mustAcquire(t, s, id, pendingId)
}

func TestAfterSettleHook_DepositUpdatesBalance(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	legacy := sampleSession(id, "0")
	legacy.Network = ""
	seedSession(t, s, id, legacy)
	reserveDepositPending(t, s, id, "p-deposit")
	payload := depositPayloadFor(id, "100", "0xsig")
	stub := &stubPayload{data: payload}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-deposit",
		ReservationCommitted: reservationFlag(true),
	})
	// reqAmount is 10 (from batchedReqs); current charged is 0 → expected 10.
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "2000",
					"totalClaimed": "0",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.Balance != "2000" || got.ChargedCumulativeAmount != "10" {
		t.Fatalf("session = %+v", got)
	}
	if got.Network != "eip155:8453" {
		t.Fatalf("expected legacy row bound to the settle network, got %q", got.Network)
	}
}

// Regression: after a successful deposit settle, the AfterSettleHook must
// release the admission lock. Otherwise the next voucher hits the 5s pending-TTL
// guard in BeforeVerifyHook and 402's with `invalid_batch_settlement_evm_channel_busy`.
func TestAfterSettleHook_DepositClearsPendingRequest(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedSession(t, s, id, sampleSession(id, "0"))
	reserveDepositPending(t, s, id, "p-deposit")
	payload := depositPayloadFor(id, "100", "0xsig")
	stub := &stubPayload{data: payload}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-deposit",
		ReservationCommitted: reservationFlag(true),
	})
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "2000",
					"totalClaimed": "0",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil {
		t.Fatal("session unexpectedly missing after deposit AfterSettle")
	}
	if lockHeld(t, s, id, "") {
		t.Fatal("admission lock not released after deposit settle")
	}
}

func TestAfterSettleHook_RefundFullDeletes(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "100")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	seedSession(t, s, id, sess)
	reserveDepositPending(t, s, id, "p-refund")
	// Refund the full remainder: post-refund balance == chargedCumulative → delete.
	rp := map[string]interface{}{
		"type":          "refund",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId":          id,
			"maxClaimableAmount": "100",
			"signature":          "0xsig",
		},
		"amount":      "900",
		"refundNonce": "0",
		"claims":      []interface{}{},
	}
	stub := &stubPayload{data: rp}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{ChannelId: id, PendingId: "p-refund"})
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "100", // post-refund: equals chargedCumulative → delete
					"totalClaimed": "100",
					"refundNonce":  "1",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if got, _ := s.GetSession(id); got != nil {
		t.Fatalf("expected nil after full refund, got %+v", got)
	}
}

func TestAfterSettleHook_RefundFullDeletesAfterPayloadEnrichment(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "100")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	seedSession(t, s, id, sess)
	pp := &types.PaymentPayload{
		X402Version: 2,
		Payload:     refundPayload(id, "100", "0xsig"),
		Accepted:    types.PaymentRequirements{Scheme: batchsettlement.SchemeBatched, Network: "eip155:8453"},
	}

	res, err := s.BeforeVerifyHook()(x402.VerifyContext{Payload: pp, Requirements: batchedReqs()})
	if err != nil || res != nil {
		t.Fatalf("reserve got %+v / %v", res, err)
	}
	after := runAfterVerify(t, s, pp, validVerifyResult())
	if after == nil || !after.SkipHandler {
		t.Fatalf("expected refund SkipHandler from AfterVerify, got %+v", after)
	}
	pp.Payload["amount"] = "900"
	pp.Payload["refundNonce"] = "0"
	pp.Payload["claims"] = []interface{}{}

	err = s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      pp,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "100",
					"totalClaimed": "100",
					"refundNonce":  "1",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if got, _ := s.GetSession(id); got != nil {
		t.Fatalf("expected nil after full refund, got %+v", got)
	}
}

func TestAfterSettleHook_RefundWithoutBalanceKeepsChannel(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "100")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	sess.TotalClaimed = "40"
	sess.WithdrawRequestedAt = 77
	sess.RefundNonce = 4
	seedSession(t, s, id, sess)
	reserveDepositPending(t, s, id, "p-refund")
	stub := &stubPayload{data: map[string]interface{}{
		"type":          "refund",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId":          id,
			"maxClaimableAmount": "100",
			"signature":          "0xsig",
		},
		"amount":      "150",
		"refundNonce": "4",
		"claims":      []interface{}{},
	}}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-refund",
		ReservationCommitted: reservationFlag(true),
	})
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"totalClaimed": "40",
					"refundNonce":  "5",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil {
		t.Fatal("missing balance deleted the channel")
	}
	if got.Balance != "1000" || got.TotalClaimed != "40" || got.WithdrawRequestedAt != 77 || got.RefundNonce != 5 {
		t.Fatalf("session = %+v", got)
	}
}

func TestAfterSettleHook_DepositEventBalanceKeepsStoredFields(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "100")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	sess.TotalClaimed = "40"
	sess.WithdrawRequestedAt = 77
	sess.RefundNonce = 4
	seedSession(t, s, id, sess)
	reserveDepositPending(t, s, id, "p-deposit")
	stub := &stubPayload{data: depositPayloadFor(id, "100", "0xsig")}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-deposit",
		ReservationCommitted: reservationFlag(true),
	})
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId": id,
					"balance":   "2500",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.Balance != "2500" || got.TotalClaimed != "40" || got.WithdrawRequestedAt != 77 || got.RefundNonce != 4 {
		t.Fatalf("session = %+v", got)
	}
}

func TestAfterSettleHook_RefundClearsWithdrawRequestedAt(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "100")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	sess.WithdrawRequestedAt = 77
	sess.RefundNonce = 4
	seedSession(t, s, id, sess)
	reserveDepositPending(t, s, id, "p-refund")
	stub := &stubPayload{data: map[string]interface{}{
		"type":          "refund",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId":          id,
			"maxClaimableAmount": "100",
			"signature":          "0xsig",
		},
		"amount":      "100",
		"refundNonce": "4",
		"claims":      []interface{}{},
	}}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-refund",
		ReservationCommitted: reservationFlag(true),
	})
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":           id,
					"balance":             "900",
					"totalClaimed":        "100",
					"withdrawRequestedAt": 0,
					"refundNonce":         "5",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.WithdrawRequestedAt != 0 || got.Balance != "900" || got.RefundNonce != 5 {
		t.Fatalf("session = %+v", got)
	}
}

func TestAfterSettleHook_DepositClearsFinalizedWithdrawalUnlessStale(t *testing.T) {
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	cases := []struct {
		name            string
		storedSyncedAt  int64
		verifyStartedAt int64
		reportNonce     string
		wantWithdraw    int
	}{
		{
			name:            "fresh post-deposit read clears withdrawRequestedAt",
			storedSyncedAt:  1000,
			verifyStartedAt: 2000,
			reportNonce:     "4",
			wantWithdraw:    0,
		},
		{
			name:            "stale refundNonce keeps withdrawRequestedAt",
			storedSyncedAt:  1000,
			verifyStartedAt: 2000,
			reportNonce:     "1",
			wantWithdraw:    77,
		},
		{
			name:            "stale verifyStartedAt keeps withdrawRequestedAt",
			storedSyncedAt:  2000,
			verifyStartedAt: 1000,
			reportNonce:     "4",
			wantWithdraw:    77,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := NewBatchSettlementEvmScheme("0xreceiver", nil)
			sess := sampleSession(id, "100")
			sess.ChannelConfig = testConfig()
			sess.WithdrawRequestedAt = 77
			sess.RefundNonce = 4
			sess.OnchainSyncedAt = tc.storedSyncedAt
			seedSession(t, s, id, sess)
			reserveDepositPending(t, s, id, "p-deposit")
			stub := &stubPayload{data: depositPayloadFor(id, "100", "0xsig")}
			s.MergeRequestContext(stub, BatchSettlementRequestContext{
				ChannelId:            id,
				PendingId:            "p-deposit",
				ReservationCommitted: reservationFlag(true),
				VerifyStartedAt:      tc.verifyStartedAt,
			})
			err := s.AfterSettleHook()(x402.SettleResultContext{
				SettleContext: x402.SettleContext{
					Payload:      stub,
					Requirements: batchedReqs(),
				},
				Result: &x402.SettleResponse{
					Success: true,
					Extra: map[string]interface{}{
						"channelState": map[string]interface{}{
							"channelId":           id,
							"balance":             "2500",
							"totalClaimed":        "100",
							"withdrawRequestedAt": 0,
							"refundNonce":         tc.reportNonce,
						},
					},
				},
			})
			if err != nil {
				t.Fatalf("err: %v", err)
			}
			got, _ := s.GetSession(id)
			if got == nil || got.WithdrawRequestedAt != tc.wantWithdraw || got.Balance != "2500" || got.RefundNonce != 4 {
				t.Fatalf("session = %+v, want withdrawRequestedAt=%d", got, tc.wantWithdraw)
			}
		})
	}
}

func TestAfterSettleHook_ReleasesLockWhenChannelStateOmittedOrRejected(t *testing.T) {
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	refund := map[string]interface{}{
		"type":          "refund",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId": id, "maxClaimableAmount": "100", "signature": "0xsig",
		},
		"amount": "100", "refundNonce": "4", "claims": []interface{}{},
	}
	cases := []struct {
		name    string
		data    map[string]interface{}
		extra   map[string]interface{}
		wantErr bool
	}{
		{name: "refund omits channelState", data: refund},
		{name: "refund rejects a malformed field", data: refund, wantErr: true, extra: map[string]interface{}{
			"channelState": map[string]interface{}{"balance": "01"},
		}},
		{name: "deposit rejects a malformed field", data: depositPayloadFor(id, "100", "0xsig"), wantErr: true, extra: map[string]interface{}{
			"channelState": map[string]interface{}{"balance": "01"},
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := NewBatchSettlementEvmScheme("0xreceiver", nil)
			sess := sampleSession(id, "100")
			sess.ChannelConfig = testConfig()
			sess.Balance = "1000"
			sess.WithdrawRequestedAt = 77
			seedSession(t, s, id, sess)
			reserveDepositPending(t, s, id, "p-lock")
			stub := &stubPayload{data: tc.data}
			s.MergeRequestContext(stub, BatchSettlementRequestContext{
				ChannelId: id, PendingId: "p-lock", ReservationCommitted: reservationFlag(true),
			})
			err := s.AfterSettleHook()(x402.SettleResultContext{
				SettleContext: x402.SettleContext{Payload: stub, Requirements: batchedReqs()},
				Result:        &x402.SettleResponse{Success: true, Extra: tc.extra},
			})
			if tc.wantErr {
				if err == nil || !strings.Contains(err.Error(), facilitator.ErrInvalidRefundPayload) {
					t.Fatalf("err = %v", err)
				}
			} else if err != nil {
				t.Fatalf("err = %v", err)
			}
			if lockHeld(t, s, id, "p-lock") {
				t.Fatal("admission lock still held")
			}
			got, _ := s.GetSession(id)
			if got == nil || got.Balance != "1000" || got.WithdrawRequestedAt != 77 {
				t.Fatalf("session = %+v", got)
			}
		})
	}
}

func TestAfterSettleHook_RejectsMalformedChannelState(t *testing.T) {
	cases := []struct {
		name    string
		deposit bool
		field   string
		value   interface{}
	}{
		{name: "refund leading zero", field: "balance", value: "01"},
		{name: "refund fraction", field: "totalClaimed", value: 1.5},
		{name: "refund negative withdraw", field: "withdrawRequestedAt", value: -1},
		{name: "deposit leading zero", deposit: true, field: "balance", value: "01"},
		{name: "deposit fraction", deposit: true, field: "refundNonce", value: "1.0"},
		{name: "deposit bool", deposit: true, field: "totalClaimed", value: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := NewBatchSettlementEvmScheme("0xreceiver", nil)
			id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
			sess := sampleSession(id, "100")
			sess.ChannelConfig = testConfig()
			sess.Balance = "1000"
			sess.TotalClaimed = "40"
			sess.WithdrawRequestedAt = 77
			sess.RefundNonce = 4
			seedSession(t, s, id, sess)
			reserveDepositPending(t, s, id, "p-malformed")
			data := map[string]interface{}{
				"type":          "refund",
				"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
				"voucher": map[string]interface{}{
					"channelId": id, "maxClaimableAmount": "100", "signature": "0xsig",
				},
				"amount": "100", "refundNonce": "4", "claims": []interface{}{},
			}
			if tc.deposit {
				data = depositPayloadFor(id, "100", "0xsig")
			}
			stub := &stubPayload{data: data}
			s.MergeRequestContext(stub, BatchSettlementRequestContext{
				ChannelId: id, PendingId: "p-malformed", ReservationCommitted: reservationFlag(true),
			})
			state := map[string]interface{}{"channelId": id, "balance": "900", "totalClaimed": "100", "refundNonce": "5"}
			state[tc.field] = tc.value
			err := s.AfterSettleHook()(x402.SettleResultContext{
				SettleContext: x402.SettleContext{Payload: stub, Requirements: batchedReqs()},
				Result:        &x402.SettleResponse{Success: true, Extra: map[string]interface{}{"channelState": state}},
			})
			if err == nil || !strings.Contains(err.Error(), facilitator.ErrInvalidRefundPayload) {
				t.Fatalf("err = %v", err)
			}
			if tc.deposit {
				var abort *x402.AfterSettleAbortError
				if !errors.As(err, &abort) || abort.Reason != facilitator.ErrInvalidRefundPayload {
					t.Fatalf("err = %v", err)
				}
			}
			got, _ := s.GetSession(id)
			if got == nil || got.Balance != "1000" || got.TotalClaimed != "40" || got.WithdrawRequestedAt != 77 || got.RefundNonce != 4 {
				t.Fatalf("session = %+v", got)
			}
		})
	}
}

func TestAfterSettleHook_RefundPartialUpdates(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "100")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	sess.RefundNonce = 0
	sess.Network = ""
	seedSession(t, s, id, sess)
	reserveDepositPending(t, s, id, "p-refund")
	rp := map[string]interface{}{
		"type":          "refund",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId":          id,
			"maxClaimableAmount": "100",
			"signature":          "0xsig",
		},
		"amount":      "100",
		"refundNonce": "0",
		"claims":      []interface{}{},
	}
	stub := &stubPayload{data: rp}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-refund",
		ReservationCommitted: reservationFlag(true),
	})
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "900", // post-partial-refund balance > chargedCumulative
					"totalClaimed": "100",
					"refundNonce":  "1",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil {
		t.Fatal("expected session preserved after partial refund")
	}
	if got.Balance != "900" {
		t.Fatalf("balance = %s", got.Balance)
	}
	if got.RefundNonce != 1 {
		t.Fatalf("nonce = %d", got.RefundNonce)
	}
	if got.Network != "eip155:8453" {
		t.Fatalf("expected legacy row bound to the settle network, got %q", got.Network)
	}
	if lockHeld(t, s, id, "") {
		t.Fatal("admission lock not released after partial refund")
	}
}

func TestApplySettleChannelState_StaleDepositKeepsRefundNonce(t *testing.T) {
	next := ChannelSession{Balance: "1000", RefundNonce: 1}
	applySettleChannelState(&next, &settleChannelNumbers{
		balance: big.NewInt(4000), balanceSet: true,
		refundNonce: big.NewInt(4), nonceSet: true,
	}, false)
	applySettleChannelState(&next, &settleChannelNumbers{
		balance: big.NewInt(5000), balanceSet: true,
		refundNonce: big.NewInt(2), nonceSet: true,
	}, false)
	if next.RefundNonce != 4 || next.Balance != "5000" {
		t.Fatalf("session = %+v, want refundNonce 4 and balance 5000", next)
	}
}

func TestApplySettleChannelState_TotalClaimedOnlyMovesForward(t *testing.T) {
	cases := []struct {
		name     string
		stored   string
		reported string
		want     string
	}{
		{"lower reported value keeps the stored one", "500", "300", "500"},
		{"higher reported value advances", "300", "500", "500"},
		{"omitted value keeps the stored one", "500", "", "500"},
		{"empty stored value takes the reported one", "", "300", "300"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			next := ChannelSession{TotalClaimed: tc.stored, Balance: "1000"}
			cs := &settleChannelNumbers{balance: big.NewInt(900), balanceSet: true}
			if tc.reported != "" {
				reported, ok := new(big.Int).SetString(tc.reported, 10)
				if !ok {
					t.Fatalf("reported %q", tc.reported)
				}
				cs.totalClaimed = reported
				cs.claimedSet = true
			}
			applySettleChannelState(&next, cs, false)
			if next.TotalClaimed != tc.want || next.Balance != "900" {
				t.Fatalf("session = %+v, want totalClaimed %s and balance 900", next, tc.want)
			}
		})
	}
}

func TestAfterSettleHook_RefundOmittedBalanceClearsOnchainSyncedAt(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "100")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	sess.RefundNonce = 1
	sess.OnchainSyncedAt = time.Now().UnixMilli()
	seedSession(t, s, id, sess)
	reserveDepositPending(t, s, id, "p-refund")
	rp := map[string]interface{}{
		"type":          "refund",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId":          id,
			"maxClaimableAmount": "100",
			"signature":          "0xsig",
		},
		"amount":      "100",
		"refundNonce": "1",
		"claims":      []interface{}{},
	}
	stub := &stubPayload{data: rp}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-refund",
		ReservationCommitted: reservationFlag(true),
	})
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{Payload: stub, Requirements: batchedReqs()},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"totalClaimed": "100",
					"refundNonce":  "2",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.Balance != "1000" || got.RefundNonce != 2 || got.OnchainSyncedAt != 0 {
		t.Fatalf("session = %+v, want balance 1000, refundNonce 2, onchainSyncedAt 0", got)
	}
}

func TestAfterSettleHook_RefundPendingWithdrawalWithoutBalanceKeepsCacheStale(t *testing.T) {
	cases := []struct {
		name                string
		withdrawRequestedAt int
	}{
		{"refund below the withdrawal keeps it pending", 77},
		{"refund covering the withdrawal clears it", 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := NewBatchSettlementEvmScheme("0xreceiver", nil)
			id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
			sess := sampleSession(id, "100")
			sess.ChannelConfig = testConfig()
			sess.Balance = "1000"
			sess.RefundNonce = 1
			sess.WithdrawRequestedAt = 77
			sess.OnchainSyncedAt = time.Now().UnixMilli()
			seedSession(t, s, id, sess)
			reserveDepositPending(t, s, id, "p-refund")
			stub := &stubPayload{data: map[string]interface{}{
				"type":          "refund",
				"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
				"voucher": map[string]interface{}{
					"channelId":          id,
					"maxClaimableAmount": "100",
					"signature":          "0xsig",
				},
				"amount":      "100",
				"refundNonce": "1",
				"claims":      []interface{}{},
			}}
			s.MergeRequestContext(stub, BatchSettlementRequestContext{
				ChannelId:            id,
				PendingId:            "p-refund",
				ReservationCommitted: reservationFlag(true),
			})
			err := s.AfterSettleHook()(x402.SettleResultContext{
				SettleContext: x402.SettleContext{Payload: stub, Requirements: batchedReqs()},
				Result: &x402.SettleResponse{
					Success: true,
					Extra: map[string]interface{}{
						"channelState": map[string]interface{}{
							"channelId":           id,
							"totalClaimed":        "100",
							"withdrawRequestedAt": tc.withdrawRequestedAt,
							"refundNonce":         "2",
						},
					},
				},
			})
			if err != nil {
				t.Fatalf("err: %v", err)
			}
			got, _ := s.GetSession(id)
			if got == nil || got.Balance != "1000" || got.WithdrawRequestedAt != tc.withdrawRequestedAt || got.OnchainSyncedAt != 0 {
				t.Fatalf("session = %+v, want balance 1000, withdrawRequestedAt %d, onchainSyncedAt 0", got, tc.withdrawRequestedAt)
			}
		})
	}
}

func TestAfterSettleHook_DepositOmittedFieldsClearOnchainSyncedAt(t *testing.T) {
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	cases := []struct {
		name         string
		state        map[string]interface{}
		wantSynced   bool
		wantBalance  string
		wantClaimed  string
		wantWithdraw int
	}{
		{
			name: "omitted totalClaimed",
			state: map[string]interface{}{
				"channelId": id, "balance": "10000", "withdrawRequestedAt": 80, "refundNonce": "1",
			},
			wantBalance: "10000", wantClaimed: "100", wantWithdraw: 80,
		},
		{
			name: "omitted withdrawRequestedAt",
			state: map[string]interface{}{
				"channelId": id, "balance": "10000", "totalClaimed": "200", "refundNonce": "1",
			},
			wantBalance: "10000", wantClaimed: "200", wantWithdraw: 77,
		},
		{
			name: "totalClaimed and withdrawRequestedAt present",
			state: map[string]interface{}{
				"channelId": id, "balance": "10000", "totalClaimed": "200", "withdrawRequestedAt": 80, "refundNonce": "1",
			},
			wantSynced: true, wantBalance: "10000", wantClaimed: "200", wantWithdraw: 80,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := NewBatchSettlementEvmScheme("0xreceiver", nil)
			sess := sampleSession(id, "0")
			sess.Balance = "900"
			sess.TotalClaimed = "100"
			sess.WithdrawRequestedAt = 77
			sess.OnchainSyncedAt = 50
			seedSession(t, s, id, sess)
			before := time.Now().UnixMilli()
			err := s.AfterSettleHook()(x402.SettleResultContext{
				SettleContext: x402.SettleContext{
					Payload:      &stubPayload{data: depositPayloadFor(id, "100", "0xsig")},
					Requirements: batchedReqs(),
				},
				Result: &x402.SettleResponse{Success: true, Extra: map[string]interface{}{"channelState": tc.state}},
			})
			if err != nil {
				t.Fatalf("err: %v", err)
			}
			got, _ := s.GetSession(id)
			if got == nil || got.Balance != tc.wantBalance || got.TotalClaimed != tc.wantClaimed || got.WithdrawRequestedAt != tc.wantWithdraw {
				t.Fatalf("session = %+v", got)
			}
			if tc.wantSynced {
				if got.OnchainSyncedAt < before {
					t.Fatalf("onchainSyncedAt = %d, want a fresh stamp", got.OnchainSyncedAt)
				}
				return
			}
			if got.OnchainSyncedAt != 0 {
				t.Fatalf("onchainSyncedAt = %d, want 0", got.OnchainSyncedAt)
			}
		})
	}
}

func TestAfterSettleHook_RefundPendingMismatchReturnsBusy(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "100")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	seedSession(t, s, id, sess)
	reserveDepositPending(t, s, id, "p-current")
	rp := map[string]interface{}{
		"type":          "refund",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId":          id,
			"maxClaimableAmount": "100",
			"signature":          "0xsig",
		},
		"amount":      "100",
		"refundNonce": "0",
		"claims":      []interface{}{},
	}
	stub := &stubPayload{data: rp}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{ChannelId: id, PendingId: "p-stale"})

	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "900",
					"totalClaimed": "100",
					"refundNonce":  "1",
				},
			},
		},
	})
	if err == nil || err.Error() != batchsettlement.ErrChannelBusy {
		t.Fatalf("got %v", err)
	}
}

func TestAfterSettleHook_DepositChargesWithoutLock(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedSession(t, s, id, sampleSession(id, "0"))
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      &stubPayload{data: depositPayloadFor(id, "100", "0xsig")},
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":           id,
					"balance":             "10000",
					"totalClaimed":        "0",
					"withdrawRequestedAt": 0,
					"refundNonce":         "0",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.ChargedCumulativeAmount != "10" {
		t.Fatalf("session = %+v", got)
	}
}

func TestAfterSettleHook_DepositNoRowNoSnapshotBusy(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      &stubPayload{data: depositPayloadFor(id, "100", "0xsig")},
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "10000",
					"totalClaimed": "0",
					"refundNonce":  "0",
				},
			},
		},
	})
	if err == nil || err.Error() != batchsettlement.ErrMissingChannel {
		t.Fatalf("got %v", err)
	}
}

func TestAfterSettleHook_DepositHeldByOtherBusy(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedSession(t, s, id, sampleSession(id, "0"))
	mustAcquire(t, s, id, "other")
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      &stubPayload{data: depositPayloadFor(id, "100", "0xsig")},
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "10000",
					"totalClaimed": "0",
					"refundNonce":  "0",
				},
			},
		},
	})
	if err == nil || err.Error() != batchsettlement.ErrChannelBusy {
		t.Fatalf("got %v", err)
	}
}

func TestAfterSettleHook_DepositIsHeldSyntaxErrorFailsClosed(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		LockStorage: errLockStorage{isHeldErr: corruptHoldError()},
	})
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedSession(t, s, id, sampleSession(id, "0"))
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      &stubPayload{data: depositPayloadFor(id, "100", "0xsig")},
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "10000",
					"totalClaimed": "0",
					"refundNonce":  "0",
				},
			},
		},
	})
	requireAfterSettleAbort(t, err, batchsettlement.ErrVoucherStoreUnavailable)
}

func TestAfterSettleHook_DepositIsHeldLockDownStillCharges(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		Storage:     inner,
		LockStorage: throwingLockStorage{},
	})
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedSession(t, s, id, sampleSession(id, "0"))
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      &stubPayload{data: depositPayloadFor(id, "100", "0xsig")},
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "10000",
					"totalClaimed": "0",
					"refundNonce":  "0",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.ChargedCumulativeAmount != "10" {
		t.Fatalf("session = %+v", got)
	}
}

func TestEnrichSettlementPayload_HeldByOtherBusy(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "500")
	sess.ChannelConfig = testConfig()
	sess.Balance = "10000"
	seedSession(t, s, id, sess)
	mustAcquire(t, s, id, "other")
	_, err := s.EnrichSettlementPayload(x402.SettleContext{
		Payload:      &stubPayload{data: refundPayload(id, "500", "0xsig")},
		Requirements: batchedReqs(),
	})
	if err == nil || err.Error() != batchsettlement.ErrChannelBusy {
		t.Fatalf("got %v", err)
	}
}

func TestEnrichSettlementPayload_IsHeldSyntaxErrorFailsClosed(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		LockStorage: errLockStorage{isHeldErr: corruptHoldError()},
	})
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "500")
	sess.ChannelConfig = testConfig()
	sess.Balance = "10000"
	seedSession(t, s, id, sess)
	_, err := s.EnrichSettlementPayload(x402.SettleContext{
		Payload:      &stubPayload{data: refundPayload(id, "500", "0xsig")},
		Requirements: batchedReqs(),
	})
	requireSyntaxError(t, err)
}

func TestEnrichSettlementPayload_IsHeldLockDownStillProceeds(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		Storage:     inner,
		LockStorage: throwingLockStorage{},
	})
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "10")
	sess.ChannelConfig = testConfig()
	sess.Balance = "1000"
	sess.SignedMaxClaimable = "10"
	sess.Signature = "0xsig"
	seedSession(t, s, id, sess)
	payload := refundPayload(id, "10", "0xsig")
	stub := &stubPayload{data: payload}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{ChannelId: id, PendingId: "p-refund"})

	out, err := s.EnrichSettlementPayload(x402.SettleContext{
		Payload:      stub,
		Requirements: batchedReqs(),
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if out["refundNonce"] == nil || out["claims"] == nil {
		t.Fatalf("missing additive fields: %+v", out)
	}
}

func TestEnrichSettlementPayload_MissingChannel(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	_, err := s.EnrichSettlementPayload(x402.SettleContext{
		Payload:      &stubPayload{data: refundPayload(id, "500", "0xsig")},
		Requirements: batchedReqs(),
	})
	if err == nil || err.Error() != batchsettlement.ErrMissingChannel {
		t.Fatalf("got %v", err)
	}
}

func TestEnrichSettlementPayload_SnapshotOnlyLockDownMissingChannel(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		LockStorage: throwingLockStorage{},
	})
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	snap := sampleSession(id, "10")
	snap.ChannelConfig = testConfig()
	snap.Balance = "1000"
	snap.SignedMaxClaimable = "10"
	snap.Signature = "0xsig"
	stub := &stubPayload{data: refundPayload(id, "10", "0xsig")}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:       id,
		PendingId:       "p-refund",
		ChannelSnapshot: snap,
	})
	_, err := s.EnrichSettlementPayload(x402.SettleContext{
		Payload:      stub,
		Requirements: batchedReqs(),
	})
	if err == nil || err.Error() != batchsettlement.ErrMissingChannel {
		t.Fatalf("got %v", err)
	}
}

func TestAfterSettleHook_DepositSnapshotOnlyLockDownBusy(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		LockStorage: throwingLockStorage{},
	})
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	snap := sampleSession(id, "0")
	snap.ChannelConfig = testConfig()
	stub := &stubPayload{data: depositPayloadFor(id, "100", "0xsig")}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:       id,
		PendingId:       "p-dep",
		ChannelSnapshot: snap,
	})
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "10000",
					"totalClaimed": "0",
					"refundNonce":  "0",
				},
			},
		},
	})
	if err == nil || err.Error() != batchsettlement.ErrMissingChannel {
		t.Fatalf("got %v", err)
	}
	if got, _ := s.GetSession(id); got != nil {
		t.Fatalf("storage must stay empty: %+v", got)
	}
}

func TestAfterSettleHook_DepositPersistErrorAbortsVoucherStoreUnavailable(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedStore(t, inner, id, sampleSession(id, "0"))
	store := &sessionHookStorage{inner: inner, updateErr: errors.New("storage write failed")}
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{Storage: store})
	reserveDepositPending(t, s, id, "p-deposit")
	ctx, stub := depositAfterSettleCtx(id)
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-deposit",
		ReservationCommitted: reservationFlag(true),
	})
	requireAfterSettleAbort(t, s.AfterSettleHook()(ctx), batchsettlement.ErrVoucherStoreUnavailable)
}

func TestAfterSettleHook_DepositPersistDeletedStatusBusy(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedStore(t, inner, id, sampleSession(id, "0"))
	store := &sessionHookStorage{inner: inner, forceResult: &ChannelUpdateResult{Status: ChannelDeleted}}
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{Storage: store})
	reserveDepositPending(t, s, id, "p-deposit")
	ctx, stub := depositAfterSettleCtx(id)
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-deposit",
		ReservationCommitted: reservationFlag(true),
	})
	requireAfterSettleAbort(t, s.AfterSettleHook()(ctx), batchsettlement.ErrChannelBusy)
}

func TestAfterSettleHook_DepositPersistConflictStatusBusy(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedStore(t, inner, id, sampleSession(id, "0"))
	store := &sessionHookStorage{inner: inner, forceResult: &ChannelUpdateResult{Status: ChannelConflict}}
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{Storage: store})
	reserveDepositPending(t, s, id, "p-deposit")
	ctx, stub := depositAfterSettleCtx(id)
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-deposit",
		ReservationCommitted: reservationFlag(true),
	})
	requireAfterSettleAbort(t, s.AfterSettleHook()(ctx), batchsettlement.ErrChannelBusy)
}

func TestAfterSettleHook_DepositPersistUnchangedStatusBusy(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedStore(t, inner, id, sampleSession(id, "0"))
	store := &sessionHookStorage{inner: inner, forceResult: &ChannelUpdateResult{Status: ChannelUnchanged}}
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{Storage: store})
	reserveDepositPending(t, s, id, "p-deposit")
	ctx, stub := depositAfterSettleCtx(id)
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-deposit",
		ReservationCommitted: reservationFlag(true),
	})
	requireAfterSettleAbort(t, s.AfterSettleHook()(ctx), batchsettlement.ErrChannelBusy)
}

func TestAfterSettleHook_DepositPersistUpdatedWithoutRowBusy(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedStore(t, inner, id, sampleSession(id, "0"))
	store := &sessionHookStorage{inner: inner, forceResult: &ChannelUpdateResult{Status: ChannelUpdated}}
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{Storage: store})
	reserveDepositPending(t, s, id, "p-deposit")
	ctx, stub := depositAfterSettleCtx(id)
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-deposit",
		ReservationCommitted: reservationFlag(true),
	})
	requireAfterSettleAbort(t, s.AfterSettleHook()(ctx), batchsettlement.ErrChannelBusy)
}

func TestAfterSettleHook_DepositPersistLockImplementationErrorAborts(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	seedStore(t, inner, id, sampleSession(id, "0"))
	store := &sessionHookStorage{inner: inner, updateErr: corruptHoldError()}
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{Storage: store})
	reserveDepositPending(t, s, id, "p-deposit")
	ctx, stub := depositAfterSettleCtx(id)
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-deposit",
		ReservationCommitted: reservationFlag(true),
	})
	requireAfterSettleAbort(t, s.AfterSettleHook()(ctx), batchsettlement.ErrVoucherStoreUnavailable)
}

func TestAfterSettleHook_RefundPersistErrorPropagates(t *testing.T) {
	inner := NewInMemoryChannelStorage()
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	sess := sampleSession(id, "1000")
	sess.ChannelConfig = testConfig()
	sess.Balance = "10000"
	seedStore(t, inner, id, sess)
	store := &sessionHookStorage{inner: inner, updateErr: errors.New("storage write failed")}
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{Storage: store})
	reserveDepositPending(t, s, id, "p-refund")
	rp := map[string]interface{}{
		"type":          "refund",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId":          id,
			"maxClaimableAmount": "1000",
			"signature":          "0xabcd",
		},
		"amount":      "1000",
		"refundNonce": "0",
		"claims":      []interface{}{},
	}
	stub := &stubPayload{data: rp}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:            id,
		PendingId:            "p-refund",
		ReservationCommitted: reservationFlag(true),
	})
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{Payload: stub, Requirements: batchedReqs()},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "8000",
					"totalClaimed": "1000",
					"refundNonce":  "1",
				},
			},
		},
	})
	if err == nil || err.Error() != "storage write failed" {
		t.Fatalf("got %v", err)
	}
}

func TestAfterSettleHook_RefundSnapshotOnlyLockDownBusy(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		LockStorage: throwingLockStorage{},
	})
	id, _ := batchsettlement.ComputeChannelId(testConfig(), "eip155:8453")
	snap := sampleSession(id, "100")
	snap.ChannelConfig = testConfig()
	snap.Balance = "1000"
	stub := &stubPayload{data: map[string]interface{}{
		"type":          "refund",
		"channelConfig": batchsettlement.ChannelConfigToMap(testConfig()),
		"voucher": map[string]interface{}{
			"channelId":          id,
			"maxClaimableAmount": "100",
			"signature":          "0xsig",
		},
		"amount":      "100",
		"refundNonce": "0",
		"claims":      []interface{}{},
	}}
	s.MergeRequestContext(stub, BatchSettlementRequestContext{
		ChannelId:       id,
		PendingId:       "p-refund",
		ChannelSnapshot: snap,
	})
	err := s.AfterSettleHook()(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Payload:      stub,
			Requirements: batchedReqs(),
		},
		Result: &x402.SettleResponse{
			Success: true,
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"channelId":    id,
					"balance":      "900",
					"totalClaimed": "100",
					"refundNonce":  "1",
				},
			},
		},
	})
	if err == nil || err.Error() != batchsettlement.ErrChannelBusy {
		t.Fatalf("got %v", err)
	}
	if got, _ := s.GetSession(id); got != nil {
		t.Fatalf("storage must stay empty: %+v", got)
	}
}

// ----- helpers -----

func TestMapStringField(t *testing.T) {
	if got := mapStringField(nil, "k", "default"); got != "default" {
		t.Fatalf("nil = %s", got)
	}
	m := map[string]interface{}{"a": "x", "b": float64(42)}
	if got := mapStringField(m, "a", "d"); got != "x" {
		t.Fatalf("string = %s", got)
	}
	if got := mapStringField(m, "b", "d"); got != "42" {
		t.Fatalf("float = %s", got)
	}
	if got := mapStringField(m, "c", "d"); got != "d" {
		t.Fatalf("missing = %s", got)
	}
}

func TestMapIntField(t *testing.T) {
	if got := mapIntField(nil, "k", 7); got != 7 {
		t.Fatalf("nil = %d", got)
	}
	m := map[string]interface{}{"a": float64(1), "b": int(2), "c": "3", "d": "nope"}
	if got := mapIntField(m, "a", 0); got != 1 {
		t.Fatalf("float = %d", got)
	}
	if got := mapIntField(m, "b", 0); got != 2 {
		t.Fatalf("int = %d", got)
	}
	if got := mapIntField(m, "c", 0); got != 3 {
		t.Fatalf("string = %d", got)
	}
	if got := mapIntField(m, "d", 99); got != 99 {
		t.Fatalf("bad string fallback = %d", got)
	}
	if got := mapIntField(m, "missing", 5); got != 5 {
		t.Fatalf("missing = %d", got)
	}
}

// Avoid unused-import error from context import.
var _ = context.Background

type depositSettleFacilitator struct{ channelId, amount string }

func (f *depositSettleFacilitator) Verify(context.Context, []byte, []byte) (*x402.VerifyResponse, error) {
	return nil, errors.New("verify is not expected")
}

func (f *depositSettleFacilitator) Settle(context.Context, []byte, []byte) (*x402.SettleResponse, error) {
	return &x402.SettleResponse{
		Success:     true,
		Transaction: "0xdeposittx",
		Network:     "eip155:8453",
		Payer:       testConfig().Payer,
		Amount:      f.amount,
		Extra: map[string]interface{}{
			"channelState": map[string]interface{}{
				"channelId":    f.channelId,
				"balance":      "10000",
				"totalClaimed": "0",
				"refundNonce":  "0",
			},
		},
	}, nil
}

func (f *depositSettleFacilitator) GetSupported(context.Context) (x402.SupportedResponse, error) {
	return x402.SupportedResponse{Kinds: []x402.SupportedKind{{
		X402Version: 2,
		Scheme:      batchsettlement.SchemeBatched,
		Network:     "eip155:8453",
		Extra: map[string]interface{}{
			"receiverAuthorizer": testConfig().Payer,
			"withdrawDelay":      testConfig().WithdrawDelay,
		},
	}}}, nil
}

func TestResourceServer_DepositSettleFailsClosedOnPersistenceImplementationErrors(t *testing.T) {
	for _, tc := range []struct {
		name  string
		build func(inner *InMemoryChannelStorage) *BatchSettlementEvmSchemeServerConfig
	}{
		{
			name: "isHeld corrupt hold",
			build: func(inner *InMemoryChannelStorage) *BatchSettlementEvmSchemeServerConfig {
				return &BatchSettlementEvmSchemeServerConfig{
					Storage:     inner,
					LockStorage: errLockStorage{isHeldErr: corruptHoldError()},
				}
			},
		},
		{
			name: "updateChannel corrupt hold",
			build: func(inner *InMemoryChannelStorage) *BatchSettlementEvmSchemeServerConfig {
				return &BatchSettlementEvmSchemeServerConfig{
					Storage: &sessionHookStorage{inner: inner, updateErr: corruptHoldError()},
				}
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			id := testChannelId(t)
			inner := NewInMemoryChannelStorage()
			seedStore(t, inner, id, sampleSession(id, "0"))
			scheme := NewBatchSettlementEvmScheme(testConfig().Receiver, tc.build(inner))
			server := x402.Newx402ResourceServer(
				x402.WithFacilitatorClient(&depositSettleFacilitator{channelId: id}),
				x402.WithSchemeServer("eip155:8453", scheme),
			)
			if err := server.Initialize(ctx); err != nil {
				t.Fatalf("Initialize: %v", err)
			}
			stub := batchedReqs()
			requirements := types.PaymentRequirements{
				Scheme: stub.scheme, Network: stub.network, Asset: stub.asset, Amount: "1000", PayTo: stub.payTo, Extra: stub.extra,
			}
			payload := types.PaymentPayload{X402Version: 2, Accepted: requirements, Payload: depositPayloadFor(id, "1000", "0xsig")}

			settle, err := server.SettlePayment(ctx, payload, requirements, nil)
			if err != nil || settle == nil {
				t.Fatalf("settle: %+v err=%v", settle, err)
			}
			if settle.Success || !settle.AfterSettleAborted {
				t.Fatalf("expected fail-closed aborted settle, got %+v", settle)
			}
			if settle.ErrorReason != batchsettlement.ErrVoucherStoreUnavailable {
				t.Fatalf("errorReason = %q", settle.ErrorReason)
			}
			if settle.Transaction != "0xdeposittx" {
				t.Fatalf("aborted settle must keep the onchain transaction, got %q", settle.Transaction)
			}
		})
	}
}

// upfrontFacilitator settles every call as a landed deposit and answers /verify
// with verifyResult, counting both.
type upfrontFacilitator struct {
	depositSettleFacilitator
	verifyResult *x402.VerifyResponse
	verifies     int
	settles      int
}

func (f *upfrontFacilitator) Verify(context.Context, []byte, []byte) (*x402.VerifyResponse, error) {
	f.verifies++
	if f.verifyResult == nil {
		return nil, errors.New("verify is not expected")
	}
	return f.verifyResult, nil
}

func (f *upfrontFacilitator) Settle(ctx context.Context, payloadBytes, requirementsBytes []byte) (*x402.SettleResponse, error) {
	f.settles++
	return f.depositSettleFacilitator.Settle(ctx, payloadBytes, requirementsBytes)
}

func newUpfrontServer(t *testing.T, s *BatchSettlementEvmScheme, fac *upfrontFacilitator) *x402.X402ResourceServer {
	t.Helper()
	server := x402.Newx402ResourceServer(
		x402.WithFacilitatorClient(fac),
		x402.WithSchemeServer("eip155:8453", s),
	)
	if err := server.Initialize(context.Background()); err != nil {
		t.Fatalf("Initialize: %v", err)
	}
	return server
}

func upfrontRequest(raw map[string]interface{}, amount string) (types.PaymentPayload, types.PaymentRequirements) {
	stub := batchedReqs()
	stub.extra["paymentFlow"] = string(x402.PaymentFlowUpfront)
	requirements := types.PaymentRequirements{
		Scheme: stub.scheme, Network: stub.network, Asset: stub.asset, Amount: amount, PayTo: stub.payTo,
		MaxTimeoutSeconds: 60, Extra: stub.extra,
	}
	return types.PaymentPayload{X402Version: 2, Accepted: requirements, Payload: raw}, requirements
}

func cancelAfterBeforeHandlerSettle(
	server *x402.X402ResourceServer,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	reason x402.VerifiedPaymentCancellationReason,
) *x402.SettleResponse {
	return server.CreatePaymentCancellationDispatcherWithExtensions(context.Background(), payload, requirements, nil,
		[]x402.SettlePhase{x402.SettlePhaseBeforeHandler}).Cancel(x402.VerifiedPaymentCancelOptions{Reason: reason})
}

func channelStateField(resp *x402.SettleResponse, key string) interface{} {
	channelState, _ := resp.Extra["channelState"].(map[string]interface{})
	return channelState[key]
}

// seedFreshVoucherSession seeds a row the local verify accepts: charged 100, fresh onchain state.
func seedFreshVoucherSession(t *testing.T, s *BatchSettlementEvmScheme, fx *signedVoucherFixture) {
	t.Helper()
	sess := sampleSession(fx.channelId, "100")
	sess.ChannelConfig = fx.cfg
	sess.Balance = "1000"
	sess.TotalClaimed = "0"
	sess.SignedMaxClaimable = "100"
	sess.OnchainSyncedAt = time.Now().UnixMilli()
	seedSession(t, s, fx.channelId, sess)
}

// settledUpfrontVoucher settles a fresh voucher before the handler: charged 100 -> 110.
func settledUpfrontVoucher(t *testing.T) (*BatchSettlementEvmScheme, *x402.X402ResourceServer, *upfrontFacilitator, *signedVoucherFixture, types.PaymentPayload, types.PaymentRequirements) {
	t.Helper()
	ctx := context.Background()
	fx := newSignedVoucherFixture(t)
	s := NewBatchSettlementEvmScheme(fx.cfg.Receiver, nil)
	seedFreshVoucherSession(t, s, fx)
	fac := &upfrontFacilitator{depositSettleFacilitator: depositSettleFacilitator{channelId: fx.channelId}}
	server := newUpfrontServer(t, s, fac)
	payload, requirements := upfrontRequest(fx.payload(t, "110"), "10")

	verify, err := server.VerifyPayment(ctx, payload, requirements)
	if err != nil || verify == nil || !verify.IsValid {
		t.Fatalf("verify: %+v err=%v", verify, err)
	}
	settle, err := server.SettlePaymentWithExtensions(ctx, payload, requirements, nil, nil, x402.SettlePhaseBeforeHandler)
	if err != nil || settle == nil || !settle.Success {
		t.Fatalf("settle: %+v err=%v", settle, err)
	}
	return s, server, fac, fx, payload, requirements
}

func TestResourceServer_UpfrontVoucherSettlesBeforeHandlerAndCancelRollsBack(t *testing.T) {
	s, server, fac, fx, payload, requirements := settledUpfrontVoucher(t)
	if fac.verifies != 0 || fac.settles != 0 {
		t.Fatalf("verifies=%d settles=%d, want a fresh voucher verified and settled locally", fac.verifies, fac.settles)
	}
	if got, _ := s.GetSession(fx.channelId); got.ChargedCumulativeAmount != "110" {
		t.Fatalf("charged = %s, want 110 before the handler", got.ChargedCumulativeAmount)
	}
	canceled := cancelAfterBeforeHandlerSettle(server, payload, requirements, x402.CancellationReasonHandlerFailed)
	if canceled == nil || !canceled.Success {
		t.Fatalf("cancel: %+v", canceled)
	}
	if canceled.Extra["chargedAmount"] != "0" || channelStateField(canceled, "chargedCumulativeAmount") != "100" {
		t.Fatalf("cancel extra = %+v", canceled.Extra)
	}
	if canceled.Transaction != "" || canceled.Amount != "" {
		t.Fatalf("voucher cancel must not echo funds: %+v", canceled)
	}
	if got, _ := s.GetSession(fx.channelId); got.ChargedCumulativeAmount != "100" {
		t.Fatalf("charged = %s, want rolled back to 100", got.ChargedCumulativeAmount)
	}
	if fac.settles != 0 || s.requestContextCount() != 0 {
		t.Fatalf("settles=%d contexts=%d, want a local rollback that drops the request context", fac.settles, s.requestContextCount())
	}
}

func TestBeforeVerifyHook_UpfrontVoucherWithoutLocalVerifyRequiresVerify(t *testing.T) {
	erc1271Cfg := testConfig()
	erc1271Cfg.PayerAuthorizer = zeroAddress
	erc1271Id, err := batchsettlement.ComputeChannelId(erc1271Cfg, "eip155:8453")
	if err != nil {
		t.Fatal(err)
	}
	erc1271Payload := voucherPayload(erc1271Id, "110", "0xsig")
	erc1271Payload["channelConfig"] = batchsettlement.ChannelConfigToMap(erc1271Cfg)

	cases := []struct {
		name string
		seed func(t *testing.T, s *BatchSettlementEvmScheme, fx *signedVoucherFixture)
		raw  func(t *testing.T, fx *signedVoucherFixture) map[string]interface{}
	}{
		{
			name: "cold",
			seed: func(*testing.T, *BatchSettlementEvmScheme, *signedVoucherFixture) {},
			raw:  func(t *testing.T, fx *signedVoucherFixture) map[string]interface{} { return fx.payload(t, "10") },
		},
		{
			name: "stale",
			seed: func(t *testing.T, s *BatchSettlementEvmScheme, fx *signedVoucherFixture) {
				sess := sampleSession(fx.channelId, "100")
				sess.ChannelConfig = fx.cfg
				sess.OnchainSyncedAt = 1
				seedSession(t, s, fx.channelId, sess)
			},
			raw: func(t *testing.T, fx *signedVoucherFixture) map[string]interface{} { return fx.payload(t, "110") },
		},
		{
			name: "erc1271",
			seed: func(t *testing.T, s *BatchSettlementEvmScheme, _ *signedVoucherFixture) {
				sess := sampleSession(erc1271Id, "100")
				sess.ChannelConfig = erc1271Cfg
				sess.Balance = "1000"
				sess.TotalClaimed = "0"
				sess.OnchainSyncedAt = time.Now().UnixMilli()
				seedSession(t, s, erc1271Id, sess)
			},
			raw: func(*testing.T, *signedVoucherFixture) map[string]interface{} { return erc1271Payload },
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := NewBatchSettlementEvmScheme("0xreceiver", nil)
			fx := newSignedVoucherFixture(t)
			tc.seed(t, s, fx)
			reqs := batchedReqs()
			reqs.extra["paymentFlow"] = string(x402.PaymentFlowUpfront)
			res, err := s.BeforeVerifyHook()(x402.VerifyContext{Payload: &stubPayload{data: tc.raw(t, fx)}, Requirements: reqs})
			if err != nil || res == nil || !res.RequireVerify || res.Abort || res.Skip {
				t.Fatalf("got %+v err=%v, want RequireVerify", res, err)
			}
		})
	}
}

func TestResourceServer_UpfrontDepositSettlesBeforeHandlerAndCancelEchoesDeposit(t *testing.T) {
	ctx := context.Background()
	id := testChannelId(t)
	s := NewBatchSettlementEvmScheme(testConfig().Receiver, nil)
	fac := &upfrontFacilitator{depositSettleFacilitator: depositSettleFacilitator{channelId: id, amount: "1000"}}
	server := newUpfrontServer(t, s, fac)
	payload, requirements := upfrontRequest(depositPayloadFor(id, "1000", "0xsig"), "1000")

	verify, err := server.VerifyPayment(ctx, payload, requirements)
	if err != nil || verify == nil || !verify.IsValid || fac.verifies != 0 {
		t.Fatalf("verify: %+v err=%v verifies=%d, want no facilitator verify", verify, err, fac.verifies)
	}
	settle, err := server.SettlePaymentWithExtensions(ctx, payload, requirements, nil, nil, x402.SettlePhaseBeforeHandler)
	if err != nil || settle == nil || !settle.Success || settle.Transaction != "0xdeposittx" {
		t.Fatalf("settle: %+v err=%v", settle, err)
	}
	if channelStateField(settle, "chargedCumulativeAmount") != "1000" {
		t.Fatalf("settle extra = %+v", settle.Extra)
	}
	got, _ := s.GetSession(id)
	if got == nil || got.ChargedCumulativeAmount != "1000" || got.Balance != "10000" || got.Signature != "0xsig" {
		t.Fatalf("stored %+v, want the first deposit to bootstrap the channel row", got)
	}
	if lockHeld(t, s, id, "") {
		t.Fatal("before-handler deposit must release the admission lock")
	}

	canceled := cancelAfterBeforeHandlerSettle(server, payload, requirements, x402.CancellationReasonHandlerThrew)
	if canceled == nil || !canceled.Success {
		t.Fatalf("cancel: %+v", canceled)
	}
	if canceled.Transaction != "" || canceled.Amount != "" {
		t.Fatalf("scheme cancel receipt tx=%q amount=%q, want funds left to the core merge", canceled.Transaction, canceled.Amount)
	}
	receipt := x402.BuildFailurePathSettlementResponse(canceled, &x402.CompletedSettlement{Result: settle}, nil)
	if receipt.Transaction != "0xdeposittx" || receipt.Amount != "1000" {
		t.Fatalf("failure-path receipt tx=%q amount=%q, want the deposit echoed", receipt.Transaction, receipt.Amount)
	}
	if canceled.Extra["chargedAmount"] != "0" || channelStateField(canceled, "chargedCumulativeAmount") != "0" {
		t.Fatalf("cancel extra = %+v", canceled.Extra)
	}
	got, _ = s.GetSession(id)
	if got.ChargedCumulativeAmount != "0" || got.Balance != "10000" {
		t.Fatalf("stored %+v, want the charge rolled back and escrow kept", got)
	}
	if fac.settles != 1 || s.requestContextCount() != 0 {
		t.Fatalf("settles=%d contexts=%d, want only the deposit settled onchain", fac.settles, s.requestContextCount())
	}
}

func TestResourceServer_UpfrontRefundRequiresVerifyAndSkipsHandler(t *testing.T) {
	id := testChannelId(t)
	s := NewBatchSettlementEvmScheme(testConfig().Receiver, nil)
	fac := &upfrontFacilitator{depositSettleFacilitator: depositSettleFacilitator{channelId: id}, verifyResult: validVerifyResult()}
	server := newUpfrontServer(t, s, fac)
	payload, requirements := upfrontRequest(refundPayload(id, "0", "0xsig"), "10")

	verify, err := server.VerifyPayment(context.Background(), payload, requirements)
	if err != nil || verify == nil || !verify.IsValid || verify.SkipHandler == nil {
		t.Fatalf("verify: %+v err=%v, want a valid verify that skips the handler", verify, err)
	}
	if fac.verifies != 1 {
		t.Fatalf("verifies = %d, want the refund verified by the facilitator", fac.verifies)
	}
}

func TestResourceServer_UpfrontCancelRejectsWhenChargeNotRevertible(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(t *testing.T, s *BatchSettlementEvmScheme, server *x402.X402ResourceServer, fx *signedVoucherFixture, payload types.PaymentPayload, requirements types.PaymentRequirements)
	}{
		{
			name: "concurrent advance",
			mutate: func(t *testing.T, s *BatchSettlementEvmScheme, _ *x402.X402ResourceServer, fx *signedVoucherFixture, _ types.PaymentPayload, _ types.PaymentRequirements) {
				sess, _ := s.GetSession(fx.channelId)
				sess.ChargedCumulativeAmount, sess.SignedMaxClaimable, sess.Signature = "120", "120", "0xnext"
				seedSession(t, s, fx.channelId, sess)
			},
		},
		{
			name: "already claimed",
			mutate: func(t *testing.T, s *BatchSettlementEvmScheme, _ *x402.X402ResourceServer, fx *signedVoucherFixture, _ types.PaymentPayload, _ types.PaymentRequirements) {
				sess, _ := s.GetSession(fx.channelId)
				sess.TotalClaimed = "105"
				seedSession(t, s, fx.channelId, sess)
			},
		},
		{
			name: "replayed cancel",
			mutate: func(t *testing.T, _ *BatchSettlementEvmScheme, server *x402.X402ResourceServer, _ *signedVoucherFixture, payload types.PaymentPayload, requirements types.PaymentRequirements) {
				if first := cancelAfterBeforeHandlerSettle(server, payload, requirements, x402.CancellationReasonHandlerFailed); first == nil || !first.Success {
					t.Fatalf("first cancel: %+v", first)
				}
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, server, _, fx, payload, requirements := settledUpfrontVoucher(t)
			tc.mutate(t, s, server, fx, payload, requirements)
			before, _ := s.GetSession(fx.channelId)

			canceled := cancelAfterBeforeHandlerSettle(server, payload, requirements, x402.CancellationReasonHandlerFailed)
			if canceled == nil || canceled.Success || canceled.ErrorReason != batchsettlement.ErrChargeNotRevertible {
				t.Fatalf("cancel: %+v, want %s", canceled, batchsettlement.ErrChargeNotRevertible)
			}
			cs, _ := canceled.Extra["channelState"].(map[string]interface{})
			vs, _ := canceled.Extra["voucherState"].(map[string]interface{})
			if cs["chargedCumulativeAmount"] != before.ChargedCumulativeAmount ||
				vs["signedMaxClaimable"] != before.SignedMaxClaimable ||
				vs["signature"] != before.Signature {
				t.Fatalf("cancel extra = %+v, want channelState/voucherState matching %+v", canceled.Extra, before)
			}
			after, _ := s.GetSession(fx.channelId)
			if after.ChargedCumulativeAmount != before.ChargedCumulativeAmount || after.TotalClaimed != before.TotalClaimed || after.Signature != before.Signature {
				t.Fatalf("stored %+v, want unchanged from %+v", after, before)
			}
		})
	}
}

func TestAfterSettle_UpfrontDepositEvictedRowWithExpiredLockFailsClosed(t *testing.T) {
	id := testChannelId(t)
	s := NewBatchSettlementEvmScheme(testConfig().Receiver, nil)
	payload, requirements := upfrontRequest(depositPayloadFor(id, "110", "0xdep"), "10")
	// Simulate a channel row that existed at BeforeVerify, then was evicted while
	// the admission lock expired before AfterSettle ran.
	s.MergeRequestContext(payload, BatchSettlementRequestContext{
		ChannelId: id,
		PendingId: "0xexpired",
		ChannelSnapshot: &ChannelSession{
			ChannelId:               id,
			Balance:                 "500",
			TotalClaimed:            "0",
			ChargedCumulativeAmount: "100",
		},
	}, time.Minute)

	afterHook := s.AfterSettleHook()
	err := afterHook(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Ctx:          context.Background(),
			Payload:      payload,
			Requirements: requirements,
			Phase:        x402.SettlePhaseBeforeHandler,
		},
		Result: &x402.SettleResponse{
			Success:     true,
			Transaction: "0xtxdep",
			Network:     x402.Network(requirements.Network),
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"balance":             "1000",
					"totalClaimed":        "0",
					"withdrawRequestedAt": 0,
					"refundNonce":         0,
				},
			},
		},
	})
	var abort *x402.AfterSettleAbortError
	if !errors.As(err, &abort) || abort.Reason != batchsettlement.ErrMissingChannel {
		t.Fatalf("err = %v, want AfterSettleAbortError(%s)", err, batchsettlement.ErrMissingChannel)
	}
	if sess, _ := s.GetSession(id); sess != nil {
		t.Fatalf("evicted row should not be recreated from totalClaimed: %+v", sess)
	}
}

func TestAfterSettle_UpfrontColdDepositWatermarkMismatchAborts(t *testing.T) {
	id := testChannelId(t)
	s := NewBatchSettlementEvmScheme(testConfig().Receiver, nil)
	// totalClaimed is 0 and req amount is 1000, but voucher maxClaimableAmount is 5000.
	payload, requirements := upfrontRequest(depositPayloadFor(id, "5000", "0xdep"), "1000")

	afterHook := s.AfterSettleHook()
	err := afterHook(x402.SettleResultContext{
		SettleContext: x402.SettleContext{
			Ctx:          context.Background(),
			Payload:      payload,
			Requirements: requirements,
			Phase:        x402.SettlePhaseBeforeHandler,
		},
		Result: &x402.SettleResponse{
			Success:     true,
			Transaction: "0xtxdep",
			Network:     x402.Network(requirements.Network),
			Extra: map[string]interface{}{
				"channelState": map[string]interface{}{
					"balance":             "10000",
					"totalClaimed":        "0",
					"withdrawRequestedAt": 0,
					"refundNonce":         0,
				},
			},
		},
	})
	var abort *x402.AfterSettleAbortError
	if !errors.As(err, &abort) || abort.Reason != batchsettlement.ErrCumulativeAmountMismatch {
		t.Fatalf("err = %v, want AfterSettleAbortError(%s)", err, batchsettlement.ErrCumulativeAmountMismatch)
	}
	if sess, _ := s.GetSession(id); sess != nil {
		t.Fatalf("mismatched cold deposit should not persist a row: %+v", sess)
	}
}
