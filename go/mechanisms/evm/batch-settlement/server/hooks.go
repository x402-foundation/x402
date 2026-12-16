package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"math/big"
	"strings"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/facilitator"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
	"github.com/x402-foundation/x402/go/v2/types"
)

const zeroAddress = "0x0000000000000000000000000000000000000000"

type admissionHold int

const (
	admissionSelf admissionHold = iota
	admissionOther
	admissionNone
)

// inspectAdmission classifies whether this request still holds the admission
// lock, another request holds it, or no lock is present (lost/expired or lock
// store I/O down). Implementation/parse errors fail closed.
func inspectAdmission(ctx context.Context, scheme *BatchSettlementEvmScheme, channelId, pendingId string) (admissionHold, error) {
	locks := scheme.GetLockStorage()
	if pendingId != "" {
		held, err := locks.IsHeld(ctx, channelId, pendingId)
		if impl := RethrowLockImplementationError(err); impl != nil {
			return admissionNone, impl
		}
		if err != nil {
			return admissionNone, nil //nolint:nilerr // lock I/O failure → optimistic none
		}
		if held {
			return admissionSelf, nil
		}
	}
	held, err := locks.IsHeld(ctx, channelId, "")
	if impl := RethrowLockImplementationError(err); impl != nil {
		return admissionNone, impl
	}
	if err != nil {
		return admissionNone, nil //nolint:nilerr // lock I/O failure → optimistic none
	}
	if held {
		return admissionOther, nil
	}
	return admissionNone, nil
}

func verificationStateUnavailable() *x402.BeforeHookResult {
	return &x402.BeforeHookResult{
		Abort:   true,
		Reason:  batchsettlement.ErrVerificationStateUnavailable,
		Message: "Unable to establish channel verification state",
	}
}

func withdrawalPendingAbortAfter() *x402.AfterVerifyResult {
	return &x402.AfterVerifyResult{
		Abort:   true,
		Reason:  batchsettlement.ErrWithdrawalPending,
		Message: "Channel has a pending withdrawal",
	}
}

func verificationStateUnavailableAfter() *x402.AfterVerifyResult {
	return &x402.AfterVerifyResult{
		Abort:   true,
		Reason:  batchsettlement.ErrVerificationStateUnavailable,
		Message: "Unable to establish channel verification state",
	}
}

// AbortIfBelowMinDeposit rejects a deposit below extra.minDeposit when enforcement is on.
func AbortIfBelowMinDeposit(scheme *BatchSettlementEvmScheme, raw map[string]interface{}, requirements x402.PaymentRequirementsView) (*x402.BeforeHookResult, error) {
	if !scheme.GetEnforceMinDeposit() || !batchsettlement.IsDepositPayload(raw) {
		return nil, nil
	}
	hintReq := types.PaymentRequirements{
		Amount:  requirements.GetAmount(),
		Asset:   requirements.GetAsset(),
		Network: requirements.GetNetwork(),
		Extra:   requirements.GetExtra(),
	}
	minDepositStr, hintErr := scheme.ResolveMinDepositHint(hintReq)
	if hintErr != nil {
		return nil, hintErr
	}
	minDeposit, ok := new(big.Int).SetString(minDepositStr, 10)
	depositAmount := depositAmountFromPayload(raw)
	if ok && minDeposit != nil && depositAmount != nil && depositAmount.Cmp(minDeposit) < 0 {
		return &x402.BeforeHookResult{
			Abort:   true,
			Reason:  batchsettlement.ErrDepositBelowMinDeposit,
			Message: "Deposit amount is below the server minimum",
		}, nil
	}
	return nil, nil
}

// AbortIfUnexpectedPendingId rejects a client-supplied pendingId. Reservations are server-authored.
func AbortIfUnexpectedPendingId(raw map[string]interface{}) *x402.BeforeHookResult {
	if _, ok := raw["pendingId"]; !ok {
		return nil
	}
	return &x402.BeforeHookResult{
		Abort:   true,
		Reason:  batchsettlement.ErrUnexpectedPendingId,
		Message: "pendingId is server-authored and must not be supplied by the client",
	}
}

// AbortIfUnexpectedCancel rejects a client-supplied cancel flag. Cancel settle is server-authored.
func AbortIfUnexpectedCancel(raw map[string]interface{}) *x402.BeforeHookResult {
	if _, ok := raw["cancel"]; !ok {
		return nil
	}
	return &x402.BeforeHookResult{
		Abort:   true,
		Reason:  batchsettlement.ErrUnexpectedCancel,
		Message: "cancel is server-authored and must not be supplied by the client",
	}
}

// AbortIfUnexpectedServerAuthoredSettleFields rejects client-supplied pendingId or cancel.
func AbortIfUnexpectedServerAuthoredSettleFields(raw map[string]interface{}) *x402.BeforeHookResult {
	if abort := AbortIfUnexpectedPendingId(raw); abort != nil {
		return abort
	}
	return AbortIfUnexpectedCancel(raw)
}

// AbortIfChannelUnbound rejects a claimed channel id that does not match channelConfig.
func AbortIfChannelUnbound(raw map[string]interface{}, network string) *x402.BeforeHookResult {
	cfgMap, _ := raw["channelConfig"].(map[string]interface{})
	cfg, err := batchsettlement.ChannelConfigFromMap(cfgMap)
	if err != nil {
		return verificationStateUnavailable()
	}
	voucherFields, _ := raw["voucher"].(map[string]interface{})
	rawChannelId, _ := voucherFields["channelId"].(string)
	if bindErr := batchsettlement.ChannelIdBindingError(cfg, rawChannelId, network); bindErr != "" {
		return &x402.BeforeHookResult{
			Abort:   true,
			Reason:  bindErr,
			Message: "Channel id does not match channel config",
		}
	}
	return nil
}

// SkipHandlerForRefund is the resource-handler skip used after a verified refund.
func SkipHandlerForRefund(channelId string) *x402.AfterVerifyResult {
	return &x402.AfterVerifyResult{
		SkipHandler: true,
		Response: &x402.SkipHandlerDirective{
			ContentType: "application/json",
			Body: map[string]interface{}{
				"message":   "Refund acknowledged",
				"channelId": channelId,
			},
		},
	}
}

// WriteCorrectiveAcceptExtra copies corrective channel and voucher snapshots onto a 402 accept.
func WriteCorrectiveAcceptExtra(
	accept *types.PaymentRequirements,
	channelState batchsettlement.BatchSettlementChannelStateExtra,
	voucherState batchsettlement.BatchSettlementVoucherStateExtra,
) {
	if accept.Extra == nil {
		accept.Extra = make(map[string]interface{})
	}
	accept.Extra["channelState"] = channelState.ToMap()
	if voucherMap := voucherState.ToMap(); voucherMap != nil {
		accept.Extra["voucherState"] = voucherMap
	}
}

func paymentRequirementsFromView(v x402.PaymentRequirementsView) types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:            v.GetScheme(),
		Network:           v.GetNetwork(),
		Asset:             v.GetAsset(),
		Amount:            v.GetAmount(),
		PayTo:             v.GetPayTo(),
		MaxTimeoutSeconds: v.GetMaxTimeoutSeconds(),
		Extra:             v.GetExtra(),
	}
}

// BeforeVerifyHook runs cheap rejects with no lock, then acquires an admission
// lock, performs one storage.Get, and re-checks the cumulative base under that
// reservation. Local voucher verify may skip the facilitator; otherwise the
// lock is held across facilitator /verify.
func (s *BatchSettlementEvmScheme) BeforeVerifyHook() x402.BeforeVerifyHook {
	return func(ctx x402.VerifyContext) (*x402.BeforeHookResult, error) {
		if ctx.Requirements.GetScheme() != batchsettlement.SchemeBatched {
			return nil, nil
		}
		if !s.handlersMatch(ctx.Requirements) {
			return voucherStoreModeMismatchAbort(), nil
		}
		if s.configuredMode == VoucherStoreModeFacilitator {
			return handleManagedBeforeVerify(s, ctx)
		}
		return handleBeforeVerify(s, ctx)
	}
}

