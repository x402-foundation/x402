package facilitator

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	gethtypes "github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/extensions/eip2612gassponsor"
	"github.com/x402-foundation/x402/go/v2/extensions/erc20approvalgassponsor"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	"github.com/x402-foundation/x402/go/v2/types"
)

// ─── Mock facilitator signer ────────────────────────────────────────────────

type mockFacilitatorSigner struct {
	addresses          []string
	readContractResult interface{}
	readContractError  error
	writeContractTx    string
	writeContractError error
	getCodeResult      []byte
	getCodeByAddress   map[string][]byte // per-address override; falls back to getCodeResult
	getCodeError       error
	getCodeErrorFor    map[string]error // per-address GetCode failure, checked before getCodeError
	verifyResult       bool
	verifyError        error
	receiptResult      *evm.TransactionReceipt
	receiptError       error
	// writeContractCalls counts WriteContract invocations, so pending-settlement
	// reconciliation tests can assert the fast path never re-broadcasts.
	writeContractCalls int
}

func newMockSigner(addresses ...string) *mockFacilitatorSigner {
	if len(addresses) == 0 {
		addresses = []string{testFacilitatorAddr}
	}
	return &mockFacilitatorSigner{
		addresses:       addresses,
		writeContractTx: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
		// Payer appears as a deployed contract so sig-recovery failures fall through to simulation
		getCodeResult: []byte{0x60, 0x60},
		receiptResult: &evm.TransactionReceipt{Status: evm.TxStatusSuccess, TxHash: "0xdeadbeef"},
	}
}

func (m *mockFacilitatorSigner) GetAddresses() []string { return m.addresses }

func (m *mockFacilitatorSigner) ReadContract(ctx context.Context, address string, abi []byte, functionName string, args ...interface{}) (interface{}, error) {
	if m.readContractError != nil {
		return nil, m.readContractError
	}
	return m.readContractResult, nil
}

func (m *mockFacilitatorSigner) VerifyTypedData(ctx context.Context, address string, domain evm.TypedDataDomain, types map[string][]evm.TypedDataField, primaryType string, message map[string]interface{}, signature []byte) (bool, error) {
	return m.verifyResult, m.verifyError
}

func (m *mockFacilitatorSigner) WriteContract(ctx context.Context, address string, abi []byte, functionName string, dataSuffix []byte, args ...interface{}) (string, error) {
	m.writeContractCalls++
	if m.writeContractError != nil {
		return "", m.writeContractError
	}
	return m.writeContractTx, nil
}

func (m *mockFacilitatorSigner) SendTransaction(ctx context.Context, to string, data []byte) (string, error) {
	return m.writeContractTx, m.writeContractError
}

func (m *mockFacilitatorSigner) WaitForTransactionReceipt(ctx context.Context, txHash string) (*evm.TransactionReceipt, error) {
	if m.receiptError != nil {
		return nil, m.receiptError
	}
	return m.receiptResult, nil
}

func (m *mockFacilitatorSigner) GetBalance(ctx context.Context, address string, tokenAddress string) (*big.Int, error) {
	return big.NewInt(999_000_000), nil
}

func (m *mockFacilitatorSigner) GetChainID(ctx context.Context) (*big.Int, error) {
	return big.NewInt(84532), nil
}

func (m *mockFacilitatorSigner) GetCode(ctx context.Context, address string) ([]byte, error) {
	if err, ok := m.getCodeErrorFor[strings.ToLower(address)]; ok {
		return nil, err
	}
	if m.getCodeError != nil {
		return nil, m.getCodeError
	}
	if code, ok := m.getCodeByAddress[strings.ToLower(address)]; ok {
		return code, nil
	}
	return m.getCodeResult, nil
}

// ─── Test addresses (valid 40-hex-char Ethereum addresses) ──────────────────

const (
	// All addresses are proper 0x + 40 hex chars
	testFacilitatorAddr = "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"
	testPayerAddr       = "0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"
	testPayToAddr       = "0xb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"
	testTokenAddr       = "0x036cbd53842c5426634e7929541ec2318f3dcf7e"
	testNetwork         = "eip155:84532"
	testAmount          = "1000"
	// 65-byte dummy hex signature (0x + 130 hex chars)
	dummySig = "0x" +
		"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" + // r (32 bytes)
		"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" + // s (32 bytes)
		"1b" // v = 27
)

func futureDeadline() string {
	return fmt.Sprintf("%d", time.Now().Unix()+300)
}

func pastTimestamp() string {
	return fmt.Sprintf("%d", time.Now().Unix()-600)
}

// buildValidUptoPayload constructs a syntactically valid UptoPermit2Payload.
// ECDSA recovery on the dummy sig will fail, but since the payer is mocked as
// a deployed contract (getCodeResult non-empty), verification falls through to
// simulation where readContractError controls the outcome.
func buildValidUptoPayload(facilitatorAddr string) *evm.UptoPermit2Payload {
	return &evm.UptoPermit2Payload{
		Signature: dummySig,
		Permit2Authorization: evm.UptoPermit2Authorization{
			From: testPayerAddr,
			Permitted: evm.Permit2TokenPermissions{
				Token:  testTokenAddr,
				Amount: testAmount,
			},
			Spender:  evm.X402UptoPermit2ProxyAddress,
			Nonce:    "12345",
			Deadline: futureDeadline(),
			Witness: evm.UptoPermit2Witness{
				To:          testPayToAddr,
				Facilitator: facilitatorAddr,
				ValidAfter:  pastTimestamp(),
			},
		},
	}
}

func buildValidPayload(facilitatorAddr string) types.PaymentPayload {
	p := buildValidUptoPayload(facilitatorAddr)
	return types.PaymentPayload{
		X402Version: 2,
		Payload:     p.ToMap(),
		Accepted: types.PaymentRequirements{
			Scheme:  evm.SchemeUpto,
			Network: testNetwork,
			Amount:  testAmount,
			Asset:   testTokenAddr,
			PayTo:   testPayToAddr,
		},
	}
}

func buildValidRequirements() types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:  evm.SchemeUpto,
		Network: testNetwork,
		Amount:  testAmount,
		Asset:   testTokenAddr,
		PayTo:   testPayToAddr,
	}
}

// ─── VerifyUptoPermit2 — asset contract validation ───────────────────────────

func TestVerifyUptoPermit2_AssetIsEOA(t *testing.T) {
	// When GetCode for the asset returns empty bytes, verify must reject with asset_not_deployed_contract.
	// Other tests share testTokenAddr but model it as deployed, and positive asset checks are cached
	// process-wide, so drop those entries to force a real GetCode here.
	evm.ResetAssetContractCache()

	signer := newMockSigner()
	signer.getCodeByAddress = map[string][]byte{
		strings.ToLower(testTokenAddr): {}, // token = EOA
	}
	p := buildValidUptoPayload(testFacilitatorAddr)
	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, evm.ErrAssetNotDeployedContract)
}

func TestVerifyUptoPermit2_AssetGetCodeRPCError(t *testing.T) {
	// An RPC error on GetCode must propagate as an internal error, not a 400.
	evm.ResetAssetContractCache()

	signer := newMockSigner()
	signer.getCodeError = fmt.Errorf("rpc: connection refused")
	p := buildValidUptoPayload(testFacilitatorAddr)
	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	if err == nil {
		t.Fatal("expected error on GetCode failure")
	}
	ve := &x402.VerifyError{}
	if errors.As(err, &ve) && ve.InvalidReason == evm.ErrAssetNotDeployedContract {
		t.Error("RPC error should not produce a 400 verify error; expected internal error")
	}
}

// ─── VerifyUptoPermit2 — input validation tests ──────────────────────────────

func TestVerifyUptoPermit2_SchemeMismatch_Payload(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	payload := buildValidPayload(testFacilitatorAddr)
	payload.Accepted.Scheme = "exact"

	_, err := VerifyUptoPermit2(context.Background(), signer, payload, buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrUptoInvalidScheme)
}

