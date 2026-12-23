package facilitator

import (
	"context"
	"fmt"
	"math/big"
	"strings"

	x402 "github.com/x402-foundation/x402/go/v2"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
	"github.com/x402-foundation/x402/go/v2/types"
)

// managedCancel is the parsed server-authored cancel of a facilitator-managed /settle:
// cancelRelease or cancelRollback. It is parsed once from the explicit cancelAction.
type managedCancel interface {
	managedCancel()
}

// cancelRelease drops the admission reservation a /verify created.
type cancelRelease struct {
	pendingId string
}

// cancelRollback rolls back the charge an upfront settle committed before the handler.
// A deposit's onchain escrow stays. commitStamp is the extra.commitStamp of that commit.
type cancelRollback struct {
	voucher         batchsettlement.BatchSettlementVoucherFields
	acceptedAmount  string
	commitStamp     int64
	cancelSignature string
}

func (cancelRelease) managedCancel()  {}
func (cancelRollback) managedCancel() {}

// parseManagedCancel parses the cancel payload by its explicit cancelAction. An absent
// cancelAction is release. Any field combination an action does not allow is invalid.
func parseManagedCancel(
	payment types.PaymentPayload,
	requirements types.PaymentRequirements,
	voucher batchsettlement.BatchSettlementVoucherFields,
) (managedCancel, string) {
	raw := payment.Payload
	action, err := batchsettlement.CancelActionOf(raw)
	if err != nil {
		return nil, ErrInvalidPayload
	}
	rawPendingId, hasPendingId := raw["pendingId"]
	pendingId, _ := rawPendingId.(string)
	_, hasCancelSignature := raw["cancelAuthorizerSignature"]
	rawCommitStamp, hasCommitStamp := raw["cancelCommitStamp"]

	switch action {
	case batchsettlement.CancelActionRelease:
		if pendingId == "" || hasCancelSignature || hasCommitStamp {
			return nil, ErrInvalidPayload
		}
		return cancelRelease{pendingId: pendingId}, ""
	case batchsettlement.CancelActionRollback:
		isChargePayload := batchsettlement.IsDepositPayload(raw) || batchsettlement.IsVoucherPayload(raw)
		if hasPendingId || !isChargePayload || !batchsettlement.IsUpfrontPaymentFlow(requirements.Extra) {
			return nil, ErrInvalidPayload
		}
		commitStampStr, _ := rawCommitStamp.(string)
		commitStamp, ok := batchsettlement.ParseCommitStamp(commitStampStr)
		if !ok {
			return nil, ErrInvalidPayload
		}
		signature, _ := raw["cancelAuthorizerSignature"].(string)
		return cancelRollback{
			voucher:         voucher,
			acceptedAmount:  payment.Accepted.Amount,
			commitStamp:     commitStamp,
			cancelSignature: signature,
		}, ""
	default:
		panic(fmt.Sprintf("unhandled cancelAction: %s", action))
	}
}

func settleManagedCancel(
	ctx context.Context,
	deps VoucherStoreDeps,
	payment types.PaymentPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
) (*x402.SettleResponse, error) {
	raw := payment.Payload
	channelConfig, voucher, payer, err := parseManagedChannel(raw)
	if err != nil {
		return nil, x402.NewSettleError(ErrInvalidPayload, "", x402.Network(requirements.Network), "", err.Error())
	}
	cancel, reason := parseManagedCancel(payment, requirements, voucher)
	if reason != "" {
		return failSettleWithPayer(requirements, payer, reason), nil
	}

	switch c := cancel.(type) {
	case cancelRelease:
		return settleCancelRelease(ctx, deps, payment, requirements, fctx, channelConfig, voucher, payer, c)
	case cancelRollback:
		return settleCancelRollback(ctx, deps, payment, requirements, fctx, channelConfig, payer, c)
	default:
		panic(fmt.Sprintf("unhandled managed cancel: %T", cancel))
	}
}