func handleBeforeVerify(s *BatchSettlementEvmScheme, ctx x402.VerifyContext) (*x402.BeforeHookResult, error) {
	payload := ctx.Payload.GetPayload()

	isPaid := batchsettlement.IsVoucherPayload(payload) || batchsettlement.IsDepositPayload(payload)
	isZeroCharge := batchsettlement.IsRefundPayload(payload)
	if !isPaid && !isZeroCharge {
		return nil, nil
	}

	if serverFieldAbort := AbortIfUnexpectedServerAuthoredSettleFields(payload); serverFieldAbort != nil {
		return serverFieldAbort, nil
	}

	minDepositAbort, hintErr := AbortIfBelowMinDeposit(s, payload, ctx.Requirements)
	if hintErr != nil {
		return nil, hintErr
	}
	if minDepositAbort != nil {
		return minDepositAbort, nil
	}

	voucherFields, _ := payload["voucher"].(map[string]interface{})
	if voucherFields == nil {
		return nil, nil
	}
	rawChannelId, _ := voucherFields["channelId"].(string)
	signedMaxStr, _ := voucherFields["maxClaimableAmount"].(string)

	if bindAbort := AbortIfChannelUnbound(payload, ctx.Requirements.GetNetwork()); bindAbort != nil {
		return bindAbort, nil
	}

	cfgMap, _ := payload["channelConfig"].(map[string]interface{})
	cfg, cfgErr := batchsettlement.ChannelConfigFromMap(cfgMap)
	if cfgErr != nil {
		return verificationStateUnavailable(), nil //nolint:nilerr // map storage/parse failures to fail-closed abort
	}

	if !isDecimalUint(signedMaxStr) ||
		!isDecimalUint(ctx.Requirements.GetAmount()) {
		return verificationStateUnavailable(), nil
	}
	if batchsettlement.IsDepositPayload(payload) {
		deposit, _ := payload["deposit"].(map[string]interface{})
		depositAmount, _ := deposit["amount"].(string)
		if !isDecimalUint(depositAmount) {
			return verificationStateUnavailable(), nil
		}
	}

	if cfgErr := facilitator.ValidateChannelConfig(cfg, rawChannelId, paymentRequirementsFromView(ctx.Requirements)); cfgErr != nil {
		reason := facilitator.ErrChannelIdMismatch
		var ve *x402.VerifyError
		if errors.As(cfgErr, &ve) && ve.InvalidReason != "" {
			reason = ve.InvalidReason
		}
		return &x402.BeforeHookResult{
			Abort:   true,
			Reason:  reason,
			Message: "Channel config does not match payment requirements",
		}, nil
	}

	if batchsettlement.IsVoucherPayload(payload) && !strings.EqualFold(cfg.PayerAuthorizer, zeroAddress) {
		vp, parseErr := batchsettlement.VoucherPayloadFromMap(payload)
		if parseErr != nil {
			return verificationStateUnavailable(), nil //nolint:nilerr // map parse failures to fail-closed abort
		}
		if !batchsettlement.VerifyEoaVoucherSignature(vp, ctx.Requirements.GetNetwork()) {
			return &x402.BeforeHookResult{
				Abort:   true,
				Reason:  facilitator.ErrVoucherSignatureInvalid,
				Message: "Voucher signature is invalid",
			}, nil
		}
	}

	channelId := rawChannelId
	if normalized, err := batchsettlement.NormalizeChannelId(rawChannelId); err == nil {
		channelId = normalized
	}

	now := time.Now().UnixMilli()
	pendingNonce, err := evm.CreateNonce()
	if err != nil {
		return verificationStateUnavailable(), nil //nolint:nilerr // map nonce failures to fail-closed abort
	}
	pendingId := pendingNonce
	s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{
		ChannelId: channelId,
		PendingId: pendingId,
	}, requestContextTtl(ctx.Requirements.GetMaxTimeoutSeconds()))

	acquired, acquireErr := s.lockStorage.Acquire(ctx.Ctx, channelId, pendingId, storage.PendingTtlMs(ctx.Requirements.GetMaxTimeoutSeconds()))
	if impl := RethrowLockImplementationError(acquireErr); impl != nil {
		// Abort with a stable reason, not the raw lock-store error.
		s.TakeRequestContext(ctx.Payload)
		log.Printf("[batched] BeforeVerify: lock acquire failed: %v", impl)
		return verificationStateUnavailable(), nil
	}
	if acquireErr == nil {
		if !acquired {
			s.TakeRequestContext(ctx.Payload)
			return &x402.BeforeHookResult{
				Abort:   true,
				Reason:  batchsettlement.ErrChannelBusy,
				Message: "Channel is already processing a request",
			}, nil
		}
		s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{ReservationCommitted: reservationFlag(true)})
	}

	channelSnapshot, getErr := s.storage.Get(ctx.Ctx, channelId)
	if getErr != nil {
		_ = s.ClearPendingRequest(ctx.Payload)
		return verificationStateUnavailable(), nil //nolint:nilerr // map storage failures to fail-closed abort
	}

	// With no local record the baseline is the facilitator-verified onchain
	// totalClaimed, which is only known in AfterVerify; the cumulative check runs there.
	if channelSnapshot != nil {
		prevCharged := bigOrZero(channelSnapshot.ChargedCumulativeAmount)
		reqAmount := bigOrZero(ctx.Requirements.GetAmount())
		signedMax := bigOrZero(signedMaxStr)

		expectedMax := new(big.Int).Set(prevCharged)
		if !isZeroCharge {
			expectedMax.Add(expectedMax, reqAmount)
		}

		if signedMax.Cmp(expectedMax) != 0 {
			s.RememberChannelSnapshot(ctx.Payload, channelSnapshot)
			_ = s.ReleasePendingRequest(ctx.Payload)
			return &x402.BeforeHookResult{
				Abort:   true,
				Reason:  batchsettlement.ErrCumulativeAmountMismatch,
				Message: "Client voucher base does not match server state",
			}, nil
		}
	}

	s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{
		ChannelSnapshot: channelSnapshot,
		VerifyStartedAt: now,
	})

	// Under upfront, /verify runs only for a refund or a voucher that cannot be
	// verified locally (self-managed /settle never checks vouchers). A deposit
	// settles before the handler without it.
	isUpfront := isUpfrontRequirements(ctx.Requirements.GetExtra())
	if batchsettlement.IsVoucherPayload(payload) {
		localResult := s.evaluateVoucherAgainstCachedState(ctx.Requirements, payload, channelSnapshot, now)
		if localResult != nil {
			if !localResult.IsValid {
				_ = s.ClearPendingRequest(ctx.Payload)
			} else {
				s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{LocalVerify: true})
			}
			return &x402.BeforeHookResult{
				Skip:             true,
				SkipVerifyResult: localResult,
			}, nil
		}
		if isUpfront {
			return &x402.BeforeHookResult{RequireVerify: true}, nil
		}
	}
	if isZeroCharge && isUpfront {
		return &x402.BeforeHookResult{RequireVerify: true}, nil
	}
	return nil, nil
}

// isUpfrontRequirements reports whether requirements select the upfront payment flow.
func isUpfrontRequirements(extra map[string]interface{}) bool {
	flow, _ := extra["paymentFlow"].(string)
	return flow == string(x402.PaymentFlowUpfront)
}

