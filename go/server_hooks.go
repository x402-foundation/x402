package x402

import (
	"context"
	"sync"

	"github.com/x402-foundation/x402/go/v2/types"
)

// ============================================================================
// Resource Server Hook Context Types
// ============================================================================

// VerifyContext contains information passed to verify hooks
// Uses view interfaces for version-agnostic hooks
// PayloadBytes and RequirementsBytes provide escape hatch for extensions (e.g., Bazaar)
type VerifyContext struct {
	Ctx          context.Context
	Payload      PaymentPayloadView
	Requirements PaymentRequirementsView
	// DeclaredExtensions carries the extension declarations attached to the
	// route. Extension hooks gate on `DeclaredExtensions[extKey]` being set
	// before firing — mirrors TS `ctx.declaredExtensions[extensionKey]`.
	DeclaredExtensions map[string]interface{}
	PayloadBytes       []byte // Raw bytes for extensions needing full data
	RequirementsBytes  []byte // Raw bytes for extensions needing full data
}

// VerifyResultContext contains verify operation result and context
type VerifyResultContext struct {
	VerifyContext
	Result *VerifyResponse
}

// VerifyFailureContext contains verify operation failure and context
type VerifyFailureContext struct {
	VerifyContext
	Error error
}

// SkipHandlerDirective is an optional acknowledgement body returned to the caller
// when an AfterVerifyHook requests that the resource handler be skipped for a
// self-contained operation. Travels in-process only —
// never on the facilitator wire.
type SkipHandlerDirective struct {
	ContentType string
	Body        interface{}
}

// AfterVerifyResult is the optional return value of an AfterVerifyHook.
// When Abort is true, verification fails closed: remaining after-verify hooks
// are skipped, verified-payment cancellation runs with after_verify_aborted,
// and VerifyPayment returns an invalid verify error.
// When SkipHandler is true, the resource handler is bypassed and settlement is
// performed inline; the optional Response is used to craft the success body.
// Abort takes precedence over SkipHandler.
type AfterVerifyResult struct {
	Abort       bool
	Reason      string
	Message     string
	SkipHandler bool
	Response    *SkipHandlerDirective
}

// SettlePhase identifies which settle invocation is running.
//
// - before-handler — settle before the resource handler (upfront / escrow auth)
// - after-handler — settle after the resource handler (authorization charge, escrow charge)
// - cancel — refund/close settle from verified-payment cancellation
//
// Settle lifecycle hooks (beforeSettle, afterSettle, onSettleFailure,
// enrichSettlementPayload, enrichSettlementResponse) fire once per settle.
// Multi-settle flows (escrow) therefore invoke them more than once; branch on
// this field when a hook has side effects that must not double-run.
type SettlePhase string

const (
	SettlePhaseBeforeHandler SettlePhase = "before-handler"
	SettlePhaseAfterHandler  SettlePhase = "after-handler"
	SettlePhaseCancel        SettlePhase = "cancel"
)

// CompletedSettlement stores a settle that already ran (typically before-handler)
// so adapters can echo PAYMENT-RESPONSE after the resource handler.
type CompletedSettlement struct {
	Phase        SettlePhase
	Flow         PaymentFlowName
	Result       *SettleResponse
	Requirements types.PaymentRequirements
}

// BuildFailurePathSettlementResponse picks the settlement receipt to return when
// the resource handler fails after a verified (and possibly before-handler settled)
// payment. A cancel settle is included only when a before-handler settlement
// exists; a successful cancel echoes the before-handler transaction and amount
// (see withBeforeHandlerFunds); a failed cancel attaches deposit recovery facts in extra. Otherwise
// the before-handler deposit receipt is echoed, or nil when there is none.
func BuildFailurePathSettlementResponse(
	cancelSettlement *SettleResponse,
	beforeHandlerSettlement *CompletedSettlement,
	paymentPayload *types.PaymentPayload,
) *SettleResponse {
	if cancelSettlement != nil && beforeHandlerSettlement != nil {
		if cancelSettlement.Success {
			return withBeforeHandlerFunds(cancelSettlement, beforeHandlerSettlement)
		}
		built := buildFailedCancelReceipt(cancelSettlement, beforeHandlerSettlement, paymentPayload)
		return &built
	}
	if beforeHandlerSettlement != nil && beforeHandlerSettlement.Result != nil {
		return beforeHandlerSettlement.Result
	}
	return nil
}

