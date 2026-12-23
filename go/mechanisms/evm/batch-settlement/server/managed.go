package server

import (
	"errors"
	"fmt"
	"log"
	"math/big"
	"strconv"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/types"
)

// isCorrectiveMismatch reports whether a verify rejection carries a
// resyncable cumulative baseline. The facilitator emits
// ErrCumulativeAmountMismatch for managed voucher-store drift, while the
// shared client handshake also accepts ErrCumulativeBelowClaimed (canonical
// facilitator form); the server must propagate corrective extras for both or
// the client's ProcessCorrectivePaymentRequired sees a 402 without
// channelState/voucherState and falls back to stale onchain recovery.
func isCorrectiveMismatch(reason string) bool {
	return reason == batchsettlement.ErrCumulativeAmountMismatch ||
		reason == batchsettlement.ErrCumulativeBelowClaimed
}

// handleManagedBeforeVerify is a pass-through verify: min-deposit and
// channel-id binding only. Admission stays with the facilitator. Under upfront,
// only a refund runs /verify; the facilitator re-verifies vouchers and deposits
// at settle.
func handleManagedBeforeVerify(s *BatchSettlementEvmScheme, ctx x402.VerifyContext) (*x402.BeforeHookResult, error) {
	raw := ctx.Payload.GetPayload()
	if !batchsettlement.IsBatchedPayload(raw) {
		return nil, nil
	}
	if abort := AbortIfUnexpectedServerAuthoredSettleFields(raw); abort != nil {
		return abort, nil
	}
	minDepositAbort, hintErr := AbortIfBelowMinDeposit(s, raw, ctx.Requirements)
	if hintErr != nil {
		return nil, hintErr
	}
	if minDepositAbort != nil {
		return minDepositAbort, nil
	}
	if abort := AbortIfChannelUnbound(raw, ctx.Requirements.GetNetwork()); abort != nil {
		return abort, nil
	}
	if batchsettlement.IsUpfrontPaymentFlow(ctx.Requirements.GetExtra()) && batchsettlement.IsRefundPayload(raw) {
		return &x402.BeforeHookResult{RequireVerify: true}, nil
	}
	return nil, nil
}

// handleManagedAfterVerify stashes a channel view for refund enrichment and
// the replica, or corrective extras. Refunds skip the resource handler.
func handleManagedAfterVerify(s *BatchSettlementEvmScheme, ctx x402.VerifyResultContext) (*x402.AfterVerifyResult, error) {
	raw := ctx.Payload.GetPayload()
	if !batchsettlement.IsBatchedPayload(raw) {
		return nil, nil
	}
	if ctx.Result == nil {
		return nil, nil
	}
	if !ctx.Result.IsValid {
		if isCorrectiveMismatch(ctx.Result.InvalidReason) {
			ex := ctx.Result.Extra
			channelState := readCorrectiveChannelState(ex)
			voucherState := readCorrectiveVoucherState(ex)
			if channelState != nil || voucherState != nil {
				s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{
					CorrectiveChannelState: channelState,
					CorrectiveVoucherState: voucherState,
				}, requestContextTtl(ctx.Requirements.GetMaxTimeoutSeconds()))
			}
		}
		return nil, nil
	}

	ex := ctx.Result.Extra
	voucher, _ := raw["voucher"].(map[string]interface{})
	channelId, _ := voucher["channelId"].(string)

	pendingId, _ := ex["pendingId"].(string)
	if pendingId == "" {
		return verificationStateUnavailableAfter(), nil
	}
	s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{
		ChannelId:            channelId,
		PendingId:            pendingId,
		ReservationCommitted: reservationFlag(true),
	}, requestContextTtl(ctx.Requirements.GetMaxTimeoutSeconds()))

	state, ok := parseManagedChannelState(ex)
	if !ok {
		return verificationStateUnavailableAfter(), nil
	}
	if !batchsettlement.IsRefundPayload(raw) && state.WithdrawRequestedAt != 0 {
		return withdrawalPendingAbortAfter(), nil
	}
	snapshot := toChannelView(raw, state, ctx.Requirements.GetNetwork())
	s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{ChannelSnapshot: &snapshot})

	if batchsettlement.IsRefundPayload(raw) {
		return SkipHandlerForRefund(channelId), nil
	}
	return nil, nil
}

