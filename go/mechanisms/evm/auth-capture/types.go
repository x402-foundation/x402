package authcapture

import (
	"strings"

	"github.com/ethereum/go-ethereum/common"

	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
)

// PaymentInfoStruct is the onchain PaymentInfo struct (canonical Solidity names).
type PaymentInfoStruct struct {
	Operator            string `json:"operator"`
	Payer               string `json:"payer"`
	Receiver            string `json:"receiver"`
	Token               string `json:"token"`
	MaxAmount           string `json:"maxAmount"`
	PreApprovalExpiry   uint64 `json:"preApprovalExpiry"`
	AuthorizationExpiry uint64 `json:"authorizationExpiry"`
	RefundExpiry        uint64 `json:"refundExpiry"`
	MinFeeBps           uint16 `json:"minFeeBps"`
	MaxFeeBps           uint16 `json:"maxFeeBps"`
	FeeReceiver         string `json:"feeReceiver"`
	Salt                string `json:"salt"`
}

// AuthorizerMode says who produces authorizerSignature for a published receiverAuthorizer:
//   - AuthorizerModeSelf: the server's receiver-authorizer signer, which signs locally.
//   - AuthorizerModeDelegated: a non-zero authorizer the server holds no key for; payloads go
//     out unsigned and the facilitator signs after authenticating the request out of band.
//   - AuthorizerModeCollectOnly: the zero address; the facilitator relays no lifecycle.
type AuthorizerMode string

const (
	AuthorizerModeSelf        AuthorizerMode = "self"
	AuthorizerModeDelegated   AuthorizerMode = "delegated"
	AuthorizerModeCollectOnly AuthorizerMode = "collect-only"
)

// AuthCaptureExtra is the parsed requirements.Extra (absolute deadlines).
type AuthCaptureExtra struct {
	CaptureAuthorizer   string
	CaptureDeadline     uint64
	RefundDeadline      uint64
	FeeRecipient        string
	MinFeeBps           uint16
	MaxFeeBps           uint16
	Name                string
	Version             string
	PaymentFlow         string
	CaptureMode         string
	AutoCapture         bool
	ReceiverAuthorizer  string
	Policy              string
	OperatorType        string
	AssetTransferMethod string
	AuthCaptureEscrow   string
}

// Eip3009Authorization is the ERC-3009 ReceiveWithAuthorization message on the wire.
type Eip3009Authorization struct {
	From        string `json:"from"`
	To          string `json:"to"`
	Value       string `json:"value"`
	ValidAfter  string `json:"validAfter"`
	ValidBefore string `json:"validBefore"`
	Nonce       string `json:"nonce"`
}

// Permit2TokenPermissions is the permitted token/amount pair inside PermitTransferFrom.
type Permit2TokenPermissions struct {
	Token  string `json:"token"`
	Amount string `json:"amount"`
}

// Permit2Authorization is the Permit2 PermitTransferFrom message on the wire.
type Permit2Authorization struct {
	From      string                  `json:"from"`
	Permitted Permit2TokenPermissions `json:"permitted"`
	Spender   string                  `json:"spender"`
	Nonce     string                  `json:"nonce"`
	Deadline  string                  `json:"deadline"`
}

// chargeFields are the completion fields a server adds to a collect payload for a charge.
var chargeFields = []string{"amount", "feeBps", "feeAmount", "feeReceiver", "authorizerSignature"}

// isUint256DecimalString reports whether value is a string of digits within the uint256 range.
func isUint256DecimalString(value interface{}) bool {
	s, ok := value.(string)
	if !ok {
		return false
	}
	_, ok = evm.ParseUint256String(s)
	return ok
}

// isUintNumber reports whether value is a JSON number that fits in a uint<bits>.
func isUintNumber(value interface{}, bits uint) bool {
	n, ok := JSONNumberToUint64(value)
	return ok && n < 1<<bits
}

// isAnyCaseAddress reports whether value is a 0x-prefixed 20-byte address in any casing, for
// fields that are checksummed before they are encoded.
func isAnyCaseAddress(value interface{}) bool {
	s, ok := value.(string)
	return ok && len(s) == 42 && common.IsHexAddress(s)
}

// IsEncodableAddress reports whether value is an address ABI encoding accepts. All-lowercase
// and all-uppercase hex carry no checksum. Mixed-case addresses must match EIP-55.
func IsEncodableAddress(value interface{}) bool {
	if !isAnyCaseAddress(value) {
		return false
	}
	s := value.(string)
	hexPart := s[2:]
	if hexPart == strings.ToLower(hexPart) || hexPart == strings.ToUpper(hexPart) {
		return true
	}
	return s == common.HexToAddress(s).Hex()
}

