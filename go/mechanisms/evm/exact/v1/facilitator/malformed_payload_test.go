package facilitator

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	"github.com/x402-foundation/x402/go/v2/types"
)

const (
	v1MalformedNetwork   = "base-sepolia"
	v1MalformedPayer     = "0x1234567890123456789012345678901234567890"
	v1MalformedRecipient = "0x0987654321098765432109876543210987654321"
	v1MalformedAsset     = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
	v1Uint256PlusOne     = "115792089237316195423570985008687907853269984665640564039457584007913129639936"
)

type v1MissingField struct{}

// TestV1MalformedExactEvmPayload mirrors the TypeScript v1 "ExactEvmSchemeV1 malformed payload" vectors.
func TestV1MalformedExactEvmPayload(t *testing.T) {
	cases := []struct {
		name   string
		parent string
		key    string
		value  interface{}
	}{
		{"authorization missing", "", "authorization", v1MissingField{}},
		{"authorization not object", "", "authorization", "oops"},
		{"signature not string", "", "signature", 123},
		{"from missing", "authorization", "from", v1MissingField{}},
		{"from not an address", "authorization", "from", "not-an-address"},
		{"value missing", "authorization", "value", v1MissingField{}},
		{"value not numeric", "authorization", "value", "abc"},
		{"value null", "authorization", "value", nil},
		{"value json number", "authorization", "value", float64(100000)},
		{"value negative", "authorization", "value", "-1"},
		{"value over digit limit", "authorization", "value", strings.Repeat("1", 5000)},
		{"value above uint256", "authorization", "value", v1Uint256PlusOne},
		{"validBefore missing", "authorization", "validBefore", v1MissingField{}},
		{"validBefore too long", "authorization", "validBefore", strings.Repeat("9", 79)},
		{"validAfter not string", "authorization", "validAfter", []interface{}{}},
		{"to not string", "authorization", "to", 123},
		{"nonce not string", "authorization", "nonce", 123},
		{"nonce not hex", "authorization", "nonce", "zz"},
		{"nonce not 32 bytes", "authorization", "nonce", "0x0001"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body := v1MalformedBody()
			target := body
			if tc.parent != "" {
				target = body[tc.parent].(map[string]interface{})
			}
			if _, ok := tc.value.(v1MissingField); ok {
				delete(target, tc.key)
			} else {
				target[tc.key] = tc.value
			}
			field := tc.key
			if tc.parent != "" {
				field = tc.parent + "." + tc.key
			}
			assertV1InvalidPayload(t, body, field+" must be ")
		})
	}

	// v1 validates every payload as EIP-3009, as TypeScript and Python v1 do.
	t.Run("permit2-shaped payload", func(t *testing.T) {
		body := v1MalformedBody()
		delete(body, "authorization")
		body["permit2Authorization"] = map[string]interface{}{"from": v1MalformedPayer}
		assertV1InvalidPayload(t, body, "authorization must be an object")
	})

	t.Run("payer reported when from is readable", func(t *testing.T) {
		body := v1MalformedBody()
		body["authorization"].(map[string]interface{})["value"] = "abc"
		payload, requirements := v1MalformedPayment(body)
		_, err := NewExactEvmSchemeV1(&v1MalformedSigner{}, nil).Verify(context.Background(), payload, requirements, nil)
		var verifyErr *x402.VerifyError
		if assert.True(t, errors.As(err, &verifyErr), "verify: %v", err) {
			assert.Equal(t, ErrInvalidPayload, verifyErr.InvalidReason)
			assert.Equal(t, v1MalformedPayer, verifyErr.Payer)
		}
	})
}

