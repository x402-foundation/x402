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
	writeErr error
}

func (m *settleFixtureSigner) ReadContract(ctx context.Context, address string, abi []byte, functionName string, args ...interface{}) (interface{}, error) {
	if functionName == "isValidSignature" {
		return [4]byte{0x16, 0x26, 0xba, 0x7e}, nil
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

func settleReasonOf(t *testing.T, code []byte, settled bool, revert string) string {
	t.Helper()
	signer := &settleFixtureSigner{fixtureSigner: fixtureSigner{code: code}}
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

// Settle over the fixture rows: a broadcast that fails its signature check for a payer that now
// carries the EIP-7851 marker (0xef0101) is reported with the distinct reason. An 0xef0100 payer
// (EIP-7702 delegation designator) is never reported as ECDSA disabled.
func TestSettleEIP3009_EIP7851MappingAgainstFixture(t *testing.T) {
	f := loadFixture(t)
	for _, row := range f.DevnetResults {
		for _, family := range []string{"eip3009_ecdsa_only", "eip3009_usdc_style"} {
			cell := row.Families[family]
			t.Run(row.State+"/"+family, func(t *testing.T) {
				if row.State == "control_plain_eoa" {
					t.Skip("plain EOA needs a signature by the payer key; covered by the existing settle tests")
				}
				reason := settleReasonOf(t, decodeCode(row.AccountCode), cell.Settled, cell.RevertDecoded)
				if strings.HasPrefix(row.State, "eip7702_") {
					if reason == ErrPayerEcdsaDisabled {
						t.Fatalf("0xef0100 payer reported as %q", reason)
					}
					return
				}
				if cell.Settled {
					if reason == ErrPayerEcdsaDisabled {
						t.Fatalf("settled cell reported as %q", reason)
					}
					return
				}
				if reason != ErrPayerEcdsaDisabled {
					t.Fatalf("got %q, want %q", reason, ErrPayerEcdsaDisabled)
				}
			})
		}
	}
}