// withBeforeHandlerFunds returns the successful cancel receipt with the onchain
// transaction and amount of the before-handler settle (a deposit) filled in. Funds that
// moved onchain before the handler stay moved, so the receipt echoes them. Fields the
// cancel receipt already carries, and before-handler settles without a transaction
// (offchain charges), leave it unchanged.
func withBeforeHandlerFunds(cancelSettlement *SettleResponse, beforeHandlerSettlement *CompletedSettlement) *SettleResponse {
	before := beforeHandlerSettlement.Result
	if before == nil || before.Transaction == "" || cancelSettlement.Transaction != "" {
		return cancelSettlement
	}
	merged := *cancelSettlement
	merged.Transaction = before.Transaction
	if merged.Amount == "" {
		merged.Amount = before.Amount
	}
	return &merged
}

// buildFailedCancelReceipt builds a failed cancel receipt with deposit recovery
// facts in extra (depositTransaction, depositAmount, channelId).
func buildFailedCancelReceipt(
	cancelSettlement *SettleResponse,
	beforeHandlerSettlement *CompletedSettlement,
	paymentPayload *types.PaymentPayload,
) SettleResponse {
	extra := map[string]interface{}{}
	if cancelSettlement.Extra != nil {
		for k, v := range cancelSettlement.Extra {
			extra[k] = v
		}
	}
	if beforeHandlerSettlement != nil && beforeHandlerSettlement.Result != nil {
		extra["depositTransaction"] = beforeHandlerSettlement.Result.Transaction
		extra["depositAmount"] = beforeHandlerSettlement.Result.Amount
	}
	if paymentPayload != nil && paymentPayload.Payload != nil {
		if channelID, ok := paymentPayload.Payload["channelId"].(string); ok && channelID != "" {
			extra["channelId"] = channelID
		}
	}
	if len(extra) == 0 {
		extra = nil
	}
	return SettleResponse{
		Success:      false,
		ErrorReason:  cancelSettlement.ErrorReason,
		ErrorMessage: cancelSettlement.ErrorMessage,
		Payer:        cancelSettlement.Payer,
		Transaction:  "",
		Network:      cancelSettlement.Network,
		Extensions:   cancelSettlement.Extensions,
		Extra:        extra,
	}
}

// SettleContext contains information passed to settle hooks
// Uses view interfaces for version-agnostic hooks
// PayloadBytes and RequirementsBytes provide escape hatch for extensions (e.g., Bazaar)
type SettleContext struct {
	Ctx          context.Context
	Payload      PaymentPayloadView
	Requirements PaymentRequirementsView
	// DeclaredExtensions carries the extension declarations attached to the
	// route. Extension hooks gate on `DeclaredExtensions[extKey]` being set
	// before firing — mirrors TS `ctx.declaredExtensions[extensionKey]`.
	DeclaredExtensions map[string]interface{}
	Phase              SettlePhase
	PayloadBytes       []byte // Raw bytes for extensions needing full data
	RequirementsBytes  []byte // Raw bytes for extensions needing full data
}

// SettleResultContext contains settle operation result and context
type SettleResultContext struct {
	SettleContext
	Result *SettleResponse
}

// SettleFailureContext contains settle operation failure and context
type SettleFailureContext struct {
	SettleContext
	Error error
	// Result carries the structured failed SettleResponse when the facilitator
	// returned success:false rather than an error.
	Result *SettleResponse
}

// VerifiedPaymentCancellationReason describes why a verified payment is being canceled
// before settlement runs. Mirrors TS `VerifiedPaymentCancellationReason`.
type VerifiedPaymentCancellationReason string

