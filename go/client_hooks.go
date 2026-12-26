package x402

import (
	"context"

	"github.com/x402-foundation/x402/go/v2/types"
)

// ============================================================================
// Client Hook Context Types
// ============================================================================

// PaymentCreationCall identifies one payment creation call. Its hooks share
// this pointer; concurrent calls get distinct pointers, even with the same requirements.
type PaymentCreationCall struct {
	// Zero-size pointers may compare equal, so this type keeps a non-zero size.
	_ byte
}

// PaymentCreationContext contains information passed to payment creation hooks
// Uses view interfaces for version-agnostic hooks
type PaymentCreationContext struct {
	Ctx                  context.Context
	Version              int // V1 or V2
	SelectedRequirements PaymentRequirementsView
	// Call is shared by every hook of one payment creation call.
	Call *PaymentCreationCall
}

// PaymentCreatedContext contains payment creation result and context
type PaymentCreatedContext struct {
	PaymentCreationContext
	Payload PaymentPayloadView
}

// PaymentCreationFailureContext contains payment creation failure and context.
// PaymentRequired is set when the caller attached the challenge, so a scheme
// handler can fall back to a sibling accept. PaymentPayload is set when the
// scheme created the payload but a later step, such as extension enrichment,
// failed; it is nil when the scheme itself failed.
type PaymentCreationFailureContext struct {
	PaymentCreationContext
	Error           error
	PaymentRequired *types.PaymentRequired
	PaymentPayload  *types.PaymentPayload
}

// ============================================================================
// Client Hook Result Types
// ============================================================================

// BeforePaymentCreationHookResult represents the result of a "before payment creation" hook
// If Abort is true, the payment creation will be aborted with the given Reason
type BeforePaymentCreationHookResult struct {
	Abort  bool
	Reason string
}

// PaymentCreationFailureHookResult represents the result of a payment creation failure hook
// If Recovered is true, the hook has recovered from the failure with the given payload
type PaymentCreationFailureHookResult struct {
	Recovered bool
	Payload   PaymentPayloadView
}

// ============================================================================
// Client Hook Function Types
// ============================================================================

// BeforePaymentCreationHook runs before payment payload creation. Abort=true
// or a returned error stops creation, then the failure hooks run for cleanup.
type BeforePaymentCreationHook func(PaymentCreationContext) (*BeforePaymentCreationHookResult, error)

// AfterPaymentCreationHook runs after successful payment payload creation.
// A returned error fails creation unless a failure hook recovers a payload.
type AfterPaymentCreationHook func(PaymentCreatedContext) error

// OnPaymentCreationFailureHook runs when creation fails or a before hook rejects.
// Recovered=true replaces the error, except a before-hook rejection still stands.
type OnPaymentCreationFailureHook func(PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error)

// OnPaymentResponseHook is called by the transport after each paid response
// (HTTP 200 with PAYMENT-RESPONSE, or corrective HTTP 402 with PAYMENT-REQUIRED).
// Mirrors the TS x402Client.onPaymentResponse user-level hook.
//
// Returning Recovered=true on a corrective 402 instructs the transport to retry
// once with a freshly built payment payload. The first hook to return Recovered
// wins; subsequent hooks still run for instrumentation.
type OnPaymentResponseHook func(context.Context, PaymentResponseContext) (PaymentResponseResult, error)

// ============================================================================
// Client Hook Registration Options
// ============================================================================

// WithBeforePaymentCreationHook registers a hook to execute before payment creation
func WithBeforePaymentCreationHook(hook BeforePaymentCreationHook) ClientOption {
	return func(c *x402Client) {
		c.beforePaymentCreationHooks = append(c.beforePaymentCreationHooks, hook)
	}
}

// WithAfterPaymentCreationHook registers a hook to execute after successful payment creation
func WithAfterPaymentCreationHook(hook AfterPaymentCreationHook) ClientOption {
	return func(c *x402Client) {
		c.afterPaymentCreationHooks = append(c.afterPaymentCreationHooks, hook)
	}
}

// WithOnPaymentCreationFailureHook registers a hook to execute when payment creation fails
func WithOnPaymentCreationFailureHook(hook OnPaymentCreationFailureHook) ClientOption {
	return func(c *x402Client) {
		c.onPaymentCreationFailureHooks = append(c.onPaymentCreationFailureHooks, hook)
	}
}

// WithOnPaymentResponseHook registers a hook to execute after each paid response.
func WithOnPaymentResponseHook(hook OnPaymentResponseHook) ClientOption {
	return func(c *x402Client) {
		c.onPaymentResponseHooks = append(c.onPaymentResponseHooks, hook)
	}
}
