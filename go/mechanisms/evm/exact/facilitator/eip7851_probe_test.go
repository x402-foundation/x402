package facilitator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"strings"
	"testing"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	"github.com/x402-foundation/x402/go/v2/types"
)

// Rows of the fixture from siriusthemaster/ecrecover-lockout-harness, pinned by commit on its main
// (https://github.com/siriusthemaster/ecrecover-lockout-harness/blob/5ba5acda4472c1daeaa150c919c0dbda666e3413/fixtures/x402-4741-revert-texts.json,
// issue #4741). Its devnet calls read hegota-devnet-0 block 9490 by hash
// 0xcce77c793eca84f4c5eff04d1080f4025a5997b1520829ec5c837239d7cf8da9.
type fixtureFile struct {
	Devnet struct {
		Block     int    `json:"block"`
		BlockHash string `json:"blockHash"`
	} `json:"devnet"`
	DevnetResults []struct {
		State       string `json:"state"`
		AccountCode string `json:"accountCode"`
		Families    map[string]struct {
			Settled       bool   `json:"settled"`
			RevertDecoded string `json:"revertDecoded"`
		} `json:"families"`
	} `json:"devnetResults"`
}

const fixtureBlockHash = "0xcce77c793eca84f4c5eff04d1080f4025a5997b1520829ec5c837239d7cf8da9"

func loadFixture(t *testing.T) fixtureFile {
	t.Helper()
	raw, err := os.ReadFile("testdata/x402-4741-revert-texts.json")
	if err != nil {
		t.Fatal(err)
	}
	var f fixtureFile
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if f.Devnet.Block != 9490 || f.Devnet.BlockHash != fixtureBlockHash {
		t.Fatalf("fixture is not the pinned block: %d %s", f.Devnet.Block, f.Devnet.BlockHash)
	}
	if len(f.DevnetResults) != 6 {
		t.Fatalf("expected 6 payer states, got %d", len(f.DevnetResults))
	}
	return f
}

func decodeCode(s string) []byte {
	s = strings.TrimPrefix(s, "0x")
	out := make([]byte, len(s)/2)
	for i := range out {
		fmt.Sscanf(s[2*i:2*i+2], "%02x", &out[i])
	}
	return out
}

// fixtureSigner answers for one payer state of the fixture: its code, its ERC-1271 answer for the
// presented signature, and the revert of the simulated EIP-3009 transfer.
type fixtureSigner struct {
	code        []byte
	erc1271     bool
	simulateErr error
	settles     bool
}

func (m *fixtureSigner) GetAddresses() []string { return []string{"0xFac11"} }

func (m *fixtureSigner) ReadContract(ctx context.Context, address string, abi []byte, functionName string, args ...interface{}) (interface{}, error) {
	switch functionName {
	case "isValidSignature":
		if m.erc1271 {
			return [4]byte{0x16, 0x26, 0xba, 0x7e}, nil
		}
		return nil, errors.New("execution reverted")
	case evm.FunctionTransferWithAuthorization:
		if m.settles {
			return true, nil
		}
		return nil, m.simulateErr
	}
	return nil, nil
}

func (m *fixtureSigner) VerifyTypedData(ctx context.Context, address string, domain evm.TypedDataDomain, types map[string][]evm.TypedDataField, primaryType string, message map[string]interface{}, signature []byte) (bool, error) {
	return false, nil
}
func (m *fixtureSigner) WriteContract(ctx context.Context, address string, abi []byte, functionName string, dataSuffix []byte, args ...interface{}) (string, error) {
	return "0x" + strings.Repeat("ab", 32), nil
}
func (m *fixtureSigner) SendTransaction(ctx context.Context, to string, data []byte) (string, error) {
	return "0x" + strings.Repeat("cd", 32), nil
}
func (m *fixtureSigner) WaitForTransactionReceipt(ctx context.Context, txHash string) (*evm.TransactionReceipt, error) {
	return &evm.TransactionReceipt{Status: evm.TxStatusSuccess, TxHash: txHash}, nil
}
func (m *fixtureSigner) GetBalance(ctx context.Context, address string, tokenAddress string) (*big.Int, error) {
	return big.NewInt(1_000_000_000), nil
}
func (m *fixtureSigner) GetChainID(ctx context.Context) (*big.Int, error) {
	return big.NewInt(84532), nil
}
func (m *fixtureSigner) GetCode(ctx context.Context, address string) ([]byte, error) {
	return m.code, nil
}

func fixturePayload() (types.PaymentPayload, types.PaymentRequirements) {
	const (
		payer = "0x4906Ae16bBCb3b366F82F7E4a612bd764B4B315D"
		payTo = "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0"
		token = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
	)
	p := &evm.ExactEIP3009Payload{
		Signature: "0x" + strings.Repeat("11", 32) + strings.Repeat("22", 32) + "1b",
		Authorization: evm.ExactEIP3009Authorization{
			From:        payer,
			To:          payTo,
			Value:       "1000000",
			ValidAfter:  "0",
			ValidBefore: fmt.Sprintf("%d", time.Now().Unix()+3600),
			Nonce:       "0x" + strings.Repeat("22", 32),
		},
	}
	requirements := types.PaymentRequirements{
		Scheme:  "exact",
		Network: "eip155:84532",
		Amount:  "1000000",
		Asset:   token,
		PayTo:   payTo,
		Extra:   map[string]interface{}{"name": "USDC", "version": "2"},
	}
	return types.PaymentPayload{X402Version: 2, Payload: p.ToMap(), Accepted: requirements}, requirements
}