func settleCancelRelease(
	ctx context.Context,
	deps VoucherStoreDeps,
	payment types.PaymentPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	channelConfig batchsettlement.ChannelConfig,
	voucher batchsettlement.BatchSettlementVoucherFields,
	payer string,
	cancel cancelRelease,
) (*x402.SettleResponse, error) {
	isFirstOpenDeposit := false
	if batchsettlement.IsDepositPayload(payment.Payload) {
		exists, reason, getErr := managedChannelExists(ctx, deps.Storage, voucher.ChannelId)
		if getErr != nil {
			return nil, getErr
		}
		if reason != "" {
			return failSettle(requirements, reason), nil
		}
		isFirstOpenDeposit = !exists
	}
	if authErr := checkManagedDelegatedCaller(ctx, deps, DelegatedSettleStepVoucher, channelConfig, voucher.ChannelId, "", payment, requirements, fctx, isFirstOpenDeposit, true); authErr != "" {
		return failSettle(requirements, authErr), nil
	}
	owner := boundAdmissionOwner(cancel.pendingId, voucher)
	if impl := storage.RethrowLockImplementationError(releaseAdmission(ctx, deps, voucher.ChannelId, owner)); impl != nil {
		return nil, impl
	}
	return cancelSettled(requirements, payer), nil
}

func settleCancelRollback(
	ctx context.Context,
	deps VoucherStoreDeps,
	payment types.PaymentPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	channelConfig batchsettlement.ChannelConfig,
	payer string,
	cancel cancelRollback,
) (*x402.SettleResponse, error) {
	if bindErr := batchsettlement.ChannelIdBindingError(channelConfig, cancel.voucher.ChannelId, requirements.Network); bindErr != "" {
		return failSettle(requirements, bindErr), nil
	}
	if managedErr := managedRequirementError(deps, channelConfig.Salt, requirements); managedErr != "" {
		return failSettle(requirements, managedErr), nil
	}
	if consentErr := checkCancelConsent(ctx, deps, payment, requirements, fctx, channelConfig, cancel); consentErr != "" {
		return failSettle(requirements, consentErr), nil
	}
	return revertUpfrontCharge(ctx, deps, cancel, requirements, payer)
}

// cancelConsent is how the server consents to an upfront rollback: cancelConsentSignature
// or cancelConsentCallerIdentity. It mirrors the refund consent and is a pure function of
// the requirements.
type cancelConsent interface {
	cancelConsent()
}

// cancelConsentSignature: the 402 announced extra.refundAuthorizer, whose key signs the
// CancelCharge digest.
type cancelConsentSignature struct {
	refundAuthorizer string
}

// cancelConsentCallerIdentity: the 402 omitted extra.refundAuthorizer, so the /settle
// caller must resolve to the identity bound to the channel at deposit.
type cancelConsentCallerIdentity struct{}

func (cancelConsentSignature) cancelConsent()      {}
func (cancelConsentCallerIdentity) cancelConsent() {}

func selectCancelConsent(requirements types.PaymentRequirements) cancelConsent {
	if announced, _ := requirements.Extra["refundAuthorizer"].(string); announced != "" {
		return cancelConsentSignature{refundAuthorizer: announced}
	}
	return cancelConsentCallerIdentity{}
}

// checkCancelConsent returns an error code, or "" when the server's consent to the
// rollback is valid.
func checkCancelConsent(
	ctx context.Context,
	deps VoucherStoreDeps,
	payment types.PaymentPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	channelConfig batchsettlement.ChannelConfig,
	cancel cancelRollback,
) string {
	delegated := DelegatedSettleContext{
		Ctx:                ctx,
		Step:               DelegatedSettleStepVoucher,
		ChannelId:          cancel.voucher.ChannelId,
		Network:            requirements.Network,
		Payer:              channelConfig.Payer,
		Amount:             cancel.acceptedAmount,
		Payload:            payment,
		Requirements:       requirements,
		FacilitatorContext: fctx,
	}
	switch consent := selectCancelConsent(requirements).(type) {
	case cancelConsentCallerIdentity:
		if deps.ResolveCallerIdentity == nil || deps.DelegatedAuthStore == nil {
			return ErrDelegatedSettleUnauthenticated
		}
		return checkDelegatedChannelCaller(ctx, deps.ResolveCallerIdentity, deps.DelegatedAuthStore, delegated, true, true)
	case cancelConsentSignature:
		if deps.ResolveCallerIdentity != nil {
			if authErr := checkDelegatedChannelCaller(ctx, deps.ResolveCallerIdentity, deps.DelegatedAuthStore, delegated, true, false); authErr != "" {
				return authErr
			}
		}
		if cancel.cancelSignature == "" ||
			!verifyCancelAuthorizerSignature(
				cancel.cancelSignature,
				consent.refundAuthorizer,
				cancel.voucher.ChannelId,
				cancel.voucher.MaxClaimableAmount,
				cancel.acceptedAmount,
				cancel.commitStamp,
				requirements.Network,
			) {
			return ErrRefundAuthorizerSignature
		}
		return ""
	default:
		panic(fmt.Sprintf("unhandled cancel consent: %T", consent))
	}
}