// evaluateVoucherAgainstCachedState returns a successful VerifyResponse when the
// voucher can be verified entirely against locally cached channel state — i.e.
// the cache is within the configured TTL of last onchain sync, the channel
// config validates, the recomputed channelId matches, and balance/claimed
// bounds hold. EOA signature validity is enforced earlier in BeforeVerify.
// Returns nil on any check that requires falling back to the facilitator, and
// an explicit invalid VerifyResponse when a local check fails.
//
// The smart-wallet (ERC-1271) path is intentionally not supported — vouchers
// signed by a non-zero EOA payerAuthorizer are the only candidates.
func (s *BatchSettlementEvmScheme) evaluateVoucherAgainstCachedState(
	requirements x402.PaymentRequirementsView,
	payload map[string]interface{},
	channel *ChannelSession,
	now int64,
) *x402.VerifyResponse {
	if channel == nil {
		return nil
	}
	// Skip the local fast path when the cached onchain fields for this
	// channel are stale (or never synced) or a withdrawal is pending — the
	// dispatcher will fall back to the remote facilitator verify.
	if !batchsettlement.IsOnchainStateFresh(batchsettlement.CachedChannelOnchain{
		Balance:             channel.Balance,
		TotalClaimed:        channel.TotalClaimed,
		WithdrawRequestedAt: channel.WithdrawRequestedAt,
		RefundNonce:         channel.RefundNonce,
		OnchainSyncedAt:     channel.OnchainSyncedAt,
	}, s.GetOnchainStateTtlMs(), now) {
		return nil
	}

	vp, err := batchsettlement.VoucherPayloadFromMap(payload)
	if err != nil {
		return nil
	}
	if strings.EqualFold(vp.ChannelConfig.PayerAuthorizer, zeroAddress) {
		return nil
	}

	payer := vp.ChannelConfig.Payer

	if cfgErr := facilitator.ValidateChannelConfig(vp.ChannelConfig, vp.Voucher.ChannelId, paymentRequirementsFromView(requirements)); cfgErr != nil {
		reason := facilitator.ErrChannelIdMismatch
		var ve *x402.VerifyError
		if errors.As(cfgErr, &ve) && ve.InvalidReason != "" {
			reason = ve.InvalidReason
		}
		return invalidLocalVerifyResponse(payer, reason)
	}

	computed, err := batchsettlement.ComputeChannelId(vp.ChannelConfig, requirements.GetNetwork())
	if err != nil || !strings.EqualFold(computed, channel.ChannelId) {
		return invalidLocalVerifyResponse(payer, facilitator.ErrChannelIdMismatch)
	}

	maxClaimable, ok := new(big.Int).SetString(vp.Voucher.MaxClaimableAmount, 10)
	if !ok {
		return nil
	}
	balance := bigOrZero(channel.Balance)
	if maxClaimable.Cmp(balance) > 0 {
		return invalidLocalVerifyResponse(payer, facilitator.ErrMaxClaimableExceedsBal)
	}
	totalClaimed := bigOrZero(channel.TotalClaimed)
	if maxClaimable.Cmp(totalClaimed) <= 0 {
		return invalidLocalVerifyResponse(payer, facilitator.ErrMaxClaimableTooLow)
	}

	return &x402.VerifyResponse{
		IsValid: true,
		Payer:   payer,
		Extra: map[string]interface{}{
			"channelId":           vp.Voucher.ChannelId,
			"balance":             channel.Balance,
			"totalClaimed":        channel.TotalClaimed,
			"withdrawRequestedAt": channel.WithdrawRequestedAt,
			"refundNonce":         fmt.Sprintf("%d", channel.RefundNonce),
		},
	}
}

// invalidLocalVerifyResponse builds a failed VerifyResponse preserving the
// payer for client-side reporting.
func invalidLocalVerifyResponse(payer, invalidReason string) *x402.VerifyResponse {
	return &x402.VerifyResponse{
		IsValid:       false,
		Payer:         payer,
		InvalidReason: invalidReason,
	}
}

// stampNetwork binds a session to the network of the request that wrote it.
// An empty network never overwrites an already-bound row.
func stampNetwork(session *ChannelSession, network string) {
	if network != "" {
		session.Network = network
	}
}

// buildProvisionalChannelFromPayload constructs the minimal ChannelSession
// needed to host a pending reservation when storage has no row yet.
func buildProvisionalChannelFromPayload(
	channelId, signedMax, signature, network string,
	payload map[string]interface{},
	chargedCumulativeAmount string,
	now int64,
) *ChannelSession {
	cfg := batchsettlement.ChannelConfig{}
	if cfgMap, ok := payload["channelConfig"].(map[string]interface{}); ok {
		if parsed, err := batchsettlement.ChannelConfigFromMap(cfgMap); err == nil {
			cfg = parsed
		}
	}
	session := &ChannelSession{
		ChannelId:               channelId,
		ChannelConfig:           cfg,
		ChargedCumulativeAmount: chargedCumulativeAmount,
		SignedMaxClaimable:      signedMax,
		Signature:               signature,
		Balance:                 "0",
		TotalClaimed:            "0",
		WithdrawRequestedAt:     0,
		RefundNonce:             0,
		LastRequestTimestamp:    now,
	}
	stampNetwork(session, network)
	return session
}

// AfterVerifyHook stashes facilitator extras on the request snapshot.
// Admission is reserved in BeforeVerifyHook; this hook does not acquire
// and does not read storage.
//
// For refund vouchers (refund: true), additionally returns a SkipHandler
// directive so the resource server bypasses the application handler and
// settles inline.
func (s *BatchSettlementEvmScheme) AfterVerifyHook() x402.AfterVerifyHook {
	return func(ctx x402.VerifyResultContext) (*x402.AfterVerifyResult, error) {
		if ctx.Requirements.GetScheme() != batchsettlement.SchemeBatched {
			return nil, nil
		}
		if !s.handlersMatch(ctx.Requirements) {
			return voucherStoreModeMismatchAbortAfter(), nil
		}
		if s.configuredMode == VoucherStoreModeFacilitator {
			return handleManagedAfterVerify(s, ctx)
		}
		return handleAfterVerify(s, ctx)
	}
}

func voucherStoreModeMismatchAbortAfter() *x402.AfterVerifyResult {
	return &x402.AfterVerifyResult{
		Abort:   true,
		Reason:  batchsettlement.ErrVoucherStoreModeMismatch,
		Message: "Payment requirements voucherManager does not match the server voucherStoreMode",
	}
}

func handleAfterVerify(s *BatchSettlementEvmScheme, ctx x402.VerifyResultContext) (*x402.AfterVerifyResult, error) {
	if ctx.Result != nil && !ctx.Result.IsValid {
		if ctx.Result.InvalidReason == batchsettlement.ErrWithdrawalPending {
			s.mirrorWithdrawRequestedAt(ctx.Ctx, ctx.Payload, "AfterVerify", mapIntField(ctx.Result.Extra, "withdrawRequestedAt", 0))
		}
		// A structured facilitator rejection does not run OnVerifyFailure, so release the BeforeVerify admission lock here.
		return nil, s.ClearPendingRequest(ctx.Payload)
	}
	if ctx.Result == nil || ctx.Result.Payer == "" {
		return nil, nil
	}

	payload := ctx.Payload.GetPayload()

	var channelId, signedMaxClaimable, signature string
	var channelConfig batchsettlement.ChannelConfig
	isRefundVoucher := false

	switch {
	case batchsettlement.IsDepositPayload(payload):
		dp, parseErr := batchsettlement.DepositPayloadFromMap(payload)
		if parseErr != nil {
			return nil, nil //nolint:nilerr // parse failure in after-hook is non-fatal
		}
		channelId = dp.Voucher.ChannelId
		signedMaxClaimable = dp.Voucher.MaxClaimableAmount
		signature = dp.Voucher.Signature
		channelConfig = dp.ChannelConfig
	case batchsettlement.IsVoucherPayload(payload):
		vp, parseErr := batchsettlement.VoucherPayloadFromMap(payload)
		if parseErr != nil {
			return nil, nil //nolint:nilerr // parse failure in after-hook is non-fatal
		}
		channelId = vp.Voucher.ChannelId
		signedMaxClaimable = vp.Voucher.MaxClaimableAmount
		signature = vp.Voucher.Signature
		channelConfig = vp.ChannelConfig
	case batchsettlement.IsRefundPayload(payload):
		rp, parseErr := batchsettlement.RefundPayloadFromMap(payload)
		if parseErr != nil {
			return nil, nil //nolint:nilerr // parse failure in after-hook is non-fatal
		}
		channelId = rp.Voucher.ChannelId
		signedMaxClaimable = rp.Voucher.MaxClaimableAmount
		signature = rp.Voucher.Signature
		channelConfig = rp.ChannelConfig
		isRefundVoucher = true
	default:
		return nil, nil
	}

	normalizedId, normErr := batchsettlement.NormalizeChannelId(channelId)
	if normErr != nil {
		return verificationStateUnavailableAfter(), nil //nolint:nilerr // map invalid ids to fail-closed abort
	}

	rc := s.ReadRequestContext(ctx.Payload)
	if rc == nil || rc.PendingId == "" {
		return verificationStateUnavailableAfter(), nil
	}
	localVerify := rc.LocalVerify
	now := time.Now().UnixMilli()

	ex := ctx.Result.Extra
	balance := mapStringField(ex, "balance", "0")
	totalClaimed, ok := mapUintStringField(ex, "totalClaimed")
	if !ok {
		return verificationStateUnavailableAfter(), nil
	}
	withdrawRequestedAt := mapIntField(ex, "withdrawRequestedAt", 0)
	refundNonce := mapIntField(ex, "refundNonce", 0)
	if !isRefundVoucher && withdrawRequestedAt != 0 {
		s.mirrorWithdrawRequestedAt(ctx.Ctx, ctx.Payload, "AfterVerify", withdrawRequestedAt)
		if err := s.ClearPendingRequest(ctx.Payload); err != nil {
			return nil, err
		}
		return withdrawalPendingAbortAfter(), nil
	}

	// With no local record the baseline is the facilitator-verified onchain
	// totalClaimed, never a value derived from the payer-signed voucher.
	prior := rc.ChannelSnapshot
	base := totalClaimed
	if prior != nil {
		base = prior.ChargedCumulativeAmount
	}
	baseAmt := bigOrZero(base)
	reqAmount := bigOrZero(ctx.Requirements.GetAmount())
	signedMax := bigOrZero(signedMaxClaimable)
	expectedMax := new(big.Int).Set(baseAmt)
	if !isRefundVoucher {
		expectedMax.Add(expectedMax, reqAmount)
	}
	if signedMax.Cmp(expectedMax) != 0 {
		stale := prior
		if stale == nil {
			stale = buildProvisionalChannelFromPayload(
				normalizedId, signedMaxClaimable, signature, ctx.Requirements.GetNetwork(), payload, base, now,
			)
			stale.Balance = balance
			stale.TotalClaimed = totalClaimed
			stale.WithdrawRequestedAt = withdrawRequestedAt
			stale.RefundNonce = refundNonce
		}
		s.RememberChannelSnapshot(ctx.Payload, stale)
		_ = s.ReleasePendingRequest(ctx.Payload)
		return &x402.AfterVerifyResult{
			Abort:   true,
			Reason:  batchsettlement.ErrCumulativeAmountMismatch,
			Message: "Client voucher base does not match server state",
		}, nil
	}

	onchainSyncedAt := now
	if localVerify && prior != nil {
		onchainSyncedAt = prior.OnchainSyncedAt
	} else if !localVerify && rc.VerifyStartedAt != 0 {
		onchainSyncedAt = rc.VerifyStartedAt
	}

	channelSnapshot := &ChannelSession{
		ChannelId:               normalizedId,
		ChannelConfig:           channelConfig,
		ChargedCumulativeAmount: base,
		SignedMaxClaimable:      signedMaxClaimable,
		Signature:               signature,
		Balance:                 balance,
		TotalClaimed:            totalClaimed,
		WithdrawRequestedAt:     withdrawRequestedAt,
		RefundNonce:             refundNonce,
		OnchainSyncedAt:         onchainSyncedAt,
		LastRequestTimestamp:    now,
	}
	stampNetwork(channelSnapshot, ctx.Requirements.GetNetwork())

	s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{ChannelSnapshot: channelSnapshot})

	if isRefundVoucher {
		return SkipHandlerForRefund(normalizedId), nil
	}
	return nil, nil
}

