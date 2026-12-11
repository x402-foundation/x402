package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	x402http "github.com/x402-foundation/x402/go/v2/http"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/facilitator"
	"github.com/x402-foundation/x402/go/v2/types"
)

// fakeFacilitator records Settle/Verify calls and returns canned responses.
type fakeFacilitator struct {
	mu                 sync.Mutex
	settleCalls        int
	settlePayloads     []map[string]interface{}
	settleRequirements []map[string]interface{}
	settleAccepted     []map[string]interface{}
	settleResp         *x402.SettleResponse
	settleErr          error
	settleErrAt        map[int]error // fails the Nth (1-indexed) Settle call
	settleFn           func(payload map[string]interface{}) *x402.SettleResponse
	verifyCalls        int
	verifyResp         *x402.VerifyResponse
	verifyErr          error
}

func (f *fakeFacilitator) Verify(_ context.Context, _ []byte, _ []byte) (*x402.VerifyResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.verifyCalls++
	if f.verifyResp != nil {
		return f.verifyResp, f.verifyErr
	}
	return &x402.VerifyResponse{IsValid: true}, f.verifyErr
}

func (f *fakeFacilitator) Settle(_ context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.settleCalls++
	var env map[string]interface{}
	var payload map[string]interface{}
	if json.Unmarshal(payloadBytes, &env) == nil {
		if p, ok := env["payload"].(map[string]interface{}); ok {
			f.settlePayloads = append(f.settlePayloads, p)
			payload = p
		}
		if accepted, ok := env["accepted"].(map[string]interface{}); ok {
			f.settleAccepted = append(f.settleAccepted, accepted)
		}
	}
	var requirements map[string]interface{}
	if json.Unmarshal(requirementsBytes, &requirements) == nil {
		f.settleRequirements = append(f.settleRequirements, requirements)
	}
	if f.settleFn != nil {
		return f.settleFn(payload), nil
	}
	if err, ok := f.settleErrAt[f.settleCalls]; ok {
		return nil, err
	}
	if f.settleErr != nil {
		return nil, f.settleErr
	}
	if f.settleResp != nil {
		return f.settleResp, nil
	}
	return &x402.SettleResponse{Success: true, Transaction: "0xtx"}, nil
}

func (f *fakeFacilitator) GetSupported(_ context.Context) (x402.SupportedResponse, error) {
	return x402.SupportedResponse{}, nil
}

func newManager(s *BatchSettlementEvmScheme, f *fakeFacilitator) *BatchSettlementChannelManager {
	return newManagerOn(s, f, "eip155:8453")
}

func newManagerOn(s *BatchSettlementEvmScheme, f x402.FacilitatorClient, network x402.Network) *BatchSettlementChannelManager {
	return NewBatchSettlementChannelManager(ChannelManagerConfig{
		Scheme:      s,
		Facilitator: f,
		Receiver:    "0xreceiver",
		Token:       "0xtoken",
		Network:     network,
	})
}

func TestNewBatchSettlementChannelManager(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{}
	m := newManager(s, f)
	if m == nil {
		t.Fatal("expected non-nil manager")
	}
}