// erc1271Accepts says whether the payer's delegate accepts the presented signature over ERC-1271,
// which is what the facilitator's own check asks for a payer with code.
func erc1271Accepts(state, family string) bool {
	switch state {
	case "eip7702_0xef0100_delegate_ecdsa_1271":
		return true
	case "eip7851_migrated_0xef0101_healthy_delegate_new_key_1271":
		// the healthy row carries the new key's signature on the ERC-1271 capable paths
		return family == "eip3009_usdc_style"
	}
	return false
}

func revertError(decoded string) error {
	if decoded == "" || decoded == "empty revert data" {
		return errors.New("execution reverted")
	}
	d := strings.TrimPrefix(decoded, "Error(string): ")
	d = strings.Trim(d, "")
	return errors.New("execution reverted: " + d)
}

// Verify over the fixture rows of the two EIP-3009 families, split by the account's own ERC-1271
// answer for the presented signature:
//   - 0xef0101, account rejects or its ERC-1271 call reverts: ErrPayerEcdsaDisabled;
//   - 0xef0101, account accepts, the ECDSA only token rejects: ErrPayerValidatedSchemeNoERC1271;
//   - 0xef0100: never either reason;
//
// and the cells that settle on the devnet still verify.
//
// In the fixture the healthy 0xef0101 row carries the old key's signature on the ECDSA only
// family, and its delegate checks the new key, so the account rejects it there and the cell is
// ECDSA disabled. TestVerifyEIP3009_EIP7851HealthyDelegateNewKeyOnECDSAOnly covers the same
// delegate with the new key's signature, which the account accepts.
func TestVerifyEIP3009_EIP7851ProbeAgainstFixture(t *testing.T) {
	f := loadFixture(t)
	for _, row := range f.DevnetResults {
		for _, family := range []string{"eip3009_ecdsa_only", "eip3009_usdc_style"} {
			cell := row.Families[family]
			t.Run(row.State+"/"+family, func(t *testing.T) {
				signer := &fixtureSigner{
					code:        decodeCode(row.AccountCode),
					erc1271:     erc1271Accepts(row.State, family),
					simulateErr: revertError(cell.RevertDecoded),
					settles:     cell.Settled,
				}
				payload, requirements := fixturePayload()
				scheme := NewExactEvmScheme(signer, &ExactEvmSchemeConfig{})
				resp, err := scheme.Verify(context.Background(), payload, requirements, nil)
				migrated := strings.HasPrefix(row.State, "eip7851_")
				is7702 := strings.HasPrefix(row.State, "eip7702_")
				if row.State == "control_plain_eoa" {
					t.Skip("plain EOA needs a signature by the payer key; covered by the existing verify tests")
				}
				if cell.Settled && row.State == "eip7702_0xef0100_delegate_without_1271" {
					// Settles on chain, but the facilitator's strict ERC-1271 check rejects a
					// delegate without isValidSignature before the simulation (existing behaviour).
					// This PR only requires that it is not reported as ECDSA disabled.
					if ve := (&x402.VerifyError{}); errors.As(err, &ve) && ve.InvalidReason == ErrPayerEcdsaDisabled {
						t.Fatalf("0xef0100 payer reported as %q", ve.InvalidReason)
					}
					return
				}
				if cell.Settled {
					if err != nil || resp == nil || !resp.IsValid {
						t.Fatalf("fixture cell settles, verify failed: resp=%+v err=%v", resp, err)
					}
					return
				}
				ve := &x402.VerifyError{}
				if !errors.As(err, &ve) {
					t.Fatalf("expected verify to fail with *x402.VerifyError, got resp=%+v err=%v", resp, err)
				}
				if migrated {
					want := ErrPayerEcdsaDisabled
					if erc1271Accepts(row.State, family) {
						want = ErrPayerValidatedSchemeNoERC1271
					}
					if ve.InvalidReason != want {
						t.Fatalf("0xef0101 payer: expected %q, got %q", want, ve.InvalidReason)
					}
				}
				if is7702 && (ve.InvalidReason == ErrPayerEcdsaDisabled || ve.InvalidReason == ErrPayerValidatedSchemeNoERC1271) {
					t.Fatalf("0xef0100 payer reported as %q", ve.InvalidReason)
				}

			})
		}
	}
}

func TestIsEIP7851Code(t *testing.T) {
	delegate := strings.Repeat("ab", 20)
	cases := []struct {
		code string
		want bool
	}{
		{"", false},
		{"ef0101" + delegate, true},
		{"ef0100" + delegate, false},
		{"ef0101" + delegate + "00", false},
		{"6060", false},
	}
	for _, c := range cases {
		if got := isEIP7851Code(decodeCode(c.code)); got != c.want {
			t.Fatalf("isEIP7851Code(%s) = %v, want %v", c.code, got, c.want)
		}
	}
}