func (s *BatchSettlementEvmScheme) mirrorWithdrawRequestedAt(ctx context.Context, payload x402.PaymentPayloadView, hook string, at int) {
	rc := s.ReadRequestContext(payload)
	if rc == nil || rc.ChannelId == "" {
		return
	}
	if err := storage.RaiseWithdrawRequestedAt(ctx, s.storage, rc.ChannelId, at); err != nil {
		log.Printf("[batched] %s: mirror pending withdrawal for channel %s failed: %v", hook, rc.ChannelId, err)
	}
}

// OnVerifyFailureHook releases a reservation when facilitator verification fails.
func (s *BatchSettlementEvmScheme) OnVerifyFailureHook() x402.OnVerifyFailureHook {
	return func(ctx x402.VerifyFailureContext) (*x402.VerifyFailureHookResult, error) {
		if ctx.Requirements.GetScheme() != batchsettlement.SchemeBatched {
			return nil, nil
		}
		if !s.handlersMatch(ctx.Requirements) {
			return nil, nil
		}
		if s.configuredMode == VoucherStoreModeFacilitator {
			return handleManagedVerifyFailure(s, ctx)
		}
		return nil, s.ClearPendingRequest(ctx.Payload)
	}
}

// BeforeSettleHook returns a hook that implements the core batched settlement
// logic.  For voucher payloads it:
//   - Increments chargedCumulativeAmount locally via UpdateChannel
//   - Returns a Skip result so onchain settlement is NOT triggered
//
// Refund and deposit payloads pass through to facilitator settlement; their
// durable rows update in AfterSettleHook. A cancel settle rolls back an upfront
// voucher or deposit charge locally.
func (s *BatchSettlementEvmScheme) BeforeSettleHook() x402.BeforeSettleHook {
	return func(ctx x402.SettleContext) (*x402.BeforeHookResult, error) {
		if ctx.Requirements.GetScheme() != batchsettlement.SchemeBatched {
			return nil, nil
		}
		if !s.handlersMatch(ctx.Requirements) {
			return voucherStoreModeMismatchAbort(), nil
		}
		if s.configuredMode == VoucherStoreModeFacilitator {
			return handleManagedBeforeSettle(s, ctx)
		}
		return handleBeforeSettle(s, ctx)
	}
}

func handleBeforeSettle(s *BatchSettlementEvmScheme, ctx x402.SettleContext) (*x402.BeforeHookResult, error) {
	payload := ctx.Payload.GetPayload()

	if ctx.Phase == x402.SettlePhaseCancel {
		if batchsettlement.IsVoucherPayload(payload) || batchsettlement.IsDepositPayload(payload) {
			return revertBeforeHandlerCharge(s, ctx, payload)
		}
		return nil, nil
	}

	// Deposit and refund payloads pass through to the facilitator. Server-
	// owned enrichment for refunds (claims + authorizer signatures) lives
	// in EnrichSettlementPayload below.
	if !batchsettlement.IsVoucherPayload(payload) {
		return nil, nil
	}

	voucherMap, _ := payload["voucher"].(map[string]interface{})
	if voucherMap == nil {
		return nil, nil
	}
	channelId, _ := voucherMap["channelId"].(string)

	increment := bigOrZero(ctx.Requirements.GetAmount())
	maxClaimable, _ := voucherMap["maxClaimableAmount"].(string)
	sig, _ := voucherMap["signature"].(string)
	rc := s.ReadRequestContext(ctx.Payload)
	if rc == nil || rc.PendingId == "" || rc.ChannelSnapshot == nil {
		_ = s.ClearPendingRequest(ctx.Payload)
		return &x402.BeforeHookResult{
			Abort:   true,
			Reason:  batchsettlement.ErrChannelBusy,
			Message: "No verified request context",
		}, nil
	}
	snapshot := rc.ChannelSnapshot
	pendingId := rc.PendingId
	localVerify := rc.LocalVerify
	expectedCharged := bigOrZero(snapshot.ChargedCumulativeAmount)
	now := time.Now().UnixMilli()
	signedCap := bigOrZero(maxClaimable)
	recoverFromSnapshot := false
	voucher := batchsettlement.BatchSettlementVoucherFields{
		ChannelId:          channelId,
		MaxClaimableAmount: maxClaimable,
		Signature:          sig,
	}

	outcome, err := storage.CommitVoucherCharge(ctx.Ctx, s.GetStorage(), channelId, storage.CommitVoucherChargeInput[*ChannelSession]{
		Increment:           increment,
		SignedCap:           signedCap,
		ExpectedCharged:     expectedCharged,
		Voucher:             voucher,
		Snapshot:            snapshot,
		RecoverFromSnapshot: &recoverFromSnapshot,
		Now:                 now,
		LocalVerify:         localVerify,
		GuardBalance:        true,
	})
	if err != nil {
		return nil, err
	}
	if outcome.Status == storage.CommitMissing {
		hold, holdErr := inspectAdmission(ctx.Ctx, s, channelId, pendingId)
		if holdErr != nil {
			return nil, holdErr
		}
		if hold == admissionSelf {
			outcome, err = storage.CommitVoucherCharge(ctx.Ctx, s.GetStorage(), channelId, storage.CommitVoucherChargeInput[*ChannelSession]{
				Increment:       increment,
				SignedCap:       signedCap,
				ExpectedCharged: expectedCharged,
				Voucher:         voucher,
				Snapshot:        snapshot,
				Now:             now,
				LocalVerify:     localVerify,
				GuardBalance:    true,
			})
			if err != nil {
				return nil, err
			}
		}
	}

	_ = s.ClearPendingRequest(ctx.Payload)

	switch outcome.Status {
	case storage.CommitMissing:
		return &x402.BeforeHookResult{
			Abort:   true,
			Reason:  batchsettlement.ErrMissingChannel,
			Message: "No channel record",
		}, nil
	case storage.CommitCapExceeded:
		return &x402.BeforeHookResult{
			Abort:   true,
			Reason:  batchsettlement.ErrChargeExceedsSignedCumulative,
			Message: fmt.Sprintf("Charged %s exceeds signed max %s", outcome.Charged, signedCap.String()),
		}, nil
	case storage.CommitBalanceExceeded:
		return &x402.BeforeHookResult{
			Abort:   true,
			Reason:  batchsettlement.ErrCumulativeExceedsBalance,
			Message: fmt.Sprintf("Charged %s exceeds channel balance", outcome.Charged),
		}, nil
	case storage.CommitWatermarkMismatch:
		return &x402.BeforeHookResult{
			Abort:   true,
			Reason:  batchsettlement.ErrCumulativeAmountMismatch,
			Message: "Charged amount does not match the verified watermark",
		}, nil
	case storage.CommitCommitted:
		if ctx.Phase == x402.SettlePhaseBeforeHandler {
			s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{
				CommittedBeforeHandler: CommittedBeforeHandlerVoucher{},
			}, requestContextTtl(ctx.Requirements.GetMaxTimeoutSeconds()))
		}
		charged := outcome.Current.ChargedCumulativeAmount
		reqAmount := ctx.Requirements.GetAmount()
		skipExtra := storage.PaymentResponseExtra(
			storage.ChannelStateExtra(outcome.Current, &charged),
			&reqAmount,
			nil,
		)
		return &x402.BeforeHookResult{
			Skip: true,
			SkipResult: &x402.SettleResponse{
				Success:     true,
				Transaction: "",
				Network:     x402.Network(ctx.Requirements.GetNetwork()),
				Payer:       strings.ToLower(outcome.Previous.ChannelConfig.Payer),
				Amount:      "",
				Extra:       skipExtra.ToMap(),
			},
		}, nil
	default:
		return &x402.BeforeHookResult{
			Abort:   true,
			Reason:  batchsettlement.ErrChannelBusy,
			Message: "Concurrent request modified channel state",
		}, nil
	}
}

