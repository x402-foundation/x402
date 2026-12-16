package batchsettlement

import (
	"fmt"

	x402 "github.com/x402-foundation/x402/go/v2"
)

const (
	// CancelActionRelease is the cancelAction that drops the admission reservation
	// a facilitator-managed /verify created. It is the meaning of an absent cancelAction.
	CancelActionRelease = "release"

	// CancelActionRollback is the cancelAction that rolls back the charge an
	// upfront settle committed before the resource handler.
	CancelActionRollback = "rollback"
)

// IsUpfrontPaymentFlow reports whether requirements extra selects the upfront payment flow.
func IsUpfrontPaymentFlow(extra map[string]interface{}) bool {
	flow, _ := extra["paymentFlow"].(string)
	return flow == string(x402.PaymentFlowUpfront)
}

// CancelActionOf reads the server-authored cancelAction of a cancel settle payload.
// An absent cancelAction is CancelActionRelease; a non-string or unknown value is an error.
func CancelActionOf(raw map[string]interface{}) (string, error) {
	value, present := raw["cancelAction"]
	if !present {
		return CancelActionRelease, nil
	}
	action, _ := value.(string)
	switch action {
	case CancelActionRelease, CancelActionRollback:
		return action, nil
	default:
		return "", fmt.Errorf("unknown cancelAction %v", value)
	}
}