func isHexString(value interface{}) bool {
	s, ok := value.(string)
	if !ok {
		return false
	}
	if !strings.HasPrefix(s, "0x") && !strings.HasPrefix(s, "0X") {
		return false
	}
	hexPart := s[2:]
	if len(hexPart) == 0 || len(hexPart) > 64 {
		return false
	}
	for _, c := range hexPart {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') && (c < 'A' || c > 'F') {
			return false
		}
	}
	return true
}

func hasChargeFields(v map[string]interface{}) bool {
	for _, key := range chargeFields {
		if _, ok := v[key]; ok {
			return true
		}
	}
	return false
}

// hasFeeField reports which fee field a payload carries: feeBps (v1.0) or feeAmount (v1.1).
// A field is carried only when it is well-formed and the other one is absent.
func hasFeeField(v map[string]interface{}) (hasFeeBps, hasFeeAmount bool) {
	_, feeBpsPresent := v["feeBps"]
	_, feeAmountPresent := v["feeAmount"]
	hasFeeBps = isUintNumber(v["feeBps"], 16) && !feeAmountPresent
	hasFeeAmount = isUint256DecimalString(v["feeAmount"]) && !feeBpsPresent
	return hasFeeBps, hasFeeAmount
}

// isOptionalString reports whether key is absent or a string.
func isOptionalString(v map[string]interface{}, key string) bool {
	value, present := v[key]
	if !present {
		return true
	}
	_, ok := value.(string)
	return ok
}

// isCompleteCharge requires the amount, feeReceiver and exactly one fee field. The authorizer
// signature is optional because a facilitator-delegated authorizer produces it at settle time.
func isCompleteCharge(v map[string]interface{}) bool {
	hasFeeBps, hasFeeAmount := hasFeeField(v)
	return isUint256DecimalString(v["amount"]) && isAnyCaseAddress(v["feeReceiver"]) &&
		isOptionalString(v, "authorizerSignature") && hasFeeBps != hasFeeAmount
}

// isCollectEnvelope checks the fields shared by both collect payload shapes.
func isCollectEnvelope(v map[string]interface{}) bool {
	if _, ok := v["signature"].(string); !ok {
		return false
	}
	if !isHexString(v["salt"]) {
		return false
	}
	saltNonce, saltNoncePresent := v["saltNonce"]
	if saltNoncePresent && !isHexString(saltNonce) {
		return false
	}
	if !hasChargeFields(v) {
		return true
	}
	return saltNoncePresent && isCompleteCharge(v)
}

// IsEip3009Payload reports whether value is an EIP-3009-shaped auth-capture collect payload.
func IsEip3009Payload(value interface{}) bool {
	v, ok := value.(map[string]interface{})
	if !ok || v["type"] != nil {
		return false
	}
	auth, ok := v["authorization"].(map[string]interface{})
	if !ok || auth == nil {
		return false
	}
	nonce, _ := auth["nonce"].(string)
	if !IsEncodableAddress(auth["from"]) ||
		!isAnyCaseAddress(auth["to"]) ||
		!isUint256DecimalString(auth["value"]) ||
		!isUint256DecimalString(auth["validAfter"]) ||
		!isUint256DecimalString(auth["validBefore"]) ||
		len(nonce) != 66 || !isHexString(nonce) {
		return false
	}
	return isCollectEnvelope(v)
}

// IsPermit2Payload reports whether value is a Permit2-shaped auth-capture collect payload.
func IsPermit2Payload(value interface{}) bool {
	v, ok := value.(map[string]interface{})
	if !ok || v["type"] != nil {
		return false
	}
	auth, ok := v["permit2Authorization"].(map[string]interface{})
	if !ok || auth == nil {
		return false
	}
	if !IsEncodableAddress(auth["from"]) ||
		!isAnyCaseAddress(auth["spender"]) ||
		!isUint256DecimalString(auth["nonce"]) ||
		!isUint256DecimalString(auth["deadline"]) {
		return false
	}
	permitted, ok := auth["permitted"].(map[string]interface{})
	if !ok || permitted == nil {
		return false
	}
	if !isAnyCaseAddress(permitted["token"]) || !isUint256DecimalString(permitted["amount"]) {
		return false
	}
	return isCollectEnvelope(v)
}