// handleManagedEnrichPaymentRequiredResponse copies facilitator-supplied
// corrective extras onto the matching 402 accept.
func handleManagedEnrichPaymentRequiredResponse(s *BatchSettlementEvmScheme, ctx x402.PaymentRequiredContext) {
	if !isCorrectiveMismatch(ctx.Error) || ctx.PaymentPayload == nil {
		return
	}
	requestContext := s.TakeRequestContext(ctx.PaymentPayload)
	if requestContext == nil || requestContext.CorrectiveChannelState == nil || requestContext.CorrectiveVoucherState == nil {
		return
	}
	network := ctx.PaymentPayload.Accepted.Network
	for i := range ctx.Requirements {
		if ctx.Requirements[i].Scheme != batchsettlement.SchemeBatched {
			continue
		}
		if ctx.Requirements[i].Network != network {
			continue
		}
		WriteCorrectiveAcceptExtra(&ctx.Requirements[i], *requestContext.CorrectiveChannelState, *requestContext.CorrectiveVoucherState)
	}
}

func handleManagedBeforeSettle(*BatchSettlementEvmScheme, x402.SettleContext) (*x402.BeforeHookResult, error) {
	return nil, nil
}

func handleManagedEnrichSettlementResponse(*BatchSettlementEvmScheme, x402.SettleResultContext) (map[string]interface{}, error) {
	return nil, nil
}

func handleManagedVerifyFailure(*BatchSettlementEvmScheme, x402.VerifyFailureContext) (*x402.VerifyFailureHookResult, error) {
	return nil, nil
}

func handleManagedSettleFailure(s *BatchSettlementEvmScheme, ctx x402.SettleFailureContext) (*x402.SettleFailureHookResult, error) {
	s.TakeRequestContext(ctx.Payload)
	return nil, nil
}

func handleManagedVerifiedPaymentCanceled(*BatchSettlementEvmScheme, x402.VerifiedPaymentCanceledContext) error {
	return nil
}

// handleManagedSettleOnCancel returns zero-amount requirements for the cancel settle
// that planCancel selects, and records the plan so the settle payload follows it.
// CancelPlanRelease lets the facilitator drop the admission lock; CancelPlanRollback
// (after an upfront before-handler settle, where there is no lock) has it roll back
// the committed charge named by the before-handler commitStamp. Without that stamp
// the facilitator cannot roll back, so no cancel settle is sent.
func handleManagedSettleOnCancel(s *BatchSettlementEvmScheme, ctx x402.VerifiedPaymentCanceledContext) (*types.PaymentRequirements, error) {
	ttl := requestContextTtl(ctx.Requirements.GetMaxTimeoutSeconds())
	switch plan := planCancel(ctx).(type) {
	case CancelPlanNone:
		return nil, nil
	case CancelPlanRollback:
		commitStamp := beforeHandlerCommitStamp(ctx.BeforeHandlerSettlement)
		if commitStamp == "" {
			s.TakeRequestContext(ctx.Payload)
			return nil, errors.New("upfront cancel rollback requires the before-handler commitStamp")
		}
		s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{CancelPlan: plan, CancelCommitStamp: commitStamp}, ttl)
		return zeroAmountRequirements(ctx.Requirements), nil
	case CancelPlanRelease:
		rc := s.ReadRequestContext(ctx.Payload)
		pendingId := ""
		if rc != nil {
			pendingId = rc.PendingId
		}
		if pendingId == "" {
			if ctx.VerifyResult != nil {
				pendingId, _ = ctx.VerifyResult.Extra["pendingId"].(string)
			}
			if pendingId == "" {
				s.TakeRequestContext(ctx.Payload)
				return nil, nil
			}
		}
		s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{PendingId: pendingId, CancelPlan: plan}, ttl)
		return zeroAmountRequirements(ctx.Requirements), nil
	default:
		panic(fmt.Sprintf("unhandled cancel plan: %T", plan))
	}
}

