package facilitator

import (
	"bytes"
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
)

const (
	transferGas  = 135_325
	maxFeePerGas = 6_000_000
)

// gasReadsMockSigner adds the optional gas reads to the contract-payer signer. balanceGas is the
// relayer balance expressed as the gas it pays for at maxFeePerGas.
type gasReadsMockSigner struct {
	contractPayerMockSigner
	balanceGas   int64
	estimateErr  error
	balanceErr   error
	feeErr       error
	noFee        bool
	estimates    int
	balanceReads int
	estimateFrom string
	estimateTo   string
	estimateData []byte
	balanceOf    string
	// addresses overrides the single relayer address of the embedded signer.
	addresses []string
	// What the broadcast was given, to compare with the calldata that is estimated.
	writeABI    []byte
	writeArgs   []interface{}
	writeSuffix []byte
}

func (m *gasReadsMockSigner) GetAddresses() []string {
	if m.addresses != nil {
		return m.addresses
	}
	return m.contractPayerMockSigner.GetAddresses()
}

func (m *gasReadsMockSigner) WriteContract(ctx context.Context, address string, abi []byte, functionName string, dataSuffix []byte, args ...interface{}) (string, error) {
	m.writeABI, m.writeArgs, m.writeSuffix = abi, args, dataSuffix
	return m.contractPayerMockSigner.WriteContract(ctx, address, abi, functionName, dataSuffix, args...)
}

func (m *gasReadsMockSigner) EstimateCallGas(ctx context.Context, from string, to string, data []byte) (uint64, error) {
	m.estimates++
	m.estimateFrom, m.estimateTo, m.estimateData = from, to, data
	if m.estimateErr != nil {
		return 0, m.estimateErr
	}
	return transferGas, nil
}

func (m *gasReadsMockSigner) GetNativeBalance(ctx context.Context, address string) (*big.Int, error) {
	m.balanceReads++
	m.balanceOf = address
	if m.balanceErr != nil {
		return nil, m.balanceErr
	}
	return new(big.Int).Mul(big.NewInt(m.balanceGas), big.NewInt(maxFeePerGas)), nil
}

func (m *gasReadsMockSigner) EstimateFeesPerGas(ctx context.Context) (*big.Int, *big.Int, error) {
	if m.feeErr != nil || m.noFee {
		return nil, nil, m.feeErr
	}
	return big.NewInt(maxFeePerGas), big.NewInt(0), nil
}

func settleFailureWithGasReads(t *testing.T, signer *gasReadsMockSigner) *x402.SettleError {
	t.Helper()
	payload, requirements := contractPayerPayload(t)
	scheme := NewExactEvmScheme(signer, &ExactEvmSchemeConfig{})

	_, err := scheme.Settle(context.Background(), payload, requirements, nil)
	se := &x402.SettleError{}
	if !errors.As(err, &se) {
		t.Fatalf("expected *x402.SettleError, got %T: %v", err, err)
	}
	return se
}

