package facilitator

import (
	"fmt"
	"regexp"

	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
)

var (
	payloadAddressPattern = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	payloadBytes32Pattern = regexp.MustCompile(`^(0x)?[0-9a-fA-F]{64}$`)
)

// validateExactEvmPayload checks that a raw exact EVM payload has the field types verify and
// settle parse, matching the TypeScript and Python validators. It returns a message naming the
// first malformed field, or "" when the payload is well-formed. The signature is left to the
// existing checks.
func validateExactEvmPayload(payload map[string]interface{}) string {
	if evm.IsPermit2Payload(payload) {
		return validatePermit2Authorization(payload["permit2Authorization"])
	}
	return validateEIP3009Authorization(payload["authorization"])
}

func validateEIP3009Authorization(value interface{}) string {
	authorization, ok := value.(map[string]interface{})
	if !ok {
		return "authorization must be an object"
	}
	if msg := firstInvalidAddress(authorization, "authorization.", "from", "to"); msg != "" {
		return msg
	}
	if nonce, ok := authorization["nonce"].(string); !ok || !payloadBytes32Pattern.MatchString(nonce) {
		return "authorization.nonce must be a 32-byte hex string"
	}
	return firstInvalidUint256(authorization, "authorization.", "value", "validAfter", "validBefore")
}

func validatePermit2Authorization(value interface{}) string {
	authorization, ok := value.(map[string]interface{})
	if !ok {
		return "permit2Authorization must be an object"
	}
	permitted, ok := authorization["permitted"].(map[string]interface{})
	if !ok {
		return "permit2Authorization.permitted must be an object"
	}
	witness, ok := authorization["witness"].(map[string]interface{})
	if !ok {
		return "permit2Authorization.witness must be an object"
	}
	const prefix = "permit2Authorization."
	for _, msg := range []string{
		firstInvalidAddress(authorization, prefix, "from", "spender"),
		firstInvalidAddress(permitted, prefix+"permitted.", "token"),
		firstInvalidAddress(witness, prefix+"witness.", "to"),
		firstInvalidUint256(authorization, prefix, "nonce", "deadline"),
		firstInvalidUint256(permitted, prefix+"permitted.", "amount"),
		firstInvalidUint256(witness, prefix+"witness.", "validAfter"),
	} {
		if msg != "" {
			return msg
		}
	}
	return ""
}

// firstInvalidAddress requires each key to be a 0x-prefixed 20-byte hex address in any case.
func firstInvalidAddress(fields map[string]interface{}, prefix string, keys ...string) string {
	for _, key := range keys {
		s, ok := fields[key].(string)
		if !ok || !payloadAddressPattern.MatchString(s) {
			return fmt.Sprintf("%s%s must be an address", prefix, key)
		}
	}
	return ""
}

// firstInvalidUint256 requires each key to be a uint256 decimal string.
func firstInvalidUint256(fields map[string]interface{}, prefix string, keys ...string) string {
	for _, key := range keys {
		s, _ := fields[key].(string)
		if _, ok := evm.ParseUint256String(s); !ok {
			return fmt.Sprintf("%s%s must be a uint256 decimal string", prefix, key)
		}
	}
	return ""
}

// exactEvmPayloadPayer returns the authorization's from value when it is a string.
func exactEvmPayloadPayer(payload map[string]interface{}) string {
	key := "authorization"
	if evm.IsPermit2Payload(payload) {
		key = "permit2Authorization"
	}
	authorization, _ := payload[key].(map[string]interface{})
	from, _ := authorization["from"].(string)
	return from
}