const (
	// CancellationReasonHandlerThrew indicates the resource handler panicked or returned an error.
	CancellationReasonHandlerThrew VerifiedPaymentCancellationReason = "handler_threw"
	// CancellationReasonHandlerFailed indicates the resource handler completed but with a failing
	// response status (>= 400).
	CancellationReasonHandlerFailed VerifiedPaymentCancellationReason = "handler_failed"
	// CancellationReasonAfterVerifyAborted indicates an AfterVerifyHook aborted verification
	// after a successful (or recovered) verify, so schemes can clear committed reservations.
	CancellationReasonAfterVerifyAborted VerifiedPaymentCancellationReason = "after_verify_aborted"
	// CancellationReasonSettlementPreflightFailed indicates settlement failed before reaching
	// the facilitator (beforeSettle abort or error, settlement-payload enrichment failure).
	// It fires only when no earlier settle phase completed, so SettledPhases is empty.
	CancellationReasonSettlementPreflightFailed VerifiedPaymentCancellationReason = "settlement_preflight_failed"
)

// VerifiedPaymentCanceledContext is delivered to OnVerifiedPaymentCanceled hooks when a
// verified payment is canceled before settlement.
type VerifiedPaymentCanceledContext struct {
	SettleContext
	Reason         VerifiedPaymentCancellationReason
	Err            error
	ResponseStatus int
	SettledPhases  []SettlePhase
	// VerifyResult is the trusted verify response. Set only for after_verify_aborted.
	VerifyResult *VerifyResponse
	// BeforeHandlerSettlement is the completed before-handler settle response, when the
	// dispatcher was created with one.
	BeforeHandlerSettlement *SettleResponse
}

// SettledPhasesContain reports whether phases includes want. Schemes use it in
// SettleOnCancel to settle only when the matching phase already completed.
func SettledPhasesContain(phases []SettlePhase, want SettlePhase) bool {
	for _, p := range phases {
		if p == want {
			return true
		}
	}
	return false
}

// VerifiedPaymentCancelOptions describes a single cancellation event.
type VerifiedPaymentCancelOptions struct {
	Reason         VerifiedPaymentCancellationReason
	Err            error
	ResponseStatus int
	VerifyResult   *VerifyResponse
}

type cancellationOutcomeUnknownError struct{}

func (cancellationOutcomeUnknownError) Error() string {
	return "Payment cancellation outcome unknown"
}

// ErrCancellationOutcomeUnknown means cancel did not produce a receipt and the
// authorization may still be open. Return it from SettleOnCancel, or when the
// cancel facilitator call fails, instead of a failed receipt.
var ErrCancellationOutcomeUnknown error = cancellationOutcomeUnknownError{}

// PaymentCancellationDispatcher fires onVerifiedPaymentCanceled hooks at most once,
// then optionally settles via SchemeNetworkServer SettleOnCancelProvider.
type PaymentCancellationDispatcher struct {
	once    sync.Once
	fire    func(VerifiedPaymentCancelOptions) *SettleResponse
	unknown error
}

// Cancel fires the underlying hooks (and optional cancel settle) at most once.
// Returns the cancel settle response when the scheme provides settleOnCancel
// requirements and settle runs; nil when cancel settle is skipped or the
// outcome is unknown. After Cancel returns, Err reports an unknown outcome.
func (d *PaymentCancellationDispatcher) Cancel(opts VerifiedPaymentCancelOptions) *SettleResponse {
	if d == nil || d.fire == nil {
		return nil
	}
	var result *SettleResponse
	d.once.Do(func() { result = d.fire(opts) })
	return result
}

// Err reports an unknown cancellation outcome. The value stays set for the
// dispatcher, including when a later Cancel is a no-op.
func (d *PaymentCancellationDispatcher) Err() error {
	if d == nil {
		return nil
	}
	return d.unknown
}

// ============================================================================
// Resource Server Hook Result Types
// ============================================================================

