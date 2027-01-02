package evm

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

const (
	validationPayer      = "0x1234567890123456789012345678901234567890"
	validationRecipient  = "0x0987654321098765432109876543210987654321"
	validationAsset      = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
	validationUint256Max = "115792089237316195423570985008687907853269984665640564039457584007913129639935"
	validationUint256Big = "115792089237316195423570985008687907853269984665640564039457584007913129639936"
	validationLowerAddr  = "0x036cbd53842c5426634e7929541ec2318f3dcf7e"
)

func validationEIP3009Body() map[string]interface{} {
	return map[string]interface{}{
		"signature": "0x" + strings.Repeat("00", 65),
		"authorization": map[string]interface{}{
			"from":        validationPayer,
			"to":          validationRecipient,
			"value":       "100000",
			"validAfter":  "0",
			"validBefore": "9999999999",
			"nonce":       "0x" + strings.Repeat("11", 32),
		},
	}
}

func validationPermit2Body() map[string]interface{} {
	return map[string]interface{}{
		"signature": "0x" + strings.Repeat("aa", 65),
		"permit2Authorization": map[string]interface{}{
			"from":      validationPayer,
			"permitted": map[string]interface{}{"token": validationAsset, "amount": "100000"},
			"spender":   X402ExactPermit2ProxyAddress,
			"nonce":     "12345678901234567890",
			"deadline":  "9999999999",
			"witness":   map[string]interface{}{"to": validationRecipient, "validAfter": "0"},
		},
	}
}

func TestValidateExactEvmPayloadBoundaries(t *testing.T) {
	cases := []struct {
		name  string
		key   string
		value string
		valid bool
	}{
		{"value 78 digits", "value", "1" + strings.Repeat("0", 77), true},
		{"value 79 digits", "value", "1" + strings.Repeat("0", 78), false},
		{"value uint256 max", "value", validationUint256Max, true},
		{"value uint256 max plus one", "value", validationUint256Big, false},
		{"value leading zeros", "value", "000100000", true},
		{"value leading plus", "value", "+100000", false},
		{"nonce with 0x", "nonce", "0x" + strings.Repeat("ab", 32), true},
		{"nonce without 0x", "nonce", strings.Repeat("ab", 32), true},
		{"nonce 31 bytes", "nonce", "0x" + strings.Repeat("ab", 31), false},
		{"from lowercase", "from", validationLowerAddr, true},
		{"from uppercase", "from", "0x" + strings.ToUpper(validationLowerAddr[2:]), true},
		{"from mixed case", "from", validationAsset, true},
		{"from mixed case bad checksum", "from", "0x036cbd53842c5426634e7929541eC2318f3dCF7e", true},
		{"from without 0x", "from", validationLowerAddr[2:], false},
		{"from 0X prefix", "from", "0X" + validationLowerAddr[2:], false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body := validationEIP3009Body()
			body["authorization"].(map[string]interface{})[tc.key] = tc.value
			msg := ValidateExactEvmPayload(body)
			assert.Equal(t, tc.valid, msg == "", msg)
		})
	}

	signatureCases := []struct {
		name    string
		value   interface{}
		missing bool
		want    string
	}{
		{name: "signature missing", missing: true, want: ""},
		{name: "signature nil", value: nil, want: ""},
		{name: "signature empty string", value: "", want: ""},
		{name: "signature 123", value: 123, want: "signature must be a string"},
		{name: "signature object", value: map[string]interface{}{}, want: "signature must be a string"},
	}
	for _, kind := range []struct {
		name string
		body func() map[string]interface{}
	}{
		{"eip3009", validationEIP3009Body},
		{"permit2", validationPermit2Body},
	} {
		for _, tc := range signatureCases {
			t.Run(kind.name+" "+tc.name, func(t *testing.T) {
				body := kind.body()
				if tc.missing {
					delete(body, "signature")
				} else {
					body["signature"] = tc.value
				}
				assert.Equal(t, tc.want, ValidateExactEvmPayload(body))
			})
		}
	}

	t.Run("signature checked before authorization", func(t *testing.T) {
		body := validationEIP3009Body()
		body["signature"] = 123
		delete(body, "authorization")
		assert.Equal(t, "signature must be a string", ValidateExactEvmPayload(body))
	})

	t.Run("address not string", func(t *testing.T) {
		body := validationEIP3009Body()
		body["authorization"].(map[string]interface{})["to"] = 123
		assert.Equal(t, "authorization.to must be a string", ValidateExactEvmPayload(body))
	})

	t.Run("address missing", func(t *testing.T) {
		body := validationEIP3009Body()
		delete(body["authorization"].(map[string]interface{}), "from")
		assert.Equal(t, "authorization.from must be a string", ValidateExactEvmPayload(body))
	})

	t.Run("address bad format", func(t *testing.T) {
		body := validationEIP3009Body()
		body["authorization"].(map[string]interface{})["from"] = "not-an-address"
		assert.Equal(t, "authorization.from must be an address", ValidateExactEvmPayload(body))
	})

	t.Run("permit2 address not string", func(t *testing.T) {
		body := validationPermit2Body()
		body["permit2Authorization"].(map[string]interface{})["witness"].(map[string]interface{})["to"] = 123
		assert.Equal(t, "permit2Authorization.witness.to must be a string", ValidateExactEvmPayload(body))
	})

	t.Run("permit2 address bad format", func(t *testing.T) {
		body := validationPermit2Body()
		body["permit2Authorization"].(map[string]interface{})["permitted"].(map[string]interface{})["token"] = "0x1234"
		assert.Equal(t, "permit2Authorization.permitted.token must be an address", ValidateExactEvmPayload(body))
	})

	t.Run("uint256 not string", func(t *testing.T) {
		body := validationEIP3009Body()
		body["authorization"].(map[string]interface{})["value"] = float64(100000)
		assert.Equal(t, "authorization.value must be a uint256 decimal string", ValidateExactEvmPayload(body))
	})

	t.Run("well-formed eip3009", func(t *testing.T) {
		assert.Empty(t, ValidateExactEvmPayload(validationEIP3009Body()))
	})

	t.Run("well-formed permit2", func(t *testing.T) {
		assert.Empty(t, ValidateExactEvmPayload(validationPermit2Body()))
	})
}

func TestValidateEIP3009PayloadRejectsPermit2Shape(t *testing.T) {
	body := validationPermit2Body()
	assert.Equal(t, "authorization must be an object", ValidateEIP3009Payload(body))
	assert.Empty(t, ValidateExactEvmPayload(body))
}

func TestExactEvmPayloadPayer(t *testing.T) {
	assert.Equal(t, validationPayer, ExactEvmPayloadPayer(validationEIP3009Body()))
	assert.Equal(t, validationPayer, ExactEvmPayloadPayer(validationPermit2Body()))

	body := validationEIP3009Body()
	body["authorization"].(map[string]interface{})["from"] = 123
	assert.Empty(t, ExactEvmPayloadPayer(body))
	assert.Empty(t, ExactEvmPayloadPayer(map[string]interface{}{}))
}