// managedCancelFields builds the cancel settle payload fields from the CancelPlan that
// SettleOnCancel recorded: release carries the pendingId, rollback carries the server's
// CancelCharge consent when it owns a refund authorizer key. A missing plan is an error.
func managedCancelFields(s *BatchSettlementEvmScheme, ctx x402.SettleContext, rc *BatchSettlementRequestContext) (map[string]interface{}, error) {
	var plan CancelPlan
	if rc != nil {
		plan = rc.CancelPlan
	}
	switch p := plan.(type) {
	case CancelPlanRelease:
		if rc.PendingId == "" {
			return nil, errors.New("cancel release requires a pendingId")
		}
		return map[string]interface{}{
			"cancel":       true,
			"cancelAction": batchsettlement.CancelActionRelease,
			"pendingId":    rc.PendingId,
		}, nil
	case CancelPlanRollback:
		commitStamp, ok := batchsettlement.ParseCommitStamp(rc.CancelCommitStamp)
		if !ok {
			return nil, errors.New("cancel rollback requires a commitStamp")
		}
		out := map[string]interface{}{
			"cancel":            true,
			"cancelAction":      batchsettlement.CancelActionRollback,
			"cancelCommitStamp": rc.CancelCommitStamp,
		}
		signer := s.GetRefundAuthorizerSigner()
		if signer == nil {
			return out, nil
		}
		voucher, _ := ctx.Payload.GetPayload()["voucher"].(map[string]interface{})
		channelId, _ := voucher["channelId"].(string)
		maxClaimable, _ := voucher["maxClaimableAmount"].(string)
		signature, err := signCancelChargeWith(ctx.Ctx, signer, channelId, maxClaimable, acceptedAmountOf(ctx), commitStamp, ctx.Requirements.GetNetwork())
		if err != nil {
			return nil, err
		}
		out["cancelAuthorizerSignature"] = evm.BytesToHex(signature)
		return out, nil
	case CancelPlanNone, nil:
		return nil, errors.New("missing cancel plan for cancel settle")
	default:
		panic(fmt.Sprintf("unhandled cancel plan: %T", p))
	}
}

// handleManagedEnrichSettlementPayload echoes verify pendingId onto settle and
// completes a managed refund. Cancel follows the recorded CancelPlan.
// Never sets claimAuthorizerSignature.
func handleManagedEnrichSettlementPayload(s *BatchSettlementEvmScheme, ctx x402.SettleContext) (map[string]interface{}, error) {
	raw := ctx.Payload.GetPayload()
	if !batchsettlement.IsBatchedPayload(raw) {
		return nil, nil
	}

	rc := s.ReadRequestContext(ctx.Payload)
	var pendingId string
	if rc != nil {
		pendingId = rc.PendingId
	}
	pendingFields := map[string]interface{}{}
	if pendingId != "" {
		pendingFields["pendingId"] = pendingId
	}

	if ctx.Phase == x402.SettlePhaseCancel {
		return managedCancelFields(s, ctx, rc)
	}

	if batchsettlement.IsRefundPayload(raw) {
		if rc == nil || rc.ChannelSnapshot == nil {
			return nil, errors.New(batchsettlement.ErrMissingChannel)
		}
		voucher, _ := raw["voucher"].(map[string]interface{})
		amount, _ := raw["amount"].(string)
		maxClaimable, _ := voucher["maxClaimableAmount"].(string)
		signature, _ := voucher["signature"].(string)
		channelId, _ := voucher["channelId"].(string)
		fields, err := BuildRefundSettlementFields(RefundSettlementFields{
			Ctx:                             ctx.Ctx,
			Channel:                         rc.ChannelSnapshot,
			ChannelConfig:                   rc.ChannelSnapshot.ChannelConfig,
			MaxClaimableAmount:              maxClaimable,
			Signature:                       signature,
			Amount:                          amount,
			ChannelId:                       channelId,
			Network:                         ctx.Requirements.GetNetwork(),
			RefundSigner:                    s.GetRefundAuthorizerSigner(),
			IncludeClaimAuthorizerSignature: false,
		})
		if err != nil {
			return nil, err
		}
		for k, v := range pendingFields {
			fields[k] = v
		}
		return fields, nil
	}

	if pendingId == "" {
		return nil, nil
	}
	return pendingFields, nil
}

