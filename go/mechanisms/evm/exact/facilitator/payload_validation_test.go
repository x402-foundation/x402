package facilitator

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestValidateExactEvmPayloadBoundaries(t *testing.T) {
	const (
		uint256Max   = "115792089237316195423570985008687907853269984665640564039457584007913129639935"
		lowerAddress = "0x036cbd53842c5426634e7929541ec2318f3dcf7e"
	)
	cases := []struct {
		name  string
		key   string
		value string
		valid bool
	}{
		{"value 78 digits", "value", "1" + strings.Repeat("0", 77), true},
		{"value 79 digits", "value", "1" + strings.Repeat("0", 78), false},
		{"value uint256 max", "value", uint256Max, true},
		{"value uint256 max plus one", "value", uint256PlusOne, false},
		{"value leading zeros", "value", "000100000", true},
		{"nonce with 0x", "nonce", "0x" + strings.Repeat("ab", 32), true},
		{"nonce without 0x", "nonce", strings.Repeat("ab", 32), true},
		{"nonce 31 bytes", "nonce", "0x" + strings.Repeat("ab", 31), false},
		{"from lowercase", "from", lowerAddress, true},
		{"from uppercase", "from", "0x" + strings.ToUpper(lowerAddress[2:]), true},
		{"from mixed case", "from", malformedAsset, true},
		{"from mixed case bad checksum", "from", "0x036cbd53842c5426634e7929541eC2318f3dCF7e", true},
		{"from without 0x", "from", lowerAddress[2:], false},
		{"from 0X prefix", "from", "0X" + lowerAddress[2:], false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body := malformedEIP3009Body()
			body["authorization"].(map[string]interface{})[tc.key] = tc.value
			assert.Equal(t, tc.valid, validateExactEvmPayload(body) == "", validateExactEvmPayload(body))
		})
	}

	t.Run("signature is not inspected", func(t *testing.T) {
		body := malformedEIP3009Body()
		delete(body, "signature")
		assert.Empty(t, validateExactEvmPayload(body))
	})

	t.Run("well-formed permit2", func(t *testing.T) {
		assert.Empty(t, validateExactEvmPayload(malformedPermit2Body()))
	})
}