// BeforeHookResult represents the result of a "before" hook.
// If Abort is true, the operation will be aborted with the given Reason.
// If Skip is true, the operation will be short-circuited; the hook supplies
// either SkipResult (settle hooks) or SkipVerifyResult (verify hooks). The
// batched scheme uses this to handle voucher payloads without on-chain
// settlement and to short-circuit verification when local channel state is
// fresh enough to verify against.
type BeforeHookResult struct {
	Abort            bool
	Reason           string
	Message          string
	Extra            map[string]interface{}
	Skip             bool
	SkipResult       *SettleResponse
	SkipVerifyResult *VerifyResponse
	// RequireVerify (verify hooks only) runs facilitator /verify and afterVerify
	// even when the payment flow skips verify before the handler (upfront, escrow).
	// Later hooks still run and may Abort or Skip.
	RequireVerify bool
}

// VerifyFailureHookResult represents the result of a verify failure hook
// If Recovered is true, the hook has recovered from the failure with the given result
type VerifyFailureHookResult struct {
	Recovered bool
	Result    *VerifyResponse
}

// SettleFailureHookResult represents the result of a settle failure hook
type SettleFailureHookResult struct {
	Recovered bool
	Result    *SettleResponse
}

// ============================================================================
// Resource Server Hook Function Types
// ============================================================================

// BeforeVerifyHook is called before payment verification
// If it returns a result with Abort=true, verification will be skipped
// and an invalid VerifyResponse will be returned with the provided reason
type BeforeVerifyHook func(VerifyContext) (*BeforeHookResult, error)

// AfterVerifyHook is called after payment verification returns a result
// (including BeforeVerify skip, onVerifyFailure recovery, and a facilitator
// response with IsValid=false).
// Any error returned will be logged but will not affect the verification result.
// Returning an AfterVerifyResult with Abort=true fails verification closed and
// dispatches after_verify_aborted cancellation.
// Returning SkipHandler=true signals the HTTP layer to bypass the resource
// handler and perform settlement inline (e.g. cooperative refund).
// The last hook to return a SkipHandler directive wins (unless a later hook aborts).
type AfterVerifyHook func(VerifyResultContext) (*AfterVerifyResult, error)

// OnVerifyFailureHook is called when payment verification returns an error.
// It does not run for a facilitator response with IsValid=false; use
// AfterVerifyHook to react to that rejection.
// If it returns a result with Recovered=true, the provided VerifyResponse
// will be returned instead of the error
type OnVerifyFailureHook func(VerifyFailureContext) (*VerifyFailureHookResult, error)

// BeforeSettleHook is called before payment settlement
// If it returns a result with Abort=true, settlement will be aborted
// and an error will be returned with the provided reason
type BeforeSettleHook func(SettleContext) (*BeforeHookResult, error)

// AfterSettleHook is called after successful payment settlement
// Any error returned will be logged but will not affect the settlement result,
// except *AfterSettleAbortError which fails the settle closed (success:false)
// while keeping transaction/amount/payer/onchain extra.
type AfterSettleHook func(SettleResultContext) error

// AfterSettleAbortError fails a successful settle closed after onchain funds
// moved but the voucher was not persisted.
type AfterSettleAbortError struct {
	Reason  string
	Message string
}

func (e *AfterSettleAbortError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return e.Reason
}

// NewAfterSettleAbort returns an abort error for AfterSettleHook deposit persist
// failures.
func NewAfterSettleAbort(reason, message string) *AfterSettleAbortError {
	return &AfterSettleAbortError{Reason: reason, Message: message}
}

// OnSettleFailureHook is called when payment settlement fails
// If it returns a result with Recovered=true, the provided SettleResponse
// will be returned instead of the error
type OnSettleFailureHook func(SettleFailureContext) (*SettleFailureHookResult, error)

// OnVerifiedPaymentCanceledHook is called when a verified payment is canceled
// before settlement runs (e.g. resource handler error or non-2xx response).
// Returned errors are logged but do not affect the response.
type OnVerifiedPaymentCanceledHook func(VerifiedPaymentCanceledContext) error

