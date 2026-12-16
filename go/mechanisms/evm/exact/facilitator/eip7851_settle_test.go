package facilitator

import (
	"context"
	"errors"
	"strings"
	"testing"

	x402 "github.com/x402-foundation/x402/go/v2"
)

// settleFixtureSigner models a settle where the payer's ERC-1271 check accepts, so verify inside
// settle passes (settle runs no simulation by default), and the broadcast then reverts with the
// fixture cell's text. The payer code is what settle reads at broadcast time, which can differ
// from the code verify saw earlier.
type settleFixtureSigner struct {
	fixtureSigner
	erc1271  bool
	writeErr error
}

// erc1271 is the account's ERC-1271 answer for the presented signature.
func (m *settleFixtureSigner) ReadContract(ctx context.Context, address string, abi []byte, functionName string, args ...interface{}) (interface{}, error) {
	if functionName == "isValidSignature" {
		if m.erc1271 {
			return [4]byte{0x16, 0x26, 0xba, 0x7e}, nil
		}
		return nil, errors.New("execution reverted")
	}
	return true, nil
}

func (m *settleFixtureSigner) WriteContract(ctx context.Context, address string, abi []byte, functionName string, dataSuffix []byte, args ...interface{}) (string, error) {
	if m.writeErr != nil {
		return "", m.writeErr
	}
	return "0x" + strings.Repeat("ab", 32), nil
}

func (m *settleFixtureSigner) GetCode(ctx context.Context, address string) ([]byte, error) {
	if strings.EqualFold(address, fixtureToken()) {
		return []byte{0x60, 0x80, 0x60, 0x40, 0x52}, nil
	}
	return m.code, nil
}

func fixtureToken() string {
	_, req := fixturePayload()
	return req.Asset
}

func settleReasonOf(t *testing.T, code []byte, erc1271 bool, settled bool, revert string) string {
	t.Helper()
	signer := &settleFixtureSigner{fixtureSigner: fixtureSigner{code: code}, erc1271: erc1271}
	if !settled {
		signer.writeErr = revertError(revert)
	}
	payload, requirements := fixturePayload()
	scheme := NewExactEvmScheme(signer, &ExactEvmSchemeConfig{})
	resp, err := scheme.Settle(context.Background(), payload, requirements, nil)
	if err != nil {
		var se *x402.SettleError
		if errors.As(err, &se) {
			return se.ErrorReason
		}
		return err.Error()
	}
	if resp != nil && !resp.Success {
		return resp.ErrorReason
	}
	return "settled"
}

// Settle over the fixture rows, split by the account's own ERC-1271 answer for the presented
// signature, as verify does:
//   - 0xef0101, account rejects or its ERC-1271 call reverts: ErrPayerEcdsaDisabled (settle stops
//     in its verify step, or maps the broadcast failure);
//   - 0xef0101, account accepts, the broadcast fails its signature check: the scheme limitation;
//   - 0xef0100: never either reason.
func TestSettleEIP3009_EIP7851MappingAgainstFixture(t *testing.T) {
	f := loadFixture(t)
	for _, row := range f.DevnetResults {
		for _, family := range []string{"eip3009_ecdsa_only", "eip3009_usdc_style"} {
			cell := row.Families[family]
			t.Run(row.State+"/"+family, func(t *testing.T) {
				if row.State == "control_plain_eoa" {
					t.Skip("plain EOA needs a signature by the payer key; covered by the existing settle tests")
				}
				accepts := erc1271Accepts(row.State, family)
				reason := settleReasonOf(t, decodeCode(row.AccountCode), accepts, cell.Settled, cell.RevertDecoded)
				if strings.HasPrefix(row.State, "eip7702_") {
					if reason == ErrPayerEcdsaDisabled || reason == ErrPayerValidatedSchemeNoERC1271 {
						t.Fatalf("0xef0100 payer reported as %q", reason)
					}
					return
				}
				if cell.Settled {
					if reason == ErrPayerEcdsaDisabled || reason == ErrPayerValidatedSchemeNoERC1271 {
						t.Fatalf("settled cell reported as %q", reason)
					}
					return
				}
				want := ErrPayerEcdsaDisabled
				if accepts {
					want = ErrPayerValidatedSchemeNoERC1271
				}
				if reason != want {
					t.Fatalf("got %q, want %q", reason, want)
				}
			})
		}
	}
}

// The healthy 0xef0101 delegate with the new key's signature: the account accepts it over
// ERC-1271, the broadcast to an ECDSA only token fails with ECDSAInvalidSignature(). Settle
// reports the scheme limitation, never ECDSA disabled.
func TestSettleEIP3009_EIP7851HealthyDelegateNewKeyOnECDSAOnly(t *testing.T) {
	f := loadFixture(t)
	var code []byte
	for _, row := range f.DevnetResults {
		if row.State == "eip7851_migrated_0xef0101_healthy_delegate_new_key_1271" {
			code = decodeCode(row.AccountCode)
		}
	}
	if code == nil {
		t.Fatal("healthy 0xef0101 row missing from the fixture")
	}
	reason := settleReasonOf(t, code, true, false, "ECDSAInvalidSignature()")
	if reason != ErrPayerValidatedSchemeNoERC1271 {
		t.Fatalf("got %q, want %q", reason, ErrPayerValidatedSchemeNoERC1271)
	}
	// The same payer whose account refuses the presented signature stays ECDSA disabled.
	reason = settleReasonOf(t, code, false, false, "ECDSAInvalidSignature()")
	if reason != ErrPayerEcdsaDisabled {
		t.Fatalf("got %q, want %q", reason, ErrPayerEcdsaDisabled)
	}
}
