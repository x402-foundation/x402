package canton

// Reason codes of the Canton exact scheme, identical across SDKs.
const (
	ErrAmountMismatch        = "invalid_exact_canton_amount_mismatch"
	ErrExecuteBeforeTooFar   = "invalid_exact_canton_execute_before_too_far"
	ErrExecuteFailed         = "invalid_exact_canton_execute_failed"
	ErrExpired               = "invalid_exact_canton_expired"
	ErrFeePayerMismatch      = "invalid_exact_canton_fee_payer_mismatch"
	ErrInstrumentIDMismatch  = "invalid_exact_canton_instrument_id_mismatch"
	ErrInsufficientInputs    = "invalid_exact_canton_insufficient_inputs"
	ErrMalformedPayload      = "invalid_exact_canton_malformed_payload"
	ErrMemoMismatch          = "invalid_exact_canton_memo_mismatch"
	ErrMerchantMismatch      = "invalid_exact_canton_merchant_mismatch"
	ErrMerchantNotRegistered = "invalid_exact_canton_merchant_not_registered"
	ErrMissingProof          = "invalid_exact_canton_missing_proof"
	ErrPreapprovalMissing    = "invalid_exact_canton_preapproval_missing"
	ErrSelfPayment           = "invalid_exact_canton_self_payment"
	ErrSignatureInvalid      = "invalid_exact_canton_signature_invalid"
	ErrUnexpectedLedgerError = "unexpected_canton_ledger_error"

	// Generic x402 codes the scheme returns.
	ErrInvalidNetwork    = "invalid_network"
	ErrSettlementPending = "settlement_pending"
	ErrUnsupportedScheme = "unsupported_scheme"
)

// InlineCodecError rejects a gzip member that is malformed or out of bounds.
type InlineCodecError struct {
	Reason string
}

func (e *InlineCodecError) Error() string {
	return "inline payload rejected: " + e.Reason
}

// InlinePayloadError rejects an inline payload with the reason code a
// facilitator answers with: ErrMissingProof or ErrMalformedPayload.
type InlinePayloadError struct {
	Code   string
	Reason string
}

func (e *InlinePayloadError) Error() string {
	return e.Code + ": " + e.Reason
}

// SubmissionOutcomeUnknownError reports a relayed transaction whose outcome
// could not be read. It may still commit, so settle answers settlement_pending.
type SubmissionOutcomeUnknownError struct {
	Cause error
	// BeginOffset is the ledger offset read before submitting; the outcome,
	// if any, lies after it.
	BeginOffset int64
	// Duplicate means the participant reported the command as already
	// accepted, so an earlier relay may have committed before BeginOffset.
	Duplicate bool
}

func (e *SubmissionOutcomeUnknownError) Error() string {
	msg := "interactive submission accepted but its outcome could not be read"
	if e.Cause == nil {
		return msg
	}
	return msg + ": " + e.Cause.Error()
}

func (e *SubmissionOutcomeUnknownError) Unwrap() error {
	return e.Cause
}