// revertBeforeHandlerCharge rolls back the upfront charge this payload committed
// before the handler. The decrement is the fixed price the client accepted. A
// deposit's onchain escrow stays, so its receipt echoes the deposit transaction
// and amount with chargedAmount "0".
func revertBeforeHandlerCharge(s *BatchSettlementEvmScheme, ctx x402.SettleContext, payload map[string]interface{}) (*x402.BeforeHookResult, error) {
	rc := s.TakeRequestContext(ctx.Payload)
	notRevertible := &x402.BeforeHookResult{
		Abort:   true,
		Reason:  batchsettlement.ErrChargeNotRevertible,
		Message: "Committed voucher charge can no longer be reverted",
	}
	voucher, _ := payload["voucher"].(map[string]interface{})
	channelId, _ := voucher["channelId"].(string)
	maxClaimable, _ := voucher["maxClaimableAmount"].(string)
	signature, _ := voucher["signature"].(string)
	acceptedAmount := acceptedAmountOf(ctx)
	if !isDecimalUint(maxClaimable) || !isDecimalUint(acceptedAmount) {
		return notRevertible, nil
	}

	expectedCommitted := bigOrZero(maxClaimable)
	outcome, err := storage.RevertVoucherCharge(ctx.Ctx, s.storage, channelId, storage.RevertVoucherChargeInput[*ChannelSession]{
		ExpectedCommitted:  expectedCommitted,
		PreChargeWatermark: new(big.Int).Sub(expectedCommitted, bigOrZero(acceptedAmount)),
		Signature:          signature,
	})
	if err != nil {
		return nil, err
	}

	switch res := outcome.(type) {
	case storage.RevertReverted[*ChannelSession]:
		var committed CommittedBeforeHandlerCharge
		if rc != nil {
			committed = rc.CommittedBeforeHandler
		}
		transaction, amount := cancelReceiptFunds(committed, payload)
		zeroCharged := "0"
		extra := storage.PaymentResponseExtra(
			storage.ChannelStateExtra(res.Current, &res.Current.ChargedCumulativeAmount),
			&zeroCharged,
			nil,
		)
		return &x402.BeforeHookResult{
			Skip: true,
			SkipResult: &x402.SettleResponse{
				Success:     true,
				Payer:       strings.ToLower(res.Previous.ChannelConfig.Payer),
				Transaction: transaction,
				Network:     x402.Network(ctx.Requirements.GetNetwork()),
				Amount:      amount,
				Extra:       extra.ToMap(),
			},
		}, nil
	case storage.RevertNotRevertible[*ChannelSession], storage.RevertConflict[*ChannelSession]:
		return notRevertible, nil
	default:
		panic(fmt.Sprintf("unhandled revert outcome: %T", outcome))
	}
}

// cancelReceiptFunds resolves the funds a cancel receipt echoes for a rolled-back
// before-handler charge. Without a recorded charge a deposit still echoes its amount.
func cancelReceiptFunds(committed CommittedBeforeHandlerCharge, payload map[string]interface{}) (transaction, amount string) {
	switch c := committed.(type) {
	case CommittedBeforeHandlerDeposit:
		return c.Transaction, c.Amount
	case CommittedBeforeHandlerVoucher:
		return "", ""
	case nil:
		if !batchsettlement.IsDepositPayload(payload) {
			return "", ""
		}
		deposit, _ := payload["deposit"].(map[string]interface{})
		depositAmount, _ := deposit["amount"].(string)
		return "", depositAmount
	default:
		panic(fmt.Sprintf("unhandled committed charge: %T", committed))
	}
}

// acceptedAmountOf reads payload.accepted.amount, which the payload view does not expose.
func acceptedAmountOf(ctx x402.SettleContext) string {
	switch p := ctx.Payload.(type) {
	case types.PaymentPayload:
		return p.Accepted.Amount
	case *types.PaymentPayload:
		if p != nil {
			return p.Accepted.Amount
		}
	}
	var envelope struct {
		Accepted struct {
			Amount string `json:"amount"`
		} `json:"accepted"`
	}
	if err := json.Unmarshal(ctx.PayloadBytes, &envelope); err != nil {
		return ""
	}
	return envelope.Accepted.Amount
}

// OnSettleFailureHook releases a reservation when facilitator settlement fails.
func (s *BatchSettlementEvmScheme) OnSettleFailureHook() x402.OnSettleFailureHook {
	return func(ctx x402.SettleFailureContext) (*x402.SettleFailureHookResult, error) {
		if ctx.Requirements.GetScheme() != batchsettlement.SchemeBatched {
			return nil, nil
		}
		if !s.handlersMatch(ctx.Requirements) {
			return nil, nil
		}
		if s.configuredMode == VoucherStoreModeFacilitator {
			return handleManagedSettleFailure(s, ctx)
		}
		var reason string
		var extra map[string]interface{}
		if ctx.Result != nil && !ctx.Result.Success {
			reason = ctx.Result.ErrorReason
			extra = ctx.Result.Extra
		} else {
			var settleErr *x402.SettleError
			if errors.As(ctx.Error, &settleErr) {
				reason = settleErr.ErrorReason
				extra = settleErr.Extra
			}
		}
		if reason == batchsettlement.ErrWithdrawalPending {
			if cs, _ := extra["channelState"].(map[string]interface{}); cs != nil {
				s.mirrorWithdrawRequestedAt(ctx.Ctx, ctx.Payload, "OnSettleFailure", mapIntField(cs, "withdrawRequestedAt", 0))
			}
		}
		return nil, s.ClearPendingRequest(ctx.Payload)
	}
}

