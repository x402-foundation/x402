package facilitator

import (
	"context"
	"errors"
	"fmt"
	"testing"

	x402 "github.com/x402-foundation/x402/go/v2"
)

var errInvalidSignatureRevert = errors.New("execution reverted: FiatTokenV2: invalid signature")

// settleFailureFor settles a deployed ERC-1271 payer whose signature check passes, so settle
// reaches the broadcast, and returns the failure it reports along with the signer.
func settleFailureFor(t *testing.T, broadcastErr, simulationErr error) (*x402.SettleError, *contractPayerMockSigner) {
	t.Helper()
	payload, requirements := contractPayerPayload(t)
	signer := &contractPayerMockSigner{writeErr: broadcastErr, simulateErr: simulationErr}
	scheme := NewExactEvmScheme(signer, &ExactEvmSchemeConfig{})

	_, err := scheme.Settle(context.Background(), payload, requirements, nil)
	se := &x402.SettleError{}
	if !errors.As(err, &se) {
		t.Fatalf("expected *x402.SettleError, got %T: %v", err, err)
	}
	return se, signer
}

// A smart-wallet check that runs out of gas during the broadcast's gas estimate surfaces as the
// token's invalid-signature revert. The payer's signature is not at fault when the same
// transfer still simulates, so settle must not tell the client to re-sign.
func TestSettleEIP3009_InvalidSignatureRevertThatStillSimulatesIsTransactionFailure(t *testing.T) {
	se, signer := settleFailureFor(t, errInvalidSignatureRevert, nil)

	if signer.simulations != 1 {
		t.Fatalf("expected one simulation, got %d", signer.simulations)
	}
	if se.ErrorReason != ErrTransactionFailed {
		t.Fatalf("expected reason %q, got %q", ErrTransactionFailed, se.ErrorReason)
	}
	if se.ErrorMessage != errInvalidSignatureRevert.Error() {
		t.Fatalf("expected the broadcast error message %q, got %q", errInvalidSignatureRevert.Error(), se.ErrorMessage)
	}
}

func TestSettleEIP3009_InvalidSignatureRevertKeepsReasonWhenSimulationFails(t *testing.T) {
	for name, simulationErr := range map[string]error{
		"simulation rejects the signature too": errInvalidSignatureRevert,
		"simulation cannot reach the node":     errors.New("dial tcp 10.0.0.1:8545: connect: connection refused"),
	} {
		t.Run(name, func(t *testing.T) {
			se, signer := settleFailureFor(t, errInvalidSignatureRevert, simulationErr)

			if signer.simulations != 1 {
				t.Fatalf("expected one simulation, got %d", signer.simulations)
			}
			if se.ErrorReason != ErrInvalidSignature {
				t.Fatalf("expected reason %q, got %q", ErrInvalidSignature, se.ErrorReason)
			}
		})
	}
}

func TestSettleEIP3009_DoesNotSimulateAfterFailureThatIsNotAboutTheSignature(t *testing.T) {
	se, signer := settleFailureFor(t, errors.New("execution reverted: FiatTokenV2: authorization is used or canceled"), nil)

	if signer.simulations != 0 {
		t.Fatalf("expected no simulation, got %d", signer.simulations)
	}
	if se.ErrorReason != ErrNonceAlreadyUsed {
		t.Fatalf("expected reason %q, got %q", ErrNonceAlreadyUsed, se.ErrorReason)
	}
}

// The node rejects the broadcast with "insufficient funds for gas" when the facilitator's own
// native balance cannot pay for gas. That is not the payer's balance.
func TestSettleEIP3009_BroadcastGasShortfallIsFacilitatorBalance(t *testing.T) {
	for _, tt := range []struct {
		name         string
		broadcastErr string
		wantReason   string
	}{
		{
			name:         "native gas shortfall",
			broadcastErr: "insufficient funds for gas * price + value: balance 114239940140, tx cost 600000000000, overshot 485760059860",
			wantReason:   ErrFacilitatorInsufficientBalance,
		},
		{
			// The estimation cap can come from the node's RPC gas cap as well as the sender balance.
			name:         "ambiguous gas allowance",
			broadcastErr: "execution reverted with reason: gas required exceeds allowance (19039)",
			wantReason:   ErrFailedToExecuteTransfer,
		},
		{
			name:         "payer token balance",
			broadcastErr: "execution reverted: ERC20: transfer amount exceeds balance",
			wantReason:   ErrInsufficientBalance,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			se, signer := settleFailureFor(t, fmt.Errorf("%s", tt.broadcastErr), nil)

			if signer.simulations != 0 {
				t.Fatalf("expected no simulation, got %d", signer.simulations)
			}
			if se.ErrorReason != tt.wantReason {
				t.Fatalf("expected reason %q, got %q", tt.wantReason, se.ErrorReason)
			}
		})
	}
}
