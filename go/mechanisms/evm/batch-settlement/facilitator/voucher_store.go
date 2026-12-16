package facilitator

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"math/big"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
	"github.com/x402-foundation/x402/go/v2/types"
)

// createNonce generates the verify admission pendingId. It is a variable so
// unit tests can force the crypto/rand failure path without stubbing.
var createNonce = evm.CreateNonce

// VoucherStoreDeps is the store, lock, and signer bag for managed verify/settle.
type VoucherStoreDeps struct {
	Signer                  evm.FacilitatorEvmSigner
	AuthorizerSigner        batchsettlement.AuthorizerSigner
	AuthorizerSubmitter     evm.FacilitatorEvmSigner
	SubmitMode              SubmitMode
	Storage                 storage.ChannelStorage[*FacilitatorChannel]
	LockStorage             storage.ChannelLockStorage
	WithdrawDelay           int
	OnchainStateTtlMs       *int64
	ResolveCallerIdentity   ResolveCallerIdentity
	DelegatedAuthStore      storage.DelegatedAuthStore
	EIP6492AllowedFactories []string
	PendingStore            x402.PendingSettlementStore
	KeepFinishedRows        bool
	SettleTargetStorage     storage.SettleTargetStorage
	OnStorageError          func(err error, network, channelId string)
	Logger                  *slog.Logger
}

func boundAdmissionOwner(pendingId string, voucher batchsettlement.BatchSettlementVoucherFields) string {
	if pendingId == "" {
		return ""
	}
	return storage.AdmissionOwner(pendingId, voucher)
}

func admissionHeld(ctx context.Context, deps VoucherStoreDeps, channelId, owner string) (bool, error) {
	if owner == "" {
		return false, nil
	}
	return deps.LockStorage.IsHeld(ctx, channelId, owner)
}

func releaseAdmission(ctx context.Context, deps VoucherStoreDeps, channelId, owner string) error {
	if owner == "" {
		return nil
	}
	return releaseLock(ctx, deps, channelId, owner)
}

// acquireAdmission reserves the channel for a fresh owner bound to voucher.
// A live hold or lock I/O failure is a *x402.VerifyError for callers to map
// into verify/settle responses; implementation errors are returned as-is.
func acquireAdmission(
	ctx context.Context,
	deps VoucherStoreDeps,
	voucher batchsettlement.BatchSettlementVoucherFields,
	ttlMs int64,
	missReason string,
) (pendingId, owner string, err error) {
	pendingId, err = createNonce()
	if err != nil {
		return "", "", x402.NewVerifyError(ErrVoucherStoreUnavailable, "", err.Error())
	}
	owner = storage.AdmissionOwner(pendingId, voucher)
	acquired, err := deps.LockStorage.Acquire(ctx, voucher.ChannelId, owner, ttlMs)
	if impl := storage.RethrowLockImplementationError(err); impl != nil {
		return "", "", impl
	}
	if err != nil {
		return "", "", x402.NewVerifyError(ErrRpcReadFailed, "", err.Error())
	}
	if !acquired {
		return "", "", x402.NewVerifyError(missReason, "", "")
	}
	return pendingId, owner, nil
}

// holdForOnchainSettle keeps the channel lock across an on-chain deposit or refund.
// The verify hold can lapse before the broadcast, and a voucher admitted in that gap
// would commit against escrow the refund is about to return. The settle's own verify
// hold is released and a fresh one is acquired for ttlMs, which only has to cover the
// broadcast and confirmation. Another live holder fails closed with pending_id_mismatch.
// The returned owner is what the caller must release, and is empty when nothing is held.
func holdForOnchainSettle(
	ctx context.Context,
	deps VoucherStoreDeps,
	voucher batchsettlement.BatchSettlementVoucherFields,
	owner string,
	ttlMs int64,
) (held string, err error) {
	if impl := storage.RethrowLockImplementationError(releaseAdmission(ctx, deps, voucher.ChannelId, owner)); impl != nil {
		return owner, impl
	}
	_, fresh, err := acquireAdmission(ctx, deps, voucher, ttlMs, ErrPendingIdMismatch)
	return fresh, err
}

func onchainStateTtlMs(deps VoucherStoreDeps) int64 {
	if deps.OnchainStateTtlMs != nil {
		return *deps.OnchainStateTtlMs
	}
	return storage.DefaultOnchainStateTtlMs(deps.WithdrawDelay)
}

// VerifyManaged is facilitator-managed /verify.
func VerifyManaged(
	ctx context.Context,
	deps VoucherStoreDeps,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
) (*x402.VerifyResponse, error) {
	raw := payload.Payload
	if raw == nil || !batchsettlement.IsBatchedPayload(raw) {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrInvalidPayload}, nil
	}
	if _, ok := raw["pendingId"]; ok {
		payer := payloadPayer(raw)
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrUnexpectedPendingId, Payer: payer}, nil
	}
	if _, ok := raw["cancel"]; ok {
		payer := payloadPayer(raw)
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrUnexpectedCancel, Payer: payer}, nil
	}

	channelConfig, voucher, payer, err := parseManagedChannel(raw)
	if err != nil {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrInvalidPayload, Payer: payer}, nil
	}
	if managedErr := managedRequirementError(deps, channelConfig.Salt, requirements); managedErr != "" {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: managedErr, Payer: payer}, nil
	}
	// requirements.amount comes from the resource server and floors every paid request, so it is
	// validated before any cached-state path can consume it. Refunds are zero-charge and skip it.
	var requirementsAmount *big.Int
	if !batchsettlement.IsRefundPayload(raw) {
		amt, ok := parseRequirementsAmount(requirements.Amount)
		if !ok {
			reason := ErrInvalidVoucherPayload
			if batchsettlement.IsDepositPayload(raw) {
				reason = ErrInvalidDepositPayload
			}
			return &x402.VerifyResponse{IsValid: false, InvalidReason: reason, InvalidMessage: "invalid requirements amount", Payer: payer}, nil
		}
		requirementsAmount = amt
		// accepted.amount is the priced maximum.
		if payload.Accepted.Amount != requirements.Amount {
			return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrInvalidPayload, Payer: payer}, nil
		}
	}

	// Stateless checks run before the lock so a forged payload cannot contend it.
	if configErr := batchsettlement.ValidateChannelConfig(channelConfig, voucher.ChannelId, requirements); configErr != "" {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: configErr, Payer: payer}, nil
	}

	vp, parseErr := parseVoucherOrRefund(raw)
	if parseErr != nil {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrInvalidPayload, Payer: payer}, nil
	}
	clearance, clearanceErr := eoaClearance(vp, requirements.Network)
	if clearanceErr != "" {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: clearanceErr, Payer: payer}, nil
	}

	verifyAmount := requirements.Amount
	if batchsettlement.IsRefundPayload(raw) {
		verifyAmount = ""
	}
	isDeposit := batchsettlement.IsDepositPayload(raw)
	hasBinding, authErr := checkManagedDelegatedCallerWithStatus(ctx, deps, DelegatedSettleStepVerify, channelConfig, voucher.ChannelId, verifyAmount, payload, requirements, fctx, isDeposit, false)
	if authErr != "" {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: authErr, Payer: payer}, nil
	}

	channelId := voucher.ChannelId
	pendingId, owner, lockErr := acquireAdmission(ctx, deps, voucher, storage.PendingTtlMs(requirements.MaxTimeoutSeconds), ErrChannelBusy)
	if lockErr != nil {
		if impl := storage.RethrowLockImplementationError(lockErr); impl != nil {
			return nil, impl
		}
		return verifyResponseFromErr(lockErr, payer), nil
	}
	reserved := true
	defer func() {
		if reserved {
			_ = releaseLock(ctx, deps, channelId, owner)
		}
	}()

	stored, getErr := deps.Storage.Get(ctx, channelId)
	if impl := storage.RethrowLockImplementationError(getErr); impl != nil {
		return nil, impl
	}
	if getErr != nil {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrRpcReadFailed, Payer: payer}, nil
	}
	if isDeposit && deps.ResolveCallerIdentity != nil && !hasBinding && stored != nil {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrDelegatedSettleUnauthenticated, Payer: payer}, nil
	}

	verified, verifyErr := verifyManagedPayload(ctx, deps, payload, vp, requirements, fctx, stored, clearance)
	if impl := storage.RethrowLockImplementationError(verifyErr); impl != nil {
		return nil, impl
	}
	if verifyErr != nil {
		return verifyResponseFromErr(verifyErr, payer), nil
	}
	if !verified.IsValid {
		mirrorWithdrawalPending(ctx, deps, channelId, verified.InvalidReason, verified.Extra)
		return verified, nil
	}
	if isDeposit && deps.ResolveCallerIdentity != nil && !hasBinding && isVerifyExtraChannelOpen(verified.Extra) {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrDelegatedSettleUnauthenticated, Payer: payer}, nil
	}

	onchainClaimed, claimedOk := readExtraTotalClaimed(verified.Extra)
	if !claimedOk {
		// Without the facilitator-read onchain baseline there is nothing safe to charge against.
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrRpcReadFailed, Payer: payer}, nil
	}
	charged := onchainClaimed
	if stored != nil {
		charged = stored.ChargedCumulativeAmount
	}
	isRefund := batchsettlement.IsRefundPayload(raw)
	chargedInt, chargedOk := storage.ParseUint256(charged)
	if !chargedOk {
		return &x402.VerifyResponse{
			IsValid:       false,
			InvalidReason: ErrCumulativeAmountMismatch,
			Payer:         payer,
			Extra:         mismatchVerifyExtra(channelId, verified.Extra, stored, charged),
		}, nil
	}
	expected := new(big.Int)
	if isRefund {
		expected.Set(chargedInt)
	} else {
		expected.Add(chargedInt, requirementsAmount)
	}
	maxClaimable, maxOk := storage.ParseUint256(voucher.MaxClaimableAmount)
	if !maxOk || maxClaimable.Cmp(expected) != 0 {
		return &x402.VerifyResponse{
			IsValid:       false,
			InvalidReason: ErrCumulativeAmountMismatch,
			Payer:         payer,
			Extra:         mismatchVerifyExtra(channelId, verified.Extra, stored, charged),
		}, nil
	}

	reserved = false
	extra := copyExtra(verified.Extra)
	extra["chargedCumulativeAmount"] = charged
	extra["pendingId"] = pendingId
	verified.Extra = extra
	return verified, nil
}