// handleManagedAfterSettle upserts the replica after a successful managed
// settle. An upfront cancel moves the replica watermark down to the rolled-back
// charge; other cancels leave it unchanged. Every managed settle is terminal,
// so the request context is dropped on all paths.
func handleManagedAfterSettle(s *BatchSettlementEvmScheme, ctx x402.SettleResultContext) error {
	defer s.TakeRequestContext(ctx.Payload)
	if ctx.Result == nil || !ctx.Result.Success {
		return nil
	}
	raw := ctx.Payload.GetPayload()
	if !batchsettlement.IsBatchedPayload(raw) {
		return nil
	}

	voucher, _ := raw["voucher"].(map[string]interface{})
	channelId, _ := voucher["channelId"].(string)
	isRefund := batchsettlement.IsRefundPayload(raw)

	if ctx.Phase == x402.SettlePhaseCancel {
		if !batchsettlement.IsUpfrontPaymentFlow(ctx.Requirements.GetExtra()) || isRefund {
			return nil
		}
		channelState, _ := ctx.Result.Extra["channelState"].(map[string]interface{})
		reverted, ok := parseManagedChannelState(channelState)
		if !ok {
			return nil
		}
		next := toChannelView(raw, reverted, ctx.Requirements.GetNetwork())
		_, err := s.GetStorage().UpdateChannel(ctx.Ctx, channelId, func(current *ChannelSession) *ChannelSession {
			// The replica yields to any writer that moved past this charge since it was
			// committed; the facilitator's response is authoritative on the next request.
			if current != nil &&
				(current.Signature != next.Signature || current.ChargedCumulativeAmount != next.SignedMaxClaimable) {
				return current
			}
			view := next
			if view.Network == "" && current != nil {
				view.Network = current.Network
			}
			return &view
		})
		return err
	}

	replicaState, ok := managedReplicaState(s, ctx, isRefund)
	if !ok {
		log.Printf("[batched] managed afterSettle: no valid channel state for channel %s; replica left unchanged", channelId)
		return nil
	}

	state := toChannelView(raw, replicaState, ctx.Requirements.GetNetwork())
	if isRefund && bigOrZero(state.Balance).Cmp(bigOrZero(state.ChargedCumulativeAmount)) <= 0 {
		_, err := s.GetStorage().UpdateChannel(ctx.Ctx, channelId, func(*ChannelSession) *ChannelSession {
			return nil
		})
		return err
	}

	_, err := s.GetStorage().UpdateChannel(ctx.Ctx, channelId, func(current *ChannelSession) *ChannelSession {
		if current != nil && !isRefund {
			incoming, okIncoming := new(big.Int).SetString(state.ChargedCumulativeAmount, 10)
			stored, okStored := new(big.Int).SetString(current.ChargedCumulativeAmount, 10)
			if okIncoming && okStored && incoming.Cmp(stored) < 0 {
				return current
			}
		}
		next := state
		return &next
	})
	return err
}

// beforeHandlerCommitStamp reads extra.commitStamp from the before-handler settle
// response, or "" when it is absent or not canonical.
func beforeHandlerCommitStamp(settlement *x402.SettleResponse) string {
	if settlement == nil {
		return ""
	}
	stamp, _ := settlement.Extra["commitStamp"].(string)
	if _, ok := batchsettlement.ParseCommitStamp(stamp); !ok {
		return ""
	}
	return stamp
}

