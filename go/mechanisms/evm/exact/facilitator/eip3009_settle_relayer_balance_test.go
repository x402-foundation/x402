package facilitator

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	x402 "github.com/x402-foundation/x402/go/v2"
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
	estimates    int
	balanceReads int
	estimateFrom string
	estimateTo   string
	balanceOf    string
}

func (m *gasReadsMockSigner) EstimateCallGas(ctx context.Context, from string, to string, data []byte) (uint64, error) {
	m.estimates++
	m.estimateFrom, m.estimateTo = from, to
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
