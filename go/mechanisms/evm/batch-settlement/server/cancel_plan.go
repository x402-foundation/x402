package server

import (
	x402 "github.com/x402-foundation/x402/go/v2"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
)

// CancelPlan is what a verified-payment cancellation does for a batched payment:
// CancelPlanNone, CancelPlanRelease or CancelPlanRollback. planCancel computes it once;
// SettleOnCancel, the cancel hook and the settle payload enrichment all follow it.
type CancelPlan interface {
	cancelPlan()
}

// CancelPlanNone needs no cancel handling.
type CancelPlanNone struct{}

// CancelPlanRelease drops the admission reservation of a verified payment.
type CancelPlanRelease struct{}

// CancelPlanRollback rolls back the charge an upfront settle committed before the handler.
type CancelPlanRollback struct{}

func (CancelPlanNone) cancelPlan()     {}
func (CancelPlanRelease) cancelPlan()  {}
func (CancelPlanRollback) cancelPlan() {}

// planCancel classifies a cancellation from its reason, the completed settle phases and
// the payload kind. Refunds skip the handler, so they never have a charge to roll back.
func planCancel(ctx x402.VerifiedPaymentCanceledContext) CancelPlan {
	if ctx.Payload == nil {
		return CancelPlanNone{}
	}
	raw := ctx.Payload.GetPayload()
	if !batchsettlement.IsBatchedPayload(raw) {
		return CancelPlanNone{}
	}
	switch ctx.Reason {
	case x402.CancellationReasonHandlerFailed, x402.CancellationReasonHandlerThrew:
		if x402.SettledPhasesContain(ctx.SettledPhases, x402.SettlePhaseBeforeHandler) && !batchsettlement.IsRefundPayload(raw) {
			return CancelPlanRollback{}
		}
		return CancelPlanRelease{}
	case x402.CancellationReasonAfterVerifyAborted, x402.CancellationReasonSettlementPreflightFailed:
		return CancelPlanRelease{}
	default:
		return CancelPlanNone{}
	}
}