// The balance decides, not the error text: any broadcast failure without a specific reason
// reports the shortfall when the relayer cannot pay for the uncapped transfer estimate.
func TestSettleEIP3009_RelayerBalanceDecidesAmbiguousBroadcastFailures(t *testing.T) {
	const (
		// The message reported in #4589: the estimate ran out of gas at the node's cap.
		gasAllowance = "execution reverted with reason: gas required exceeds allowance (19039)"
		bareRevert   = "execution reverted for an unknown reason"
		transport    = "Post \"https://rpc.example\": 503 Service Unavailable"
	)
	estimateReverts := errors.New("execution reverted")

	for _, tt := range []struct {
		name             string
		broadcastErr     error
		balanceGas       int64
		estimateErr      error
		balanceErr       error
		feeErr           error
		noFee            bool
		simulateErr      error
		wantReason       string
		wantBalanceReads int
		wantSimulations  int
	}{
		{
			name:             "gas allowance error with a short balance",
			broadcastErr:     errors.New(gasAllowance),
			balanceGas:       19_039,
			wantReason:       ErrFacilitatorInsufficientBalance,
			wantBalanceReads: 1,
		},
		{
			// The balance covers intrinsic gas but not the whole transfer.
			name:             "bare revert with a short balance",
			broadcastErr:     errors.New(bareRevert),
			balanceGas:       57_000,
			wantReason:       ErrFacilitatorInsufficientBalance,
			wantBalanceReads: 1,
		},
		{
			name:             "transport failure with a short balance",
			broadcastErr:     errors.New(transport),
			balanceGas:       19_039,
			wantReason:       ErrFacilitatorInsufficientBalance,
			wantBalanceReads: 1,
		},
		{
			// The shortfall is reported before the signature is simulated again.
			name:             "invalid-signature revert with a short balance",
			broadcastErr:     errInvalidSignatureRevert,
			balanceGas:       84_700,
			wantReason:       ErrFacilitatorInsufficientBalance,
			wantBalanceReads: 1,
		},
		{
			// The cap was the node's RPC gas cap, not the relayer balance.
			name:             "gas allowance error with a sufficient balance",
			broadcastErr:     errors.New(gasAllowance),
			balanceGas:       transferGas,
			wantReason:       ErrFailedToExecuteTransfer,
			wantBalanceReads: 1,
		},
		{
			name:             "transport failure with a sufficient balance",
			broadcastErr:     errors.New(transport),
			balanceGas:       transferGas,
			wantReason:       ErrFailedToExecuteTransfer,
			wantBalanceReads: 1,
		},
		{
			name:             "invalid-signature revert with a sufficient balance still simulates",
			broadcastErr:     errInvalidSignatureRevert,
			balanceGas:       transferGas,
			wantReason:       ErrTransactionFailed,
			wantBalanceReads: 1,
			wantSimulations:  1,
		},
		{
			name:         "uncapped estimate reverts too",
			broadcastErr: errors.New(gasAllowance),
			estimateErr:  estimateReverts,
			wantReason:   ErrFailedToExecuteTransfer,
		},
		{
			name:            "uncapped estimate and simulation both reject the signature",
			broadcastErr:    errInvalidSignatureRevert,
			estimateErr:     errInvalidSignatureRevert,
			simulateErr:     errInvalidSignatureRevert,
			wantReason:      ErrInvalidSignature,
			wantSimulations: 1,
		},
		{
			name:         "fee read fails",
			broadcastErr: errors.New(gasAllowance),
			feeErr:       errors.New("connection refused"),
			wantReason:   ErrFailedToExecuteTransfer,
		},
		{
			name:         "fee read returns no fee",
			broadcastErr: errors.New(gasAllowance),
			noFee:        true,
			wantReason:   ErrFailedToExecuteTransfer,
		},
		{
			name:             "balance read fails",
			broadcastErr:     errors.New(gasAllowance),
			balanceErr:       errors.New("connection refused"),
			wantReason:       ErrFailedToExecuteTransfer,
			wantBalanceReads: 1,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			signer := &gasReadsMockSigner{
				contractPayerMockSigner: contractPayerMockSigner{writeErr: tt.broadcastErr, simulateErr: tt.simulateErr},
				balanceGas:              tt.balanceGas,
				estimateErr:             tt.estimateErr,
				balanceErr:              tt.balanceErr,
				feeErr:                  tt.feeErr,
				noFee:                   tt.noFee,
			}
			se := settleFailureWithGasReads(t, signer)

			if se.ErrorReason != tt.wantReason {
				t.Fatalf("expected reason %q, got %q", tt.wantReason, se.ErrorReason)
			}
			if se.ErrorMessage != tt.broadcastErr.Error() {
				t.Fatalf("expected the broadcast error message %q, got %q", tt.broadcastErr.Error(), se.ErrorMessage)
			}
			if signer.estimates != 1 {
				t.Fatalf("expected one gas estimate, got %d", signer.estimates)
			}
			relayer := signer.GetAddresses()[0]
			_, requirements := contractPayerPayload(t)
			if signer.estimateFrom != relayer || !strings.EqualFold(signer.estimateTo, requirements.Asset) {
				t.Fatalf("expected an estimate from %s to %s, got from %s to %s", relayer, requirements.Asset, signer.estimateFrom, signer.estimateTo)
			}
			if signer.balanceReads != tt.wantBalanceReads {
				t.Fatalf("expected %d balance reads, got %d", tt.wantBalanceReads, signer.balanceReads)
			}
			if tt.wantBalanceReads > 0 && signer.balanceOf != relayer {
				t.Fatalf("expected the balance of %s, got %s", relayer, signer.balanceOf)
			}
			if signer.simulations != tt.wantSimulations {
				t.Fatalf("expected %d simulations, got %d", tt.wantSimulations, signer.simulations)
			}
		})
	}
}