func assertV1InvalidPayload(t *testing.T, body map[string]interface{}, messagePrefix string) {
	t.Helper()
	payload, requirements := v1MalformedPayment(body)

	signer := &v1MalformedSigner{}
	verifyResp, err := NewExactEvmSchemeV1(signer, nil).Verify(context.Background(), payload, requirements, nil)
	var verifyErr *x402.VerifyError
	if assert.Truef(t, errors.As(err, &verifyErr), "verify: got response %+v, error %v", verifyResp, err) {
		assert.Equal(t, ErrInvalidPayload, verifyErr.InvalidReason, "verify: %s", verifyErr.InvalidMessage)
		assert.True(t, strings.HasPrefix(verifyErr.InvalidMessage, messagePrefix), "verify message %q", verifyErr.InvalidMessage)
	}
	assert.Zero(t, signer.getCodeCalls, "verify called GetCode")

	signer = &v1MalformedSigner{}
	settleResp, err := NewExactEvmSchemeV1(signer, nil).Settle(context.Background(), payload, requirements, nil)
	var settleErr *x402.SettleError
	if assert.Truef(t, errors.As(err, &settleErr), "settle: got response %+v, error %v", settleResp, err) {
		assert.Equal(t, ErrInvalidPayload, settleErr.ErrorReason, "settle: %s", settleErr.ErrorMessage)
		assert.True(t, strings.HasPrefix(settleErr.ErrorMessage, messagePrefix), "settle message %q", settleErr.ErrorMessage)
		assert.Equal(t, x402.Network(v1MalformedNetwork), settleErr.Network)
	}
	assert.Zero(t, signer.writeContractCalls, "settle called WriteContract")
}

func v1MalformedBody() map[string]interface{} {
	return map[string]interface{}{
		"signature": "0x" + strings.Repeat("00", 65),
		"authorization": map[string]interface{}{
			"from":        v1MalformedPayer,
			"to":          v1MalformedRecipient,
			"value":       "100000",
			"validAfter":  "0",
			"validBefore": "9999999999",
			"nonce":       "0x" + strings.Repeat("11", 32),
		},
	}
}

func v1MalformedPayment(body map[string]interface{}) (types.PaymentPayloadV1, types.PaymentRequirementsV1) {
	extra := json.RawMessage(`{"name":"USDC","version":"2"}`)
	requirements := types.PaymentRequirementsV1{
		Scheme:            evm.SchemeExact,
		Network:           v1MalformedNetwork,
		MaxAmountRequired: "100000",
		PayTo:             v1MalformedRecipient,
		MaxTimeoutSeconds: 3600,
		Asset:             v1MalformedAsset,
		Extra:             &extra,
	}
	payload := types.PaymentPayloadV1{
		X402Version: 1,
		Scheme:      evm.SchemeExact,
		Network:     v1MalformedNetwork,
		Payload:     body,
	}
	return payload, requirements
}

// v1MalformedSigner fails every chain call and counts the calls a malformed payload must not reach.
type v1MalformedSigner struct {
	getCodeCalls       int
	writeContractCalls int
}

var errV1MalformedSigner = errors.New("unexpected chain call")

func (s *v1MalformedSigner) GetAddresses() []string { return nil }

func (s *v1MalformedSigner) ReadContract(context.Context, string, []byte, string, ...interface{}) (interface{}, error) {
	return nil, errV1MalformedSigner
}

func (s *v1MalformedSigner) VerifyTypedData(context.Context, string, evm.TypedDataDomain, map[string][]evm.TypedDataField, string, map[string]interface{}, []byte) (bool, error) {
	return false, errV1MalformedSigner
}

func (s *v1MalformedSigner) WriteContract(context.Context, string, []byte, string, []byte, ...interface{}) (string, error) {
	s.writeContractCalls++
	return "", errV1MalformedSigner
}

func (s *v1MalformedSigner) SendTransaction(context.Context, string, []byte) (string, error) {
	return "", errV1MalformedSigner
}

func (s *v1MalformedSigner) WaitForTransactionReceipt(context.Context, string) (*evm.TransactionReceipt, error) {
	return nil, errV1MalformedSigner
}

func (s *v1MalformedSigner) GetBalance(context.Context, string, string) (*big.Int, error) {
	return nil, errV1MalformedSigner
}

func (s *v1MalformedSigner) GetChainID(context.Context) (*big.Int, error) {
	return nil, errV1MalformedSigner
}

func (s *v1MalformedSigner) GetCode(context.Context, string) ([]byte, error) {
	s.getCodeCalls++
	return nil, errV1MalformedSigner
}