func TestVerifyUptoPermit2_SchemeMismatch_Requirements(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	payload := buildValidPayload(testFacilitatorAddr)
	req := buildValidRequirements()
	req.Scheme = "exact"

	_, err := VerifyUptoPermit2(context.Background(), signer, payload, req, p, nil, false)
	assertVerifyError(t, err, ErrUptoInvalidScheme)
}

func TestVerifyUptoPermit2_NetworkMismatch(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	payload := buildValidPayload(testFacilitatorAddr)
	payload.Accepted.Network = "eip155:8453"

	_, err := VerifyUptoPermit2(context.Background(), signer, payload, buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrUptoNetworkMismatch)
}

func TestVerifyUptoPermit2_InvalidSpender(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Spender = "0x0000000000000000000000000000000000000001"

	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrPermit2InvalidSpender)
}

func TestVerifyUptoPermit2_RecipientMismatch(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Witness.To = "0x0000000000000000000000000000000000000001"

	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrPermit2RecipientMismatch)
}

func TestVerifyUptoPermit2_FacilitatorMismatch(t *testing.T) {
	signer := newMockSigner(testFacilitatorAddr)
	// Witness references a different facilitator address
	p := buildValidUptoPayload("0x0000000000000000000000000000000000000001")

	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrUptoFacilitatorMismatch)
}

func TestVerifyUptoPermit2_FacilitatorMatch_CaseInsensitive(t *testing.T) {
	// Facilitator address is uppercase in signer but lowercase in witness — should still match
	upperFacilitator := "0xF1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1"
	lowerFacilitator := "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"
	signer := newMockSigner(upperFacilitator)

	p := buildValidUptoPayload(lowerFacilitator)
	// simulation should succeed (readContractError == nil)
	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(lowerFacilitator), buildValidRequirements(), p, nil, true)
	if err != nil {
		t.Fatalf("expected facilitator case-insensitive match to succeed, got: %v", err)
	}
}

func TestVerifyUptoPermit2_DeadlineExpired(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Deadline = "1000000000" // year 2001 — expired

	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrPermit2DeadlineExpired)
}

func TestVerifyUptoPermit2_NotYetValid(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Witness.ValidAfter = fmt.Sprintf("%d", time.Now().Unix()+9999)

	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrPermit2NotYetValid)
}

func TestVerifyUptoPermit2_AmountMismatch(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Permitted.Amount = "9999" // != requirements.Amount "1000"

	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrPermit2AmountMismatch)
}

func TestVerifyUptoPermit2_TokenMismatch(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Permitted.Token = "0x0000000000000000000000000000000000000001"

	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrPermit2TokenMismatch)
}

func TestVerifyUptoPermit2_InvalidSignatureHex(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Signature = "not-hex"

	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrInvalidSignatureFormat)
}

func TestVerifyUptoPermit2_InvalidSig_PayerIsEOA(t *testing.T) {
	// ECDSA recovery fails, payer has no contract code → invalid sig.
	// Asset (token) is a contract; only the payer is an EOA.
	signer := newMockSigner()
	signer.getCodeByAddress = map[string][]byte{
		strings.ToLower(testTokenAddr): {0x60, 0x60}, // token = deployed contract
		strings.ToLower(testPayerAddr): {},           // payer = EOA
	}

	p := buildValidUptoPayload(testFacilitatorAddr)
	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrPermit2InvalidSignature)
}

func TestVerifyUptoPermit2_PayerCodeLookupFailure_IsFailedToVerify(t *testing.T) {
	// A payer code lookup that fails decided nothing about the signature: it is an RPC failure,
	// not invalid_permit2_signature. The token lookup answers, so the asset check passes.
	evm.ResetAssetContractCache()

	signer := newMockSigner()
	signer.getCodeByAddress = map[string][]byte{
		strings.ToLower(testTokenAddr): {0x60, 0x60},
	}
	signer.getCodeErrorFor = map[string]error{
		strings.ToLower(testPayerAddr): errors.New("HTTP request failed. Status: 503"),
	}

	p := buildValidUptoPayload(testFacilitatorAddr)
	_, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	assertVerifyError(t, err, ErrPermit2FailedToVerifySignature)

	ve := &x402.VerifyError{}
	if errors.As(err, &ve) && ve.InvalidMessage != "payer signature lookup failed" {
		t.Errorf("expected the fixed message in InvalidMessage, got %q", ve.InvalidMessage)
	}
}

func TestVerifyUptoPermit2_SimulationDisabled_ReturnsValid(t *testing.T) {
	// Even though ECDSA recovery fails, payer is a contract → falls to simulation
	// Simulation is disabled → return valid immediately
	signer := newMockSigner()
	// getCodeResult is non-empty by default (contract)

	p := buildValidUptoPayload(testFacilitatorAddr)
	resp, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.IsValid {
		t.Error("expected valid when simulation is disabled")
	}
}

func TestVerifyUptoPermit2_SimulationSucceeds(t *testing.T) {
	// Payer is a contract, sim succeeds (readContractError nil) → valid
	signer := newMockSigner()

	p := buildValidUptoPayload(testFacilitatorAddr)
	resp, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, true)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.IsValid {
		t.Errorf("expected valid, got %s", resp.InvalidReason)
	}
	if resp.Payer != testPayerAddr {
		t.Errorf("expected payer %s, got %s", testPayerAddr, resp.Payer)
	}
}

func TestVerifyUptoPermit2_ViabilityCheck_FailOpenOnMulticallError(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	resp, err := VerifyUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, true)
	if err != nil {
		t.Fatalf("unexpected error in standard viability path: %v", err)
	}
	if !resp.IsValid {
		t.Errorf("expected valid when viability multicall succeeds, got %s", resp.InvalidReason)
	}
}

func TestVerifyUptoPermit2_WithEIP2612Extension_FromMismatch(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	payload := buildValidPayload(testFacilitatorAddr)

	// Attach EIP-2612 extension with wrong 'from'
	payload.Extensions = map[string]interface{}{
		eip2612gassponsor.EIP2612GasSponsoring.Key(): map[string]interface{}{
			"info": map[string]interface{}{
				"from":      "0x0000000000000000000000000000000000000001",
				"asset":     testTokenAddr,
				"spender":   evm.PERMIT2Address,
				"amount":    "115792089237316195423570985008687907853269984665640564039457584007913129639935",
				"nonce":     "0",
				"deadline":  futureDeadline(),
				"signature": dummySig,
				"version":   "1",
			},
		},
	}

	_, err := VerifyUptoPermit2(context.Background(), signer, payload, buildValidRequirements(), p, nil, true)
	if err == nil {
		t.Fatal("expected error from EIP-2612 from mismatch")
	}
	var ve *x402.VerifyError
	if !errors.As(err, &ve) {
		t.Fatalf("expected VerifyError, got %T: %v", err, err)
	}
	if ve.InvalidReason != "eip2612_from_mismatch" {
		t.Errorf("expected eip2612_from_mismatch, got %s", ve.InvalidReason)
	}
}

func TestVerifyUptoPermit2_WithEIP2612Extension_Valid_SimSucceeds(t *testing.T) {
	// When a valid EIP-2612 extension is present and simulation succeeds → valid
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	payload := buildValidPayload(testFacilitatorAddr)

	payload.Extensions = map[string]interface{}{
		eip2612gassponsor.EIP2612GasSponsoring.Key(): map[string]interface{}{
			"info": map[string]interface{}{
				"from":      testPayerAddr,
				"asset":     testTokenAddr,
				"spender":   evm.PERMIT2Address,
				"amount":    "115792089237316195423570985008687907853269984665640564039457584007913129639935",
				"nonce":     "0",
				"deadline":  futureDeadline(),
				"signature": dummySig,
				"version":   "1",
			},
		},
	}

	// readContract: first call is settleWithPermit sim (succeeds with nil error)
	resp, err := VerifyUptoPermit2(context.Background(), signer, payload, buildValidRequirements(), p, nil, true)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.IsValid {
		t.Errorf("expected valid, got %s", resp.InvalidReason)
	}
}

