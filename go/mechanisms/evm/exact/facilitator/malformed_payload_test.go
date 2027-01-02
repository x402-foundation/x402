package facilitator

import (
	"context"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/crypto"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	"github.com/x402-foundation/x402/go/v2/types"
)

const (
	malformedNetwork   = "eip155:84532"
	malformedPayer     = "0x1234567890123456789012345678901234567890"
	malformedRecipient = "0x0987654321098765432109876543210987654321"
	malformedAsset     = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
	uint256PlusOne     = "115792089237316195423570985008687907853269984665640564039457584007913129639936"
)

var malformedNonce = "0x" + strings.Repeat("11", 32)

type missingField struct{}

type malformedCase struct {
	name  string
	path  []string
	value interface{}
}

func TestMalformedExactEvmPayload(t *testing.T) {
	eip3009Cases := []malformedCase{
		{"authorization missing", []string{"authorization"}, missingField{}},
		{"authorization not object", []string{"authorization"}, "oops"},
		{"from missing", []string{"authorization", "from"}, missingField{}},
		{"from not an address", []string{"authorization", "from"}, "not-an-address"},
		{"value missing", []string{"authorization", "value"}, missingField{}},
		{"value not numeric", []string{"authorization", "value"}, "abc"},
		{"value null", []string{"authorization", "value"}, nil},
		{"value json number", []string{"authorization", "value"}, float64(100000)},
		{"value negative", []string{"authorization", "value"}, "-1"},
		{"value over digit limit", []string{"authorization", "value"}, strings.Repeat("1", 5000)},
		{"value above uint256", []string{"authorization", "value"}, uint256PlusOne},
		{"validBefore missing", []string{"authorization", "validBefore"}, missingField{}},
		{"validBefore too long", []string{"authorization", "validBefore"}, strings.Repeat("9", 79)},
		{"validAfter not string", []string{"authorization", "validAfter"}, []interface{}{}},
		{"to not string", []string{"authorization", "to"}, 123},
		{"nonce not string", []string{"authorization", "nonce"}, 123},
		{"nonce not hex", []string{"authorization", "nonce"}, "zz"},
		{"nonce not 32 bytes", []string{"authorization", "nonce"}, "0x0001"},
		{"signature not string", []string{"signature"}, 123},
	}

	permit2Cases := []malformedCase{
		{"authorization not object", []string{"permit2Authorization"}, "oops"},
		{"permitted not object", []string{"permit2Authorization", "permitted"}, nil},
		{"witness not object", []string{"permit2Authorization", "witness"}, []interface{}{}},
		{"from not string", []string{"permit2Authorization", "from"}, 123},
		{"spender missing", []string{"permit2Authorization", "spender"}, missingField{}},
		{"token not string", []string{"permit2Authorization", "permitted", "token"}, nil},
		{"witness to not string", []string{"permit2Authorization", "witness", "to"}, 123},
		{"nonce not numeric", []string{"permit2Authorization", "nonce"}, "abc"},
		{"nonce above uint256", []string{"permit2Authorization", "nonce"}, uint256PlusOne},
		{"deadline missing", []string{"permit2Authorization", "deadline"}, missingField{}},
		{"deadline over digit limit", []string{"permit2Authorization", "deadline"}, strings.Repeat("1", 5000)},
		{"amount negative", []string{"permit2Authorization", "permitted", "amount"}, "-1"},
		{"amount json number", []string{"permit2Authorization", "permitted", "amount"}, float64(100000)},
		{"validAfter list", []string{"permit2Authorization", "witness", "validAfter"}, []interface{}{}},
		{"signature not string", []string{"signature"}, 123},
	}

	t.Run("eip3009", func(t *testing.T) {
		for _, tc := range eip3009Cases {
			t.Run(tc.name, func(t *testing.T) {
				body := malformedEIP3009Body()
				setMalformedField(body, tc.path, tc.value)
				assertInvalidExactEvmPayload(t, body)
			})
		}

		t.Run("from is a 32-byte hex value", func(t *testing.T) {
			body, from := signedEIP3009Body(t)
			body["authorization"].(map[string]interface{})["from"] = "0x" + strings.Repeat("0", 24) + strings.ToLower(from[2:])
			assertInvalidExactEvmPayload(t, body)
		})

		t.Run("value leading plus", func(t *testing.T) {
			body, _ := signedEIP3009Body(t)
			body["authorization"].(map[string]interface{})["value"] = "+100000"
			assertInvalidExactEvmPayload(t, body)
		})
	})

	t.Run("permit2", func(t *testing.T) {
		for _, tc := range permit2Cases {
			t.Run(tc.name, func(t *testing.T) {
				body := malformedPermit2Body()
				setMalformedField(body, tc.path, tc.value)
				assertInvalidExactEvmPayload(t, body)
			})
		}
	})
}