func TestClaim_NoClaimableVouchers(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{}
	m := newManager(s, f)
	results, err := m.Claim(context.Background(), nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(results) != 0 || f.settleCalls != 0 {
		t.Fatalf("expected no settle calls, got %d", f.settleCalls)
	}
}

func TestClaim_SingleBatch(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.ChargedCumulativeAmount = "1000"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	results, err := m.Claim(context.Background(), nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(results) != 1 || results[0].Vouchers != 1 || results[0].Transaction != "0xtx" {
		t.Fatalf("got %+v", results)
	}
	if f.settleCalls != 1 {
		t.Fatalf("settleCalls = %d", f.settleCalls)
	}
	if f.settlePayloads[0]["type"] != "claim" {
		t.Fatalf("payload = %+v", f.settlePayloads[0])
	}
}

// Regression: a successful claim must advance session.TotalClaimed in storage so
// that GetClaimableVouchers no longer returns the same channel until a fresh
// voucher pushes ChargedCumulativeAmount higher. Without this fix, every tick
// re-submits the same claim transaction.
func TestClaim_AdvancesTotalClaimedInStorageAfterSuccess(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	// Use a real ChannelConfig so the manager's post-claim storage lookup
	// (keyed by ComputeChannelId(claim.Voucher.Channel, network)) hits the
	// session we just stored.
	cfg := batchsettlement.ChannelConfig{
		Payer:              "0xabc1000000000000000000000000000000000001",
		PayerAuthorizer:    "0xabc1000000000000000000000000000000000001",
		Receiver:           "0xabc2000000000000000000000000000000000002",
		ReceiverAuthorizer: "0xabc3000000000000000000000000000000000003",
		Token:              "0xabc4000000000000000000000000000000000004",
		WithdrawDelay:      900,
		Salt:               "0x0000000000000000000000000000000000000000000000000000000000000000",
	}
	channelId, err := batchsettlement.ComputeChannelId(cfg, "eip155:8453")
	if err != nil {
		t.Fatalf("ComputeChannelId: %v", err)
	}
	channelId, err = batchsettlement.NormalizeChannelId(channelId)
	if err != nil {
		t.Fatal(err)
	}

	sess := sampleSession(channelId, "1000")
	sess.ChannelConfig = cfg
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.Balance = "1000"
	seedSession(t, s, channelId, sess)

	f := &fakeFacilitator{}
	m := &BatchSettlementChannelManager{scheme: s, facilitator: f, network: "eip155:8453"}

	// First claim: storage advances from 100 -> 1000.
	if _, err := m.Claim(context.Background(), nil); err != nil {
		t.Fatalf("first claim: %v", err)
	}
	got, _ := s.GetSession(channelId)
	if got == nil || got.TotalClaimed != "1000" {
		t.Fatalf("expected TotalClaimed=1000 after claim, got %+v", got)
	}

	// Second tick should be a no-op — channel no longer claimable.
	if _, err := m.Claim(context.Background(), nil); err != nil {
		t.Fatalf("second claim: %v", err)
	}
	if f.settleCalls != 1 {
		t.Fatalf("expected 1 facilitator settle call total, got %d (channel was re-claimed)", f.settleCalls)
	}
}

func TestClaim_SplitsSimulationFailureAndResyncsUnclaimableChannel(t *testing.T) {
	const network = "eip155:8453"
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	seed := func(salt, charged, balance, claimed string) string {
		cfg := batchsettlement.ChannelConfig{
			Payer:              "0xabc1000000000000000000000000000000000001",
			PayerAuthorizer:    "0xabc1000000000000000000000000000000000001",
			Receiver:           "0xabc2000000000000000000000000000000000002",
			ReceiverAuthorizer: "0xabc3000000000000000000000000000000000003",
			Token:              "0xabc4000000000000000000000000000000000004",
			WithdrawDelay:      900,
			Salt:               "0x00000000000000000000000000000000000000000000000000000000000000" + salt,
		}
		channelId, err := batchsettlement.ComputeChannelId(cfg, network)
		if err != nil {
			t.Fatal(err)
		}
		sess := sampleSession(channelId, charged)
		sess.ChannelConfig = cfg
		sess.SignedMaxClaimable = charged
		sess.Balance = balance
		sess.TotalClaimed = claimed
		seedSession(t, s, channelId, sess)
		return channelId
	}
	honest := []string{seed("01", "1000", "1000", "0"), seed("02", "1000", "1000", "0"), seed("03", "1000", "1000", "0")}
	poisoned := seed("04", "160000", "1000000", "110000")
	poisonedSalt := "0x0000000000000000000000000000000000000000000000000000000000000004"

	f := &fakeFacilitator{settleFn: func(payload map[string]interface{}) *x402.SettleResponse {
		claims, _ := payload["claims"].([]interface{})
		for _, raw := range claims {
			claim, _ := raw.(map[string]interface{})
			voucher, _ := claim["voucher"].(map[string]interface{})
			channel, _ := voucher["channel"].(map[string]interface{})
			if channel["salt"] != poisonedSalt {
				continue
			}
			resp := &x402.SettleResponse{Success: false, ErrorReason: facilitator.ErrClaimSimulationFailed}
			if len(claims) == 1 {
				resp.Extra = map[string]interface{}{"channelState": map[string]interface{}{
					"channelId":           poisoned,
					"balance":             "110000",
					"totalClaimed":        "110000",
					"withdrawRequestedAt": 0,
					"refundNonce":         "0",
				}}
			}
			return resp
		}
		return &x402.SettleResponse{Success: true, Transaction: "0xtx"}
	}}
	m := newManagerOn(s, f, network)

	results, err := m.Claim(context.Background(), nil)
	if err == nil || !strings.Contains(err.Error(), facilitator.ErrClaimSimulationFailed) {
		t.Fatalf("err = %v", err)
	}
	claimed := 0
	for _, r := range results {
		claimed += r.Vouchers
	}
	if claimed != len(honest) {
		t.Fatalf("claimed %d vouchers, want %d (results %+v)", claimed, len(honest), results)
	}
	for _, id := range honest {
		if got, _ := s.GetSession(id); got == nil || got.TotalClaimed != "1000" {
			t.Fatalf("honest channel %s not claimed: %+v", id, got)
		}
	}
	got, _ := s.GetSession(poisoned)
	if got == nil || got.Balance != "110000" || got.TotalClaimed != "110000" || got.ChargedCumulativeAmount != "160000" || got.OnchainSyncedAt == 0 {
		t.Fatalf("poisoned row not resynced: %+v", got)
	}

	calls := f.settleCalls
	if _, err := m.Claim(context.Background(), nil); err != nil {
		t.Fatalf("second claim: %v", err)
	}
	if f.settleCalls != calls {
		t.Fatalf("second claim submitted %d batches, want 0", f.settleCalls-calls)
	}
}

func TestClaim_BisectsAndResyncsOnHTTP400SettleError(t *testing.T) {
	const network = "eip155:8453"
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	seed := func(salt, charged, balance, claimed string) string {
		cfg := batchsettlement.ChannelConfig{
			Payer:              "0xabc1000000000000000000000000000000000001",
			PayerAuthorizer:    "0xabc1000000000000000000000000000000000001",
			Receiver:           "0xabc2000000000000000000000000000000000002",
			ReceiverAuthorizer: "0xabc3000000000000000000000000000000000003",
			Token:              "0xabc4000000000000000000000000000000000004",
			WithdrawDelay:      900,
			Salt:               "0x00000000000000000000000000000000000000000000000000000000000000" + salt,
		}
		channelId, err := batchsettlement.ComputeChannelId(cfg, network)
		if err != nil {
			t.Fatal(err)
		}
		sess := sampleSession(channelId, charged)
		sess.ChannelConfig = cfg
		sess.SignedMaxClaimable = charged
		sess.Balance = balance
		sess.TotalClaimed = claimed
		seedSession(t, s, channelId, sess)
		return channelId
	}
	honest := seed("11", "1000", "1000", "0")
	poisoned := seed("12", "160000", "1000000", "110000")
	poisonedSalt := "0x0000000000000000000000000000000000000000000000000000000000000012"

	var settleCalls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		settleCalls++
		var body struct {
			PaymentPayload struct {
				Payload map[string]interface{} `json:"payload"`
			} `json:"paymentPayload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode request: %v", err)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		claims, _ := body.PaymentPayload.Payload["claims"].([]interface{})
		hasPoisoned := false
		for _, raw := range claims {
			claim, _ := raw.(map[string]interface{})
			voucher, _ := claim["voucher"].(map[string]interface{})
			channel, _ := voucher["channel"].(map[string]interface{})
			if channel["salt"] == poisonedSalt {
				hasPoisoned = true
				break
			}
		}
		w.Header().Set("Content-Type", "application/json")
		if hasPoisoned {
			resp := x402.SettleResponse{
				Success:     false,
				ErrorReason: facilitator.ErrClaimSimulationFailed,
				Network:     x402.Network(network),
				Transaction: "",
			}
			if len(claims) == 1 {
				resp.Extra = map[string]interface{}{"channelState": map[string]interface{}{
					"channelId":           poisoned,
					"balance":             "110000",
					"totalClaimed":        "110000",
					"withdrawRequestedAt": 0,
					"refundNonce":         "0",
				}}
			}
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(resp)
			return
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(x402.SettleResponse{
			Success:     true,
			Transaction: "0xtx-honest",
			Network:     x402.Network(network),
		})
	}))
	defer srv.Close()

	client := x402http.NewHTTPFacilitatorClient(&x402http.FacilitatorConfig{URL: srv.URL})
	m := newManagerOn(s, client, network)

	results, err := m.Claim(context.Background(), nil)
	if err == nil || !strings.Contains(err.Error(), facilitator.ErrClaimSimulationFailed) {
		t.Fatalf("err = %v", err)
	}
	if len(results) != 1 || results[0].Vouchers != 1 || results[0].Transaction != "0xtx-honest" {
		t.Fatalf("results = %+v", results)
	}
	if settleCalls != 3 {
		t.Fatalf("settleCalls = %d, want 3 (batch + 2 bisected singles)", settleCalls)
	}
	if got, _ := s.GetSession(honest); got == nil || got.TotalClaimed != "1000" {
		t.Fatalf("honest channel not claimed: %+v", got)
	}
	if got, _ := s.GetSession(poisoned); got == nil || got.Balance != "110000" || got.TotalClaimed != "110000" || got.OnchainSyncedAt == 0 {
		t.Fatalf("poisoned row not resynced: %+v", got)
	}
}

func TestClaim_SyncUnclaimableChannelIgnoresStaleRefundNonce(t *testing.T) {
	const network = "eip155:8453"
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	cfg := batchsettlement.ChannelConfig{
		Payer:              "0xabc1000000000000000000000000000000000001",
		PayerAuthorizer:    "0xabc1000000000000000000000000000000000001",
		Receiver:           "0xabc2000000000000000000000000000000000002",
		ReceiverAuthorizer: "0xabc3000000000000000000000000000000000003",
		Token:              "0xabc4000000000000000000000000000000000004",
		WithdrawDelay:      900,
		Salt:               "0x0000000000000000000000000000000000000000000000000000000000000005",
	}
	channelId, err := batchsettlement.ComputeChannelId(cfg, network)
	if err != nil {
		t.Fatal(err)
	}
	sess := sampleSession(channelId, "200")
	sess.ChannelConfig = cfg
	sess.SignedMaxClaimable = "200"
	sess.Balance = "200"
	sess.TotalClaimed = "100"
	sess.RefundNonce = 2
	seedSession(t, s, channelId, sess)

	f := &fakeFacilitator{settleFn: func(_ map[string]interface{}) *x402.SettleResponse {
		return &x402.SettleResponse{
			Success:     false,
			ErrorReason: facilitator.ErrClaimSimulationFailed,
			Extra: map[string]interface{}{"channelState": map[string]interface{}{
				"channelId":           channelId,
				"balance":             "500",
				"totalClaimed":        "100",
				"withdrawRequestedAt": 999,
				"refundNonce":         "1",
			}},
		}
	}}
	m := newManagerOn(s, f, network)
	if _, err := m.Claim(context.Background(), nil); err == nil {
		t.Fatal("expected claim error")
	}
	got, _ := s.GetSession(channelId)
	if got == nil || got.Balance != "200" || got.RefundNonce != 2 || got.WithdrawRequestedAt != 0 {
		t.Fatalf("stale failed-claim snapshot overwrote newer refund state: %+v", got)
	}
}

func TestClaim_SyncUnclaimableChannelIgnoresStaleOnchainSyncedAt(t *testing.T) {
	const network = "eip155:8453"
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	cfg := batchsettlement.ChannelConfig{
		Payer:              "0xabc1000000000000000000000000000000000001",
		PayerAuthorizer:    "0xabc1000000000000000000000000000000000001",
		Receiver:           "0xabc2000000000000000000000000000000000002",
		ReceiverAuthorizer: "0xabc3000000000000000000000000000000000003",
		Token:              "0xabc4000000000000000000000000000000000004",
		WithdrawDelay:      900,
		Salt:               "0x0000000000000000000000000000000000000000000000000000000000000006",
	}
	channelId, err := batchsettlement.ComputeChannelId(cfg, network)
	if err != nil {
		t.Fatal(err)
	}
	sess := sampleSession(channelId, "200")
	sess.ChannelConfig = cfg
	sess.SignedMaxClaimable = "200"
	sess.Balance = "200"
	sess.TotalClaimed = "0"
	sess.RefundNonce = 0
	seedSession(t, s, channelId, sess)

	var concurrentSyncAt int64
	f := &fakeFacilitator{settleFn: func(_ map[string]interface{}) *x402.SettleResponse {
		// Simulate a concurrent deposit completing while the claim RPC is in flight.
		concurrentSyncAt = time.Now().UnixMilli() + 10_000
		_, _ = s.GetStorage().UpdateChannel(context.Background(), channelId, func(cur *ChannelSession) *ChannelSession {
			next := cur.Clone()
			next.Balance = "500"
			next.OnchainSyncedAt = concurrentSyncAt
			return next
		})
		return &x402.SettleResponse{
			Success:     false,
			ErrorReason: facilitator.ErrClaimSimulationFailed,
			Extra: map[string]interface{}{"channelState": map[string]interface{}{
				"channelId":           channelId,
				"balance":             "50",
				"totalClaimed":        "0",
				"withdrawRequestedAt": 0,
				"refundNonce":         "0",
			}},
		}
	}}
	m := newManagerOn(s, f, network)
	if _, err := m.Claim(context.Background(), nil); err == nil {
		t.Fatal("expected claim error")
	}
	got, _ := s.GetSession(channelId)
	if got == nil || got.Balance != "500" || got.OnchainSyncedAt != concurrentSyncAt {
		t.Fatalf("stale failed-claim snapshot overwrote concurrent deposit: %+v", got)
	}
}

func TestClaim_BatchesAcrossMaxClaimsPerBatch(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	for _, id := range []string{testChA, testChB, testChC} {
		sess := sampleSession(id, "100")
		sess.SignedMaxClaimable = "1000"
		sess.TotalClaimed = "100"
		sess.ChargedCumulativeAmount = "1000"
		seedSession(t, s, id, sess)
	}

	f := &fakeFacilitator{}
	m := newManager(s, f)
	results, err := m.Claim(context.Background(), &ClaimOptions{MaxClaimsPerBatch: 2})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if f.settleCalls != 2 {
		t.Fatalf("expected 2 batches, got %d", f.settleCalls)
	}
	total := 0
	for _, r := range results {
		total += r.Vouchers
	}
	if total != 3 {
		t.Fatalf("expected 3 vouchers across batches, got %d", total)
	}
}

func TestClaim_FacilitatorError(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.ChargedCumulativeAmount = "1000"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{settleErr: errors.New("boom")}
	m := newManager(s, f)
	_, err := m.Claim(context.Background(), nil)
	if err == nil {
		t.Fatal("expected error")
	}
}

func TestSettle_Success(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.ChannelConfig.Token = "0xtoken"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	res, err := m.Settle(context.Background())
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if res == nil || res.Transaction != "0xtx" {
		t.Fatalf("got %+v", res)
	}
	if f.settlePayloads[0]["type"] != "settle" {
		t.Fatalf("payload = %+v", f.settlePayloads[0])
	}
	if f.settlePayloads[0]["token"] != "0xtoken" {
		t.Fatalf("token = %v", f.settlePayloads[0]["token"])
	}
}

func TestSettle_FacilitatorError(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{settleErr: errors.New("boom")}
	m := newManager(s, f)
	if _, err := m.Settle(context.Background()); err == nil {
		t.Fatal("expected error")
	}
}

func TestRefund_EmptyChannelIdsRefundsAll(t *testing.T) {
	// Passing nil/empty refunds every stored channel.
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{}
	m := newManager(s, f)
	res, err := m.Refund(context.Background(), nil)
	if err != nil || res != nil {
		t.Fatalf("got res=%+v err=%v", res, err)
	}
	if f.settleCalls != 0 {
		t.Fatalf("settleCalls = %d", f.settleCalls)
	}
}

func TestRefund_SkipsMissingSession(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{}
	m := newManager(s, f)
	res, _ := m.Refund(context.Background(), []string{"0xnope"})
	if len(res) != 0 {
		t.Fatalf("expected empty, got %+v", res)
	}
	if f.settleCalls != 0 {
		t.Fatalf("settleCalls = %d", f.settleCalls)
	}
}

func TestRefund_SkipsZeroRefundAmount(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "500")
	sess.Balance = "500" // balance == charged → refund = 0
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	res, _ := m.Refund(context.Background(), []string{testChA})
	if len(res) != 0 {
		t.Fatalf("expected empty, got %+v", res)
	}
	if f.settleCalls != 0 {
		t.Fatalf("settleCalls = %d", f.settleCalls)
	}
}

func TestRefund_SkipsMalformedNumbers(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "not-a-number")
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	res, _ := m.Refund(context.Background(), []string{testChA})
	if len(res) != 0 {
		t.Fatalf("expected empty, got %+v", res)
	}
}

func TestRefund_SuccessDeletesSession(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.Balance = "1000"
	sess.ChargedCumulativeAmount = "100"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	res, err := m.Refund(context.Background(), []string{testChA})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(res) != 1 || res[0].Channel != testChA {
		t.Fatalf("got %+v", res)
	}
	if res[0].Transaction != "0xtx" {
		t.Fatalf("tx = %s", res[0].Transaction)
	}
	if f.settlePayloads[0]["type"] != "refund" {
		t.Fatalf("payload = %+v", f.settlePayloads[0])
	}
	// Session should be deleted.
	if got, _ := s.GetSession(testChA); got != nil {
		t.Fatalf("expected session deleted, got %+v", got)
	}
}

func TestRefund_RequirementsIncludeReceiverAuthorizerForDelegatedSigning(t *testing.T) {
	cfg := testConfig()
	cfg.ReceiverAuthorizer = "0x4444444444444444444444444444444444444444"
	id, err := batchsettlement.ComputeChannelId(cfg, "eip155:8453")
	if err != nil {
		t.Fatalf("ComputeChannelId: %v", err)
	}
	s := NewBatchSettlementEvmScheme(cfg.Receiver, nil)
	sess := sampleSession(id, "100")
	sess.ChannelConfig = cfg
	sess.Balance = "500"
	sess.ChargedCumulativeAmount = "100"
	seedSession(t, s, id, sess)

	f := &fakeFacilitator{}
	m := NewBatchSettlementChannelManager(ChannelManagerConfig{
		Scheme:      s,
		Facilitator: f,
		Receiver:    cfg.Receiver,
		Token:       cfg.Token,
		Network:     "eip155:8453",
	})
	results, err := m.Refund(context.Background(), []string{id})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(results) != 1 || len(f.settleRequirements) != 1 || len(f.settleAccepted) != 1 {
		t.Fatalf("results=%+v requirements=%d accepted=%d", results, len(f.settleRequirements), len(f.settleAccepted))
	}
	if _, signed := f.settlePayloads[0]["refundAuthorizerSignature"]; signed {
		t.Fatal("delegated refund must not carry a local authorizer signature")
	}
	reqExtra, _ := f.settleRequirements[0]["extra"].(map[string]interface{})
	acceptedExtra, _ := f.settleAccepted[0]["extra"].(map[string]interface{})
	if reqExtra["receiverAuthorizer"] != cfg.ReceiverAuthorizer || acceptedExtra["receiverAuthorizer"] != cfg.ReceiverAuthorizer {
		t.Fatalf("requirements extra=%v accepted extra=%v", reqExtra, acceptedExtra)
	}
	recorded := types.PaymentRequirements{
		Scheme:  batchsettlement.SchemeBatched,
		Network: "eip155:8453",
		Asset:   cfg.Token,
		Amount:  "0",
		PayTo:   cfg.Receiver,
		Extra:   reqExtra,
	}
	if got := batchsettlement.ValidateChannelConfig(cfg, id, recorded); got != "" {
		t.Fatalf("ValidateChannelConfig: %s", got)
	}
}

func TestRefund_FacilitatorErrorIsReturned(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.Balance = "1000"
	sess.ChargedCumulativeAmount = "100"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{settleErr: errors.New("boom")}
	m := newManager(s, f)
	res, err := m.Refund(context.Background(), []string{testChA})
	if err == nil {
		t.Fatal("expected error from facilitator failure")
	}
	if len(res) != 0 {
		t.Fatalf("expected empty results on facilitator error, got %+v", res)
	}
	// Session must NOT be deleted on failure.
	if got, _ := s.GetSession(testChA); got == nil {
		t.Fatal("session unexpectedly deleted after refund error")
	}
}

func TestRefund_WithAuthorizerSignerAttachesSignatures(t *testing.T) {
	auth := &mockAuthorizerSigner{address: "0xauth", sig: []byte{0xde, 0xad}}
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		ReceiverAuthorizerSigner: auth,
	})
	sess := sampleSession(testChA, "500")
	sess.Balance = "1000"
	sess.ChargedCumulativeAmount = "500" // > TotalClaimed (100) → claim batch is non-empty
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	if _, err := m.Refund(context.Background(), []string{testChA}); err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(f.settlePayloads) == 0 {
		t.Fatalf("expected settle to be called, got %d calls", f.settleCalls)
	}
	p := f.settlePayloads[0]
	if p["refundAuthorizerSignature"] == nil || p["claimAuthorizerSignature"] == nil {
		t.Fatalf("missing pre-signed sigs in %+v", p)
	}
	if auth.calls < 2 {
		t.Fatalf("expected SignTypedData called for refund + claim, got %d", auth.calls)
	}
}

func TestRefund_SkipsChannelWithLiveAdmissionLock(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.Balance = "1000"
	sess.ChargedCumulativeAmount = "100"
	seedSession(t, s, testChA, sess)
	if _, err := s.GetLockStorage().Acquire(context.Background(), testChA, "p1", 60_000); err != nil {
		t.Fatalf("Acquire: %v", err)
	}

	f := &fakeFacilitator{}
	m := newManager(s, f)
	res, err := m.Refund(context.Background(), []string{testChA})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(res) != 0 {
		t.Fatalf("expected refund to skip in-flight channel, got %+v", res)
	}
}

func TestRefund_StillRefundsWhenLockStoreThrows(t *testing.T) {
	storage := NewInMemoryChannelStorage()
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		Storage:     storage,
		LockStorage: throwingLockStorage{},
	})
	sess := sampleSession(testChA, "1000")
	sess.Balance = "10000"
	sess.ChargedCumulativeAmount = "1000"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	res, err := m.Refund(context.Background(), []string{testChA})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(res) != 1 || res[0].Channel != testChA || res[0].Transaction != "0xtx" {
		t.Fatalf("got %+v", res)
	}
}

func TestRefund_IsHeldSyntaxErrorFailsClosed(t *testing.T) {
	storage := NewInMemoryChannelStorage()
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		Storage:     storage,
		LockStorage: errLockStorage{isHeldErr: corruptHoldError()},
	})
	sess := sampleSession(testChA, "1000")
	sess.Balance = "10000"
	sess.ChargedCumulativeAmount = "1000"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	_, err := m.Refund(context.Background(), []string{testChA})
	requireSyntaxError(t, err)
}

func TestClaim_PreservesLiveAdmissionLock(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.ChargedCumulativeAmount = "1000"
	seedSession(t, s, testChA, sess)
	if _, err := s.GetLockStorage().Acquire(context.Background(), testChA, "pending", 60_000); err != nil {
		t.Fatalf("Acquire: %v", err)
	}

	f := &fakeFacilitator{}
	m := newManager(s, f)
	results, err := m.Claim(context.Background(), nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(results) != 1 || results[0].Transaction != "0xtx" {
		t.Fatalf("got %+v", results)
	}
	held, err := s.GetLockStorage().IsHeld(context.Background(), testChA, "pending")
	if err != nil || !held {
		t.Fatalf("expected lock held: held=%v err=%v", held, err)
	}
}

func TestClaimAndSettle_PropagatesClaimError(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.ChargedCumulativeAmount = "1000"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{settleErr: errors.New("boom")}
	m := newManager(s, f)
	if _, _, err := m.ClaimAndSettle(context.Background(), nil); err == nil {
		t.Fatal("expected error")
	}
}

func TestClaimAndSettle_SettlesAfterClaim(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.ChargedCumulativeAmount = "1000"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	claims, settle, err := m.ClaimAndSettle(context.Background(), nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(claims) != 1 || claims[0].Transaction != "0xtx" {
		t.Fatalf("claims = %+v", claims)
	}
	if settle == nil || settle.Transaction != "0xtx" {
		t.Fatalf("settle = %+v", settle)
	}
	if f.settleCalls != 2 {
		t.Fatalf("expected claim + settle, got %d", f.settleCalls)
	}
	if f.settlePayloads[0]["type"] != "claim" {
		t.Fatalf("first payload = %+v", f.settlePayloads[0])
	}
	if f.settlePayloads[1]["type"] != "settle" {
		t.Fatalf("second payload = %+v", f.settlePayloads[1])
	}
}

func TestClaimAndSettle_SkipsSettleWhenNothingClaimed(t *testing.T) {
	// No claimable vouchers → claim returns empty, settle should not run.
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{}
	m := newManager(s, f)
	claims, settle, err := m.ClaimAndSettle(context.Background(), nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(claims) != 0 {
		t.Fatalf("expected 0 claims, got %d", len(claims))
	}
	if settle != nil {
		t.Fatalf("expected nil settle, got %+v", settle)
	}
	if f.settleCalls != 0 {
		t.Fatalf("expected no facilitator calls, got %d", f.settleCalls)
	}
}

func TestStop_NotRunningIsNoop(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{}
	m := newManager(s, f)
	if err := m.Stop(context.Background(), nil); err != nil {
		t.Fatalf("err: %v", err)
	}
}

func TestStartStop_Idempotent(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{}
	m := newManager(s, f)

	// Long intervals so the goroutines never fire while we're testing.
	m.Start(AutoSettlementConfig{ClaimIntervalSecs: 3600, SettleIntervalSecs: 3600})
	m.Start(AutoSettlementConfig{ClaimIntervalSecs: 3600}) // second Start is a no-op

	if err := m.Stop(context.Background(), nil); err != nil {
		t.Fatalf("stop: %v", err)
	}
	if err := m.Stop(context.Background(), nil); err != nil {
		t.Fatalf("second stop: %v", err)
	}
}

func TestStop_FlushTriggersClaimAndSettle(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.ChargedCumulativeAmount = "1000"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	m.Start(AutoSettlementConfig{ClaimIntervalSecs: 3600})
	if err := m.Stop(context.Background(), &StopOptions{Flush: true}); err != nil {
		t.Fatalf("stop: %v", err)
	}
	if f.settleCalls != 2 {
		t.Fatalf("expected claim + settle on flush, got %d", f.settleCalls)
	}
}

// runClaimJob, runSettleJob, runRefundJob are private but covered through the
// public auto-loop here. We seed lastClaimTime/pendingSettle directly via the
// runtime helpers to avoid needing a full timer dance.
func TestRunClaimJob_FiresOnClaim(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.ChargedCumulativeAmount = "1000"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	var claims []ClaimResult
	m.autoSettleConfig = AutoSettlementConfig{
		OnClaim: func(r ClaimResult) { claims = append(claims, r) },
	}
	m.runClaimJob(context.Background())
	if f.settleCalls != 1 {
		t.Fatalf("expected 1 claim, got %d", f.settleCalls)
	}
	if len(claims) != 1 {
		t.Fatalf("expected 1 OnClaim, got %d", len(claims))
	}
	m.mu.Lock()
	pendingSettle := m.pendingSettle
	m.mu.Unlock()
	if !pendingSettle {
		t.Fatal("expected pendingSettle = true after claim")
	}
}

func TestRunSettleJob_NoOpUnlessPendingSettle(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{}
	m := newManager(s, f)
	m.autoSettleConfig = AutoSettlementConfig{}
	// pendingSettle = false → runSettleJob is a no-op.
	m.runSettleJob(context.Background())
	if f.settleCalls != 0 {
		t.Fatalf("expected no settle when nothing pending, got %d", f.settleCalls)
	}
}

func TestRunSettleJob_FiresOnSettle(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{}
	m := newManager(s, f)
	var settles []SettleResult
	m.autoSettleConfig = AutoSettlementConfig{
		OnSettle: func(r SettleResult) { settles = append(settles, r) },
	}
	m.mu.Lock()
	m.pendingSettle = true
	m.mu.Unlock()
	m.runSettleJob(context.Background())
	if f.settleCalls != 1 {
		t.Fatalf("expected 1 settle, got %d", f.settleCalls)
	}
	if len(settles) != 1 {
		t.Fatalf("expected OnSettle, got %d", len(settles))
	}
}

func TestRunSettleJob_ShouldSettleFalseSkips(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	f := &fakeFacilitator{}
	m := newManager(s, f)
	m.autoSettleConfig = AutoSettlementConfig{
		ShouldSettle: func(_ AutoSettlementContext) (bool, error) { return false, nil },
	}
	m.mu.Lock()
	m.pendingSettle = true
	m.mu.Unlock()
	m.runSettleJob(context.Background())
	if f.settleCalls != 0 {
		t.Fatalf("expected ShouldSettle=false to skip settle, got %d", f.settleCalls)
	}
}

func TestRunRefundJob_UsesSelectRefundChannels(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.Balance = "1000"
	sess.ChargedCumulativeAmount = "100"
	sess.LastRequestTimestamp = time.Now().Add(-1 * time.Hour).UnixMilli()
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	var refunds []RefundResult
	m.autoSettleConfig = AutoSettlementConfig{
		SelectRefundChannels: func(channels []*ChannelSession, _ AutoSettlementContext) ([]*ChannelSession, error) {
			return channels, nil
		},
		OnRefund: func(r RefundResult) { refunds = append(refunds, r) },
	}
	m.runRefundJob(context.Background())
	if len(refunds) != 1 {
		t.Fatalf("expected refund callback, got %d", len(refunds))
	}
}

func TestRunRefundJob_NoOpWithoutSelectRefundChannels(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.Balance = "1000"
	sess.ChargedCumulativeAmount = "100"
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	m.autoSettleConfig = AutoSettlementConfig{}
	m.runRefundJob(context.Background())
	if f.settleCalls != 0 {
		t.Fatalf("expected no facilitator calls without selector, got %d", f.settleCalls)
	}
}

func TestGetClaimableVouchers_NoSessions(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	m := newManager(s, &fakeFacilitator{})
	got, err := m.GetClaimableVouchers(nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("expected zero claims, got %d", len(got))
	}
}

func TestGetClaimableVouchers_FiltersUnclaimed(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "10")
	sess.SignedMaxClaimable = "10"
	sess.TotalClaimed = "10"
	seedSession(t, s, testChA, sess)
	m := newManager(s, &fakeFacilitator{})
	got, _ := m.GetClaimableVouchers(nil)
	if len(got) != 0 {
		t.Fatalf("expected 0, got %d", len(got))
	}
}

func TestGetClaimableVouchers_ReturnsClaimable(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.ChargedCumulativeAmount = "1000"
	seedSession(t, s, testChA, sess)
	m := newManager(s, &fakeFacilitator{})
	got, err := m.GetClaimableVouchers(nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(got) != 1 || got[0].Voucher.MaxClaimableAmount != "1000" {
		t.Fatalf("got %+v", got)
	}
}

func TestGetClaimableVouchers_FiltersByIdle(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "100")
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.ChargedCumulativeAmount = "1000"
	sess.LastRequestTimestamp = nowMs() // very recent
	seedSession(t, s, testChA, sess)
	m := newManager(s, &fakeFacilitator{})
	got, _ := m.GetClaimableVouchers(&GetClaimableVouchersOpts{IdleSecs: 3600})
	if len(got) != 0 {
		t.Fatalf("expected idle filter to drop session, got %d", len(got))
	}
}

func TestClaim_ClaimsWithdrawPendingChannelsEvenWhenNotIdle(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	pending := boundSession(t, networkBase, 1, true)
	pending.ChargedCumulativeAmount = "5000"
	pending.TotalClaimed = "0"
	pending.WithdrawRequestedAt = int(time.Now().Unix())
	pending.LastRequestTimestamp = time.Now().UnixMilli()
	seedSession(t, s, pending.ChannelId, pending)

	f := &fakeFacilitator{}
	m := newManagerOn(s, f, networkBase)
	got, err := m.GetClaimableVouchers(&GetClaimableVouchersOpts{IdleSecs: 60})
	if err != nil || len(got) != 1 {
		t.Fatalf("got %+v err=%v", got, err)
	}
	results, err := m.Claim(context.Background(), &ClaimOptions{IdleSecs: 60})
	if err != nil || len(results) != 1 || results[0].Vouchers != 1 {
		t.Fatalf("results=%+v err=%v", results, err)
	}
	if f.settleCalls != 1 {
		t.Fatalf("settleCalls = %d", f.settleCalls)
	}
	requireTotalClaimed(t, s, pending.ChannelId, "5000")
}

func TestClaim_ClaimsWithdrawPendingChannelsTheSelectorDrops(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	pending := boundSession(t, networkBase, 1, true)
	pending.ChargedCumulativeAmount = "5000"
	pending.TotalClaimed = "0"
	pending.WithdrawRequestedAt = int(time.Now().Unix())
	skipped := boundSession(t, networkBase, 2, true)
	skipped.ChargedCumulativeAmount = "7000"
	skipped.TotalClaimed = "0"
	seedSession(t, s, pending.ChannelId, pending)
	seedSession(t, s, skipped.ChannelId, skipped)

	f := &fakeFacilitator{}
	m := newManagerOn(s, f, networkBase)
	results, err := m.Claim(context.Background(), &ClaimOptions{
		SelectClaimChannels: func([]*ChannelSession, AutoSettlementContext) ([]*ChannelSession, error) {
			return nil, nil
		},
	})
	if err != nil || len(results) != 1 || results[0].Vouchers != 1 {
		t.Fatalf("results=%+v err=%v", results, err)
	}
	requireTotalClaimed(t, s, pending.ChannelId, "5000")
	requireTotalClaimed(t, s, skipped.ChannelId, "0")
}

func TestClaim_ClaimsWithdrawPendingChannelsFirst(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	pending := boundSession(t, networkBase, 1, true)
	pending.ChargedCumulativeAmount = "5000"
	pending.TotalClaimed = "0"
	pending.WithdrawRequestedAt = int(time.Now().Unix())
	selected := boundSession(t, networkBase, 2, true)
	selected.ChargedCumulativeAmount = "7000"
	selected.TotalClaimed = "0"
	selected.Balance = "10000"
	seedSession(t, s, pending.ChannelId, pending)
	seedSession(t, s, selected.ChannelId, selected)

	f := &fakeFacilitator{}
	m := newManagerOn(s, f, networkBase)
	results, err := m.Claim(context.Background(), &ClaimOptions{
		MaxClaimsPerBatch: 1,
		SelectClaimChannels: func(channels []*ChannelSession, _ AutoSettlementContext) ([]*ChannelSession, error) {
			return []*ChannelSession{selected}, nil
		},
	})
	if err != nil || len(results) != 2 {
		t.Fatalf("results=%+v err=%v", results, err)
	}
	firstBatch := f.settlePayloads[0]["claims"].([]interface{})
	firstVoucher := firstBatch[0].(map[string]interface{})["totalClaimed"]
	if firstVoucher != "5000" {
		t.Fatalf("first batch claimed %v, want the withdraw-pending channel", firstVoucher)
	}
}

func TestGetWithdrawalPendingSessions(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	a := sampleSession(testChA, "10")
	b := sampleSession(testChB, "10")
	b.WithdrawRequestedAt = 12345
	seedSession(t, s, testChA, a)
	seedSession(t, s, testChB, b)
	m := newManager(s, &fakeFacilitator{})
	got, err := m.GetWithdrawalPendingSessions()
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(got) != 1 || got[0].ChannelId != testChB {
		t.Fatalf("got %+v", got)
	}
}

func buildManagedManager(t *testing.T) (*BatchSettlementChannelManager, *fakeFacilitator, SessionStorage) {
	t.Helper()
	store := NewInMemoryChannelStorage()
	s := NewBatchSettlementEvmScheme("0xreceiver", &BatchSettlementEvmSchemeServerConfig{
		VoucherStoreMode: VoucherStoreModeFacilitator,
		Storage:          store,
	})
	f := &fakeFacilitator{}
	return newManager(s, f), f, store
}

func TestChannelManager_ManagedClaimFromReplica(t *testing.T) {
	m, f, store := buildManagedManager(t)
	sess := sampleSession(testChA, "100")
	sess.ChargedCumulativeAmount = "5000"
	sess.TotalClaimed = "0"
	seedStore(t, store, testChA, sess)
	results, err := m.Claim(context.Background(), nil)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(results) != 1 || f.settleCalls != 1 {
		t.Fatalf("results=%+v settleCalls=%d", results, f.settleCalls)
	}
	if f.settlePayloads[0]["type"] != "claim" {
		t.Fatalf("payload = %+v", f.settlePayloads[0])
	}
}

func TestChannelManager_ManagedRefundRejected(t *testing.T) {
	m, _, _ := buildManagedManager(t)
	_, err := m.Refund(context.Background(), nil)
	if err == nil || err.Error() != "cooperative refunds are client-initiated in facilitator-managed mode" {
		t.Fatalf("got %v", err)
	}
}

func TestChannelManager_ManagedRefundIdleRejected(t *testing.T) {
	m, _, _ := buildManagedManager(t)
	_, err := m.RefundIdleChannels(context.Background(), 60)
	if err == nil || err.Error() != "cooperative refunds are client-initiated in facilitator-managed mode" {
		t.Fatalf("got %v", err)
	}
}

func TestChannelManager_ManagedDoesNotStartRefundTimer(t *testing.T) {
	m, _, _ := buildManagedManager(t)
	m.Start(AutoSettlementConfig{ClaimIntervalSecs: 3600, SettleIntervalSecs: 3600, RefundIntervalSecs: 3600})
	defer func() { _ = m.Stop(context.Background(), nil) }()
	m.mu.Lock()
	_, hasRefund := m.timers[autoJobRefund]
	m.mu.Unlock()
	if hasRefund {
		t.Fatal("managed mode must not start a refund timer")
	}
}

const (
	networkBase    = x402.Network("eip155:8453")
	networkSepolia = x402.Network("eip155:84532")
)

// boundSession returns a claimable and refundable session whose channel id is
// bound to network. A false stamped drops the persisted Network, modelling a
// row written before sessions carried one.
func boundSession(t *testing.T, network x402.Network, salt int, stamped bool) *ChannelSession {
	t.Helper()
	cfg := batchsettlement.ChannelConfig{
		Payer:              "0xabc1000000000000000000000000000000000001",
		PayerAuthorizer:    "0xabc1000000000000000000000000000000000001",
		Receiver:           "0xabc2000000000000000000000000000000000002",
		ReceiverAuthorizer: "0xabc3000000000000000000000000000000000003",
		Token:              "0xabc4000000000000000000000000000000000004",
		WithdrawDelay:      900,
		Salt:               fmt.Sprintf("0x%064x", salt),
	}
	channelId, err := batchsettlement.ComputeChannelId(cfg, string(network))
	if err != nil {
		t.Fatalf("ComputeChannelId: %v", err)
	}
	sess := sampleSession(channelId, "1000")
	sess.ChannelConfig = cfg
	sess.Balance = "5000"
	sess.SignedMaxClaimable = "1000"
	sess.TotalClaimed = "100"
	sess.Network = ""
	if stamped {
		sess.Network = string(network)
	}
	return sess
}

// networkFixture shares one store between a Base and a Base Sepolia manager.
type networkFixture struct {
	scheme              *BatchSettlementEvmScheme
	base, sepolia       *ChannelSession
	baseFac, sepoliaFac *fakeFacilitator
	baseMgr, sepoliaMgr *BatchSettlementChannelManager
}

func newNetworkFixture(t *testing.T, stamped bool) *networkFixture {
	t.Helper()
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	fx := &networkFixture{
		scheme:     s,
		base:       boundSession(t, networkBase, 1, stamped),
		sepolia:    boundSession(t, networkSepolia, 2, stamped),
		baseFac:    &fakeFacilitator{},
		sepoliaFac: &fakeFacilitator{},
	}
	fx.baseMgr = newManagerOn(s, fx.baseFac, networkBase)
	fx.sepoliaMgr = newManagerOn(s, fx.sepoliaFac, networkSepolia)
	seedSession(t, s, fx.base.ChannelId, fx.base)
	seedSession(t, s, fx.sepolia.ChannelId, fx.sepolia)
	return fx
}

func requireTotalClaimed(t *testing.T, s *BatchSettlementEvmScheme, channelId, want string) {
	t.Helper()
	got, err := s.GetSession(channelId)
	if err != nil || got == nil {
		t.Fatalf("GetSession(%s): %v %+v", channelId, err, got)
	}
	if got.TotalClaimed != want {
		t.Fatalf("TotalClaimed = %s, want %s", got.TotalClaimed, want)
	}
}

func requireSessionPresent(t *testing.T, s *BatchSettlementEvmScheme, channelId string, want bool) {
	t.Helper()
	got, err := s.GetSession(channelId)
	if err != nil {
		t.Fatalf("GetSession(%s): %v", channelId, err)
	}
	if (got != nil) != want {
		t.Fatalf("session %s present = %v, want %v", channelId, got != nil, want)
	}
}

var networkScopeCases = []struct {
	name    string
	stamped bool
}{
	{"persisted network", true},
	{"legacy row without network", false},
}

func TestChannelManager_ClaimSelectsOnlyOwnNetwork(t *testing.T) {
	for _, tc := range networkScopeCases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newNetworkFixture(t, tc.stamped)

			for _, c := range []struct {
				mgr  *BatchSettlementChannelManager
				want *ChannelSession
			}{{fx.baseMgr, fx.base}, {fx.sepoliaMgr, fx.sepolia}} {
				claims, err := c.mgr.GetClaimableVouchers(nil)
				if err != nil {
					t.Fatalf("GetClaimableVouchers: %v", err)
				}
				if len(claims) != 1 || claims[0].Voucher.Channel.Salt != c.want.ChannelConfig.Salt {
					t.Fatalf("expected only the manager's own channel, got %+v", claims)
				}
			}

			results, err := fx.baseMgr.Claim(context.Background(), nil)
			if err != nil || len(results) != 1 || results[0].Vouchers != 1 {
				t.Fatalf("results=%+v err=%v", results, err)
			}
			if fx.baseFac.settleCalls != 1 || fx.sepoliaFac.settleCalls != 0 {
				t.Fatalf("settle calls base=%d sepolia=%d", fx.baseFac.settleCalls, fx.sepoliaFac.settleCalls)
			}
			requireTotalClaimed(t, fx.scheme, fx.base.ChannelId, "1000")
			requireTotalClaimed(t, fx.scheme, fx.sepolia.ChannelId, "100")

			results, err = fx.sepoliaMgr.Claim(context.Background(), nil)
			if err != nil || len(results) != 1 {
				t.Fatalf("results=%+v err=%v", results, err)
			}
			requireTotalClaimed(t, fx.scheme, fx.sepolia.ChannelId, "1000")
		})
	}
}

func TestChannelManager_ClaimSelectorReceivesOnlyOwnNetworkChannels(t *testing.T) {
	for _, tc := range networkScopeCases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newNetworkFixture(t, tc.stamped)

			var seen []*ChannelSession
			results, err := fx.baseMgr.Claim(context.Background(), &ClaimOptions{
				SelectClaimChannels: func(channels []*ChannelSession, _ AutoSettlementContext) ([]*ChannelSession, error) {
					seen = channels
					return channels, nil
				},
			})
			if err != nil || len(results) != 1 {
				t.Fatalf("results=%+v err=%v", results, err)
			}
			if len(seen) != 1 || seen[0].ChannelId != fx.base.ChannelId {
				t.Fatalf("selector saw %+v, want only %s", seen, fx.base.ChannelId)
			}
		})
	}
}

func TestChannelManager_WithdrawalPendingSessionsAreNetworkScoped(t *testing.T) {
	for _, tc := range networkScopeCases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newNetworkFixture(t, tc.stamped)
			for _, sess := range []*ChannelSession{fx.base, fx.sepolia} {
				sess.WithdrawRequestedAt = 12345
				seedSession(t, fx.scheme, sess.ChannelId, sess)
			}
			got, err := fx.baseMgr.GetWithdrawalPendingSessions()
			if err != nil {
				t.Fatalf("err: %v", err)
			}
			if len(got) != 1 || got[0].ChannelId != fx.base.ChannelId {
				t.Fatalf("got %+v", got)
			}
		})
	}
}

func TestChannelManager_LegacyRowWithUnboundChannelIdIsExcluded(t *testing.T) {
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sess := sampleSession(testChA, "1000")
	sess.Network = ""
	seedSession(t, s, testChA, sess)

	f := &fakeFacilitator{}
	m := newManager(s, f)
	claims, err := m.GetClaimableVouchers(nil)
	if err != nil || len(claims) != 0 {
		t.Fatalf("claims=%+v err=%v", claims, err)
	}
	if results, err := m.Claim(context.Background(), nil); err != nil || len(results) != 0 || f.settleCalls != 0 {
		t.Fatalf("results=%+v err=%v settleCalls=%d", results, err, f.settleCalls)
	}
}

func TestChannelManager_RefundSkipsForeignNetworkChannels(t *testing.T) {
	for _, tc := range networkScopeCases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newNetworkFixture(t, tc.stamped)

			res, err := fx.sepoliaMgr.Refund(context.Background(), []string{fx.base.ChannelId, fx.sepolia.ChannelId})
			if err != nil || len(res) != 1 || res[0].Channel != fx.sepolia.ChannelId {
				t.Fatalf("res=%+v err=%v", res, err)
			}
			if fx.baseFac.settleCalls != 0 {
				t.Fatalf("foreign channel reached the wrong network: base settle calls = %d", fx.baseFac.settleCalls)
			}
			requireSessionPresent(t, fx.scheme, fx.base.ChannelId, true)
			requireSessionPresent(t, fx.scheme, fx.sepolia.ChannelId, false)

			seedSession(t, fx.scheme, fx.sepolia.ChannelId, fx.sepolia)
			res, err = fx.baseMgr.Refund(context.Background(), nil)
			if err != nil || len(res) != 1 || res[0].Channel != fx.base.ChannelId {
				t.Fatalf("res=%+v err=%v", res, err)
			}
			if fx.sepoliaFac.settleCalls != 1 {
				t.Fatalf("sepolia settle calls = %d, want only its own earlier refund", fx.sepoliaFac.settleCalls)
			}
			requireSessionPresent(t, fx.scheme, fx.sepolia.ChannelId, true)
		})
	}
}

func TestChannelManager_IdleRefundSelectionIsNetworkScoped(t *testing.T) {
	for _, tc := range networkScopeCases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newNetworkFixture(t, tc.stamped)
			idle, err := fx.baseMgr.getIdleChannelsForRefund(context.Background(), 1)
			if err != nil {
				t.Fatalf("err: %v", err)
			}
			if len(idle) != 1 || idle[0].ChannelId != fx.base.ChannelId {
				t.Fatalf("got %+v", idle)
			}

			res, err := fx.baseMgr.RefundIdleChannels(context.Background(), 1)
			if err != nil || len(res) != 1 || res[0].Channel != fx.base.ChannelId {
				t.Fatalf("res=%+v err=%v", res, err)
			}
			if fx.sepoliaFac.settleCalls != 0 {
				t.Fatalf("sepolia settle calls = %d", fx.sepoliaFac.settleCalls)
			}
			requireSessionPresent(t, fx.scheme, fx.sepolia.ChannelId, true)
		})
	}
}

func TestRunRefundJob_SelectorOnlySeesOwnNetworkChannels(t *testing.T) {
	for _, tc := range networkScopeCases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newNetworkFixture(t, tc.stamped)
			var seen []*ChannelSession
			var refunds []RefundResult
			fx.baseMgr.autoSettleConfig = AutoSettlementConfig{
				SelectRefundChannels: func(channels []*ChannelSession, _ AutoSettlementContext) ([]*ChannelSession, error) {
					seen = channels
					// Also return the foreign channel: the manager must still not refund it.
					return append(append([]*ChannelSession{}, channels...), fx.sepolia), nil
				},
				OnRefund: func(r RefundResult) { refunds = append(refunds, r) },
			}
			fx.baseMgr.runRefundJob(context.Background())
			if len(seen) != 1 || seen[0].ChannelId != fx.base.ChannelId {
				t.Fatalf("selector saw %+v", seen)
			}
			if len(refunds) != 1 || refunds[0].Channel != fx.base.ChannelId {
				t.Fatalf("refunds = %+v", refunds)
			}
			if fx.baseFac.settleCalls != 1 || fx.sepoliaFac.settleCalls != 0 {
				t.Fatalf("settle calls base=%d sepolia=%d", fx.baseFac.settleCalls, fx.sepoliaFac.settleCalls)
			}
			requireSessionPresent(t, fx.scheme, fx.sepolia.ChannelId, true)
		})
	}
}

// failedBatchSalt returns the channel salt carried by the first claim payload,
// which identifies the channel whose batch the facilitator rejected.
func failedBatchSalt(t *testing.T, f *fakeFacilitator) string {
	t.Helper()
	if len(f.settlePayloads) == 0 {
		t.Fatal("no claim payload recorded")
	}
	claims, _ := f.settlePayloads[0]["claims"].([]interface{})
	if len(claims) != 1 {
		t.Fatalf("expected single-claim batch, got %+v", f.settlePayloads[0])
	}
	claim, _ := claims[0].(map[string]interface{})
	voucher, _ := claim["voucher"].(map[string]interface{})
	channel, _ := voucher["channel"].(map[string]interface{})
	salt, _ := channel["salt"].(string)
	return salt
}

// twoClaimableChannels seeds two Base channels so MaxClaimsPerBatch: 1 yields
// two claim batches.
func twoClaimableChannels(t *testing.T, f *fakeFacilitator) (*BatchSettlementEvmScheme, *BatchSettlementChannelManager, [2]*ChannelSession) {
	t.Helper()
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	sessions := [2]*ChannelSession{
		boundSession(t, networkBase, 1, true),
		boundSession(t, networkBase, 2, true),
	}
	for _, sess := range sessions {
		seedSession(t, s, sess.ChannelId, sess)
	}
	return s, newManager(s, f), sessions
}

func TestClaim_ContinuesAfterFailedBatch(t *testing.T) {
	boom := errors.New("boom")
	f := &fakeFacilitator{settleErrAt: map[int]error{1: boom}}
	s, m, sessions := twoClaimableChannels(t, f)

	results, err := m.Claim(context.Background(), &ClaimOptions{MaxClaimsPerBatch: 1})
	if !errors.Is(err, boom) {
		t.Fatalf("expected joined batch error, got %v", err)
	}
	if len(results) != 1 || f.settleCalls != 2 {
		t.Fatalf("results=%+v settleCalls=%d", results, f.settleCalls)
	}
	m.mu.Lock()
	pendingSettle := m.pendingSettle
	m.mu.Unlock()
	if !pendingSettle {
		t.Fatal("expected pendingSettle after a successful batch")
	}

	failedSalt := failedBatchSalt(t, f)
	for _, sess := range sessions {
		want := "1000"
		if sess.ChannelConfig.Salt == failedSalt {
			want = "100"
		}
		requireTotalClaimed(t, s, sess.ChannelId, want)
	}

	// The failed channel stays claimable and lands on the next pass.
	results, err = m.Claim(context.Background(), &ClaimOptions{MaxClaimsPerBatch: 1})
	if err != nil || len(results) != 1 {
		t.Fatalf("retry results=%+v err=%v", results, err)
	}
	for _, sess := range sessions {
		requireTotalClaimed(t, s, sess.ChannelId, "1000")
	}
}

func TestClaim_ReturnsEveryBatchError(t *testing.T) {
	first, second := errors.New("first"), errors.New("second")
	f := &fakeFacilitator{settleErrAt: map[int]error{1: first, 2: second}}
	s, m, sessions := twoClaimableChannels(t, f)

	results, err := m.Claim(context.Background(), &ClaimOptions{MaxClaimsPerBatch: 1})
	if !errors.Is(err, first) || !errors.Is(err, second) {
		t.Fatalf("expected both batch errors, got %v", err)
	}
	if len(results) != 0 {
		t.Fatalf("results = %+v", results)
	}
	m.mu.Lock()
	pendingSettle := m.pendingSettle
	m.mu.Unlock()
	if pendingSettle {
		t.Fatal("pendingSettle must stay false when no batch succeeded")
	}
	for _, sess := range sessions {
		requireTotalClaimed(t, s, sess.ChannelId, "100")
	}
}

func TestClaimAndSettle_SettlesAfterPartialClaim(t *testing.T) {
	boom := errors.New("boom")
	f := &fakeFacilitator{settleErrAt: map[int]error{1: boom}}
	_, m, _ := twoClaimableChannels(t, f)

	claims, settle, err := m.ClaimAndSettle(context.Background(), &ClaimOptions{MaxClaimsPerBatch: 1})
	if !errors.Is(err, boom) {
		t.Fatalf("expected claim error, got %v", err)
	}
	if len(claims) != 1 || settle == nil || settle.Transaction != "0xtx" {
		t.Fatalf("claims=%+v settle=%+v", claims, settle)
	}
	if f.settleCalls != 3 || f.settlePayloads[2]["type"] != "settle" {
		t.Fatalf("expected two claim batches then settle, got %d calls", f.settleCalls)
	}
}

func TestClaimAndSettle_JoinsClaimAndSettleErrors(t *testing.T) {
	claimErr, settleErr := errors.New("claim failed"), errors.New("settle failed")
	f := &fakeFacilitator{settleErrAt: map[int]error{1: claimErr, 3: settleErr}}
	_, m, _ := twoClaimableChannels(t, f)

	claims, settle, err := m.ClaimAndSettle(context.Background(), &ClaimOptions{MaxClaimsPerBatch: 1})
	if !errors.Is(err, claimErr) || !errors.Is(err, settleErr) {
		t.Fatalf("expected both errors, got %v", err)
	}
	if len(claims) != 1 || settle != nil {
		t.Fatalf("claims=%+v settle=%+v", claims, settle)
	}
}

func TestRunClaimJob_ReportsFailedBatchAndKeepsSuccessfulClaims(t *testing.T) {
	boom := errors.New("boom")
	f := &fakeFacilitator{settleErrAt: map[int]error{1: boom}}
	_, m, _ := twoClaimableChannels(t, f)
	var errs []error
	var claims []ClaimResult
	m.autoSettleConfig = AutoSettlementConfig{
		MaxClaimsPerBatch: 1,
		OnError:           func(err error) { errs = append(errs, err) },
		OnClaim:           func(r ClaimResult) { claims = append(claims, r) },
	}

	m.runClaimJob(context.Background())
	if len(errs) != 1 || !errors.Is(errs[0], boom) {
		t.Fatalf("errs = %v", errs)
	}
	if len(claims) != 1 {
		t.Fatalf("OnClaim calls = %d", len(claims))
	}
	m.mu.Lock()
	lastClaimTime := m.lastClaimTime
	m.mu.Unlock()
	if lastClaimTime == 0 {
		t.Fatal("expected lastClaimTime to advance after a successful batch")
	}
}

func TestRunClaimJob_AllBatchesFailKeepsLastClaimTime(t *testing.T) {
	f := &fakeFacilitator{settleErr: errors.New("boom")}
	_, m, _ := twoClaimableChannels(t, f)
	var errs []error
	var claims []ClaimResult
	m.autoSettleConfig = AutoSettlementConfig{
		MaxClaimsPerBatch: 1,
		OnError:           func(err error) { errs = append(errs, err) },
		OnClaim:           func(r ClaimResult) { claims = append(claims, r) },
	}

	m.runClaimJob(context.Background())
	if len(errs) != 1 || len(claims) != 0 {
		t.Fatalf("errs=%v claims=%+v", errs, claims)
	}
	m.mu.Lock()
	lastClaimTime := m.lastClaimTime
	m.mu.Unlock()
	if lastClaimTime != 0 {
		t.Fatalf("lastClaimTime = %d, want unchanged", lastClaimTime)
	}
}

// seedClaimRow stores a channel with the given amounts and returns its id and salt.
func seedClaimRow(t *testing.T, s *BatchSettlementEvmScheme, network, saltSuffix, charged, balance, claimed string) (string, string) {
	t.Helper()
	salt := "0x00000000000000000000000000000000000000000000000000000000000000" + saltSuffix
	cfg := batchsettlement.ChannelConfig{
		Payer:              "0xabc1000000000000000000000000000000000001",
		PayerAuthorizer:    "0xabc1000000000000000000000000000000000001",
		Receiver:           "0xabc2000000000000000000000000000000000002",
		ReceiverAuthorizer: "0xabc3000000000000000000000000000000000003",
		Token:              "0xabc4000000000000000000000000000000000004",
		WithdrawDelay:      900,
		Salt:               salt,
	}
	channelId, err := batchsettlement.ComputeChannelId(cfg, network)
	if err != nil {
		t.Fatal(err)
	}
	sess := sampleSession(channelId, charged)
	sess.ChannelConfig = cfg
	sess.SignedMaxClaimable = charged
	sess.Balance = balance
	sess.TotalClaimed = claimed
	seedSession(t, s, channelId, sess)
	return channelId, salt
}

// claimEntries returns the claim entries of a settle payload as (salt, totalClaimed) pairs.
func claimEntries(payload map[string]interface{}) [][2]string {
	var out [][2]string
	claims, _ := payload["claims"].([]interface{})
	for _, raw := range claims {
		claim, _ := raw.(map[string]interface{})
		voucher, _ := claim["voucher"].(map[string]interface{})
		channel, _ := voucher["channel"].(map[string]interface{})
		salt, _ := channel["salt"].(string)
		total, _ := claim["totalClaimed"].(string)
		out = append(out, [2]string{salt, total})
	}
	return out
}

func TestClaim_RetriesCappedClaimInSameRunAfterResync(t *testing.T) {
	const network = "eip155:8453"
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	honest, _ := seedClaimRow(t, s, network, "01", "1000", "1000", "0")
	partial, partialSalt := seedClaimRow(t, s, network, "02", "300", "1000", "200")

	f := &fakeFacilitator{}
	f.settleFn = func(payload map[string]interface{}) *x402.SettleResponse {
		entries := claimEntries(payload)
		for _, e := range entries {
			if e[0] != partialSalt {
				continue
			}
			total, _ := new(big.Int).SetString(e[1], 10)
			if total.Cmp(big.NewInt(250)) <= 0 {
				return &x402.SettleResponse{Success: true, Transaction: "0xcapped"}
			}
			resp := &x402.SettleResponse{Success: false, ErrorReason: facilitator.ErrClaimSimulationFailed}
			if len(entries) == 1 {
				resp.Extra = map[string]interface{}{"channelState": map[string]interface{}{
					"channelId":           partial,
					"balance":             "250",
					"totalClaimed":        "200",
					"withdrawRequestedAt": 0,
					"refundNonce":         "0",
				}}
			}
			return resp
		}
		return &x402.SettleResponse{Success: true, Transaction: "0xtx"}
	}
	m := newManagerOn(s, f, network)

	results, err := m.Claim(context.Background(), nil)
	if err == nil || !strings.Contains(err.Error(), facilitator.ErrClaimSimulationFailed) {
		t.Fatalf("err = %v", err)
	}
	capped := 0
	for _, r := range results {
		if r.Transaction == "0xcapped" {
			capped++
		}
	}
	if capped != 1 {
		t.Fatalf("capped retries = %d, want 1 (results %+v)", capped, results)
	}
	if got, _ := s.GetSession(honest); got == nil || got.TotalClaimed != "1000" {
		t.Fatalf("honest channel not claimed: %+v", got)
	}
	got, _ := s.GetSession(partial)
	if got == nil || got.Balance != "250" || got.TotalClaimed != "250" || got.ChargedCumulativeAmount != "300" {
		t.Fatalf("partial row not claimed up to balance: %+v", got)
	}

	calls := f.settleCalls
	if _, err := m.Claim(context.Background(), nil); err != nil {
		t.Fatalf("second claim: %v", err)
	}
	if f.settleCalls != calls {
		t.Fatalf("second claim submitted %d batches, want 0", f.settleCalls-calls)
	}
}

func TestClaim_DoesNotRetryAFailedCappedClaim(t *testing.T) {
	const network = "eip155:8453"
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	partial, partialSalt := seedClaimRow(t, s, network, "02", "300", "1000", "200")

	f := &fakeFacilitator{}
	f.settleFn = func(payload map[string]interface{}) *x402.SettleResponse {
		entries := claimEntries(payload)
		resp := &x402.SettleResponse{Success: false, ErrorReason: facilitator.ErrClaimSimulationFailed}
		if len(entries) == 1 && entries[0][0] == partialSalt {
			resp.Extra = map[string]interface{}{"channelState": map[string]interface{}{
				"channelId":           partial,
				"balance":             "250",
				"totalClaimed":        "200",
				"withdrawRequestedAt": 0,
				"refundNonce":         "0",
			}}
		}
		return resp
	}
	m := newManagerOn(s, f, network)

	if _, err := m.Claim(context.Background(), nil); err == nil {
		t.Fatal("expected claim error")
	}
	// One failed original claim plus exactly one capped retry.
	if f.settleCalls != 2 {
		t.Fatalf("settle calls = %d, want 2", f.settleCalls)
	}
}

func TestClaim_QuarantinesRowWithNoResyncState(t *testing.T) {
	const network = "eip155:8453"
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	honest, _ := seedClaimRow(t, s, network, "01", "1000", "1000", "0")
	poisoned, poisonedSalt := seedClaimRow(t, s, network, "02", "300", "1000", "0")

	f := &fakeFacilitator{}
	f.settleFn = func(payload map[string]interface{}) *x402.SettleResponse {
		for _, e := range claimEntries(payload) {
			if e[0] == poisonedSalt {
				return &x402.SettleResponse{Success: false, ErrorReason: facilitator.ErrClaimSimulationFailed}
			}
		}
		return &x402.SettleResponse{Success: true, Transaction: "0xtx"}
	}
	m := newManagerOn(s, f, network)
	poisonedCalls := func() int {
		n := 0
		for _, p := range f.settlePayloads {
			for _, e := range claimEntries(p) {
				if e[0] == poisonedSalt {
					n++
				}
			}
		}
		return n
	}

	if _, err := m.Claim(context.Background(), nil); err == nil {
		t.Fatal("expected claim error")
	}
	if got, _ := s.GetSession(honest); got == nil || got.TotalClaimed != "1000" {
		t.Fatalf("honest channel not claimed: %+v", got)
	}
	first := poisonedCalls()
	if first == 0 {
		t.Fatal("poisoned row was never submitted")
	}

	if _, err := m.Claim(context.Background(), nil); err != nil {
		t.Fatalf("quarantined run should not fail: %v", err)
	}
	if poisonedCalls() != first {
		t.Fatalf("quarantined row was submitted again")
	}

	// A new charge changes the row, which lifts the quarantine.
	if _, err := s.GetStorage().UpdateChannel(context.Background(), poisoned, func(c *ChannelSession) *ChannelSession {
		next := c.Clone()
		next.ChargedCumulativeAmount = "400"
		next.SignedMaxClaimable = "400"
		return next
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Claim(context.Background(), nil); err == nil {
		t.Fatal("expected claim error after the row changed")
	}
	if poisonedCalls() == first {
		t.Fatal("changed row was not retried")
	}

	// Expiry lifts the quarantine too.
	m.mu.Lock()
	for k, e := range m.quarantined {
		e.until = time.Now().Add(-time.Second)
		m.quarantined[k] = e
	}
	m.mu.Unlock()
	before := poisonedCalls()
	if _, err := m.Claim(context.Background(), nil); err == nil {
		t.Fatal("expected claim error after quarantine expiry")
	}
	if poisonedCalls() == before {
		t.Fatal("expired quarantine did not release the row")
	}
}

func TestClaim_NeverQuarantinesWithdrawPendingRow(t *testing.T) {
	const network = "eip155:8453"
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	poisoned, _ := seedClaimRow(t, s, network, "02", "300", "1000", "0")
	if _, err := s.GetStorage().UpdateChannel(context.Background(), poisoned, func(c *ChannelSession) *ChannelSession {
		next := c.Clone()
		next.WithdrawRequestedAt = 1
		return next
	}); err != nil {
		t.Fatal(err)
	}
	f := &fakeFacilitator{settleFn: func(payload map[string]interface{}) *x402.SettleResponse {
		return &x402.SettleResponse{Success: false, ErrorReason: facilitator.ErrClaimSimulationFailed}
	}}
	m := newManagerOn(s, f, network)

	for i := 0; i < 2; i++ {
		calls := f.settleCalls
		if _, err := m.Claim(context.Background(), nil); err == nil {
			t.Fatal("expected claim error")
		}
		if f.settleCalls == calls {
			t.Fatalf("run %d skipped a withdraw-pending row", i+1)
		}
	}
}

// chainFacilitator accepts a claim up to onchainBalance and rejects a larger one at simulation,
// returning the onchain state for single-claim rejections. It records accepted totals for salt.
func chainFacilitator(salt, channelId string, onchainBalance int64) (*fakeFacilitator, *[]string) {
	var accepted []string
	f := &fakeFacilitator{}
	f.settleFn = func(payload map[string]interface{}) *x402.SettleResponse {
		entries := claimEntries(payload)
		for _, e := range entries {
			if e[0] != salt {
				continue
			}
			total, _ := new(big.Int).SetString(e[1], 10)
			if total.Cmp(big.NewInt(onchainBalance)) <= 0 {
				accepted = append(accepted, e[1])
				return &x402.SettleResponse{Success: true, Transaction: "0xcapped"}
			}
			resp := &x402.SettleResponse{Success: false, ErrorReason: facilitator.ErrClaimSimulationFailed}
			if len(entries) == 1 {
				resp.Extra = map[string]interface{}{"channelState": map[string]interface{}{
					"channelId":           channelId,
					"balance":             big.NewInt(onchainBalance).String(),
					"totalClaimed":        "250",
					"withdrawRequestedAt": 0,
					"refundNonce":         "0",
				}}
			}
			return resp
		}
		return &x402.SettleResponse{Success: true, Transaction: "0xtx"}
	}
	return f, &accepted
}

func TestClaim_ClaimsTheRestWhenOnchainBalanceRoseAfterTheSnapshot(t *testing.T) {
	const network = "eip155:8453"
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	// Stored balance 250 is stale: the onchain balance is 1000 after a top-up this process never saw.
	capped, salt := seedClaimRow(t, s, network, "0a", "300", "250", "200")
	f, accepted := chainFacilitator(salt, capped, 1000)
	m := newManagerOn(s, f, network)

	if _, err := m.Claim(context.Background(), nil); err != nil {
		t.Fatalf("claim: %v", err)
	}
	if got := strings.Join(*accepted, ","); got != "250,300" {
		t.Fatalf("accepted totals = %q, want 250,300", got)
	}
	row, _ := s.GetSession(capped)
	if row == nil || row.TotalClaimed != "300" || row.Balance != "300" || row.ChargedCumulativeAmount != "300" {
		t.Fatalf("row after claim: %+v", row)
	}
	calls := f.settleCalls
	if _, err := m.Claim(context.Background(), nil); err != nil {
		t.Fatalf("second claim: %v", err)
	}
	if f.settleCalls != calls {
		t.Fatalf("second claim submitted %d batches, want 0", f.settleCalls-calls)
	}
}

func TestClaim_RejectedProbeResyncsQuietly(t *testing.T) {
	const network = "eip155:8453"
	s := NewBatchSettlementEvmScheme("0xreceiver", nil)
	capped, salt := seedClaimRow(t, s, network, "0a", "300", "250", "200")
	f, accepted := chainFacilitator(salt, capped, 250)
	m := newManagerOn(s, f, network)

	if _, err := m.Claim(context.Background(), nil); err != nil {
		t.Fatalf("a rejected probe must not fail the run: %v", err)
	}
	if got := strings.Join(*accepted, ","); got != "250" {
		t.Fatalf("accepted totals = %q, want 250", got)
	}
	row, _ := s.GetSession(capped)
	if row == nil || row.TotalClaimed != "250" || row.Balance != "250" || row.OnchainSyncedAt == 0 {
		t.Fatalf("row not resynced after the probe: %+v", row)
	}
	calls := f.settleCalls
	if _, err := m.Claim(context.Background(), nil); err != nil {
		t.Fatalf("second claim: %v", err)
	}
	if f.settleCalls != calls {
		t.Fatalf("second claim submitted %d batches, want 0", f.settleCalls-calls)
	}
}