// EnrichSettlementPayload supplies server-owned settlement-payload fields
// before the facilitator settles. For refund payloads it returns the additive
// `{amount?, refundNonce, claims, refundAuthorizerSignature?, claimAuthorizerSignature?}`
// map; the framework's additive policy (AssertAdditivePayloadEnrichment)
// rejects any attempt to overwrite existing client-set keys.
//
// Returns nil for non-refund payloads. Returns a structured error on
// validation failure; the framework converts it into a settle abort with
// the error string as the reason.
func (s *BatchSettlementEvmScheme) EnrichSettlementPayload(ctx x402.SettleContext) (map[string]interface{}, error) {
	if ctx.Requirements.GetScheme() != batchsettlement.SchemeBatched {
		return nil, nil
	}
	if err := s.requireHandlers(ctx.Requirements); err != nil {
		return nil, err
	}
	if s.configuredMode == VoucherStoreModeFacilitator {
		return handleManagedEnrichSettlementPayload(s, ctx)
	}
	return handleEnrichSettlementPayload(s, ctx)
}

func handleEnrichSettlementPayload(s *BatchSettlementEvmScheme, ctx x402.SettleContext) (map[string]interface{}, error) {
	payload := ctx.Payload.GetPayload()
	if !batchsettlement.IsRefundPayload(payload) {
		return nil, nil
	}

	voucherMap, _ := payload["voucher"].(map[string]interface{})
	if voucherMap == nil {
		voucherMap = map[string]interface{}{}
	}
	channelIdStr, _ := voucherMap["channelId"].(string)

	requestContext := s.ReadRequestContext(ctx.Payload)
	var snapshot *ChannelSession
	var pendingId string
	if requestContext != nil {
		snapshot = requestContext.ChannelSnapshot
		pendingId = requestContext.PendingId
	}
	stored, storageErr := s.storage.Get(ctx.Ctx, channelIdStr)
	if storageErr != nil {
		return nil, storageErr
	}
	hold, holdErr := inspectAdmission(ctx.Ctx, s, channelIdStr, pendingId)
	if holdErr != nil {
		return nil, holdErr
	}
	if stored == nil && snapshot != nil && hold != admissionSelf {
		return nil, errors.New(batchsettlement.ErrMissingChannel)
	}
	if hold == admissionOther {
		return nil, errors.New(batchsettlement.ErrChannelBusy)
	}
	var session *ChannelSession
	if snapshot != nil {
		merged := *snapshot
		if stored != nil {
			merged.ChargedCumulativeAmount = stored.ChargedCumulativeAmount
		}
		session = &merged
	} else {
		session = stored
	}
	if session == nil {
		return nil, errors.New(batchsettlement.ErrMissingChannel)
	}

	maxClaimable, _ := voucherMap["maxClaimableAmount"].(string)
	sig, _ := voucherMap["signature"].(string)
	if maxClaimable != session.SignedMaxClaimable {
		return nil, errors.New(batchsettlement.ErrCumulativeAmountMismatch)
	}
	if sig != session.Signature {
		return nil, errors.New(facilitator.ErrVoucherSignatureInvalid)
	}

	requestedStr, _ := payload["amount"].(string)
	if requestedStr != "" {
		balance := bigOrZero(session.Balance)
		chargedAmt := bigOrZero(session.ChargedCumulativeAmount)
		remainder := new(big.Int).Sub(balance, chargedAmt)
		requested, ok := new(big.Int).SetString(requestedStr, 10)
		if ok && requested.Sign() > 0 && requested.Cmp(remainder) > 0 {
			return nil, errors.New(batchsettlement.ErrRefundAmountExceedsBalance)
		}
	}

	enrichment, err := BuildRefundSettlementFields(RefundSettlementFields{
		Ctx:                             ctx.Ctx,
		Channel:                         session,
		ChannelConfig:                   session.ChannelConfig,
		MaxClaimableAmount:              maxClaimable,
		Signature:                       sig,
		Amount:                          requestedStr,
		ChannelId:                       channelIdStr,
		Network:                         ctx.Requirements.GetNetwork(),
		RefundSigner:                    s.GetRefundAuthorizerSigner(),
		IncludeClaimAuthorizerSignature: true,
	})
	if err != nil {
		return nil, err
	}

	s.RememberChannelSnapshot(ctx.Payload, session)
	return enrichment, nil
}

// RefundSettlementFields is the input for BuildRefundSettlementFields.
type RefundSettlementFields struct {
	Ctx                             context.Context
	Channel                         *ChannelSession
	ChannelConfig                   batchsettlement.ChannelConfig
	MaxClaimableAmount              string
	Signature                       string
	Amount                          string
	ChannelId                       string
	Network                         string
	RefundSigner                    AuthorizerSigner
	IncludeClaimAuthorizerSignature bool
}

// BuildRefundSettlementFields builds additive refund settle fields from a channel snapshot.
func BuildRefundSettlementFields(opts RefundSettlementFields) (map[string]interface{}, error) {
	if opts.Channel == nil {
		return nil, errors.New(batchsettlement.ErrMissingChannel)
	}
	claimEntry := batchsettlement.BatchSettlementVoucherClaim{
		Voucher: struct {
			Channel            batchsettlement.ChannelConfig `json:"channel"`
			MaxClaimableAmount string                        `json:"maxClaimableAmount"`
		}{
			Channel:            opts.ChannelConfig,
			MaxClaimableAmount: opts.MaxClaimableAmount,
		},
		Signature:    opts.Signature,
		TotalClaimed: opts.Channel.ChargedCumulativeAmount,
	}

	balance := bigOrZero(opts.Channel.Balance)
	charged := bigOrZero(opts.Channel.ChargedCumulativeAmount)
	remainder := new(big.Int).Sub(balance, charged)
	if remainder.Sign() <= 0 {
		return nil, errors.New(batchsettlement.ErrRefundNoBalance)
	}

	refundAmount := new(big.Int).Set(remainder)
	hasRequestedAmount := opts.Amount != ""
	if hasRequestedAmount {
		if !isDecimalUint(opts.Amount) {
			return nil, errors.New(batchsettlement.ErrRefundAmountInvalid)
		}
		requested, ok := new(big.Int).SetString(opts.Amount, 10)
		if !ok || requested.Sign() <= 0 {
			return nil, errors.New(batchsettlement.ErrRefundAmountInvalid)
		}
		refundAmount = requested
	}

	nonce := fmt.Sprintf("%d", opts.Channel.RefundNonce)
	enrichment := map[string]interface{}{
		"refundNonce": nonce,
		"claims":      []batchsettlement.BatchSettlementVoucherClaim{claimEntry},
	}
	if !hasRequestedAmount {
		enrichment["amount"] = refundAmount.String()
	}

	if opts.RefundSigner != nil {
		signCtx := opts.Ctx
		if signCtx == nil {
			signCtx = context.Background()
		}
		authSig, err := signRefundWith(signCtx, opts.RefundSigner, opts.ChannelId, refundAmount.String(), nonce, opts.Network)
		if err != nil {
			return nil, fmt.Errorf("failed to sign refund: %w", err)
		}
		enrichment["refundAuthorizerSignature"] = evm.BytesToHex(authSig)
		if opts.IncludeClaimAuthorizerSignature {
			claimAuthSig, err := signClaimBatchWith(signCtx, opts.RefundSigner, []batchsettlement.BatchSettlementVoucherClaim{claimEntry}, opts.Network)
			if err != nil {
				return nil, fmt.Errorf("failed to sign claim batch for refund: %w", err)
			}
			enrichment["claimAuthorizerSignature"] = evm.BytesToHex(claimAuthSig)
		}
	}

	return enrichment, nil
}

// AfterSettleHook returns a hook that updates local session state after the
// facilitator settles. Pure state-update — Result.Extra is NOT mutated here;
// EnrichSettlementResponse runs after this hook and additively adds the
// server-owned `chargedCumulativeAmount` (and `chargedAmount` for deposits).
//
// For deposits: read the facilitator's channelState snapshot, compute
// chargedCumulativeAmount = current + requirements.amount, store the new
// session state, and remember the channel snapshot so EnrichSettlementResponse
// can echo chargedCumulativeAmount back to the client.
//
// For refunds: read the facilitator's post-refund channelState, store the
// updated session (or delete on full-refund when balance <= chargedCumulative).
//
// For vouchers: state was already updated in BeforeSettleHook; nothing to do.
func (s *BatchSettlementEvmScheme) AfterSettleHook() x402.AfterSettleHook {
	return func(ctx x402.SettleResultContext) error {
		if ctx.Requirements.GetScheme() != batchsettlement.SchemeBatched {
			return nil
		}
		if !s.handlersMatch(ctx.Requirements) {
			return nil
		}
		if s.configuredMode == VoucherStoreModeFacilitator {
			return handleManagedAfterSettle(s, ctx)
		}
		return handleAfterSettle(s, ctx)
	}
}