// ============================================================================
// Resource Server Hook Registration Options
// ============================================================================

// WithBeforeVerifyHook registers a hook to execute before payment verification
func WithBeforeVerifyHook(hook BeforeVerifyHook) ResourceServerOption {
	return func(s *x402ResourceServer) {
		s.beforeVerifyHooks = append(s.beforeVerifyHooks, hook)
	}
}

// WithAfterVerifyHook registers a hook to execute after successful payment verification
func WithAfterVerifyHook(hook AfterVerifyHook) ResourceServerOption {
	return func(s *x402ResourceServer) {
		s.afterVerifyHooks = append(s.afterVerifyHooks, hook)
	}
}

// WithOnVerifyFailureHook registers a hook to execute when payment verification fails
func WithOnVerifyFailureHook(hook OnVerifyFailureHook) ResourceServerOption {
	return func(s *x402ResourceServer) {
		s.onVerifyFailureHooks = append(s.onVerifyFailureHooks, hook)
	}
}

// WithBeforeSettleHook registers a hook to execute before payment settlement
func WithBeforeSettleHook(hook BeforeSettleHook) ResourceServerOption {
	return func(s *x402ResourceServer) {
		s.beforeSettleHooks = append(s.beforeSettleHooks, hook)
	}
}

// WithAfterSettleHook registers a hook to execute after successful payment settlement
func WithAfterSettleHook(hook AfterSettleHook) ResourceServerOption {
	return func(s *x402ResourceServer) {
		s.afterSettleHooks = append(s.afterSettleHooks, hook)
	}
}

// WithOnSettleFailureHook registers a hook to execute when payment settlement fails
func WithOnSettleFailureHook(hook OnSettleFailureHook) ResourceServerOption {
	return func(s *x402ResourceServer) {
		s.onSettleFailureHooks = append(s.onSettleFailureHooks, hook)
	}
}

// WithOnVerifiedPaymentCanceledHook registers a hook fired when a verified payment
// is canceled before settlement (handler error or non-2xx response).
func WithOnVerifiedPaymentCanceledHook(hook OnVerifiedPaymentCanceledHook) ResourceServerOption {
	return func(s *x402ResourceServer) {
		s.onVerifiedPaymentCanceledHooks = append(s.onVerifiedPaymentCanceledHooks, hook)
	}
}

// ============================================================================
// Scheme-Provided Hook Provider Interfaces (Auto-Wiring)
// ============================================================================
//
// SchemeNetworkServer implementations may optionally satisfy these interfaces to
// have their lifecycle hooks auto-registered when the scheme is registered with
// an x402ResourceServer (mirrors the TS schemeHooks field). User code does not
// need to call OnBeforeVerify / OnAfterVerify / OnBeforeSettle / OnAfterSettle /
// OnVerifiedPaymentCanceled manually — Register inspects the scheme via type
// assertion and wires hooks automatically.

// BeforeVerifyHookProvider is implemented by schemes that contribute a
// BeforeVerifyHook to the resource server's lifecycle pipeline.
type BeforeVerifyHookProvider interface {
	BeforeVerifyHook() BeforeVerifyHook
}

// AfterVerifyHookProvider is implemented by schemes that contribute an
// AfterVerifyHook to the resource server's lifecycle pipeline.
type AfterVerifyHookProvider interface {
	AfterVerifyHook() AfterVerifyHook
}

// OnVerifyFailureHookProvider is implemented by schemes that contribute an
// OnVerifyFailureHook to the resource server's lifecycle pipeline.
type OnVerifyFailureHookProvider interface {
	OnVerifyFailureHook() OnVerifyFailureHook
}

// BeforeSettleHookProvider is implemented by schemes that contribute a
// BeforeSettleHook to the resource server's lifecycle pipeline.
type BeforeSettleHookProvider interface {
	BeforeSettleHook() BeforeSettleHook
}

// AfterSettleHookProvider is implemented by schemes that contribute an
// AfterSettleHook to the resource server's lifecycle pipeline.
type AfterSettleHookProvider interface {
	AfterSettleHook() AfterSettleHook
}