// revertUpfrontCharge rolls back the tail charge when the stored watermark is
// still this voucher's, the row is still the commit the cancel names, and nothing
// past the pre-charge watermark was claimed. The resource server fills a deposit's
// transaction and amount into the receipt.
func revertUpfrontCharge(
	ctx context.Context,
	deps VoucherStoreDeps,
	cancel cancelRollback,
	requirements types.PaymentRequirements,
	payer string,
) (*x402.SettleResponse, error) {
	expectedCommitted, okCommitted := storage.ParseUint256(cancel.voucher.MaxClaimableAmount)
	decrement, okDecrement := parseRequirementsAmount(cancel.acceptedAmount)
	if !okCommitted || !okDecrement || decrement.Cmp(expectedCommitted) > 0 {
		return failSettleWithPayer(requirements, payer, ErrInvalidPayload), nil
	}
	outcome, err := storage.RevertVoucherCharge(ctx, deps.Storage, cancel.voucher.ChannelId, storage.RevertVoucherChargeInput[*FacilitatorChannel]{
		ExpectedCommitted:  expectedCommitted,
		PreChargeWatermark: new(big.Int).Sub(expectedCommitted, decrement),
		Signature:          cancel.voucher.Signature,
		Guard: func(channel *FacilitatorChannel) storage.RevertNotRevertibleReason {
			// A later commit of the same voucher restores the watermark and signature
			// but not the stamp, so a replayed cancel cannot roll it back.
			if channel.LastRequestTimestamp != cancel.commitStamp {
				return storage.RevertReasonCommitStampMismatch
			}
			// An in-flight onchain claim has already attested ChargeCount and may
			// claim up to expectedCommitted before TotalClaimed is written back.
			if channel.PendingClaim != nil {
				return storage.RevertReasonAlreadyClaimed
			}
			return ""
		},
		Map: func(channel *FacilitatorChannel) *FacilitatorChannel {
			if channel.ChargeCount > 0 {
				channel.ChargeCount--
			}
			return channel
		},
	})
	if impl := storage.RethrowLockImplementationError(err); impl != nil {
		return nil, impl
	}
	if err != nil {
		return failSettleWithPayer(requirements, payer, ErrVoucherStoreUnavailable), nil //nolint:nilerr // store errors map to wire ErrVoucherStoreUnavailable
	}

	switch res := outcome.(type) {
	case storage.RevertReverted[*FacilitatorChannel]:
		zeroCharged := "0"
		chargeCount := res.Current.ChargeCount
		channelState := storage.ChannelStateExtra(res.Current.Base(), &res.Current.ChargedCumulativeAmount)
		extra := storage.PaymentResponseExtra(channelState, &zeroCharged, &chargeCount)
		return &x402.SettleResponse{
			Success:     true,
			Transaction: "",
			Network:     x402.Network(requirements.Network),
			Payer:       strings.ToLower(payer),
			Amount:      "",
			Extra:       extra.ToMap(),
		}, nil
	case storage.RevertNotRevertible[*FacilitatorChannel]:
		resp := failSettleWithPayer(requirements, payer, ErrChargeNotRevertible)
		cs := storage.ChannelStateExtra(res.Current.Base(), &res.Current.ChargedCumulativeAmount)
		vs := batchsettlement.BatchSettlementVoucherStateExtra{
			SignedMaxClaimable: res.Current.SignedMaxClaimable,
			Signature:          res.Current.Signature,
		}
		resp.Extra = map[string]interface{}{
			"channelState": cs.ToMap(),
			"voucherState": vs.ToMap(),
		}
		return resp, nil
	case storage.RevertMissing[*FacilitatorChannel], storage.RevertConflict[*FacilitatorChannel]:
		return failSettleWithPayer(requirements, payer, ErrChargeNotRevertible), nil
	default:
		panic(fmt.Sprintf("unhandled revert outcome: %T", outcome))
	}
}

func cancelSettled(requirements types.PaymentRequirements, payer string) *x402.SettleResponse {
	return &x402.SettleResponse{
		Success:     true,
		Transaction: "",
		Network:     x402.Network(requirements.Network),
		Payer:       strings.ToLower(payer),
		Amount:      "",
	}
}