func handleAfterSettle(s *BatchSettlementEvmScheme, ctx x402.SettleResultContext) error {
	// A cancel settle already rolled its charge back in BeforeSettle; applying the
	// deposit again here would charge it twice.
	if ctx.Result == nil || !ctx.Result.Success || ctx.Phase == x402.SettlePhaseCancel {
		return nil
	}

	payload := ctx.Payload.GetPayload()

	// --- Deposit: storage update from facilitator channelState ---
	if batchsettlement.IsDepositPayload(payload) {
		defer func() { _ = s.ReleasePendingRequest(ctx.Payload) }()
		dp, parseErr := batchsettlement.DepositPayloadFromMap(payload)
		if parseErr != nil {
			log.Printf("[batched] AfterSettle deposit: parse payload failed: %v", parseErr)
			return nil //nolint:nilerr // parse failure in after-hook is non-fatal
		}
		normalizedId := dp.Voucher.ChannelId
		rc := s.ReadRequestContext(ctx.Payload)
		var pendingId string
		if rc != nil {
			pendingId = rc.PendingId
		}

		cs, stateErr := parseSettleChannelState(ctx.Result.Extra)
		if stateErr != nil {
			return x402.NewAfterSettleAbort(facilitator.ErrInvalidRefundPayload, "")
		}
		now := time.Now().UnixMilli()
		reqAmount := bigOrZero(ctx.Requirements.GetAmount())

		// Only AfterSettleAbortError fails the settle closed; any other error is logged and
		// would leave a successful settle without a recorded charge.
		hold, holdErr := inspectAdmission(ctx.Ctx, s, normalizedId, pendingId)
		if holdErr != nil {
			return x402.NewAfterSettleAbort(batchsettlement.ErrVoucherStoreUnavailable, holdErr.Error())
		}
		if hold == admissionOther {
			return x402.NewAfterSettleAbort(batchsettlement.ErrChannelBusy, "")
		}
		var recovered *ChannelSession
		var verifyStartedAt int64
		if rc != nil {
			recovered = rc.ChannelSnapshot
			verifyStartedAt = rc.VerifyStartedAt
		}

		missingRow := false
		updateRes, updateErr := s.storage.UpdateChannel(ctx.Ctx, normalizedId, func(current *ChannelSession) *ChannelSession {
			existing := current
			if existing == nil && hold == admissionSelf {
				existing = recovered
			}
			// An upfront deposit skips /verify, so a first deposit has no reserved row.
			// Its charge base is the settled onchain totalClaimed.
			if existing == nil && ctx.Phase == x402.SettlePhaseBeforeHandler && cs != nil && cs.balanceSet {
				totalClaimed := "0"
				if cs.claimedSet {
					totalClaimed = cs.totalClaimed.String()
				}
				existing = &ChannelSession{
					ChannelId:               normalizedId,
					Balance:                 cs.balance.String(),
					TotalClaimed:            totalClaimed,
					ChargedCumulativeAmount: totalClaimed,
				}
			}
			if existing == nil {
				if current == nil {
					missingRow = true
				}
				return current
			}
			curCharged := bigOrZero(existing.ChargedCumulativeAmount)
			next := *existing
			next.ChannelId = normalizedId
			next.ChannelConfig = dp.ChannelConfig
			next.ChargedCumulativeAmount = new(big.Int).Add(curCharged, reqAmount).String()
			next.SignedMaxClaimable = dp.Voucher.MaxClaimableAmount
			next.Signature = dp.Voucher.Signature
			stampNetwork(&next, ctx.Requirements.GetNetwork())
			stale := cs != nil && ((cs.nonceSet && cs.refundNonce.Cmp(big.NewInt(int64(existing.RefundNonce))) < 0) ||
				(verifyStartedAt != 0 && existing.OnchainSyncedAt > verifyStartedAt))
			if cs != nil {
				applySettleChannelState(&next, cs, !stale)
			}
			if !stale {
				next.OnchainSyncedAt = 0
				if cs != nil && cs.claimedSet && cs.withdrawSet {
					next.OnchainSyncedAt = now
				}
			}
			next.LastRequestTimestamp = now
			return &next
		})
		if updateErr != nil {
			return x402.NewAfterSettleAbort(batchsettlement.ErrVoucherStoreUnavailable, updateErr.Error())
		}
		if updateRes.Status == ChannelUpdated && updateRes.Channel != nil {
			if ctx.Phase == x402.SettlePhaseBeforeHandler {
				depositAmount := ctx.Result.Amount
				if depositAmount == "" {
					depositAmount = dp.Deposit.Amount
				}
				s.MergeRequestContext(ctx.Payload, BatchSettlementRequestContext{
					CommittedBeforeHandler: CommittedBeforeHandlerDeposit{
						Transaction: ctx.Result.Transaction,
						Amount:      depositAmount,
					},
				}, requestContextTtl(ctx.Requirements.GetMaxTimeoutSeconds()))
			}
			s.RememberChannelSnapshot(ctx.Payload, updateRes.Channel)
			return nil
		}
		if missingRow {
			return x402.NewAfterSettleAbort(batchsettlement.ErrMissingChannel, "")
		}
		return x402.NewAfterSettleAbort(batchsettlement.ErrChannelBusy, "")
	}

	// --- Refund: storage update from facilitator post-refund snapshot ---
	if batchsettlement.IsEnrichedRefundPayload(payload) {
		defer func() { _ = s.ReleasePendingRequest(ctx.Payload) }()
		refundPayload, err := batchsettlement.EnrichedRefundPayloadFromMap(payload)
		if err != nil {
			log.Printf("[batched] AfterSettle refund: parse payload failed: %v", err)
			return nil //nolint:nilerr // parse failure in after-hook is non-fatal
		}
		channelId, err := batchsettlement.ComputeChannelId(refundPayload.ChannelConfig, ctx.Requirements.GetNetwork())
		if err != nil {
			log.Printf("[batched] AfterSettle refund: ComputeChannelId failed: %v", err)
			return nil //nolint:nilerr
		}
		normalizedId := channelId
		rc := s.ReadRequestContext(ctx.Payload)
		var pendingId string
		if rc != nil {
			pendingId = rc.PendingId
		}

		snapshot, stateErr := parseSettleChannelState(ctx.Result.Extra)
		if stateErr != nil {
			return stateErr
		}
		if snapshot == nil {
			return nil
		}
		now := time.Now().UnixMilli()
		hold, holdErr := inspectAdmission(ctx.Ctx, s, normalizedId, pendingId)
		if holdErr != nil {
			return holdErr
		}
		if hold == admissionOther {
			return errors.New(batchsettlement.ErrChannelBusy)
		}
		var recovered *ChannelSession
		if rc != nil {
			recovered = rc.ChannelSnapshot
		}

		updateRes, updateErr := s.storage.UpdateChannel(ctx.Ctx, normalizedId, func(current *ChannelSession) *ChannelSession {
			existing := current
			if existing == nil && hold == admissionSelf {
				existing = recovered
			}
			if existing == nil {
				return current
			}
			// An omitted balance is not an empty channel. Refunded has no post-balance,
			// and a stale pre-read must not delete escrow a deposit already funded.
			if snapshot.balanceSet && snapshot.balance.Cmp(bigOrZero(existing.ChargedCumulativeAmount)) <= 0 {
				return nil
			}
			next := *existing
			stampNetwork(&next, ctx.Requirements.GetNetwork())
			// A refund applies a present withdrawRequestedAt, including 0. Deposit only raises it.
			applySettleChannelState(&next, snapshot, true)
			next.OnchainSyncedAt = 0
			if snapshot.balanceSet {
				next.OnchainSyncedAt = now
			}
			next.LastRequestTimestamp = now
			return &next
		})
		if updateErr != nil {
			return updateErr
		}
		if updateRes.Status == ChannelUnchanged {
			return errors.New(batchsettlement.ErrChannelBusy)
		}
		return nil
	}

	return nil
}