// ─── SettleUptoPermit2 tests ─────────────────────────────────────────────────

func TestSettleUptoPermit2_ZeroSettlement(t *testing.T) {
	signer := newMockSigner()
	signer.readContractResult = [4]byte{0x16, 0x26, 0xba, 0x7e} // EIP-1271: signature accepted
	p := buildValidUptoPayload(testFacilitatorAddr)
	payload := buildValidPayload(testFacilitatorAddr)

	req := buildValidRequirements()
	req.Amount = "0" // settle zero — no on-chain tx

	resp, err := SettleUptoPermit2(context.Background(), signer, payload, req, p, nil, false, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.Success {
		t.Errorf("expected success for zero settlement, got %s", resp.ErrorReason)
	}
	if resp.Transaction != "" {
		t.Errorf("expected empty txHash, got %s", resp.Transaction)
	}
	if resp.Amount != "0" {
		t.Errorf("expected Amount='0', got %q", resp.Amount)
	}
}

func TestSettleUptoPermit2_ExceedsPermittedAmount(t *testing.T) {
	signer := newMockSigner()
	p := buildValidUptoPayload(testFacilitatorAddr)
	payload := buildValidPayload(testFacilitatorAddr)

	req := buildValidRequirements()
	req.Amount = "99999" // more than permitted "1000"

	_, err := SettleUptoPermit2(context.Background(), signer, payload, req, p, nil, false, nil)
	assertSettleError(t, err, ErrUptoSettlementExceedsAmount)
}

func TestSettleUptoPermit2_FullAmount(t *testing.T) {
	signer := newMockSigner()
	resp, err := SettleUptoPermit2(
		context.Background(), signer,
		buildValidPayload(testFacilitatorAddr),
		buildValidRequirements(),
		buildValidUptoPayload(testFacilitatorAddr),
		nil,
		false,
		nil,
	)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.Success {
		t.Errorf("expected success, got %s", resp.ErrorReason)
	}
	if resp.Amount != testAmount {
		t.Errorf("expected Amount=%q, got %q", testAmount, resp.Amount)
	}
}

func TestSettleUptoPermit2_PartialAmount(t *testing.T) {
	signer := newMockSigner()
	req := buildValidRequirements()
	req.Amount = "500" // 500 of 1000 permitted

	resp, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), req, buildValidUptoPayload(testFacilitatorAddr), nil, false, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.Success {
		t.Errorf("expected success, got %s", resp.ErrorReason)
	}
	if resp.Amount != "500" {
		t.Errorf("expected Amount='500', got %q", resp.Amount)
	}
}

func TestSettleUptoPermit2_InvalidSettlementAmount(t *testing.T) {
	signer := newMockSigner()
	req := buildValidRequirements()
	req.Amount = "not-a-number"

	_, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), req, buildValidUptoPayload(testFacilitatorAddr), nil, false, nil)
	if err == nil {
		t.Fatal("expected error on invalid settlement amount")
	}
}

func TestSettleUptoPermit2_WriteContractFails(t *testing.T) {
	signer := newMockSigner()
	signer.writeContractError = errors.New("out of gas")

	_, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), buildValidUptoPayload(testFacilitatorAddr), nil, false, nil)
	if err == nil {
		t.Fatal("expected error on WriteContract failure")
	}
}

func TestSettleUptoPermit2_ReceiptStatusFailed(t *testing.T) {
	signer := newMockSigner()
	signer.receiptResult = &evm.TransactionReceipt{Status: evm.TxStatusFailed, TxHash: "0xfail"}

	_, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), buildValidUptoPayload(testFacilitatorAddr), nil, false, nil)
	assertSettleError(t, err, ErrUptoTransactionFailed)
}

func TestSettleUptoPermit2_ReceiptError(t *testing.T) {
	signer := newMockSigner()
	signer.receiptError = errors.New("timeout")

	resp, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), buildValidUptoPayload(testFacilitatorAddr), nil, false, nil)
	if err == nil {
		t.Fatalf("expected settlement_pending error, got success: %+v", resp)
	}
	assertSettleError(t, err, ErrSettlementPending)

	var se *x402.SettleError
	if !errors.As(err, &se) {
		t.Fatalf("expected *x402.SettleError, got %T: %v", err, err)
	}
	if se.Transaction == "" {
		t.Errorf("expected non-empty transaction hash preserved on settlement_pending")
	}
}

// ─── SettleUptoPermit2 — PendingSettlementStore fast path ───────────────────
//
// Mirrors the TS/Python upto pending-settlement test suites: a receipt-wait
// failure must populate the injected store keyed by the Permit2 signature,
// and a subsequent settle for the identical payload must hit that entry,
// skip verify/broadcast entirely, and reconcile against the already-
// broadcast transaction — using the SAME settlement-override amount, since
// the resource server's single retry resends the identical
// payload/requirements bytes (see settleWithPendingRetry in go/server.go).

func TestSettleUptoPermit2_PendingSettlementStore_CacheMissSuccessLeavesNoEntry(t *testing.T) {
	signer := newMockSigner()
	store := x402.NewInMemoryPendingSettlementStore()
	p := buildValidUptoPayload(testFacilitatorAddr)

	resp, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false, store)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.Success {
		t.Fatalf("expected success, got %s", resp.ErrorReason)
	}

	if _, ok, _ := store.Get(context.Background(), p.Signature); ok {
		t.Error("successful settlement must not leave a pending entry")
	}
}

func TestSettleUptoPermit2_PendingSettlementStore_CacheMissReceiptFailurePopulatesStore(t *testing.T) {
	signer := newMockSigner()
	signer.receiptError = errors.New("timeout")
	store := x402.NewInMemoryPendingSettlementStore()
	p := buildValidUptoPayload(testFacilitatorAddr)

	_, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false, store)
	assertSettleError(t, err, ErrSettlementPending)

	txHash, ok, _ := store.Get(context.Background(), p.Signature)
	if !ok {
		t.Fatal("receipt-wait failure must populate the pending-settlement store")
	}
	if txHash != signer.writeContractTx {
		t.Errorf("expected stored tx hash %q, got %q", signer.writeContractTx, txHash)
	}
}

func TestSettleUptoPermit2_PendingSettlementStore_CacheHitReconcilesWithoutRebroadcast(t *testing.T) {
	signer := newMockSigner() // receipt wait now succeeds
	store := x402.NewInMemoryPendingSettlementStore()
	p := buildValidUptoPayload(testFacilitatorAddr)
	priorTxHash := "0xabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcd"
	if err := store.Set(context.Background(), p.Signature, priorTxHash); err != nil {
		t.Fatalf("store.Set: %v", err)
	}

	resp, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false, store)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.Success || resp.Transaction != priorTxHash {
		t.Fatalf("expected reconciled success with tx %q, got success=%v tx=%q reason=%s",
			priorTxHash, resp.Success, resp.Transaction, resp.ErrorReason)
	}
	if resp.Amount != testAmount {
		t.Errorf("reconciled response must report the settled Amount like the normal broadcast path does, got %q want %q",
			resp.Amount, testAmount)
	}
	if signer.writeContractCalls != 0 {
		t.Errorf("reconciliation fast path must never re-broadcast, got %d WriteContract calls", signer.writeContractCalls)
	}

	if _, ok, _ := store.Get(context.Background(), p.Signature); ok {
		t.Error("successful reconciliation must clear the pending entry")
	}
}