// OnSettleFailureHookProvider is implemented by schemes that contribute an
// OnSettleFailureHook to the resource server's lifecycle pipeline.
type OnSettleFailureHookProvider interface {
	OnSettleFailureHook() OnSettleFailureHook
}

// OnVerifiedPaymentCanceledHookProvider is implemented by schemes that contribute
// an OnVerifiedPaymentCanceledHook to the resource server's lifecycle pipeline.
type OnVerifiedPaymentCanceledHookProvider interface {
	OnVerifiedPaymentCanceledHook() OnVerifiedPaymentCanceledHook
}

// ============================================================================
// Scheme-Level Enrichment Hook Provider Interfaces
// ============================================================================
//
// These complement the lifecycle hooks above. A scheme exposes them when it
// needs to enrich settlement payload (pre-facilitator) or settlement
// response (post-facilitator) with server-owned fields. Mirrors TS
// `enrichSettlementPayload` / `enrichSettlementResponse` on
// `BatchSettlementEvmScheme`. Returned maps are merged ADDITIVELY — the
// framework rejects any attempt to overwrite existing fields via
// AssertAdditivePayloadEnrichment / AssertAdditiveSettlementExtra.

// EnrichSettlementPayloadProvider is implemented by schemes that need to
// add server-owned fields to the payment payload before the facilitator
// settles. Return nil/empty for no-op. The framework asserts the result is
// additive (no existing payload key may be present in the returned map)
// before merging.
type EnrichSettlementPayloadProvider interface {
	EnrichSettlementPayload(ctx SettleContext) (map[string]interface{}, error)
}

// EnrichSettlementResponseProvider is implemented by schemes that need to
// add server-owned fields to the facilitator's settle response `extra`.
// Return nil/empty for no-op. The framework asserts the result is additive
// (no existing extra key may be present in the returned map, recursively
// for nested maps) before deep-merging.
type EnrichSettlementResponseProvider interface {
	EnrichSettlementResponse(ctx SettleResultContext) (map[string]interface{}, error)
}

// ============================================================================
// Extension Hook Provider Interfaces
// ============================================================================
//
// ResourceServerExtension implementations may also satisfy the per-phase hook
// provider interfaces below to install hooks that fire ONLY when the
// extension key is present in the request's `declaredExtensions` map. This
// matches TS `ResourceServerExtensionHooks` — hooks gate on
// `ctx.declaredExtensions[extensionKey] !== undefined`.
//
// Hooks registered this way run AFTER manual hooks and the matched scheme's
// hook for the same phase (mirrors TS hook ordering).

// ResourceServerExtensionHookProvider lets an extension expose any subset of
// the seven lifecycle hooks. Returning nil from any phase means "no hook
// for that phase" — the server skips it.
type ResourceServerExtensionHookProvider interface {
	ResourceServerExtensionHooks() ResourceServerExtensionHooks
}

// ResourceServerExtensionDynamicInfoFieldsProvider lets an extension declare the
// names of fields under its `info` that are dynamic — regenerated on every
// PaymentRequired response (e.g. nonces, timestamps) rather than static
// committed terms. Dynamic fields are excluded from client echo validation.
type ResourceServerExtensionDynamicInfoFieldsProvider interface {
	DynamicInfoFields() []string
}

// ResourceServerExtensionHooks is an extension's optional bundle of
// lifecycle hooks. Mirrors the TS `ResourceServerExtensionHooks` interface
// shape — fields left nil mean "no hook for that phase".
type ResourceServerExtensionHooks struct {
	OnBeforeVerify            BeforeVerifyHook
	OnAfterVerify             AfterVerifyHook
	OnVerifyFailure           OnVerifyFailureHook
	OnBeforeSettle            BeforeSettleHook
	OnAfterSettle             AfterSettleHook
	OnSettleFailure           OnSettleFailureHook
	OnVerifiedPaymentCanceled OnVerifiedPaymentCanceledHook
}