// EnrichSettlementResponse supplies server-owned settlement-response fields
// after the facilitator settles. Returns the additive
// `{channelState: {chargedCumulativeAmount}, chargedAmount?}` map so the
// framework can deep-merge it into result.extra without overwriting the
// channelState.{balance,totalClaimed,...} fields the facilitator already
// populated.
//
// The snapshot is set by EnrichSettlementPayload (refund) or by
// AfterSettleHook (deposit) via RememberChannelSnapshot. A charge committed
// before the handler keeps its request context so a cancel can roll it back.
func (s *BatchSettlementEvmScheme) EnrichSettlementResponse(ctx x402.SettleResultContext) (map[string]interface{}, error) {
	if ctx.Requirements.GetScheme() != batchsettlement.SchemeBatched {
		return nil, nil
	}
	if !s.handlersMatch(ctx.Requirements) {
		return nil, nil
	}
	if s.configuredMode == VoucherStoreModeFacilitator {
		return handleManagedEnrichSettlementResponse(s, ctx)
	}
	return handleEnrichSettlementResponse(s, ctx)
}

func handleEnrichSettlementResponse(s *BatchSettlementEvmScheme, ctx x402.SettleResultContext) (map[string]interface{}, error) {
	payload := ctx.Payload.GetPayload()
	if batchsettlement.IsVoucherPayload(payload) || ctx.Phase == x402.SettlePhaseCancel {
		return nil, nil
	}
	var channel *ChannelSession
	if rc := s.ReadRequestContext(ctx.Payload); rc != nil && rc.CommittedBeforeHandler != nil {
		channel = rc.ChannelSnapshot
		s.ClearChannelSnapshot(ctx.Payload)
	} else {
		channel = s.TakeChannelSnapshot(ctx.Payload)
	}
	if channel == nil {
		return nil, nil
	}
	out := map[string]interface{}{
		"channelState": map[string]interface{}{
			"chargedCumulativeAmount": channel.ChargedCumulativeAmount,
		},
	}
	if batchsettlement.IsDepositPayload(payload) {
		out["chargedAmount"] = ctx.Requirements.GetAmount()
	}
	return out, nil
}

// settleChannelNumbers is a settle response channelState. A nil pointer means the object was absent.
// A set field was present and canonical. Deposit only raises withdrawRequestedAt; a refund applies it.
type settleChannelNumbers struct {
	balance      *big.Int
	balanceSet   bool
	totalClaimed *big.Int
	claimedSet   bool
	withdrawAt   int
	withdrawSet  bool
	refundNonce  *big.Int
	nonceSet     bool
}

// parseSettleChannelState reads channelState. A missing object keeps the stored channel.
// A present field that is not a canonical non-negative integer is invalid_batch_settlement_evm_refund_payload.
func parseSettleChannelState(extra map[string]interface{}) (*settleChannelNumbers, error) {
	if extra == nil {
		return nil, nil
	}
	raw, ok := extra["channelState"].(map[string]interface{})
	if !ok {
		if _, present := extra["channelState"]; present {
			return nil, errors.New(facilitator.ErrInvalidRefundPayload)
		}
		return nil, nil
	}
	out := &settleChannelNumbers{}
	var err error
	if out.balance, out.balanceSet, err = canonicalUintField(raw, "balance"); err != nil {
		return nil, err
	}
	if out.totalClaimed, out.claimedSet, err = canonicalUintField(raw, "totalClaimed"); err != nil {
		return nil, err
	}
	if out.refundNonce, out.nonceSet, err = canonicalUintField(raw, "refundNonce"); err != nil {
		return nil, err
	}
	if out.nonceSet && !out.refundNonce.IsInt64() {
		return nil, errors.New(facilitator.ErrInvalidRefundPayload)
	}
	withdraw, withdrawSet, err := canonicalUintField(raw, "withdrawRequestedAt")
	if err != nil {
		return nil, err
	}
	if withdrawSet {
		if !withdraw.IsInt64() {
			return nil, errors.New(facilitator.ErrInvalidRefundPayload)
		}
		out.withdrawAt = int(withdraw.Int64())
		out.withdrawSet = true
	}
	return out, nil
}

func canonicalUintField(raw map[string]interface{}, key string) (*big.Int, bool, error) {
	value, present := raw[key]
	if !present {
		return nil, false, nil
	}
	parsed, ok := canonicalUint(value)
	if !ok {
		return nil, false, errors.New(facilitator.ErrInvalidRefundPayload)
	}
	return parsed, true, nil
}

// canonicalUint accepts a decimal string with no leading zeros, or a non-negative safe integer.
func canonicalUint(value interface{}) (*big.Int, bool) {
	switch v := value.(type) {
	case string:
		n, ok := new(big.Int).SetString(v, 10)
		if !ok || n.Sign() < 0 || n.String() != v {
			return nil, false
		}
		return n, true
	case int:
		if v < 0 {
			return nil, false
		}
		return big.NewInt(int64(v)), true
	case int64:
		if v < 0 {
			return nil, false
		}
		return big.NewInt(v), true
	case float64:
		if v < 0 || v > maxSafeJSONInteger || v != math.Trunc(v) {
			return nil, false
		}
		return big.NewInt(int64(v)), true
	default:
		return nil, false
	}
}

func applySettleChannelState(next *ChannelSession, cs *settleChannelNumbers, applyWithdraw bool) {
	if cs.balanceSet {
		next.Balance = cs.balance.String()
	}
	if cs.claimedSet && cs.totalClaimed.Cmp(bigOrZero(next.TotalClaimed)) > 0 {
		next.TotalClaimed = cs.totalClaimed.String()
	}
	if cs.withdrawSet && (applyWithdraw || cs.withdrawAt > next.WithdrawRequestedAt) {
		next.WithdrawRequestedAt = cs.withdrawAt
	}
	if cs.nonceSet && cs.refundNonce.Cmp(big.NewInt(int64(next.RefundNonce))) > 0 {
		next.RefundNonce = int(cs.refundNonce.Int64())
	}
}

// mapStringField extracts a string field from a map with a default.
func mapStringField(m map[string]interface{}, key string, defaultVal string) string {
	if m == nil {
		return defaultVal
	}
	if v, ok := m[key].(string); ok {
		return v
	}
	if v, ok := m[key].(float64); ok {
		return fmt.Sprintf("%.0f", v)
	}
	return defaultVal
}

// maxSafeJSONInteger is the largest integer a JSON number carries losslessly (2^53 - 1). It bounds
// the numeric fallback in mapUintStringField so every SDK applies the same rule.
const maxSafeJSONInteger = float64(1<<53 - 1)

// mapUintStringField extracts a non-negative integer field as a decimal string.
// Canonical rule shared across SDKs: a plain decimal string with no leading zeros ("0" is the only
// string starting with 0), or a JSON number that is a non-negative safe integer.
// Unlike mapStringField it has no default: absent or malformed values report ok=false.
func mapUintStringField(m map[string]interface{}, key string) (string, bool) {
	if m == nil {
		return "", false
	}
	switch v := m[key].(type) {
	case string:
		n, ok := new(big.Int).SetString(v, 10)
		if !ok || n.Sign() < 0 || n.String() != v {
			return "", false
		}
		return v, true
	case float64:
		// JSON numbers are bounded to the safe-integer range (2^53 - 1) so the uint64
		// conversion below can neither overflow nor lose precision; NaN fails the Trunc check.
		if v < 0 || v > maxSafeJSONInteger || v != math.Trunc(v) {
			return "", false
		}
		return new(big.Int).SetUint64(uint64(v)).String(), true
	}
	return "", false
}

// mapIntField extracts an int field from a map with a default.
func mapIntField(m map[string]interface{}, key string, defaultVal int) int {
	if m == nil {
		return defaultVal
	}
	switch v := m[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case string:
		n, _ := new(big.Int).SetString(v, 10)
		if n != nil {
			return int(n.Int64())
		}
	}
	return defaultVal
}

func depositAmountFromPayload(payload map[string]interface{}) *big.Int {
	if payload == nil {
		return nil
	}
	dep, ok := payload["deposit"].(map[string]interface{})
	if !ok {
		return nil
	}
	s, ok := dep["amount"].(string)
	if !ok {
		return nil
	}
	n, ok := new(big.Int).SetString(s, 10)
	if !ok {
		return nil
	}
	return n
}