func assertInvalidExactEvmPayload(t *testing.T, body map[string]interface{}) {
	t.Helper()
	requirements := types.PaymentRequirements{
		Scheme:            evm.SchemeExact,
		Network:           malformedNetwork,
		Asset:             malformedAsset,
		Amount:            "100000",
		PayTo:             malformedRecipient,
		MaxTimeoutSeconds: 3600,
		Extra:             map[string]interface{}{"name": "USD Coin", "version": "2"},
	}
	payload := types.PaymentPayload{X402Version: 2, Accepted: requirements, Payload: body}
	scheme := NewExactEvmScheme(malformedPayloadSigner{}, nil)

	verifyResp, verifyErr := scheme.Verify(context.Background(), payload, requirements, nil)
	var verifyReason *x402.VerifyError
	if assert.ErrorAsf(t, verifyErr, &verifyReason, "verify: got response %+v", verifyResp) {
		assert.Equal(t, ErrInvalidPayload, verifyReason.InvalidReason, "verify")
	}

	settleResp, settleErr := scheme.Settle(context.Background(), payload, requirements, nil)
	var settleReason *x402.SettleError
	if assert.ErrorAsf(t, settleErr, &settleReason, "settle: got response %+v", settleResp) {
		assert.Equal(t, ErrInvalidPayload, settleReason.ErrorReason, "settle")
	}
}

func setMalformedField(body map[string]interface{}, path []string, value interface{}) {
	parent := body
	for _, key := range path[:len(path)-1] {
		parent = parent[key].(map[string]interface{})
	}
	key := path[len(path)-1]
	if _, ok := value.(missingField); ok {
		delete(parent, key)
		return
	}
	parent[key] = value
}

func malformedEIP3009Body() map[string]interface{} {
	return map[string]interface{}{
		"signature": "0x" + strings.Repeat("00", 65),
		"authorization": map[string]interface{}{
			"from":        malformedPayer,
			"to":          malformedRecipient,
			"value":       "100000",
			"validAfter":  "0",
			"validBefore": "9999999999",
			"nonce":       malformedNonce,
		},
	}
}

func malformedPermit2Body() map[string]interface{} {
	return map[string]interface{}{
		"signature": "0x" + strings.Repeat("aa", 65),
		"permit2Authorization": map[string]interface{}{
			"from":      malformedPayer,
			"permitted": map[string]interface{}{"token": malformedAsset, "amount": "100000"},
			"spender":   evm.X402ExactPermit2ProxyAddress,
			"nonce":     "12345678901234567890",
			"deadline":  "9999999999",
			"witness":   map[string]interface{}{"to": malformedRecipient, "validAfter": "0"},
		},
	}
}

func signedEIP3009Body(t *testing.T) (map[string]interface{}, string) {
	t.Helper()
	key, err := crypto.GenerateKey()
	require.NoError(t, err)
	from := crypto.PubkeyToAddress(key.PublicKey).Hex()
	authorization := evm.ExactEIP3009Authorization{
		From:        from,
		To:          malformedRecipient,
		Value:       "100000",
		ValidAfter:  "0",
		ValidBefore: "9999999999",
		Nonce:       malformedNonce,
	}
	chainID, err := evm.GetEvmChainId(malformedNetwork)
	require.NoError(t, err)
	hash, err := evm.HashEIP3009Authorization(authorization, chainID, evm.NormalizeAddress(malformedAsset), "USD Coin", "2")
	require.NoError(t, err)
	signature, err := crypto.Sign(hash, key)
	require.NoError(t, err)
	signature[64] += 27

	body := map[string]interface{}{
		"signature": "0x" + hex.EncodeToString(signature),
		"authorization": map[string]interface{}{
			"from":        authorization.From,
			"to":          authorization.To,
			"value":       authorization.Value,
			"validAfter":  authorization.ValidAfter,
			"validBefore": authorization.ValidBefore,
			"nonce":       authorization.Nonce,
		},
	}
	return body, from
}

// malformedPayloadSigner treats the asset as a deployed contract and every other address as an EOA.
type malformedPayloadSigner struct {
	canonicalAmountSigner
}

func (malformedPayloadSigner) GetCode(_ context.Context, address string) ([]byte, error) {
	if strings.EqualFold(address, malformedAsset) {
		return []byte{0x01}, nil
	}
	return nil, nil
}

func (malformedPayloadSigner) WriteContract(context.Context, string, []byte, string, []byte, ...interface{}) (string, error) {
	return "0x" + strings.Repeat("ab", 32), nil
}

func (malformedPayloadSigner) WaitForTransactionReceipt(context.Context, string) (*evm.TransactionReceipt, error) {
	return &evm.TransactionReceipt{Status: evm.TxStatusSuccess}, nil
}