func TestSettleUptoPermit2_PendingSettlementStore_CacheHitStillPendingReturnsAgainWithoutRebroadcast(t *testing.T) {
	signer := newMockSigner()
	signer.receiptError = errors.New("still pending")
	store := x402.NewInMemoryPendingSettlementStore()
	p := buildValidUptoPayload(testFacilitatorAddr)
	priorTxHash := "0xabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcd"
	if err := store.Set(context.Background(), p.Signature, priorTxHash); err != nil {
		t.Fatalf("store.Set: %v", err)
	}

	_, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), p, nil, false, store)
	assertSettleError(t, err, ErrSettlementPending)
	if signer.writeContractCalls != 0 {
		t.Errorf("reconciliation fast path must never re-broadcast, got %d WriteContract calls", signer.writeContractCalls)
	}

	txHash, ok, _ := store.Get(context.Background(), p.Signature)
	if !ok || txHash != priorTxHash {
		t.Errorf("expected pending entry to persist with tx %q, got ok=%v tx=%q", priorTxHash, ok, txHash)
	}
}

func TestSettleUptoPermit2_PendingSettlementStore_NilStoreDisablesFastPath(t *testing.T) {
	signer := newMockSigner()
	resp, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), buildValidUptoPayload(testFacilitatorAddr), nil, false, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.Success {
		t.Errorf("expected success, got %s", resp.ErrorReason)
	}
}

// mockErc20ApprovalSigner wraps mockFacilitatorSigner with SendTransactions to satisfy
// erc20approvalgassponsor.Erc20ApprovalGasSponsoringSigner for the ERC-20 approval branch.
type mockErc20ApprovalSigner struct {
	*mockFacilitatorSigner
	sendTxHashes []string
	sendTxErr    error
}

func (m *mockErc20ApprovalSigner) SendTransactions(ctx context.Context, transactions []erc20approvalgassponsor.TransactionRequest) ([]string, error) {
	return m.sendTxHashes, m.sendTxErr
}

func erc20ApprovalSettleCtx(sendTxHashes []string, receiptErr error) (*x402.FacilitatorContext, types.PaymentPayload) {
	extMock := newMockSigner()
	extMock.receiptError = receiptErr
	ext := &erc20approvalgassponsor.Erc20ApprovalFacilitatorExtension{
		Signer: &mockErc20ApprovalSigner{
			mockFacilitatorSigner: extMock,
			sendTxHashes:          sendTxHashes,
		},
	}
	facilCtx := x402.NewFacilitatorContext(map[string]x402.FacilitatorExtension{
		erc20approvalgassponsor.ERC20ApprovalGasSponsoring.Key(): ext,
	})
	payload := buildValidPayload(testFacilitatorAddr)
	payload.Extensions = map[string]interface{}{
		erc20approvalgassponsor.ERC20ApprovalGasSponsoring.Key(): map[string]interface{}{
			"info": &erc20approvalgassponsor.Info{
				From:              testPayerAddr,
				Asset:             testTokenAddr,
				Spender:           evm.PERMIT2Address,
				Amount:            testAmount,
				SignedTransaction: "0x02",
				Version:           erc20approvalgassponsor.ERC20ApprovalGasSponsoringVersion,
			},
		},
	}
	return facilCtx, payload
}

func TestSettleUptoPermit2_ERC20ApprovalIncompleteHashesFailTerminally(t *testing.T) {
	facilCtx, payload := erc20ApprovalSettleCtx([]string{"0xapproval"}, nil)

	_, err := SettleUptoPermit2(context.Background(), newMockSigner(), payload, buildValidRequirements(), buildValidUptoPayload(testFacilitatorAddr), facilCtx, false, nil)
	if err == nil {
		t.Fatal("expected error when extension signer returns incomplete transaction hashes")
	}
	assertSettleError(t, err, ErrErc20ApprovalBroadcastFailed)

	var se *x402.SettleError
	if !errors.As(err, &se) {
		t.Fatalf("expected *x402.SettleError, got %T: %v", err, err)
	}
	if se.Transaction != "" {
		t.Errorf("expected empty transaction hash, got %q", se.Transaction)
	}
}

// A signer that reports success without a usable hash must be terminal: settlement_pending is
// only meaningful when the caller receives the broadcast hash to reconcile with.
func TestSettleUptoPermit2_InvalidBroadcastHashIsTerminal(t *testing.T) {
	signer := newMockSigner()
	signer.writeContractTx = "0xnothash"
	signer.receiptError = errors.New("timeout")

	_, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), buildValidUptoPayload(testFacilitatorAddr), nil, false, nil)
	if err == nil {
		t.Fatal("expected error when the signer returns an invalid transaction hash")
	}
	assertSettleError(t, err, ErrUptoTransactionFailed)

	var se *x402.SettleError
	if !errors.As(err, &se) {
		t.Fatalf("expected *x402.SettleError, got %T: %v", err, err)
	}
	if se.Transaction != "" {
		t.Errorf("expected empty transaction hash, got %q", se.Transaction)
	}
}

func TestSettleUptoPermit2_ERC20ApprovalAtomicBundleSingleHashSucceeds(t *testing.T) {
	bundleHash := "0x" + strings.Repeat("ef", 32)
	facilCtx, payload := erc20ApprovalSettleCtx([]string{bundleHash}, nil)

	resp, err := SettleUptoPermit2(context.Background(), newMockSigner(), payload, buildValidRequirements(), buildValidUptoPayload(testFacilitatorAddr), facilCtx, false, nil)
	if err != nil {
		t.Fatalf("expected success with a single bundled hash, got error: %v", err)
	}
	if resp.Transaction != bundleHash {
		t.Fatalf("expected transaction %q, got %q", bundleHash, resp.Transaction)
	}
}

func TestSettleUptoPermit2_ERC20ApprovalExtensionReceiptWaitFailureReturnsSettlementPending(t *testing.T) {
	settleHash := "0x" + strings.Repeat("ef", 32)
	facilCtx, payload := erc20ApprovalSettleCtx(
		[]string{"0x" + strings.Repeat("11", 32), settleHash},
		errors.New("rpc: timeout waiting for receipt"),
	)

	resp, err := SettleUptoPermit2(context.Background(), newMockSigner(), payload, buildValidRequirements(), buildValidUptoPayload(testFacilitatorAddr), facilCtx, false, nil)
	if err == nil {
		t.Fatalf("expected settlement_pending error, got success: %+v", resp)
	}
	assertSettleError(t, err, ErrSettlementPending)

	var se *x402.SettleError
	if !errors.As(err, &se) {
		t.Fatalf("expected *x402.SettleError, got %T: %v", err, err)
	}
	if se.Transaction != settleHash {
		t.Fatalf("expected transaction %q preserved despite receipt-wait failure, got %q", settleHash, se.Transaction)
	}
}

func TestSettleUptoPermit2_VerifyFails_EOAPayer(t *testing.T) {
	// Payer is EOA → sig verify fails → settle re-verify returns invalid
	signer := newMockSigner()
	signer.getCodeResult = []byte{} // EOA

	_, err := SettleUptoPermit2(context.Background(), signer, buildValidPayload(testFacilitatorAddr), buildValidRequirements(), buildValidUptoPayload(testFacilitatorAddr), nil, false, nil)
	if err == nil {
		t.Fatal("expected error when verify fails during settle")
	}
}