func toChannelView(raw map[string]interface{}, state ChannelSession, network string) ChannelSession {
	voucher, _ := raw["voucher"].(map[string]interface{})
	cfgMap, _ := raw["channelConfig"].(map[string]interface{})
	state.ChannelId, _ = voucher["channelId"].(string)
	state.ChannelConfig, _ = batchsettlement.ChannelConfigFromMap(cfgMap)
	state.SignedMaxClaimable, _ = voucher["maxClaimableAmount"].(string)
	state.Signature, _ = voucher["signature"].(string)
	state.LastRequestTimestamp = time.Now().UnixMilli()
	stampNetwork(&state, network)
	return state
}

func managedReplicaState(s *BatchSettlementEvmScheme, ctx x402.SettleResultContext, isRefund bool) (ChannelSession, bool) {
	if raw, ok := ctx.Result.Extra["channelState"].(map[string]interface{}); ok {
		if state, ok := parseManagedChannelState(raw); ok {
			return state, true
		}
	}
	if isRefund {
		return ChannelSession{}, false
	}
	rc := s.ReadRequestContext(ctx.Payload)
	if rc == nil || rc.ChannelSnapshot == nil {
		return ChannelSession{}, false
	}
	return *rc.ChannelSnapshot, true
}

func parseManagedChannelState(m map[string]interface{}) (ChannelSession, bool) {
	charged, okCharged := mapUintStringField(m, "chargedCumulativeAmount")
	balance, okBalance := mapUintStringField(m, "balance")
	totalClaimed, okClaimed := mapUintStringField(m, "totalClaimed")
	refundNonce, okNonce := mapUintIntField(m, "refundNonce")
	withdrawRequestedAt, okWithdraw := mapUintIntField(m, "withdrawRequestedAt")
	if !okCharged || !okBalance || !okClaimed || !okNonce || !okWithdraw {
		return ChannelSession{}, false
	}
	return ChannelSession{
		ChargedCumulativeAmount: charged,
		Balance:                 balance,
		TotalClaimed:            totalClaimed,
		RefundNonce:             refundNonce,
		WithdrawRequestedAt:     withdrawRequestedAt,
	}, true
}

func mapUintIntField(m map[string]interface{}, key string) (int, bool) {
	if n, ok := m[key].(int); ok {
		return n, n >= 0
	}
	s, ok := mapUintStringField(m, key)
	if !ok {
		return 0, false
	}
	n, err := strconv.Atoi(s)
	return n, err == nil
}

func readCorrectiveChannelState(extra map[string]interface{}) *batchsettlement.BatchSettlementChannelStateExtra {
	raw, ok := extra["channelState"].(map[string]interface{})
	if !ok {
		return nil
	}
	out := &batchsettlement.BatchSettlementChannelStateExtra{}
	out.ChannelId, _ = raw["channelId"].(string)
	out.Balance, _ = raw["balance"].(string)
	out.TotalClaimed, _ = raw["totalClaimed"].(string)
	out.ChargedCumulativeAmount, _ = raw["chargedCumulativeAmount"].(string)
	if v, ok := raw["refundNonce"].(string); ok {
		out.RefundNonce = v
	} else if v, ok := raw["refundNonce"].(float64); ok {
		out.RefundNonce = strconv.Itoa(int(v))
	}
	switch v := raw["withdrawRequestedAt"].(type) {
	case float64:
		out.WithdrawRequestedAt = int(v)
	case int:
		out.WithdrawRequestedAt = v
	}
	return out
}

func readCorrectiveVoucherState(extra map[string]interface{}) *batchsettlement.BatchSettlementVoucherStateExtra {
	raw, ok := extra["voucherState"].(map[string]interface{})
	if !ok {
		return nil
	}
	out := &batchsettlement.BatchSettlementVoucherStateExtra{}
	out.SignedMaxClaimable, _ = raw["signedMaxClaimable"].(string)
	out.Signature, _ = raw["signature"].(string)
	return out
}