func TestSettleEIP3009_DoesNotReadRelayerBalanceForFailureWithSpecificReason(t *testing.T) {
	signer := &gasReadsMockSigner{
		contractPayerMockSigner: contractPayerMockSigner{
			writeErr: errors.New("execution reverted: FiatTokenV2: authorization is used or canceled"),
		},
	}
	se := settleFailureWithGasReads(t, signer)

	if se.ErrorReason != ErrNonceAlreadyUsed {
		t.Fatalf("expected reason %q, got %q", ErrNonceAlreadyUsed, se.ErrorReason)
	}
	if signer.estimates != 0 || signer.balanceReads != 0 {
		t.Fatalf("expected no gas reads, got %d estimates and %d balance reads", signer.estimates, signer.balanceReads)
	}
}

// The estimate must be made for the call that was broadcast. A plain wallet (65-byte signature)
// and a contract wallet use different transferWithAuthorization overloads, and both carry the
// data suffix.
func TestFacilitatorCannotCoverTransferGas_EstimatesTheBroadcastCalldata(t *testing.T) {
	const token = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
	parsed := &ParsedEIP3009Authorization{
		From:        common.HexToAddress("0x4906Ae16bBCb3b366F82F7E4a612bd764B4B315D"),
		To:          common.HexToAddress("0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0"),
		Value:       big.NewInt(1_000_000),
		ValidAfter:  big.NewInt(0),
		ValidBefore: big.NewInt(1_900_000_000),
		Nonce:       [32]byte{0x22},
	}
	suffix := []byte{0xde, 0xad, 0xbe, 0xef}

	for _, tt := range []struct {
		name         string
		signatureLen int
		wantABI      []byte
	}{
		{name: "plain wallet signature", signatureLen: 65, wantABI: evm.TransferWithAuthorizationVRSABI},
		{name: "contract wallet signature", signatureLen: 96, wantABI: evm.TransferWithAuthorizationBytesABI},
	} {
		t.Run(tt.name, func(t *testing.T) {
			signer := &gasReadsMockSigner{
				contractPayerMockSigner: contractPayerMockSigner{writeErr: errors.New("execution reverted")},
				balanceGas:              transferGas - 1,
			}
			sigData := &evm.ERC6492SignatureData{InnerSignature: bytes.Repeat([]byte{0x77}, tt.signatureLen)}
			ctx := context.Background()

			if _, err := ExecuteTransferWithAuthorization(ctx, signer, token, parsed, sigData, suffix); err == nil {
				t.Fatal("expected the broadcast to fail")
			}
			if !bytes.Equal(signer.writeABI, tt.wantABI) {
				t.Fatal("the broadcast used an unexpected transferWithAuthorization overload")
			}
			if !facilitatorCannotCoverTransferGas(ctx, signer, token, parsed, sigData, suffix) {
				t.Fatal("expected a shortfall")
			}

			packed, err := packCallData(signer.writeABI, evm.FunctionTransferWithAuthorization, signer.writeArgs...)
			if err != nil {
				t.Fatalf("packing the broadcast arguments: %v", err)
			}
			want := append(packed, signer.writeSuffix...)
			if !bytes.HasSuffix(want, suffix) {
				t.Fatal("the broadcast did not carry the data suffix")
			}
			if !bytes.Equal(signer.estimateData, want) {
				t.Fatalf("estimated calldata differs from the broadcast calldata:\n got %x\nwant %x", signer.estimateData, want)
			}
		})
	}
}

// With several addresses the sender of the failed broadcast is unknown, so no balance is read.
func TestSettleEIP3009_DoesNotReadRelayerBalanceForSignerWithSeveralAddresses(t *testing.T) {
	signer := &gasReadsMockSigner{
		contractPayerMockSigner: contractPayerMockSigner{writeErr: errors.New("execution reverted for an unknown reason")},
		addresses:               []string{"0xFac11", "0xFac22"},
	}
	se := settleFailureWithGasReads(t, signer)

	if se.ErrorReason != ErrFailedToExecuteTransfer {
		t.Fatalf("expected reason %q, got %q", ErrFailedToExecuteTransfer, se.ErrorReason)
	}
	if signer.estimates != 0 || signer.balanceReads != 0 {
		t.Fatalf("expected no gas reads, got %d estimates and %d balance reads", signer.estimates, signer.balanceReads)
	}
}