// SettleManaged is facilitator-managed /settle.
func SettleManaged(
	ctx context.Context,
	deps VoucherStoreDeps,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	dataSuffix []byte,
) (*x402.SettleResponse, error) {
	raw := payload.Payload
	if raw == nil {
		return failSettle(requirements, ErrInvalidPayload), nil
	}
	if isCancelSettlePayload(raw) {
		return settleManagedCancel(ctx, deps, payload, requirements, fctx)
	}
	if batchsettlement.IsVoucherPayload(raw) {
		vp, err := batchsettlement.VoucherPayloadFromMap(raw)
		if err != nil {
			return nil, x402.NewSettleError(ErrInvalidPayload, "", x402.Network(requirements.Network), "", err.Error())
		}
		return settleManagedVoucher(ctx, deps, payload, vp, requirements, fctx)
	}
	if batchsettlement.IsDepositPayload(raw) {
		dp, err := batchsettlement.DepositPayloadFromMap(raw)
		if err != nil {
			return nil, x402.NewSettleError(ErrInvalidPayload, "", x402.Network(requirements.Network), "", err.Error())
		}
		return settleManagedDeposit(ctx, deps, payload, dp, requirements, fctx, dataSuffix)
	}
	if batchsettlement.IsRefundPayload(raw) {
		rp, err := batchsettlement.EnrichedRefundPayloadFromMap(raw)
		if err != nil {
			return nil, x402.NewSettleError(ErrInvalidPayload, "", x402.Network(requirements.Network), "", err.Error())
		}
		return settleManagedRefund(ctx, deps, payload, rp, requirements, fctx, dataSuffix)
	}
	return failSettle(requirements, ErrInvalidPayload), nil
}

func checkManagedDelegatedCaller(
	ctx context.Context,
	deps VoucherStoreDeps,
	step DelegatedSettleStep,
	channelConfig batchsettlement.ChannelConfig,
	channelId string,
	amount string,
	payment types.PaymentPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	isDeposit bool,
	checkBinding bool,
) string {
	_, reason := checkManagedDelegatedCallerWithStatus(ctx, deps, step, channelConfig, channelId, amount, payment, requirements, fctx, isDeposit, checkBinding)
	return reason
}

func checkManagedDelegatedCallerWithStatus(
	ctx context.Context,
	deps VoucherStoreDeps,
	step DelegatedSettleStep,
	channelConfig batchsettlement.ChannelConfig,
	channelId string,
	amount string,
	payment types.PaymentPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	isDeposit bool,
	checkBinding bool,
) (bool, string) {
	if deps.ResolveCallerIdentity == nil {
		return false, ""
	}
	if checkBinding {
		if bindErr := batchsettlement.ChannelIdBindingError(channelConfig, channelId, requirements.Network); bindErr != "" {
			return false, bindErr
		}
	}
	announced, _ := requirements.Extra["refundAuthorizer"].(string)
	hasValidRefundAuthorizer := common.IsHexAddress(announced) &&
		sameAddress(batchsettlement.UnpackRefundAuthorizer(channelConfig.Salt), announced)
	requireExisting := !isDeposit && !hasValidRefundAuthorizer
	return checkDelegatedChannelCallerWithStatus(ctx, deps.ResolveCallerIdentity, deps.DelegatedAuthStore, DelegatedSettleContext{
		Ctx:                ctx,
		Step:               step,
		ChannelId:          channelId,
		Network:            requirements.Network,
		Payer:              channelConfig.Payer,
		Amount:             amount,
		Payload:            payment,
		Requirements:       requirements,
		FacilitatorContext: fctx,
	}, true, requireExisting)
}