// The healthy 0xef0101 delegate checks the account's new key. When that new key's signature is
// presented, the account's ERC-1271 check accepts it, but an ECDSA only token never asks the
// account and rejects through ecrecover. The reason is the scheme limitation, never ECDSA
// disabled. On the USDC style token the same signature settles, so verify passes.
func TestVerifyEIP3009_EIP7851HealthyDelegateNewKeyOnECDSAOnly(t *testing.T) {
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
	payload, requirements := fixturePayload()

	signer := &fixtureSigner{
		code:        code,
		erc1271:     true,
		simulateErr: revertError("ECDSAInvalidSignature()"),
	}
	scheme := NewExactEvmScheme(signer, &ExactEvmSchemeConfig{})
	_, err := scheme.Verify(context.Background(), payload, requirements, nil)
	ve := &x402.VerifyError{}
	if !errors.As(err, &ve) {
		t.Fatalf("expected verify to fail with *x402.VerifyError, got %v", err)
	}
	if ve.InvalidReason != ErrPayerValidatedSchemeNoERC1271 {
		t.Fatalf("expected %q, got %q", ErrPayerValidatedSchemeNoERC1271, ve.InvalidReason)
	}

	settling := &fixtureSigner{code: code, erc1271: true, settles: true}
	resp, err := NewExactEvmScheme(settling, &ExactEvmSchemeConfig{}).Verify(context.Background(), payload, requirements, nil)
	if err != nil || resp == nil || !resp.IsValid {
		t.Fatalf("healthy 0xef0101 payer accepted by the token: verify failed: resp=%+v err=%v", resp, err)
	}
}

// A 0xef0101 payer whose account accepts the presented signature reaches the simulation. A revert
// with no data, which a delegate without isValidSignature produces, is unclassified by its text
// and is reported as the scheme limitation.
func TestVerifyEIP3009_EIP7851AccountAcceptsEmptyRevertData(t *testing.T) {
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
	payload, requirements := fixturePayload()
	signer := &fixtureSigner{code: code, erc1271: true, simulateErr: revertError("empty revert data")}
	_, err := NewExactEvmScheme(signer, &ExactEvmSchemeConfig{}).Verify(context.Background(), payload, requirements, nil)
	ve := &x402.VerifyError{}
	if !errors.As(err, &ve) {
		t.Fatalf("expected verify to fail with *x402.VerifyError, got %v", err)
	}
	if ve.InvalidReason != ErrPayerValidatedSchemeNoERC1271 {
		t.Fatalf("expected %q, got %q", ErrPayerValidatedSchemeNoERC1271, ve.InvalidReason)
	}
}

// A 0xef0101 payer whose account accepts the presented signature keeps its own reason when the
// simulated transfer reverts for a reason unrelated to the signature: balance, used nonce, or a
// paused token. None of them is the scheme limitation or ECDSA disabled.
func TestVerifyEIP3009_EIP7851AccountAcceptsUnrelatedReverts(t *testing.T) {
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
	payload, requirements := fixturePayload()
	for _, tc := range []struct {
		revert string
		own    string
	}{
		{"ERC20: transfer amount exceeds balance", ErrInsufficientBalance},
		{"FiatTokenV2: authorization is used or canceled", ErrNonceAlreadyUsed},
		{"Pausable: paused", ""},
	} {
		t.Run(tc.revert, func(t *testing.T) {
			signer := &fixtureSigner{code: code, erc1271: true, simulateErr: revertError(tc.revert)}
			_, err := NewExactEvmScheme(signer, &ExactEvmSchemeConfig{}).Verify(context.Background(), payload, requirements, nil)
			ve := &x402.VerifyError{}
			if !errors.As(err, &ve) {
				t.Fatalf("expected verify to fail with *x402.VerifyError, got %v", err)
			}
			if ve.InvalidReason == ErrPayerValidatedSchemeNoERC1271 || ve.InvalidReason == ErrPayerEcdsaDisabled {
				t.Fatalf("revert %q reported as %q", tc.revert, ve.InvalidReason)
			}
			if tc.own != "" && ve.InvalidReason != tc.own {
				t.Fatalf("revert %q: expected %q, got %q", tc.revert, tc.own, ve.InvalidReason)
			}
		})
	}
}

func TestEmptyRevertData(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{nil, false},
		{errors.New("execution reverted"), true},
		{errors.New("contract call failed: execution reverted"), true},
		{errors.New("execution reverted: 0x"), true},
		{errors.New("execution reverted: Pausable: paused"), false},
		{errors.New("execution reverted: ERC20: transfer amount exceeds balance"), false},
		{errors.New("execution reverted: 0xf645eedf"), false},
		{errors.New("execution reverted: custom error 0xf645eedf"), false},
	} {
		if got := emptyRevertData(tc.err); got != tc.want {
			t.Errorf("emptyRevertData(%v) = %v, want %v", tc.err, got, tc.want)
		}
	}
}
