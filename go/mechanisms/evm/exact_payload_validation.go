package evm

import (
	"fmt"
	"regexp"
)

var (
	exactPayloadAddressPattern = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	exactPayloadBytes32Pattern = regexp.MustCompile(`^(0x)?[0-9a-fA-F]{64}$`)
)

// ValidateExactEvmPayload checks that a raw exact EVM payload has the field types verify and
// settle parse, following the TypeScript validateExactEvmPayload. Permit2 and EIP-3009 payloads
// are told apart the same way verify and settle route them. It returns a message naming the first
// malformed field, or "" when the payload is well-formed.
func ValidateExactEvmPayload(payload map[string]interface{}) string {
	if IsPermit2Payload(payload) {
		if msg := exactPayloadSignatureMessage(payload); msg != "" {
			return msg
		}
		return validatePermit2Authorization(payload["permit2Authorization"])
	}
	return ValidateEIP3009Payload(payload)
}

// ValidateEIP3009Payload checks a raw payload as EIP-3009, following the TypeScript
// validateEip3009Payload. The v1 exact scheme validates every payload this way.
func ValidateEIP3009Payload(payload map[string]interface{}) string {
	if msg := exactPayloadSignatureMessage(payload); msg != "" {
		return msg
	}
	return validateEIP3009Authorization(payload["authorization"])
}

// ExactEvmPayloadPayer returns the authorization's from value when it is a string, without
// validating the rest of the payload.
func ExactEvmPayloadPayer(payload map[string]interface{}) string {
	key := "authorization"
	if IsPermit2Payload(payload) {
		key = "permit2Authorization"
	}
	authorization, _ := payload[key].(map[string]interface{})
	from, _ := authorization["from"].(string)
	return from
}

// exactPayloadSignatureMessage rejects a signature that is present but not a string. A missing or
// null signature is left to the existing missing-signature checks.
func exactPayloadSignatureMessage(payload map[string]interface{}) string {
	signature, present := payload["signature"]
	if !present || signature == nil {
		return ""
	}
	if _, ok := signature.(string); !ok {
		return "signature must be a string"
	}
	return ""
}

func validateEIP3009Authorization(value interface{}) string {
	authorization, ok := value.(map[string]interface{})
	if !ok {
		return "authorization must be an object"
	}
	if msg := firstInvalidAddress(authorization, "authorization.", "from", "to"); msg != "" {
		return msg
	}
	if nonce, ok := authorization["nonce"].(string); !ok || !exactPayloadBytes32Pattern.MatchString(nonce) {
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

// firstInvalidAddress requires each key to be a string holding a 0x-prefixed 20-byte hex address
// in any case. The checksum of a mixed-case address is not checked, as in TypeScript.
func firstInvalidAddress(fields map[string]interface{}, prefix string, keys ...string) string {
	for _, key := range keys {
		s, ok := fields[key].(string)
		if !ok {
			return fmt.Sprintf("%s%s must be a string", prefix, key)
		}
		if !exactPayloadAddressPattern.MatchString(s) {
			return fmt.Sprintf("%s%s must be an address", prefix, key)
		}
	}
	return ""
}

// firstInvalidUint256 requires each key to be a uint256 decimal string.
func firstInvalidUint256(fields map[string]interface{}, prefix string, keys ...string) string {
	for _, key := range keys {
		s, _ := fields[key].(string)
		if _, ok := ParseUint256String(s); !ok {
			return fmt.Sprintf("%s%s must be a uint256 decimal string", prefix, key)
		}
	}
	return ""
}