func managedChannelExists(
	ctx context.Context,
	store storage.ChannelStorage[*FacilitatorChannel],
	channelId string,
) (bool, string, error) {
	stored, err := store.Get(ctx, channelId)
	if impl := storage.RethrowLockImplementationError(err); impl != nil {
		return false, "", impl
	}
	if err != nil {
		return false, ErrVoucherStoreUnavailable, nil //nolint:nilerr // store errors map to wire ErrVoucherStoreUnavailable
	}
	return stored != nil, "", nil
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
	isFirstOpenDeposit := false
	if batchsettlement.IsDepositPayload(raw) {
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
	switch action := classifyManagedCancel(payment, requirements, voucher).(type) {
	case cancelReleaseReservation:
		owner := boundAdmissionOwner(action.pendingId, voucher)
		if impl := storage.RethrowLockImplementationError(releaseAdmission(ctx, deps, voucher.ChannelId, owner)); impl != nil {
			return nil, impl
		}
		return cancelSettled(requirements, payer), nil
	case cancelRevertUpfrontCharge:
		return revertUpfrontCharge(ctx, deps, action, requirements, payer)
	case cancelNoop:
		return cancelSettled(requirements, payer), nil
	default:
		panic(fmt.Sprintf("unhandled managed cancel action: %T", action))
	}
}

// managedCancelAction is what a managed cancel settle does: cancelReleaseReservation,
// cancelRevertUpfrontCharge, or cancelNoop.
type managedCancelAction interface {
	managedCancelAction()
}

// cancelReleaseReservation drops the admission lock a verify reserved.
type cancelReleaseReservation struct {
	pendingId string
}

// cancelRevertUpfrontCharge rolls back the charge an upfront settle committed
// before the handler. A deposit's onchain escrow stays, so its receipt echoes
// the deposit transaction and amount.
type cancelRevertUpfrontCharge struct {
	voucher        batchsettlement.BatchSettlementVoucherFields
	acceptedAmount string
	isDeposit      bool
	depositAmount  string
}

// cancelNoop has no reservation to release and no charge to roll back.
type cancelNoop struct{}

func (cancelReleaseReservation) managedCancelAction()  {}
func (cancelRevertUpfrontCharge) managedCancelAction() {}
func (cancelNoop) managedCancelAction()                {}

func classifyManagedCancel(
	payment types.PaymentPayload,
	requirements types.PaymentRequirements,
	voucher batchsettlement.BatchSettlementVoucherFields,
) managedCancelAction {
	raw := payment.Payload
	if pendingId, _ := raw["pendingId"].(string); pendingId != "" {
		return cancelReleaseReservation{pendingId: pendingId}
	}
	isDeposit := batchsettlement.IsDepositPayload(raw)
	if !isUpfrontPaymentFlow(requirements.Extra) || (!isDeposit && !batchsettlement.IsVoucherPayload(raw)) {
		return cancelNoop{}
	}
	deposit, _ := raw["deposit"].(map[string]interface{})
	depositAmount, _ := deposit["amount"].(string)
	return cancelRevertUpfrontCharge{
		voucher:        voucher,
		acceptedAmount: payment.Accepted.Amount,
		isDeposit:      isDeposit,
		depositAmount:  depositAmount,
	}
}

// revertUpfrontCharge rolls back the tail charge when the stored watermark is
// still this voucher's and nothing past the pre-charge watermark was claimed.
func revertUpfrontCharge(
	ctx context.Context,
	deps VoucherStoreDeps,
	action cancelRevertUpfrontCharge,
	requirements types.PaymentRequirements,
	payer string,
) (*x402.SettleResponse, error) {
	expectedCommitted, okCommitted := storage.ParseUint256(action.voucher.MaxClaimableAmount)
	decrement, okDecrement := parseRequirementsAmount(action.acceptedAmount)
	if !okCommitted || !okDecrement || decrement.Cmp(expectedCommitted) > 0 {
		return failSettleWithPayer(requirements, payer, ErrChargeNotRevertible), nil
	}
	outcome, err := storage.RevertVoucherCharge(ctx, deps.Storage, action.voucher.ChannelId, storage.RevertVoucherChargeInput[*FacilitatorChannel]{
		ExpectedCommitted:  expectedCommitted,
		PreChargeWatermark: new(big.Int).Sub(expectedCommitted, decrement),
		Signature:          action.voucher.Signature,
		Map: func(channel *FacilitatorChannel) *FacilitatorChannel {
			if channel.ChargeCount > 0 {
				channel.ChargeCount--
			}
			channel.LastDeposit = nil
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
		transaction, amount := "", ""
		if action.isDeposit {
			if res.Previous.LastDeposit != nil {
				transaction, amount = res.Previous.LastDeposit.Transaction, res.Previous.LastDeposit.Amount
			} else {
				amount = action.depositAmount
			}
		}
		zeroCharged := "0"
		chargeCount := res.Current.ChargeCount
		channelState := storage.ChannelStateExtra(res.Current.Base(), &res.Current.ChargedCumulativeAmount)
		extra := storage.PaymentResponseExtra(channelState, &zeroCharged, &chargeCount)
		return &x402.SettleResponse{
			Success:     true,
			Transaction: transaction,
			Network:     x402.Network(requirements.Network),
			Payer:       strings.ToLower(payer),
			Amount:      amount,
			Extra:       extra.ToMap(),
		}, nil
	case storage.RevertNotRevertible[*FacilitatorChannel], storage.RevertConflict[*FacilitatorChannel]:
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

// isUpfrontPaymentFlow reports whether requirements select the upfront payment flow.
func isUpfrontPaymentFlow(extra map[string]interface{}) bool {
	flow, _ := extra["paymentFlow"].(string)
	return flow == string(x402.PaymentFlowUpfront)
}

// settleChargeBounds re-checks the verify watermark at settle.
// expectedCharged is signedCap minus acceptedAmount. A fixed price (upfront)
// requires the actual charge to equal the accepted amount.
func settleChargeBounds(acceptedAmount, actualAmount, signedCap string, fixedPrice bool) (increment, cap, expectedCharged *big.Int, reason string) {
	accepted, ok := parseRequirementsAmount(acceptedAmount)
	if !ok {
		return nil, nil, nil, ErrInvalidPayload
	}
	increment, ok = parseRequirementsAmount(actualAmount)
	if !ok {
		return nil, nil, nil, ErrInvalidPayload
	}
	cap, ok = storage.ParseUint256(signedCap)
	if !ok {
		return nil, nil, nil, ErrInvalidPayload
	}
	if fixedPrice && increment.Cmp(accepted) != 0 {
		return nil, nil, nil, ErrInvalidPayload
	}
	if increment.Cmp(accepted) > 0 {
		return nil, nil, nil, ErrChargeExceedsSignedCumulative
	}
	if accepted.Cmp(cap) > 0 {
		return nil, nil, nil, ErrInvalidPayload
	}
	return increment, cap, new(big.Int).Sub(cap, accepted), ""
}

func settleManagedVoucher(
	ctx context.Context,
	deps VoucherStoreDeps,
	payment types.PaymentPayload,
	raw *batchsettlement.BatchSettlementVoucherPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
) (*x402.SettleResponse, error) {
	channelId := raw.Voucher.ChannelId
	if authErr := checkManagedDelegatedCaller(ctx, deps, DelegatedSettleStepVoucher, raw.ChannelConfig, channelId, requirements.Amount, payment, requirements, fctx, false, true); authErr != "" {
		return failSettle(requirements, authErr), nil
	}

	owner := boundAdmissionOwner(raw.PendingId, raw.Voucher)
	defer func() {
		_ = releaseAdmission(ctx, deps, channelId, owner)
	}()

	if managedErr := managedRequirementError(deps, raw.ChannelConfig.Salt, requirements); managedErr != "" {
		return failSettle(requirements, managedErr), nil
	}
	increment, signedCap, expectedCharged, boundReason := settleChargeBounds(payment.Accepted.Amount, requirements.Amount, raw.Voucher.MaxClaimableAmount, isUpfrontPaymentFlow(requirements.Extra))
	if boundReason != "" {
		return failSettle(requirements, boundReason), nil
	}

	held, heldErr := admissionHeld(ctx, deps, channelId, owner)
	if impl := storage.RethrowLockImplementationError(heldErr); impl != nil {
		return nil, impl
	}
	var mirrorOutcome voucherMirrorOutcome
	if heldErr == nil && held {
		if configErr := batchsettlement.ValidateChannelConfig(raw.ChannelConfig, raw.Voucher.ChannelId, requirements); configErr != "" {
			return failSettle(requirements, configErr), nil
		}
		var err error
		mirrorOutcome, err = heldVoucherMirror(ctx, deps, raw, requirements, signedCap)
		if resp, settleErr := failSettleFromErr(requirements, err); settleErr != nil || resp != nil {
			return resp, settleErr
		}
	} else {
		if configErr := batchsettlement.ValidateChannelConfig(raw.ChannelConfig, raw.Voucher.ChannelId, requirements); configErr != "" {
			return failSettle(requirements, configErr), nil
		}
		clearance, clearanceErr := eoaClearance(raw, requirements.Network)
		if clearanceErr != "" {
			return failSettle(requirements, clearanceErr), nil
		}
		_, fresh, err := acquireAdmission(ctx, deps, raw.Voucher, storage.PendingTtlMs(requirements.MaxTimeoutSeconds), ErrPendingIdMismatch)
		if resp, settleErr := failSettleFromErr(requirements, err); settleErr != nil || resp != nil {
			return resp, settleErr
		}
		defer func() {
			_ = releaseAdmission(ctx, deps, channelId, fresh)
		}()
		var mirrorErr error
		mirrorOutcome, mirrorErr = verifiedVoucherMirror(ctx, deps, raw, requirements, clearance)
		if resp, settleErr := failSettleFromErr(requirements, mirrorErr); settleErr != nil || resp != nil {
			return resp, settleErr
		}
	}

	var resolveSnapshot func(current *FacilitatorChannel) *FacilitatorChannel
	switch out := mirrorOutcome.(type) {
	case mirrorKeepCached:
	case mirrorUpdateEscrow:
		resolveSnapshot = out.snapshot
	case mirrorRejected:
		resp := failSettle(requirements, out.reason)
		switch out.reason {
		case ErrWithdrawalPending:
			if out.extra != nil {
				resp.Payer = strings.ToLower(raw.ChannelConfig.Payer)
				resp.Extra = map[string]interface{}{"channelState": out.extra}
			}
		case ErrMaxClaimableTooLow:
			stored, getErr := deps.Storage.Get(ctx, channelId)
			if impl := storage.RethrowLockImplementationError(getErr); impl != nil {
				return nil, impl
			}
			charged := "0"
			if stored != nil {
				charged = stored.ChargedCumulativeAmount
			} else if claimed, ok := readExtraTotalClaimed(out.extra); ok {
				charged = claimed
			}
			resp.Payer = strings.ToLower(raw.ChannelConfig.Payer)
			resp.Extra = mismatchVerifyExtra(channelId, out.extra, stored, charged)
		}
		return resp, nil
	default:
		panic(fmt.Sprintf("unhandled voucher mirror outcome: %T", out))
	}

	outcome, err := storage.CommitVoucherCharge(ctx, deps.Storage, channelId, storage.CommitVoucherChargeInput[*FacilitatorChannel]{
		Increment:       increment,
		SignedCap:       signedCap,
		ExpectedCharged: expectedCharged,
		Voucher:         raw.Voucher,
		ResolveSnapshot: resolveSnapshot,
		GuardBalance:    true,
		Map: func(channel *FacilitatorChannel) *FacilitatorChannel {
			next := incrementChargeCount(channel, requirements.Network)
			next.LastDeposit = nil
			return next
		},
	})
	if err != nil {
		return failSettle(requirements, ErrChannelBusy), nil
	}
	if outcome.Status == storage.CommitMissing {
		return failSettle(requirements, ErrMissingChannel), nil
	}
	if outcome.Status == storage.CommitCapExceeded {
		return failSettle(requirements, ErrChargeExceedsSignedCumulative), nil
	}
	if outcome.Status == storage.CommitBalanceExceeded {
		return failSettle(requirements, ErrMaxClaimableExceedsBal), nil
	}
	if outcome.Status == storage.CommitWatermarkMismatch {
		resp := failSettleWithPayer(requirements, raw.ChannelConfig.Payer, ErrCumulativeAmountMismatch)
		resp.Extra = mismatchVerifyExtra(channelId, nil, outcome.Current, outcome.Current.ChargedCumulativeAmount)
		return resp, nil
	}
	if outcome.Status != storage.CommitCommitted {
		return failSettle(requirements, ErrChannelBusy), nil
	}

	chargedAmt := requirements.Amount
	chargeCount := outcome.Current.ChargeCount
	channelState := storage.ChannelStateExtra(outcome.Current.Base(), &outcome.Current.ChargedCumulativeAmount)
	extra := storage.PaymentResponseExtra(channelState, &chargedAmt, &chargeCount)
	return &x402.SettleResponse{
		Success:     true,
		Transaction: "",
		Network:     x402.Network(requirements.Network),
		Payer:       strings.ToLower(raw.ChannelConfig.Payer),
		Amount:      "",
		Extra:       extra.ToMap(),
	}, nil
}

func settleManagedDeposit(
	ctx context.Context,
	deps VoucherStoreDeps,
	payment types.PaymentPayload,
	raw *batchsettlement.BatchSettlementDepositPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	dataSuffix []byte,
) (*x402.SettleResponse, error) {
	channelId := raw.Voucher.ChannelId
	if bindErr := batchsettlement.ChannelIdBindingError(raw.ChannelConfig, channelId, requirements.Network); bindErr != "" {
		return failSettle(requirements, bindErr), nil
	}
	// Bind the caller before the channel lock so an unauthenticated caller cannot
	// release it or take over a managed channel's identity.
	identity, bindErr := ResolveDepositDelegatedCaller(ctx, deps.ResolveCallerIdentity, deps.DelegatedAuthStore,
		payment, raw, requirements, fctx)
	if bindErr != nil {
		var se *x402.SettleError
		if errors.As(bindErr, &se) {
			return failSettle(requirements, se.ErrorReason), nil
		}
		return failSettle(requirements, ErrVoucherStoreUnavailable), nil
	}
	if identity != "" {
		exists, reason, getErr := managedChannelExists(ctx, deps.Storage, channelId)
		if getErr != nil {
			return nil, getErr
		}
		if reason != "" {
			return failSettle(requirements, reason), nil
		}
		if authErr := checkDelegatedChannelBinding(
			withDelegatedSettleStep(ctx, DelegatedSettleStepDeposit),
			deps.DelegatedAuthStore,
			channelId,
			requirements.Network,
			identity,
			exists,
		); authErr != "" {
			return failSettle(requirements, authErr), nil
		}
	}

	held := boundAdmissionOwner(raw.PendingId, raw.Voucher)
	defer func() {
		_ = releaseAdmission(ctx, deps, channelId, held)
	}()

	// Reject an actual above the accepted maximum before broadcast. The commit
	// below still re-checks the watermark.
	increment, signedCap, expectedCharged, boundReason := settleChargeBounds(payment.Accepted.Amount, requirements.Amount, raw.Voucher.MaxClaimableAmount, isUpfrontPaymentFlow(requirements.Extra))
	if boundReason != "" {
		return failSettle(requirements, boundReason), nil
	}

	var holdErr error
	held, holdErr = holdForOnchainSettle(ctx, deps, raw.Voucher, held, storage.PendingTtlMs(requirements.MaxTimeoutSeconds))
	if resp, settleErr := failSettleFromErr(requirements, holdErr); settleErr != nil || resp != nil {
		return resp, settleErr
	}

	// An upfront deposit reaches settle without a verified watermark, so a stale
	// voucher must fail here rather than move funds onchain first.
	stored, getErr := deps.Storage.Get(ctx, channelId)
	if impl := storage.RethrowLockImplementationError(getErr); impl != nil {
		return nil, impl
	}
	if getErr != nil {
		return failSettle(requirements, ErrVoucherStoreUnavailable), nil
	}
	if stored != nil && !sameUint(stored.ChargedCumulativeAmount, expectedCharged.String()) {
		resp := failSettleWithPayer(requirements, raw.ChannelConfig.Payer, ErrCumulativeAmountMismatch)
		resp.Extra = mismatchVerifyExtra(channelId, nil, stored, stored.ChargedCumulativeAmount)
		return resp, nil
	}

	settled, syncedAt, err := SettleDeposit(ctx, deps.Signer, raw, requirements, payment.Extensions, fctx, dataSuffix, deps.EIP6492AllowedFactories, deps.PendingStore,
		newDelegatedDepositBinding(deps.DelegatedAuthStore, identity, deps.OnStorageError))
	if err != nil {
		return nil, err
	}
	if !settled.Success {
		channelState, _ := settled.Extra["channelState"].(map[string]interface{})
		mirrorWithdrawalPending(ctx, deps, channelId, settled.ErrorReason, channelState)
		return settled, nil
	}

	outcome, commitErr := storage.CommitVoucherCharge(ctx, deps.Storage, channelId, storage.CommitVoucherChargeInput[*FacilitatorChannel]{
		Increment:       increment,
		SignedCap:       signedCap,
		ExpectedCharged: expectedCharged,
		Voucher:         raw.Voucher,
		ResolveSnapshot: func(current *FacilitatorChannel) *FacilitatorChannel {
			return depositChargeSnapshot(raw, requirements, settled.Extra, current, syncedAt)
		},
		Map: func(channel *FacilitatorChannel) *FacilitatorChannel {
			next := incrementChargeCount(channel, requirements.Network)
			depositAmount := settled.Amount
			if depositAmount == "" {
				depositAmount = raw.Deposit.Amount
			}
			next.LastDeposit = &DepositReceipt{Transaction: settled.Transaction, Amount: depositAmount}
			return next
		},
	})
	if commitErr != nil {
		return failDepositPersist(settled, ErrVoucherStoreUnavailable), nil
	}
	if outcome == nil || outcome.Status != storage.CommitCommitted {
		resp := failDepositPersist(settled, depositPersistReason(outcome))
		if outcome != nil && outcome.Status == storage.CommitWatermarkMismatch && outcome.Current != nil {
			merged := copyExtra(resp.Extra)
			for k, v := range mismatchVerifyExtra(channelId, nil, outcome.Current, outcome.Current.ChargedCumulativeAmount) {
				merged[k] = v
			}
			resp.Extra = merged
		}
		return resp, nil
	}

	channelState := storage.ChannelStateExtra(outcome.Current.Base(), &outcome.Current.ChargedCumulativeAmount)
	if nested, ok := settled.Extra["channelState"].(map[string]interface{}); ok {
		merged := copyExtra(nested)
		for k, v := range channelState.ToMap() {
			merged[k] = v
		}
		chargedAmt := requirements.Amount
		chargeCount := outcome.Current.ChargeCount
		cs := channelStateFromMap(merged)
		extra := storage.PaymentResponseExtra(cs, &chargedAmt, &chargeCount)
		settled.Extra = extra.ToMap()
		return settled, nil
	}
	chargedAmt := requirements.Amount
	chargeCount := outcome.Current.ChargeCount
	extra := storage.PaymentResponseExtra(channelState, &chargedAmt, &chargeCount)
	merged := copyExtra(settled.Extra)
	for k, v := range extra.ToMap() {
		merged[k] = v
	}
	settled.Extra = merged
	return settled, nil
}

func settleManagedRefund(
	ctx context.Context,
	deps VoucherStoreDeps,
	payment types.PaymentPayload,
	raw *batchsettlement.BatchSettlementEnrichedRefundPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	dataSuffix []byte,
) (*x402.SettleResponse, error) {
	channelId := raw.Voucher.ChannelId
	if bindErr := batchsettlement.ChannelIdBindingError(raw.ChannelConfig, channelId, requirements.Network); bindErr != "" {
		return failSettle(requirements, bindErr), nil
	}
	announced, _ := requirements.Extra["refundAuthorizer"].(string)
	if announced != "" && (!common.IsHexAddress(announced) || !sameAddress(batchsettlement.UnpackRefundAuthorizer(raw.ChannelConfig.Salt), announced)) {
		return failSettle(requirements, ErrRefundAuthorizerMismatch), nil
	}
	// Check the caller before touching the channel lock so unauthenticated
	// callers cannot release it. checkRefundConsent re-checks under the lock.
	if authErr := checkManagedDelegatedCaller(ctx, deps, DelegatedSettleStepRefund, raw.ChannelConfig, channelId, raw.Amount, payment, requirements, fctx, false, false); authErr != "" {
		if announced == "" && authErr == ErrDelegatedSettleUnauthenticated {
			authErr = ErrRefundAuthorizerSignature
		}
		return failSettle(requirements, authErr), nil
	}
	held := boundAdmissionOwner(raw.PendingId, raw.Voucher)
	defer func() {
		_ = releaseAdmission(ctx, deps, channelId, held)
	}()

	if amountError := refundAmountError(raw.Amount); amountError != "" {
		return failSettle(requirements, amountError), nil
	}

	var holdErr error
	held, holdErr = holdForOnchainSettle(ctx, deps, raw.Voucher, held, storage.PendingTtlMs(requirements.MaxTimeoutSeconds))
	if resp, settleErr := failSettleFromErr(requirements, holdErr); settleErr != nil || resp != nil {
		return resp, settleErr
	}

	stored, err := deps.Storage.Get(ctx, channelId)
	if err != nil {
		return failSettle(requirements, ErrRpcReadFailed), nil
	}
	if consentErr := checkRefundConsent(ctx, deps, payment, raw, requirements, fctx, stored); consentErr != "" {
		return failSettle(requirements, consentErr), nil
	}
	if stored == nil {
		return failSettle(requirements, ErrCumulativeAmountMismatch), nil
	}
	if !sameUint(raw.Voucher.MaxClaimableAmount, stored.ChargedCumulativeAmount) {
		return failSettle(requirements, ErrCumulativeAmountMismatch), nil
	}

	nonce := fmt.Sprintf("%d", stored.RefundNonce)
	refundKey := refundSettlementCacheKey(channelId, nonce)
	pendingTx, pending, err := pendingRefundTx(ctx, deps.PendingStore, refundKey, raw.ChannelConfig.Payer, x402.Network(requirements.Network))
	if err != nil {
		return nil, err
	}
	amount := resolveRefundAmount(raw.Amount, stored)
	// Consent has passed; the facilitator signs the onchain Refund/ClaimBatch digests itself.
	enriched := *StripAuthorizerSignatures(raw)
	enriched.RefundNonce = nonce

	var begun []attestedClaim
	var claimToFinish *attestedClaim
	var preState *onchainChannelState
	// syncedAt precedes the read the response channelState comes from, so the stamp never claims
	// more freshness than that read has.
	syncedAt := time.Now().UnixMilli()
	if pending {
		// Reconcile the earlier attempt's claim marker only when it recorded this tx.
		if item, ok := pendingClaimForTx(channelId, stored.PendingClaim, pendingTx); ok {
			claimToFinish = &item
		}
		enriched.Amount = amount
	} else {
		// A pending refund may have landed, so a fresh cap only applies before broadcast.
		var readErr error
		preState, readErr = readOnchainChannelState(ctx, deps.Signer, channelId)
		if readErr != nil {
			return failSettle(requirements, ErrRpcReadFailed), nil
		}
		var capErr string
		if amount, capErr = capRefundAmount(amount, preState.Balance, stored.ChargedCumulativeAmount); capErr != "" {
			return failSettle(requirements, capErr), nil
		}
		claims := rebuildClaims(stored)
		enriched.Amount = amount
		enriched.Claims = claims
		if len(claims) > 0 {
			one, result, beginErr := beginAttestedClaim(ctx, deps.Storage, channelId, claims[0], time.Now().UnixMilli())
			if beginErr != nil {
				return nil, beginErr
			}
			switch result {
			case beginStarted:
				begun = []attestedClaim{one}
				claimToFinish = &one
				dataSuffix, err = evm.ResolveDataSuffix(fctx, evm.DataSuffixContext{
					Payload:      payment,
					Requirements: requirements,
					Metadata:     batchsettlement.ChargeCountsMetadata([]uint64{chargeCountUint(one.Count)}),
				})
				if err != nil {
					_ = abortAttestedClaims(ctx, deps.Storage, begun)
					return failSettle(requirements, ErrRpcReadFailed), nil
				}
			case beginBusy, beginAlreadyClaimed:
				// Another claim covers the receiver's share. Send the refund alone for the payer's
				// unspent part; the worker claims the remainder later and this attests nothing.
				voucherStoreLogger(deps).Info("batch-settlement: refund sent without bundled claim", "channel_id", channelId)
				enriched.Claims = nil
			case beginSuperseded, beginMissing:
				// A voucher was committed after the refund amount was computed. Refunding would give away the new charge.
				return failSettle(requirements, ErrCumulativeAmountMismatch), nil
			default:
				return nil, fmt.Errorf("unexpected begin result %d", result)
			}
		}
	}
	// The claim leg may be a no-op (no Claimed event). Capture which rows actually claimed so
	// the local charge count is only decremented when an indexer would credit it.
	claimed := map[string]struct{}{}
	input := SubmitRefundInput{
		Network:    requirements.Network,
		Payload:    &enriched,
		DataSuffix: dataSuffix,
		OnClaimed:  func(ids map[string]struct{}) { claimed = ids },
		cappedRead: preState,
	}
	var settled *x402.SettleResponse
	if pending {
		settled, err = reconcilePendingRefund(ctx, deps.Signer, deps.PendingStore, refundKey, input, channelId, pendingTx)
	} else {
		settled, err = submitRefund(ctx, input, SubmitContext{
			SubmitMode:          deps.SubmitMode,
			Signer:              deps.Signer,
			AuthorizerSigner:    deps.AuthorizerSigner,
			AuthorizerSubmitter: deps.AuthorizerSubmitter,
			PendingStore:        deps.PendingStore,
		})
	}
	landed, releaseErr := releaseAttestedClaims(ctx, deps.Storage, begun, err, settled)
	if err != nil {
		if pending && claimToFinish != nil && isTransactionReverted(err) {
			if abortErr := abortAttestedClaim(ctx, deps.Storage, *claimToFinish); abortErr != nil {
				voucherStoreLogger(deps).Warn("batch-settlement: reverted refund claim marker was not cleared", "channel_id", channelId, "error", abortErr)
			}
		}
		if releaseErr != nil {
			return nil, releaseErr
		}
		return nil, err
	}
	if !landed {
		if releaseErr != nil {
			return nil, releaseErr
		}
		return settled, nil
	}

	extraState, _ := settled.Extra["channelState"].(map[string]interface{})
	extraTotalClaimed := ""
	if extraState != nil {
		extraTotalClaimed, _ = extraState["totalClaimed"].(string)
	}
	if claimToFinish != nil {
		newClaimed := extraTotalClaimed
		if newClaimed == "" {
			newClaimed = storage.MaxUint256String(stored.TotalClaimed, claimToFinish.ClaimedTo)
		}
		if deltaErr := applyClaimedSettleDelta(ctx, deps.SettleTargetStorage, requirements.Network, stored.ChannelConfig.Receiver, stored.ChannelConfig.Token, newClaimed, stored.TotalClaimed); deltaErr != nil {
			return settled, nil
		}
		if finishErr := finishAttestedClaim(ctx, deps.Storage, channelId, newClaimed, *claimToFinish, rowEmittedClaimed(claimed, channelId, claimToFinish.ClaimedTo)); finishErr != nil {
			voucherStoreLogger(deps).Warn("batch-settlement: refund landed but attested claim was not applied", "channel_id", channelId, "error", finishErr)
		}
	}
	if releaseErr != nil {
		voucherStoreLogger(deps).Warn("batch-settlement: refund landed but claim marker hash was not stored", "channel_id", channelId, "error", releaseErr)
	}
	balance := stored.Balance
	totalClaimed := stored.TotalClaimed
	if extraState != nil {
		if v, ok := extraState["balance"].(string); ok {
			balance = v
		}
		if v, ok := extraState["totalClaimed"].(string); ok {
			totalClaimed = v
		}
	}

	updated, err := deps.Storage.UpdateChannel(ctx, channelId, func(current *FacilitatorChannel) *FacilitatorChannel {
		if current == nil {
			return current
		}
		next := current.Clone()
		next.Balance = balance
		next.TotalClaimed = storage.MaxUint256String(current.TotalClaimed, totalClaimed)
		if extraState != nil {
			if v, ok := extraNumber(extraState["withdrawRequestedAt"]); ok {
				next.WithdrawRequestedAt = v
			}
			next.RefundNonce = refundNonceFromExtra(current.RefundNonce, extraState)
			// An omitted balance is the stored balance, so this read is not fresh.
			next.OnchainSyncedAt = 0
			if _, ok := extraState["balance"].(string); ok {
				next.OnchainSyncedAt = syncedAt
			}
		} else {
			next.RefundNonce = current.RefundNonce + 1
		}
		next.LastRequestTimestamp = time.Now().UnixMilli()
		if ShouldDeleteNeverClaimedRefundRow(deps.KeepFinishedRows, next, next.ChargeCount, next.TotalClaimed) {
			return nil
		}
		return next
	})
	if err != nil {
		return settled, nil
	}
	if updated != nil && updated.Status == storage.ChannelConflict {
		voucherStoreLogger(deps).Warn("batch-settlement: refund landed but channel row update conflicted", "channel_id", channelId)
	}

	chargeCount := 0
	if updated != nil && updated.Channel != nil {
		chargeCount = updated.Channel.ChargeCount
	}
	cs := storage.ChannelStateExtra(stored.Base(), &stored.ChargedCumulativeAmount)
	if extraState != nil {
		merged := copyExtra(extraState)
		for k, v := range cs.ToMap() {
			if k == "chargedCumulativeAmount" {
				merged[k] = v
			}
		}
		cs = channelStateFromMap(merged)
	}
	extra := storage.PaymentResponseExtra(cs, nil, &chargeCount)
	settled.Extra = extra.ToMap()
	return settled, nil
}

func verifyManagedPayload(
	ctx context.Context,
	deps VoucherStoreDeps,
	payload types.PaymentPayload,
	vp *batchsettlement.BatchSettlementVoucherPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	stored *FacilitatorChannel,
	clearance eoaSignatureClearance,
) (*x402.VerifyResponse, error) {
	raw := payload.Payload
	if vp == nil {
		dp, err := batchsettlement.DepositPayloadFromMap(raw)
		if err != nil {
			return nil, x402.NewVerifyError(ErrInvalidPayload, payloadPayer(raw), err.Error())
		}
		return VerifyDeposit(ctx, deps.Signer, dp, requirements, payload.Extensions, fctx, deps.EIP6492AllowedFactories)
	}
	if batchsettlement.IsRefundPayload(raw) {
		return verifyVoucherFields(ctx, deps.Signer, &vp.Voucher, vp.ChannelConfig, requirements, true, clearance)
	}
	if cached := batchsettlement.EvaluateVoucherAgainstCachedState(vp, requirements, cachedOnchain(stored), time.Now().UnixMilli(), onchainStateTtlMs(deps)); cached != nil {
		return cached, nil
	}
	return verifyVoucherFields(ctx, deps.Signer, &vp.Voucher, vp.ChannelConfig, requirements, false, clearance)
}

func managedRequirementError(deps VoucherStoreDeps, salt string, requirements types.PaymentRequirements) string {
	extra := requirements.Extra
	if extra == nil {
		extra = map[string]interface{}{}
	}
	advertised, _ := extra["receiverAuthorizer"].(string)
	if advertised == "" || !sameAddress(advertised, deps.AuthorizerSigner.Address()) {
		return ErrReceiverAuthorizerMismatch
	}
	delay, ok := extraNumber(extra["withdrawDelay"])
	if !ok || delay != deps.WithdrawDelay {
		return ErrWithdrawDelayMismatch
	}
	refundAuthorizer, _ := extra["refundAuthorizer"].(string)
	if refundAuthorizer == "" {
		// No server-owned refund key: consent is the authenticated /settle caller, which
		// this facilitator can only honor when it resolves caller identity.
		if deps.ResolveCallerIdentity == nil {
			return ErrRefundAuthorizerSignature
		}
		return ""
	}
	unpacked := batchsettlement.UnpackRefundAuthorizer(salt)
	if !sameAddress(unpacked, refundAuthorizer) {
		return ErrRefundAuthorizerMismatch
	}
	return ""
}

// checkRefundConsent checks managed refund consent. The facilitator is always the receiver
// authorizer here, so consent is the shared CheckDelegatedRefundConsent check.
func checkRefundConsent(
	ctx context.Context,
	deps VoucherStoreDeps,
	payment types.PaymentPayload,
	raw *batchsettlement.BatchSettlementEnrichedRefundPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	stored *FacilitatorChannel,
) string {
	nonce := "0"
	if stored != nil {
		nonce = fmt.Sprintf("%d", stored.RefundNonce)
	}
	return CheckDelegatedRefundConsent(ctx, RefundConsentDeps{
		ResolveCallerIdentity: deps.ResolveCallerIdentity,
		DelegatedAuthStore:    deps.DelegatedAuthStore,
	}, payment, raw, RefundConsentAmounts{Amount: resolveRefundAmount(raw.Amount, stored), Nonce: nonce}, requirements, fctx)
}

func verifyRefundAuthorizerSignature(signature, refundAuthorizer, channelId, amount, nonce, network string) bool {
	chainID, err := evm.GetEvmChainId(network)
	if err != nil {
		return false
	}
	refundAmount, ok := new(big.Int).SetString(amount, 10)
	if !ok {
		return false
	}
	refundNonce, ok := new(big.Int).SetString(nonce, 10)
	if !ok {
		return false
	}
	hash, err := evm.HashTypedData(
		batchsettlement.GetBatchSettlementEip712Domain(chainID),
		batchsettlement.RefundTypes,
		"Refund",
		map[string]interface{}{
			"channelId": channelId,
			"nonce":     refundNonce,
			"amount":    refundAmount,
		},
	)
	if err != nil {
		return false
	}
	sigBytes := common.FromHex(signature)
	if !batchsettlement.IsContractRecoverableSignature(sigBytes) {
		return false
	}
	ok, err = evm.VerifyEOASignature(hash, sigBytes, common.HexToAddress(refundAuthorizer))
	return err == nil && ok
}

func releaseLock(ctx context.Context, deps VoucherStoreDeps, channelId, owner string) error {
	return storage.RethrowLockImplementationError(deps.LockStorage.Release(ctx, channelId, owner))
}

func incrementChargeCount(channel *FacilitatorChannel, network string) *FacilitatorChannel {
	next := channel.Clone()
	next.Network = network
	next.ChargeCount++
	return next
}

// depositChargeSnapshot always carries the settle extra's escrow.
func depositChargeSnapshot(
	raw *batchsettlement.BatchSettlementDepositPayload,
	requirements types.PaymentRequirements,
	extra map[string]interface{},
	stored *FacilitatorChannel,
	syncedAt int64,
) *FacilitatorChannel {
	confirmed := readDepositConfirmState(extra)
	snap := &FacilitatorChannel{
		Channel: storage.Channel{
			ChannelId:               raw.Voucher.ChannelId,
			ChannelConfig:           raw.ChannelConfig,
			ChargedCumulativeAmount: "0",
			SignedMaxClaimable:      raw.Voucher.MaxClaimableAmount,
			Signature:               raw.Voucher.Signature,
			Balance:                 "0",
			TotalClaimed:            "0",
			LastRequestTimestamp:    time.Now().UnixMilli(),
			OnchainSyncedAt:         syncedAt,
			Network:                 requirements.Network,
		},
	}
	if stored != nil {
		snap.ChannelConfig = stored.ChannelConfig
		snap.ChargedCumulativeAmount = stored.ChargedCumulativeAmount
		snap.Balance = stored.Balance
		snap.TotalClaimed = stored.TotalClaimed
		snap.WithdrawRequestedAt = stored.WithdrawRequestedAt
		snap.RefundNonce = stored.RefundNonce
		snap.LastRequestTimestamp = stored.LastRequestTimestamp
		snap.Network = stored.Network
		snap.ChargeCount = stored.ChargeCount
	}
	if confirmed.TotalClaimed != nil {
		if stored == nil {
			snap.ChargedCumulativeAmount = *confirmed.TotalClaimed
		}
		snap.TotalClaimed = *confirmed.TotalClaimed
	}
	if confirmed.Balance != nil {
		snap.Balance = *confirmed.Balance
	}
	if confirmed.WithdrawRequestedAt != nil {
		snap.WithdrawRequestedAt = *confirmed.WithdrawRequestedAt
	}
	if confirmed.RefundNonce != nil {
		snap.RefundNonce = *confirmed.RefundNonce
	}
	return snap
}

type depositConfirmState struct {
	Balance             *string
	TotalClaimed        *string
	WithdrawRequestedAt *int
	RefundNonce         *int
}

func readDepositConfirmState(extra map[string]interface{}) depositConfirmState {
	state := extra
	if extra != nil {
		if nested, ok := extra["channelState"].(map[string]interface{}); ok && nested != nil {
			state = nested
		}
	}
	if state == nil {
		state = map[string]interface{}{}
	}
	return depositConfirmState{
		Balance:             optionalUintString(state["balance"]),
		TotalClaimed:        optionalUintString(state["totalClaimed"]),
		WithdrawRequestedAt: optionalUintNumber(state["withdrawRequestedAt"]),
		RefundNonce:         optionalUintNumber(state["refundNonce"]),
	}
}

func optionalUintString(value interface{}) *string {
	switch v := value.(type) {
	case string:
		if atomicAmountPattern.MatchString(v) {
			s := v
			return &s
		}
	case int:
		if v >= 0 {
			s := fmt.Sprintf("%d", v)
			return &s
		}
	case int64:
		if v >= 0 {
			s := fmt.Sprintf("%d", v)
			return &s
		}
	case float64:
		if v >= 0 && v == float64(int(v)) {
			s := fmt.Sprintf("%d", int(v))
			return &s
		}
	}
	return nil
}

func optionalUintNumber(value interface{}) *int {
	if n, ok := extraNumber(value); ok && n >= 0 {
		return &n
	}
	if s, ok := value.(string); ok && atomicAmountPattern.MatchString(s) {
		n := 0
		_, _ = fmt.Sscanf(s, "%d", &n)
		return &n
	}
	return nil
}

// voucherMirrorOutcome is the result of preparing escrow state for one voucher settle:
// mirrorKeepCached, mirrorUpdateEscrow, or mirrorRejected.
type voucherMirrorOutcome interface {
	voucherMirrorOutcome()
}

// mirrorKeepCached leaves stored escrow untouched (fresh cache hit or held RPC-failure fallback).
type mirrorKeepCached struct{}

// mirrorUpdateEscrow passes an onchain read snapshot (stamped at pre-RPC readAt) into CommitVoucherCharge.
type mirrorUpdateEscrow struct {
	channel *FacilitatorChannel
}

// snapshot is the charge CAS resolver. A row stamped at or after the read keeps its escrow.
func (m mirrorUpdateEscrow) snapshot(current *FacilitatorChannel) *FacilitatorChannel {
	if m.channel == nil || m.channel.OnchainSyncedAt == 0 {
		return nil
	}
	if current != nil && current.OnchainSyncedAt >= m.channel.OnchainSyncedAt {
		return nil
	}
	return m.channel
}

// mirrorRejected rejects the voucher before CommitVoucherCharge.
type mirrorRejected struct {
	reason string
	extra  map[string]interface{}
}

func (mirrorKeepCached) voucherMirrorOutcome()   {}
func (mirrorUpdateEscrow) voucherMirrorOutcome() {}
func (mirrorRejected) voucherMirrorOutcome()     {}

// heldVoucherMirror reads chain state unless the stored row is fresh and covers signedCap.
// A failed read leaves an existing sufficient row's escrow and fails otherwise.
func heldVoucherMirror(
	ctx context.Context,
	deps VoucherStoreDeps,
	raw *batchsettlement.BatchSettlementVoucherPayload,
	requirements types.PaymentRequirements,
	signedCap *big.Int,
) (voucherMirrorOutcome, error) {
	channelId := raw.Voucher.ChannelId
	stored, getErr := deps.Storage.Get(ctx, channelId)
	if impl := storage.RethrowLockImplementationError(getErr); impl != nil {
		return nil, impl
	}
	if getErr != nil {
		return nil, x402.NewSettleError(
			ErrVoucherStoreUnavailable, "", x402.Network(requirements.Network), "", getErr.Error(),
		)
	}
	balanceCovers := false
	if stored != nil && signedCap != nil {
		if cmp, ok := storage.Uint256Cmp(stored.Balance, signedCap.String()); ok && cmp >= 0 {
			balanceCovers = true
		}
	}
	if stored != nil && balanceCovers && batchsettlement.IsOnchainStateFresh(*cachedOnchain(stored), onchainStateTtlMs(deps), time.Now().UnixMilli()) {
		return mirrorKeepCached{}, nil
	}
	readAt := time.Now().UnixMilli()
	state, err := readChannelStateCovering(ctx, deps.Signer, channelId, signedCap)
	if err != nil {
		if stored != nil && stored.WithdrawRequestedAt == 0 && balanceCovers {
			return mirrorKeepCached{}, nil
		}
		return nil, x402.NewSettleError(
			ErrRpcReadFailed, "", x402.Network(requirements.Network), "", err.Error(),
		)
	}
	if state.WithdrawRequestedAt != 0 {
		extra := BuildVerifyExtra(channelId, state)
		mirrorWithdrawalPending(ctx, deps, channelId, ErrWithdrawalPending, extra)
		return mirrorRejected{reason: ErrWithdrawalPending, extra: extra}, nil
	}
	return mirrorUpdateEscrow{channel: mirrorChannel(raw, requirements, state, readAt)}, nil
}

// verifiedVoucherMirror accepts a fresh cached EOA row without an RPC read,
// and otherwise runs full voucher verify and mirrors the state it read.
func verifiedVoucherMirror(
	ctx context.Context,
	deps VoucherStoreDeps,
	raw *batchsettlement.BatchSettlementVoucherPayload,
	requirements types.PaymentRequirements,
	clearance eoaSignatureClearance,
) (voucherMirrorOutcome, error) {
	stored, getErr := deps.Storage.Get(ctx, raw.Voucher.ChannelId)
	if impl := storage.RethrowLockImplementationError(getErr); impl != nil {
		return nil, impl
	}
	if getErr != nil {
		return mirrorRejected{reason: ErrVoucherStoreUnavailable}, nil //nolint:nilerr // non-lock-implementation store read errors map to a rejected outcome
	}
	if cached := batchsettlement.EvaluateVoucherAgainstCachedState(raw, requirements, cachedOnchain(stored), time.Now().UnixMilli(), onchainStateTtlMs(deps)); cached != nil {
		if cached.IsValid {
			return mirrorKeepCached{}, nil
		}
		// Refresh onchain on a cached balance shortfall so out-of-band top-ups succeed,
		// matching heldVoucherMirror.
		if cached.InvalidReason != ErrMaxClaimableExceedsBal {
			reason := cached.InvalidReason
			if reason == "" {
				reason = ErrVoucherSignatureInvalid
			}
			return mirrorRejected{reason: reason, extra: cached.Extra}, nil
		}
	}

	readAt := time.Now().UnixMilli()
	verified, err := verifyVoucherFields(ctx, deps.Signer, &raw.Voucher, raw.ChannelConfig, requirements, false, clearance)
	if err != nil {
		return mirrorRejected{reason: invalidReasonOr(err, ErrVoucherSignatureInvalid)}, nil
	}
	if !verified.IsValid {
		mirrorWithdrawalPending(ctx, deps, raw.Voucher.ChannelId, verified.InvalidReason, verified.Extra)
		reason := verified.InvalidReason
		if reason == "" {
			reason = ErrVoucherSignatureInvalid
		}
		return mirrorRejected{reason: reason, extra: verified.Extra}, nil
	}
	state, ok := channelStateFromVerifyExtra(verified.Extra)
	if !ok {
		return mirrorRejected{reason: ErrRpcReadFailed}, nil
	}
	return mirrorUpdateEscrow{channel: mirrorChannel(raw, requirements, state, readAt)}, nil
}

func mirrorWithdrawalPending(ctx context.Context, deps VoucherStoreDeps, channelId, reason string, channelState map[string]interface{}) {
	if reason != ErrWithdrawalPending {
		return
	}
	at := optionalUintNumber(channelState["withdrawRequestedAt"])
	if at == nil {
		return
	}
	if err := storage.RaiseWithdrawRequestedAt(ctx, deps.Storage, channelId, *at); err != nil {
		voucherStoreLogger(deps).Warn("batch-settlement: pending withdrawal was not mirrored", "channel_id", channelId, "error", err)
	}
}

// mirrorChannel is the escrow snapshot stamped at readAt.
// A missing row starts from it with charged at onchain totalClaimed.
func mirrorChannel(
	raw *batchsettlement.BatchSettlementVoucherPayload,
	requirements types.PaymentRequirements,
	state *batchsettlement.ChannelState,
	readAt int64,
) *FacilitatorChannel {
	refundNonce := 0
	if state.RefundNonce != nil {
		refundNonce = int(state.RefundNonce.Int64())
	}
	return &FacilitatorChannel{
		Channel: storage.Channel{
			ChannelId:               raw.Voucher.ChannelId,
			ChannelConfig:           raw.ChannelConfig,
			ChargedCumulativeAmount: state.TotalClaimed.String(),
			SignedMaxClaimable:      raw.Voucher.MaxClaimableAmount,
			Signature:               raw.Voucher.Signature,
			Balance:                 state.Balance.String(),
			TotalClaimed:            state.TotalClaimed.String(),
			WithdrawRequestedAt:     state.WithdrawRequestedAt,
			RefundNonce:             refundNonce,
			OnchainSyncedAt:         readAt,
			Network:                 requirements.Network,
		},
	}
}

// channelStateFromVerifyExtra parses BuildVerifyExtra. ok is false when a field is missing or not a uint.
func channelStateFromVerifyExtra(extra map[string]interface{}) (*batchsettlement.ChannelState, bool) {
	balance, okBalance := extraUint(extra["balance"])
	totalClaimed, okClaimed := extraUint(extra["totalClaimed"])
	refundNonce, okNonce := extraUint(extra["refundNonce"])
	withdrawRequestedAt := optionalUintNumber(extra["withdrawRequestedAt"])
	if !okBalance || !okClaimed || !okNonce || withdrawRequestedAt == nil {
		return nil, false
	}
	return &batchsettlement.ChannelState{
		Balance:             balance,
		TotalClaimed:        totalClaimed,
		WithdrawRequestedAt: *withdrawRequestedAt,
		RefundNonce:         refundNonce,
	}, true
}

func extraUint(value interface{}) (*big.Int, bool) {
	s := optionalUintString(value)
	if s == nil {
		return nil, false
	}
	return storage.ParseUint256(*s)
}

func rebuildClaims(stored *FacilitatorChannel) []batchsettlement.BatchSettlementVoucherClaim {
	if stored == nil {
		return nil
	}
	if cmp, ok := storage.Uint256Cmp(stored.ChargedCumulativeAmount, stored.TotalClaimed); !ok || cmp <= 0 {
		return nil
	}
	claim := batchsettlement.BatchSettlementVoucherClaim{
		Signature:    stored.Signature,
		TotalClaimed: stored.ChargedCumulativeAmount,
	}
	claim.Voucher.Channel = stored.ChannelConfig
	claim.Voucher.MaxClaimableAmount = stored.SignedMaxClaimable
	return []batchsettlement.BatchSettlementVoucherClaim{claim}
}

func pendingClaimForTx(channelID string, marker *PendingClaim, txHash string) (attestedClaim, bool) {
	if marker == nil || txHash == "" || !strings.EqualFold(marker.TxHash, txHash) {
		return attestedClaim{}, false
	}
	return attestedClaim{
		ChannelID: channelID,
		Count:     marker.AttestedCount,
		ClaimedTo: marker.ClaimedTo,
		StartedAt: marker.StartedAt,
	}, true
}

func isTransactionReverted(err error) bool {
	var se *x402.SettleError
	return errors.As(err, &se) && se.ErrorReason == ErrTransactionReverted
}

func refundAmountError(amount string) string {
	if amount == "" {
		return ""
	}
	if !atomicAmountPattern.MatchString(amount) {
		return ErrRefundAmountInvalid
	}
	n, ok := new(big.Int).SetString(amount, 10)
	if !ok || n.Sign() <= 0 {
		return ErrRefundAmountInvalid
	}
	return ""
}

// capRefundAmount limits a refund to the payer's unspent part, onchainBalance - charged.
// The receiver's earned part stays in the channel whether or not a claim is bundled.
// A non-positive cap fails with ErrRefundNoBalance.
func capRefundAmount(amount string, onchainBalance *big.Int, charged string) (string, string) {
	chargedInt, ok := storage.ParseUint256(charged)
	if !ok || onchainBalance == nil {
		return "", ErrCumulativeAmountMismatch
	}
	limit := new(big.Int).Sub(onchainBalance, chargedInt)
	if limit.Sign() <= 0 {
		return "", ErrRefundNoBalance
	}
	if requested, ok := storage.ParseUint256(amount); ok && requested.Cmp(limit) > 0 {
		return limit.String(), ""
	}
	return amount, ""
}

func resolveRefundAmount(amount string, stored *FacilitatorChannel) string {
	if amount != "" && atomicAmountPattern.MatchString(amount) {
		return amount
	}
	if stored == nil {
		return "0"
	}
	remainder := new(big.Int)
	bal, _ := new(big.Int).SetString(stored.Balance, 10)
	charged, _ := new(big.Int).SetString(stored.ChargedCumulativeAmount, 10)
	if bal == nil {
		bal = new(big.Int)
	}
	if charged == nil {
		charged = new(big.Int)
	}
	remainder.Sub(bal, charged)
	if remainder.Sign() > 0 {
		return remainder.String()
	}
	return "0"
}

// maxSafeJSONInteger is the largest integer a JSON number carries losslessly (2^53 - 1).
const maxSafeJSONInteger = float64(1<<53 - 1)

// readExtraTotalClaimed reads the onchain totalClaimed baseline from a verify extra.
// Canonical rule shared across SDKs: a plain decimal string with no leading zeros ("0" is the
// only string starting with 0), or a JSON number that is a non-negative safe integer.
// ok=false means the baseline is unavailable and the caller must fail closed, never use zero.
func readExtraTotalClaimed(extra map[string]interface{}) (string, bool) {
	switch v := extra["totalClaimed"].(type) {
	case string:
		n, ok := storage.ParseUint256(v)
		if !ok || n.String() != v {
			return "", false
		}
		return v, true
	case int:
		if v >= 0 {
			return fmt.Sprintf("%d", v), true
		}
	case int64:
		if v >= 0 {
			return fmt.Sprintf("%d", v), true
		}
	case float64:
		if v >= 0 && v <= maxSafeJSONInteger && v == math.Trunc(v) {
			return fmt.Sprintf("%d", int64(v)), true
		}
	}
	return "", false
}

func mismatchVerifyExtra(channelId string, extra map[string]interface{}, stored *FacilitatorChannel, charged string) map[string]interface{} {
	balance := "0"
	totalClaimed := "0"
	withdrawRequestedAt := 0
	refundNonce := 0
	if stored != nil {
		balance = stored.Balance
		totalClaimed = stored.TotalClaimed
		withdrawRequestedAt = stored.WithdrawRequestedAt
		refundNonce = stored.RefundNonce
	} else if extra != nil {
		if s := optionalUintString(extra["balance"]); s != nil {
			balance = *s
		}
		if s := optionalUintString(extra["totalClaimed"]); s != nil {
			totalClaimed = *s
		}
		if n := optionalUintNumber(extra["withdrawRequestedAt"]); n != nil {
			withdrawRequestedAt = *n
		}
		if n := optionalUintNumber(extra["refundNonce"]); n != nil {
			refundNonce = *n
		}
	}
	cs := storage.ChannelStateExtra(&storage.Channel{
		ChannelId:           channelId,
		Balance:             balance,
		TotalClaimed:        totalClaimed,
		WithdrawRequestedAt: withdrawRequestedAt,
		RefundNonce:         refundNonce,
	}, &charged)
	out := map[string]interface{}{"channelState": cs.ToMap()}
	if stored != nil {
		vs := batchsettlement.BatchSettlementVoucherStateExtra{
			SignedMaxClaimable: stored.SignedMaxClaimable,
			Signature:          stored.Signature,
		}
		out["voucherState"] = vs.ToMap()
	} else {
		out["voucherState"] = map[string]interface{}{}
	}
	return out
}

func voucherStoreLogger(deps VoucherStoreDeps) *slog.Logger {
	if deps.Logger != nil {
		return deps.Logger
	}
	return slog.Default()
}

func failSettle(requirements types.PaymentRequirements, errorReason string) *x402.SettleResponse {
	return &x402.SettleResponse{
		Success:     false,
		ErrorReason: errorReason,
		Transaction: "",
		Network:     x402.Network(requirements.Network),
	}
}

func failSettleWithPayer(requirements types.PaymentRequirements, payer, errorReason string) *x402.SettleResponse {
	resp := failSettle(requirements, errorReason)
	resp.Payer = strings.ToLower(payer)
	return resp
}

// failSettleFromErr maps admission/mirror failures into a SettleResponse.
// Implementation errors are returned for the caller to propagate.
func failSettleFromErr(requirements types.PaymentRequirements, err error) (*x402.SettleResponse, error) {
	if err == nil {
		return nil, nil
	}
	if impl := storage.RethrowLockImplementationError(err); impl != nil {
		return nil, impl
	}
	var se *x402.SettleError
	if errors.As(err, &se) {
		return failSettle(requirements, se.ErrorReason), nil
	}
	var ve *x402.VerifyError
	if errors.As(err, &ve) {
		return failSettle(requirements, ve.InvalidReason), nil
	}
	return nil, err
}

// depositPersistReason maps a non-committed deposit charge outcome to a
// fail-closed error reason.
func depositPersistReason(outcome *storage.CommitVoucherChargeResult[*FacilitatorChannel]) string {
	if outcome != nil {
		switch outcome.Status {
		case storage.CommitCapExceeded:
			return ErrChargeExceedsSignedCumulative
		case storage.CommitWatermarkMismatch:
			return ErrCumulativeAmountMismatch
		case storage.CommitMissing:
			return ErrMissingChannel
		}
	}
	return ErrChannelBusy
}

// failDepositPersist fails a managed deposit closed after the on-chain tx
// landed but the voucher was not committed. It keeps proof funds moved (tx
// hash, amount, payer, on-chain channelState) so the server does not release
// the resource.
func failDepositPersist(settled *x402.SettleResponse, errorReason string) *x402.SettleResponse {
	return &x402.SettleResponse{
		Success:     false,
		ErrorReason: errorReason,
		Transaction: settled.Transaction,
		Network:     settled.Network,
		Payer:       settled.Payer,
		Amount:      settled.Amount,
		Extra:       settled.Extra,
	}
}

func isCancelSettlePayload(raw map[string]interface{}) bool {
	cancel, _ := raw["cancel"].(bool)
	return cancel
}

func parseManagedChannel(raw map[string]interface{}) (batchsettlement.ChannelConfig, batchsettlement.BatchSettlementVoucherFields, string, error) {
	var zero batchsettlement.ChannelConfig
	var voucher batchsettlement.BatchSettlementVoucherFields
	configMap, ok := raw["channelConfig"].(map[string]interface{})
	if !ok {
		return zero, voucher, "", errors.New("missing channelConfig")
	}
	config, err := batchsettlement.ChannelConfigFromMap(configMap)
	if err != nil {
		return zero, voucher, "", err
	}
	voucherMap, ok := raw["voucher"].(map[string]interface{})
	if !ok {
		return config, voucher, config.Payer, errors.New("missing voucher")
	}
	return config, batchsettlement.VoucherFieldsFromMap(voucherMap), config.Payer, nil
}

func payloadPayer(raw map[string]interface{}) string {
	configMap, _ := raw["channelConfig"].(map[string]interface{})
	if configMap == nil {
		return ""
	}
	payer, _ := configMap["payer"].(string)
	return payer
}

func verifyResponseFromErr(err error, payer string) *x402.VerifyResponse {
	var ve *x402.VerifyError
	if errors.As(err, &ve) {
		p := ve.Payer
		if p == "" {
			p = payer
		}
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ve.InvalidReason, Payer: p}
	}
	return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrRpcReadFailed, Payer: payer}
}

func invalidReasonOr(err error, fallback string) string {
	var ve *x402.VerifyError
	if errors.As(err, &ve) && ve.InvalidReason != "" {
		return ve.InvalidReason
	}
	return fallback
}

func copyExtra(extra map[string]interface{}) map[string]interface{} {
	out := map[string]interface{}{}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

func extraNumber(v interface{}) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case int64:
		return int(n), true
	case float64:
		return int(n), true
	case string:
		if !atomicAmountPattern.MatchString(n) {
			return 0, false
		}
		parsed := 0
		if _, err := fmt.Sscanf(n, "%d", &parsed); err != nil {
			return 0, false
		}
		return parsed, true
	default:
		return 0, false
	}
}

// refundNonceFromExtra applies a channelState refundNonce.
// A numeric value never moves the stored nonce backwards. A non-numeric string leaves it.
// Any other shape increments it.
func refundNonceFromExtra(current int, extra map[string]interface{}) int {
	if v, ok := extra["refundNonce"].(string); ok {
		if n, ok := extraNumber(v); ok {
			return max(current, n)
		}
		return current
	}
	if n, ok := extraNumber(extra["refundNonce"]); ok {
		return max(current, n)
	}
	return current + 1
}

func sameUint(a, b string) bool {
	cmp, ok := storage.Uint256Cmp(a, b)
	return ok && cmp == 0
}

// uintCmp compares decimal uint strings. Unparsable operands fail closed as
// greater (1) so closed-channel checks never delete a corrupt row; claim
// builders guard with storage.ParseUint256 first and skip corrupt rows.
func uintCmp(a, b string) int {
	cmp, ok := storage.Uint256Cmp(a, b)
	if !ok {
		return 1
	}
	return cmp
}

func channelStateFromMap(m map[string]interface{}) batchsettlement.BatchSettlementChannelStateExtra {
	cs := batchsettlement.BatchSettlementChannelStateExtra{}
	cs.ChannelId, _ = m["channelId"].(string)
	cs.Balance, _ = m["balance"].(string)
	cs.TotalClaimed, _ = m["totalClaimed"].(string)
	cs.ChargedCumulativeAmount, _ = m["chargedCumulativeAmount"].(string)
	if n, ok := extraNumber(m["withdrawRequestedAt"]); ok {
		cs.WithdrawRequestedAt = n
	}
	if s, ok := m["refundNonce"].(string); ok {
		cs.RefundNonce = s
	} else if n, ok := extraNumber(m["refundNonce"]); ok {
		cs.RefundNonce = fmt.Sprintf("%d", n)
	}
	return cs
}