func isPaymentInfoStructMap(value interface{}) bool {
	v, ok := value.(map[string]interface{})
	if !ok {
		return false
	}
	for _, key := range []string{"operator", "payer", "receiver", "token", "feeReceiver"} {
		if !IsEncodableAddress(v[key]) {
			return false
		}
	}
	maxAmount, _ := v["maxAmount"].(string)
	amount, ok := evm.ParseUint256String(maxAmount)
	if !ok || amount.BitLen() > 120 {
		return false
	}
	if !isHexString(v["salt"]) {
		return false
	}
	for _, key := range []string{"preApprovalExpiry", "authorizationExpiry", "refundExpiry"} {
		if !isUintNumber(v[key], 48) {
			return false
		}
	}
	for _, key := range []string{"minFeeBps", "maxFeeBps"} {
		if !isUintNumber(v[key], 16) {
			return false
		}
	}
	return true
}

// IsLifecyclePayload reports whether value names a supported lifecycle operation
// ("capture", "void" or "refund"). Field-level validation is in the per-type guards.
func IsLifecyclePayload(value interface{}) bool {
	v, ok := value.(map[string]interface{})
	if !ok {
		return false
	}
	t, ok := v["type"].(string)
	return ok && (t == "capture" || t == "void" || t == "refund")
}

// IsCapturePayload reports whether value is a capture lifecycle payload. The signatures are
// optional so a facilitator-delegated authorizer can sign them at settle time.
func IsCapturePayload(value interface{}) bool {
	v, ok := value.(map[string]interface{})
	if !ok || !IsLifecyclePayload(value) || v["type"] != "capture" {
		return false
	}
	hasFeeBps, hasFeeAmount := hasFeeField(v)
	if hasFeeBps == hasFeeAmount {
		return false
	}
	if !isPaymentInfoStructMap(v["paymentInfo"]) || !isHexString(v["saltNonce"]) {
		return false
	}
	for _, key := range []string{"amount", "expectedCapturableAmount", "expectedRefundableAmount"} {
		if !isUint256DecimalString(v[key]) {
			return false
		}
	}
	if !isAnyCaseAddress(v["feeReceiver"]) {
		return false
	}
	return isOptionalString(v, "authorizerSignature") &&
		isOptionalString(v, "voidAuthorizerSignature") &&
		isDelegatedCaptureShape(v)
}

// isDelegatedCaptureShape applies the cross-field rules for a capture whose signatures may be
// delegated: a void signature needs the capture signature, and voidRemainder is the unsigned
// stand-in for the void signature.
func isDelegatedCaptureShape(v map[string]interface{}) bool {
	_, hasAuthorizerSig := v["authorizerSignature"]
	_, hasVoidSig := v["voidAuthorizerSignature"]
	if voidRemainder, present := v["voidRemainder"]; present {
		return voidRemainder == true && !hasAuthorizerSig && !hasVoidSig
	}
	return hasAuthorizerSig || !hasVoidSig
}

// IsVoidPayload reports whether value is a void lifecycle payload.
func IsVoidPayload(value interface{}) bool {
	v, ok := value.(map[string]interface{})
	if !ok || !IsLifecyclePayload(value) || v["type"] != "void" {
		return false
	}
	_, hasVoidSig := v["voidAuthorizerSignature"]
	_, hasVoidRemainder := v["voidRemainder"]
	return isPaymentInfoStructMap(v["paymentInfo"]) &&
		isHexString(v["saltNonce"]) &&
		isOptionalString(v, "authorizerSignature") &&
		!hasVoidSig &&
		!hasVoidRemainder
}

// IsRefundPayload reports whether value is a refund lifecycle payload.
func IsRefundPayload(value interface{}) bool {
	v, ok := value.(map[string]interface{})
	if !ok || !IsLifecyclePayload(value) || v["type"] != "refund" {
		return false
	}
	if !isPaymentInfoStructMap(v["paymentInfo"]) || !isHexString(v["saltNonce"]) {
		return false
	}
	for _, key := range []string{"amount", "expectedCapturableAmount", "expectedRefundableAmount"} {
		if !isUint256DecimalString(v[key]) {
			return false
		}
	}
	_, hasVoidSig := v["voidAuthorizerSignature"]
	_, hasVoidRemainder := v["voidRemainder"]
	return isOptionalString(v, "authorizerSignature") && !hasVoidSig && !hasVoidRemainder
}