func TestSettleUptoPermit2_WithEIP2612_ZeroSettlement(t *testing.T) {
	// EIP-2612 extension present but settlement is zero — should skip on-chain tx
	signer := newMockSigner()
	signer.readContractResult = [4]byte{0x16, 0x26, 0xba, 0x7e} // EIP-1271: signature accepted
	p := buildValidUptoPayload(testFacilitatorAddr)
	payload := buildValidPayload(testFacilitatorAddr)
	payload.Extensions = map[string]interface{}{
		eip2612gassponsor.EIP2612GasSponsoring.Key(): map[string]interface{}{
			"info": map[string]interface{}{
				"from":      testPayerAddr,
				"asset":     testTokenAddr,
				"spender":   evm.PERMIT2Address,
				"amount":    "115792089237316195423570985008687907853269984665640564039457584007913129639935",
				"nonce":     "0",
				"deadline":  futureDeadline(),
				"signature": dummySig,
				"version":   "1",
			},
		},
	}

	req := buildValidRequirements()
	req.Amount = "0"

	resp, err := SettleUptoPermit2(context.Background(), signer, payload, req, p, nil, false, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.Success || resp.Amount != "0" {
		t.Errorf("expected zero-settlement success, got success=%v amount=%q", resp.Success, resp.Amount)
	}
}

// ─── BuildUptoPermit2SettleArgs tests ────────────────────────────────────────

func TestBuildUptoPermit2SettleArgs_Success(t *testing.T) {
	p := buildValidUptoPayload(testFacilitatorAddr)
	settlement := big.NewInt(500)

	args, err := BuildUptoPermit2SettleArgs(p, settlement)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if args.SettlementAmount.Cmp(settlement) != 0 {
		t.Errorf("expected settlementAmount=%s, got %s", settlement, args.SettlementAmount)
	}
	if args.Permit.Permitted.Amount.String() != testAmount {
		t.Errorf("expected permitted amount=%s, got %s", testAmount, args.Permit.Permitted.Amount)
	}
	// Witness.Facilitator should be the facilitator address
	expectedFacilitator := args.Witness.Facilitator.Hex()
	if expectedFacilitator == "0x0000000000000000000000000000000000000000" {
		t.Error("facilitator address should not be zero")
	}
}

func TestBuildUptoPermit2SettleArgs_InvalidPermittedAmount(t *testing.T) {
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Permitted.Amount = "not-a-number"

	_, err := BuildUptoPermit2SettleArgs(p, big.NewInt(1))
	if err == nil {
		t.Fatal("expected error on invalid permitted amount")
	}
}

func TestBuildUptoPermit2SettleArgs_InvalidNonce(t *testing.T) {
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Nonce = "not-a-nonce"

	_, err := BuildUptoPermit2SettleArgs(p, big.NewInt(1))
	if err == nil {
		t.Fatal("expected error on invalid nonce")
	}
}

func TestBuildUptoPermit2SettleArgs_InvalidDeadline(t *testing.T) {
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Deadline = "not-a-deadline"

	_, err := BuildUptoPermit2SettleArgs(p, big.NewInt(1))
	if err == nil {
		t.Fatal("expected error on invalid deadline")
	}
}

func TestBuildUptoPermit2SettleArgs_InvalidValidAfter(t *testing.T) {
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Witness.ValidAfter = "not-a-timestamp"

	_, err := BuildUptoPermit2SettleArgs(p, big.NewInt(1))
	if err == nil {
		t.Fatal("expected error on invalid validAfter")
	}
}

func TestBuildUptoPermit2SettleArgs_InvalidSignature(t *testing.T) {
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Signature = "not-hex"

	_, err := BuildUptoPermit2SettleArgs(p, big.NewInt(1))
	if err == nil {
		t.Fatal("expected error on invalid signature hex")
	}
}

// ─── validateEip2612PermitForPayment tests ───────────────────────────────────

func TestValidateEip2612PermitForPayment_Valid(t *testing.T) {
	info := makeValidEip2612Info(testPayerAddr, testTokenAddr)
	if got := validateEip2612PermitForPayment(info, testPayerAddr, testTokenAddr); got != "" {
		t.Errorf("expected valid, got: %s", got)
	}
}

func TestValidateEip2612PermitForPayment_FromMismatch(t *testing.T) {
	info := makeValidEip2612Info(testPayerAddr, testTokenAddr)
	info.From = "0x0000000000000000000000000000000000000001"
	if got := validateEip2612PermitForPayment(info, testPayerAddr, testTokenAddr); got != "eip2612_from_mismatch" {
		t.Errorf("expected eip2612_from_mismatch, got: %s", got)
	}
}

func TestValidateEip2612PermitForPayment_AssetMismatch(t *testing.T) {
	info := makeValidEip2612Info(testPayerAddr, testTokenAddr)
	info.Asset = "0x0000000000000000000000000000000000000001"
	if got := validateEip2612PermitForPayment(info, testPayerAddr, testTokenAddr); got != "eip2612_asset_mismatch" {
		t.Errorf("expected eip2612_asset_mismatch, got: %s", got)
	}
}

func TestValidateEip2612PermitForPayment_WrongSpender(t *testing.T) {
	info := makeValidEip2612Info(testPayerAddr, testTokenAddr)
	info.Spender = "0x0000000000000000000000000000000000000001"
	if got := validateEip2612PermitForPayment(info, testPayerAddr, testTokenAddr); got != "eip2612_spender_not_permit2" {
		t.Errorf("expected eip2612_spender_not_permit2, got: %s", got)
	}
}

func TestValidateEip2612PermitForPayment_ExpiredDeadline(t *testing.T) {
	info := makeValidEip2612Info(testPayerAddr, testTokenAddr)
	info.Deadline = "1000000000" // 2001
	if got := validateEip2612PermitForPayment(info, testPayerAddr, testTokenAddr); got != "eip2612_deadline_expired" {
		t.Errorf("expected eip2612_deadline_expired, got: %s", got)
	}
}

func TestValidateEip2612PermitForPayment_MaxDeadline(t *testing.T) {
	info := makeValidEip2612Info(testPayerAddr, testTokenAddr)
	info.Deadline = "115792089237316195423570985008687907853269984665640564039457584007913129639935"
	if got := validateEip2612PermitForPayment(info, testPayerAddr, testTokenAddr); got != "" {
		t.Errorf("expected valid, got: %s", got)
	}
}

// makeValidEip2612Info creates a well-formed EIP-2612 info for testing.
func makeValidEip2612Info(from, asset string) *eip2612gassponsor.Info {
	return &eip2612gassponsor.Info{
		From:      from,
		Asset:     asset,
		Spender:   evm.PERMIT2Address,
		Amount:    "115792089237316195423570985008687907853269984665640564039457584007913129639935",
		Nonce:     "0",
		Deadline:  futureDeadline(),
		Signature: dummySig,
		Version:   "1",
	}
}

// ─── splitEip2612Signature tests ─────────────────────────────────────────────

func TestSplitEip2612Signature_Valid(t *testing.T) {
	sig := "0x" +
		"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" + // r (32 bytes)
		"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" + // s (32 bytes)
		"1c" // v = 28

	v, r, s, err := splitEip2612Signature(sig)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if v != 28 {
		t.Errorf("expected v=28, got %d", v)
	}
	for i, b := range r {
		if b != 0xaa {
			t.Fatalf("r[%d] expected 0xaa, got 0x%02x", i, b)
		}
	}
	for i, b := range s {
		if b != 0xbb {
			t.Fatalf("s[%d] expected 0xbb, got 0x%02x", i, b)
		}
	}
}

func TestSplitEip2612Signature_TooShort(t *testing.T) {
	if _, _, _, err := splitEip2612Signature("0xaabb"); err == nil {
		t.Fatal("expected error for short signature")
	}
}

func TestSplitEip2612Signature_InvalidHex(t *testing.T) {
	if _, _, _, err := splitEip2612Signature("not-hex"); err == nil {
		t.Fatal("expected error for non-hex input")
	}
}

// ─── parseUptoPermit2Error tests ─────────────────────────────────────────────

func TestParseUptoPermit2Error(t *testing.T) {
	cases := []struct {
		msg      string
		expected string
	}{
		{"Permit2612AmountMismatch blah", ErrPermit2612AmountMismatch},
		{"execution reverted: InvalidAmount", ErrPermit2InvalidAmount},
		{"execution reverted: InvalidDestination", ErrPermit2InvalidDestination},
		{"execution reverted: InvalidOwner", ErrPermit2InvalidOwner},
		{"execution reverted: PaymentTooEarly", ErrPermit2PaymentTooEarly},
		{"execution reverted: InvalidSignature", ErrPermit2InvalidSignature},
		{"execution reverted: SignatureExpired", ErrPermit2InvalidSignature},
		{"execution reverted: InvalidNonce", ErrPermit2InvalidNonce},
		{"erc20_approval_tx_failed: something", ErrErc20ApprovalBroadcastFailed},
		{"execution reverted: AmountExceedsPermitted", ErrUptoAmountExceedsPermitted},
		{"execution reverted: UnauthorizedFacilitator", ErrUptoUnauthorizedFacilitator},
		{"unknown revert reason", ErrUptoTransactionFailed},
	}

	for _, tc := range cases {
		t.Run(tc.msg, func(t *testing.T) {
			got := parseUptoPermit2Error(errors.New(tc.msg))
			if got != tc.expected {
				t.Errorf("expected %s, got %s", tc.expected, got)
			}
		})
	}
}

// ─── UptoEvmScheme wrapper tests ─────────────────────────────────────────────

func TestUptoEvmScheme_Scheme(t *testing.T) {
	if s := NewUptoEvmScheme(newMockSigner(), nil).Scheme(); s != evm.SchemeUpto {
		t.Errorf("expected %q, got %q", evm.SchemeUpto, s)
	}
}

func TestUptoEvmScheme_CaipFamily(t *testing.T) {
	if cf := NewUptoEvmScheme(newMockSigner(), nil).CaipFamily(); cf != "eip155:*" {
		t.Errorf("expected eip155:*, got %s", cf)
	}
}

func TestUptoEvmScheme_GetExtra_ReturnsFacilitatorAddress(t *testing.T) {
	s := NewUptoEvmScheme(newMockSigner(testFacilitatorAddr), nil)
	extra := s.GetExtra(x402.Network(testNetwork))
	if extra == nil {
		t.Fatal("expected extra, got nil")
	}
	if extra["facilitatorAddress"] != testFacilitatorAddr {
		t.Errorf("expected facilitatorAddress=%s, got %v", testFacilitatorAddr, extra["facilitatorAddress"])
	}
}

func TestUptoEvmScheme_GetExtra_NoAddresses(t *testing.T) {
	s := NewUptoEvmScheme(&mockFacilitatorSigner{addresses: []string{}}, nil)
	if extra := s.GetExtra(x402.Network(testNetwork)); extra != nil {
		t.Errorf("expected nil extra with no addresses, got %v", extra)
	}
}

func TestUptoEvmScheme_GetExtra_MultipleAddresses_UsesOneFromPool(t *testing.T) {
	addr1 := "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	addr2 := "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	pool := map[string]bool{addr1: true, addr2: true}
	s := NewUptoEvmScheme(newMockSigner(addr1, addr2), nil)
	extra := s.GetExtra(x402.Network(testNetwork))
	got, ok := extra["facilitatorAddress"].(string)
	if !ok || !pool[got] {
		t.Errorf("expected one of pool addresses, got %v", extra["facilitatorAddress"])
	}
}

func TestUptoEvmScheme_GetSigners(t *testing.T) {
	s := NewUptoEvmScheme(newMockSigner(testFacilitatorAddr), nil)
	signers := s.GetSigners(x402.Network(testNetwork))
	if len(signers) != 1 || signers[0] != testFacilitatorAddr {
		t.Errorf("unexpected signers: %v", signers)
	}
}

func TestUptoEvmScheme_Config_DefaultSimulateInSettle(t *testing.T) {
	s := NewUptoEvmScheme(newMockSigner(), nil)
	if s.config.SimulateInSettle {
		t.Error("default SimulateInSettle should be false")
	}
}

func TestUptoEvmScheme_Config_CustomSimulateInSettle(t *testing.T) {
	s := NewUptoEvmScheme(newMockSigner(), &UptoEvmSchemeConfig{SimulateInSettle: true})
	if !s.config.SimulateInSettle {
		t.Error("expected SimulateInSettle=true from config")
	}
}

func TestUptoEvmScheme_Verify_UnsupportedPayload(t *testing.T) {
	s := NewUptoEvmScheme(newMockSigner(), nil)
	payload := types.PaymentPayload{
		X402Version: 2,
		Payload:     map[string]interface{}{"authorization": map[string]interface{}{"from": testPayerAddr}},
		Accepted:    buildValidRequirements(),
	}
	if _, err := s.Verify(context.Background(), payload, buildValidRequirements(), nil); err == nil {
		t.Fatal("expected error for EIP-3009 payload passed to upto scheme")
	}
}

func TestUptoEvmScheme_Settle_UnsupportedPayload(t *testing.T) {
	s := NewUptoEvmScheme(newMockSigner(), nil)
	payload := types.PaymentPayload{
		X402Version: 2,
		Payload:     map[string]interface{}{"authorization": map[string]interface{}{}},
		Accepted:    buildValidRequirements(),
	}
	if _, err := s.Settle(context.Background(), payload, buildValidRequirements(), nil); err == nil {
		t.Fatal("expected error for unsupported payload in settle")
	}
}

func TestUptoEvmScheme_Verify_Valid(t *testing.T) {
	signer := newMockSigner()
	s := NewUptoEvmScheme(signer, nil)

	p := buildValidUptoPayload(testFacilitatorAddr)
	payload := types.PaymentPayload{
		X402Version: 2,
		Payload:     p.ToMap(),
		Accepted:    buildValidRequirements(),
	}

	resp, err := s.Verify(context.Background(), payload, buildValidRequirements(), nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.IsValid {
		t.Errorf("expected valid, got %s", resp.InvalidReason)
	}
}

func TestUptoEvmScheme_Settle_Valid(t *testing.T) {
	signer := newMockSigner()
	s := NewUptoEvmScheme(signer, nil)

	p := buildValidUptoPayload(testFacilitatorAddr)
	payload := types.PaymentPayload{
		X402Version: 2,
		Payload:     p.ToMap(),
		Accepted:    buildValidRequirements(),
	}

	resp, err := s.Settle(context.Background(), payload, buildValidRequirements(), nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !resp.Success {
		t.Errorf("expected success, got %s", resp.ErrorReason)
	}
	if resp.Amount != testAmount {
		t.Errorf("expected Amount=%q, got %q", testAmount, resp.Amount)
	}
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

func assertVerifyError(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected error %q, got nil", want)
	}
	var ve *x402.VerifyError
	if !errors.As(err, &ve) {
		t.Fatalf("expected *x402.VerifyError, got %T: %v", err, err)
	}
	if ve.InvalidReason != want {
		t.Errorf("expected InvalidReason=%q, got %q", want, ve.InvalidReason)
	}
}

func assertSettleError(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected error %q, got nil", want)
	}
	var se *x402.SettleError
	if !errors.As(err, &se) {
		t.Fatalf("expected *x402.SettleError, got %T: %v", err, err)
	}
	if se.ErrorReason != want {
		t.Errorf("expected ErrorReason=%q, got %q", want, se.ErrorReason)
	}
}

// All chain interactions are synthetic; authorization hashing and approval
// transaction decoding/signature recovery still use the real SDK implementations.
type chargeSimulationSigner struct {
	*mockFacilitatorSigner
	t               *testing.T
	balance         *big.Int
	allowance       *big.Int
	ethBalance      *big.Int
	expectedHash    [32]byte
	function        string
	prerequisites   bool
	forceFailure    bool
	approval        string
	signatureCalls  int
	signatureResult [4]byte
	signatureError  error
	multicalls      int
	simulated       []int64
	broadcast       []int64
}

func (s *chargeSimulationSigner) charge(function string, args []interface{}) *big.Int {
	s.t.Helper()
	if function != s.function {
		s.t.Fatalf("contract function = %s, want %s", function, s.function)
	}
	index := 1
	if function == evm.FunctionSettleWithPermit {
		index = 2
	}
	return args[index].(*big.Int)
}

func (s *chargeSimulationSigner) simulate(amount *big.Int) error {
	s.simulated = append(s.simulated, amount.Int64())
	if s.forceFailure || amount.Cmp(s.balance) > 0 {
		return errors.New("synthetic execution revert")
	}
	return nil
}

func (s *chargeSimulationSigner) ReadContract(ctx context.Context, address string, abi []byte, function string, args ...interface{}) (interface{}, error) {
	switch function {
	case "isValidSignature":
		s.signatureCalls++
		if args[0] != s.expectedHash {
			s.t.Fatal("signature verification changed the signed authorization")
		}
		return s.signatureResult, s.signatureError
	case evm.FunctionSettle, evm.FunctionSettleWithPermit:
		return nil, s.simulate(s.charge(function, args))
	case evm.FunctionTryAggregate:
		s.multicalls++
		third := s.allowance
		if s.prerequisites {
			third = s.ethBalance
		}
		// ABI words for PERMIT2(), balanceOf(), and allowance() or getEthBalance().
		return []struct {
			Success    bool
			ReturnData []byte
		}{
			{true, common.LeftPadBytes(common.HexToAddress(evm.PERMIT2Address).Bytes(), 32)},
			{true, s.balance.FillBytes(make([]byte, 32))},
			{true, third.FillBytes(make([]byte, 32))},
		}, nil
	default:
		s.t.Fatalf("unexpected synthetic contract read: %s", function)
		return nil, nil
	}
}

func (s *chargeSimulationSigner) WriteContract(ctx context.Context, address string, abi []byte, function string, suffix []byte, args ...interface{}) (string, error) {
	amount := s.charge(function, args)
	s.broadcast = append(s.broadcast, amount.Int64())
	if amount.Cmp(s.balance) > 0 {
		return "", errors.New("synthetic transfer exceeds balance")
	}
	return s.mockFacilitatorSigner.WriteContract(ctx, address, abi, function, suffix, args...)
}

// Separate types exercise signers both with and without the optional simulator.
type chargeApprovalSigner struct{ *chargeSimulationSigner }

func (s *chargeApprovalSigner) settleCall(requests []erc20approvalgassponsor.TransactionRequest) *erc20approvalgassponsor.WriteContractCall {
	s.t.Helper()
	if len(requests) != 2 || requests[0].Serialized != s.approval || requests[1].Call == nil {
		s.t.Fatalf("expected signed approval followed by settlement, got %+v", requests)
	}
	return requests[1].Call
}

func (s *chargeApprovalSigner) SendTransactions(ctx context.Context, requests []erc20approvalgassponsor.TransactionRequest) ([]string, error) {
	call := s.settleCall(requests)
	hash, err := s.WriteContract(ctx, call.Address, call.ABI, call.Function, call.DataSuffix, call.Args...)
	return []string{hash}, err
}

type chargeApprovalSimulator struct{ *chargeApprovalSigner }

func (s *chargeApprovalSimulator) SimulateTransactions(_ context.Context, requests []erc20approvalgassponsor.TransactionRequest) (bool, error) {
	call := s.settleCall(requests)
	err := s.simulate(s.charge(call.Function, call.Args))
	return err == nil, err
}

func newChargeSimulation(t *testing.T, path string) (*chargeSimulationSigner, types.PaymentPayload, types.PaymentRequirements, *x402.FacilitatorContext) {
	t.Helper()
	evm.ResetAssetContractCache()
	p := buildValidUptoPayload(testFacilitatorAddr)
	p.Permit2Authorization.Permitted.Amount = "1000000"
	// Use a full-length token address for the signed ERC20 approval validator.
	token := "0xeED520980fC7C7B4eB379B96d61CEdea2423005a"
	p.Permit2Authorization.Permitted.Token = token
	payload := buildValidPayload(testFacilitatorAddr)
	payload.Accepted.Amount = "1000000"
	payload.Accepted.Asset = token
	requirements := buildValidRequirements()
	requirements.Amount = "300000"
	requirements.Asset = token
	s := &chargeSimulationSigner{
		mockFacilitatorSigner: newMockSigner(), t: t,
		balance: big.NewInt(400_000), allowance: big.NewInt(400_000),
		ethBalance: big.NewInt(1_000_000_000_000_000_000), function: evm.FunctionSettle,
		signatureResult: [4]byte{0x16, 0x26, 0xba, 0x7e},
	}
	var facilCtx *x402.FacilitatorContext
	chainID := big.NewInt(84532)
	if path == "eip2612" {
		s.function = evm.FunctionSettleWithPermit
		payload.Extensions = map[string]interface{}{
			eip2612gassponsor.EIP2612GasSponsoring.Key(): map[string]interface{}{"info": map[string]interface{}{
				"from": p.Permit2Authorization.From, "asset": token, "spender": evm.PERMIT2Address,
				"amount": evm.MaxUint256().String(), "nonce": "0", "deadline": futureDeadline(),
				"signature": dummySig, "version": "1",
			}},
		}
	}
	if path == "erc20_batch" || path == "erc20_prerequisites" {
		// Public, deterministic test key; never used outside this synthetic fixture.
		key, err := crypto.HexToECDSA(strings.Repeat("01", 32))
		if err != nil {
			t.Fatal(err)
		}
		p.Permit2Authorization.From = crypto.PubkeyToAddress(key.PublicKey).Hex()
		data := append([]byte{0x09, 0x5e, 0xa7, 0xb3}, common.LeftPadBytes(common.HexToAddress(evm.PERMIT2Address).Bytes(), 32)...)
		data = append(data, evm.MaxUint256().FillBytes(make([]byte, 32))...)
		to := common.HexToAddress(token)
		tx, err := gethtypes.SignTx(gethtypes.NewTx(&gethtypes.DynamicFeeTx{
			ChainID: chainID, GasTipCap: big.NewInt(1), GasFeeCap: big.NewInt(2),
			Gas: evm.ERC20ApproveGasLimit, To: &to, Value: big.NewInt(0), Data: data,
		}), gethtypes.LatestSignerForChainID(chainID), key)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := tx.MarshalBinary()
		if err != nil {
			t.Fatal(err)
		}
		s.approval = common.Bytes2Hex(raw)
		s.approval = "0x" + s.approval
		payload.Extensions = map[string]interface{}{
			erc20approvalgassponsor.ERC20ApprovalGasSponsoring.Key(): map[string]interface{}{"info": map[string]interface{}{
				"from": p.Permit2Authorization.From, "asset": token, "spender": evm.PERMIT2Address,
				"amount": evm.MaxUint256().String(), "signedTransaction": s.approval, "version": "1",
			}},
		}
		s.prerequisites = path == "erc20_prerequisites"
		var extensionSigner erc20approvalgassponsor.Erc20ApprovalGasSponsoringSigner = &chargeApprovalSigner{s}
		if !s.prerequisites {
			extensionSigner = &chargeApprovalSimulator{&chargeApprovalSigner{s}}
		}
		ext := &erc20approvalgassponsor.Erc20ApprovalFacilitatorExtension{Signer: extensionSigner}
		facilCtx = x402.NewFacilitatorContext(map[string]x402.FacilitatorExtension{ext.Key(): ext})
	}
	hash, err := evm.HashUptoPermit2Authorization(p.Permit2Authorization, chainID)
	if err != nil {
		t.Fatal(err)
	}
	copy(s.expectedHash[:], hash)
	payload.Payload = p.ToMap()
	return s, payload, requirements, facilCtx
}

func TestUptoSettleSimulationUsesActualCharge(t *testing.T) {
	for _, path := range []string{"plain", "eip2612", "erc20_batch", "erc20_prerequisites"} {
		t.Run(path, func(t *testing.T) {
			for _, tc := range []struct {
				name       string
				amount     string
				balance    int64
				wantReason string
				disabled   bool
			}{
				{name: "partial_charge_covered", amount: "300000", balance: 400_000},
				{name: "exact_balance", amount: "300000", balance: 300_000},
				{name: "full_ceiling", amount: "1000000", balance: 1_000_000},
				{name: "insufficient_balance", amount: "300000", balance: 299_999, wantReason: ErrPermit2InsufficientBalance},
				{name: "zero_without_funds", amount: "0", balance: 0},
				{name: "over_ceiling_without_funds", amount: "1000001", balance: 0, wantReason: ErrUptoSettlementExceedsAmount},
				{name: "negative", amount: "-1", balance: 400_000, wantReason: ErrUptoInvalidPayload},
				{name: "malformed", amount: "invalid", balance: 400_000, wantReason: ErrUptoInvalidPayload},
				{name: "default_config", amount: "300000", balance: 400_000, disabled: true},
			} {
				t.Run(tc.name, func(t *testing.T) {
					s, payload, requirements, facilCtx := newChargeSimulation(t, path)
					s.balance.SetInt64(tc.balance)
					requirements.Amount = tc.amount
					var config *UptoEvmSchemeConfig
					if !tc.disabled {
						config = &UptoEvmSchemeConfig{SimulateInSettle: true}
					}
					resp, err := NewUptoEvmScheme(s, config).Settle(context.Background(), payload, requirements, facilCtx)
					var settleErr *x402.SettleError
					if tc.wantReason != "" {
						if !errors.As(err, &settleErr) || settleErr.ErrorReason != tc.wantReason {
							t.Fatalf("want %s, got response=%+v err=%v", tc.wantReason, resp, err)
						}
						if len(s.broadcast) != 0 {
							t.Fatalf("rejected settlement broadcast: %v", s.broadcast)
						}
					} else {
						if err != nil || resp == nil || !resp.Success || resp.Amount != tc.amount {
							t.Fatalf("want successful charge %s, got response=%+v err=%v", tc.amount, resp, err)
						}
						if s.signatureCalls != 1 {
							t.Fatalf("signature checks = %d, want 1", s.signatureCalls)
						}
						if tc.amount != "0" {
							amount, _ := new(big.Int).SetString(tc.amount, 10)
							if !slices.Equal(s.broadcast, []int64{amount.Int64()}) {
								t.Fatalf("broadcast = %v, want [%s]", s.broadcast, tc.amount)
							}
						} else if resp.Transaction != "" || len(s.broadcast) != 0 {
							t.Fatal("zero settlement must not broadcast")
						}
					}
					if tc.disabled || tc.amount == "0" || (tc.wantReason != "" && tc.wantReason != ErrPermit2InsufficientBalance) {
						if len(s.simulated) != 0 || s.multicalls != 0 {
							t.Fatalf("unexpected simulation/prerequisites: %v, multicalls=%d", s.simulated, s.multicalls)
						}
					} else if s.prerequisites {
						if s.multicalls != 1 || len(s.simulated) != 0 {
							t.Fatalf("expected prerequisite check only, got %d multicalls and %v simulations", s.multicalls, s.simulated)
						}
					} else {
						amount, _ := new(big.Int).SetString(tc.amount, 10)
						if !slices.Equal(s.simulated, []int64{amount.Int64()}) {
							t.Fatalf("simulated = %v, want [%s]", s.simulated, tc.amount)
						}
					}
				})
			}
		})
	}
}

func TestUptoSettleSimulationDiagnostics(t *testing.T) {
	for _, path := range []string{"plain", "eip2612", "erc20_batch"} {
		for _, tc := range []struct {
			name      string
			allowance int64
			reason    string
		}{
			{"unrelated_revert", 400_000, ErrPermit2SimulationFailed},
			{"allowance_below_charge", 299_999, ErrPermit2AllowanceRequired},
		} {
			t.Run(path+"/"+tc.name, func(t *testing.T) {
				s, payload, requirements, facilCtx := newChargeSimulation(t, path)
				s.forceFailure = true
				s.allowance.SetInt64(tc.allowance)
				_, err := NewUptoEvmScheme(s, &UptoEvmSchemeConfig{SimulateInSettle: true}).Settle(context.Background(), payload, requirements, facilCtx)
				var settleErr *x402.SettleError
				if !errors.As(err, &settleErr) || settleErr.ErrorReason != tc.reason || len(s.broadcast) != 0 {
					t.Fatalf("want %s without broadcast, got err=%v broadcasts=%v", tc.reason, err, s.broadcast)
				}
			})
		}
	}
}

func TestUptoVerifySimulationStillUsesCeiling(t *testing.T) {
	for _, path := range []string{"plain", "eip2612", "erc20_batch", "erc20_prerequisites"} {
		for _, tc := range []struct {
			name, amount, reason string
			balance              int64
		}{
			{"partial_balance", "1000000", ErrPermit2InsufficientBalance, 400_000},
			{"ceiling_covered", "1000000", "", 1_000_000},
			{"amount_mismatch", "300000", ErrPermit2AmountMismatch, 1_000_000},
		} {
			t.Run(path+"/"+tc.name, func(t *testing.T) {
				s, payload, requirements, facilCtx := newChargeSimulation(t, path)
				s.balance.SetInt64(tc.balance)
				requirements.Amount = tc.amount
				resp, err := NewUptoEvmScheme(s, nil).Verify(context.Background(), payload, requirements, facilCtx)
				var verifyErr *x402.VerifyError
				if tc.reason == "" {
					if err != nil || resp == nil || !resp.IsValid {
						t.Fatalf("want valid verification, got response=%+v err=%v", resp, err)
					}
				} else if !errors.As(err, &verifyErr) || verifyErr.InvalidReason != tc.reason {
					t.Fatalf("want %s, got err=%v", tc.reason, err)
				}
				if tc.reason == ErrPermit2AmountMismatch {
					if len(s.simulated) != 0 || s.multicalls != 0 {
						t.Fatal("amount mismatch reached simulation")
					}
				} else if !s.prerequisites && !slices.Equal(s.simulated, []int64{1_000_000}) {
					t.Fatalf("verify simulated %v, want ceiling", s.simulated)
				}
			})
		}
	}
}

func TestUptoZeroSettlementStillRejectsInvalidSignature(t *testing.T) {
	for _, simulateInSettle := range []bool{true, false} {
		for _, path := range []string{"plain", "eip2612", "erc20_batch", "erc20_prerequisites"} {
			for _, wallet := range []string{"eoa", "contract_rejection", "contract_error"} {
				t.Run(fmt.Sprintf("simulate_%t/%s/%s", simulateInSettle, path, wallet), func(t *testing.T) {
					s, payload, requirements, facilCtx := newChargeSimulation(t, path)
					requirements.Amount = "0"
					p, err := evm.UptoPermit2PayloadFromMap(payload.Payload)
					if err != nil {
						t.Fatal(err)
					}
					if wallet == "eoa" {
						// An EOA with the fixture's dummy payment signature cannot authenticate.
						s.getCodeByAddress = map[string][]byte{strings.ToLower(p.Permit2Authorization.From): {}}
					} else {
						s.signatureResult = [4]byte{}
						if wallet == "contract_error" {
							s.signatureError = errors.New("synthetic wallet read failure")
						}
					}
					_, err = NewUptoEvmScheme(s, &UptoEvmSchemeConfig{SimulateInSettle: simulateInSettle}).Settle(context.Background(), payload, requirements, facilCtx)
					var settleErr *x402.SettleError
					if !errors.As(err, &settleErr) || settleErr.ErrorReason != ErrPermit2InvalidSignature {
						t.Fatalf("want invalid signature, got %v", err)
					}
					if len(s.simulated) != 0 || s.multicalls != 0 || len(s.broadcast) != 0 {
						t.Fatal("invalid zero settlement reached simulation or broadcast")
					}
				})
			}
		}
	}
}

func TestUptoSettlePrerequisitesStillCheckGas(t *testing.T) {
	s, payload, requirements, facilCtx := newChargeSimulation(t, "erc20_prerequisites")
	s.ethBalance.SetInt64(0)
	_, err := NewUptoEvmScheme(s, &UptoEvmSchemeConfig{SimulateInSettle: true}).Settle(context.Background(), payload, requirements, facilCtx)
	var settleErr *x402.SettleError
	if !errors.As(err, &settleErr) || settleErr.ErrorReason != ErrErc20ApprovalInsufficientEth || len(s.broadcast) != 0 {
		t.Fatalf("want insufficient gas without broadcast, got err=%v broadcasts=%v", err, s.broadcast)
	}
}
