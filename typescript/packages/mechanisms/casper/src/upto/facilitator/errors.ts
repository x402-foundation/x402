// Error reasons from the Casper upto spec (§Error Codes, §On-Chain Reverts).
// Values are copied verbatim from Go upto/facilitator/errors.go.
export const ErrUnsupportedScheme = "unsupported_scheme";
export const ErrInvalidNetwork = "invalid_network";
export const ErrInvalidPayload = "invalid_payload";
export const ErrInsufficientFunds = "insufficient_funds";
export const ErrInvalidTransactionState = "invalid_transaction_state";

export const ErrPermit2InvalidSpender = "invalid_permit2_spender";
export const ErrPermit2TokenMismatch = "permit2_token_mismatch";
export const ErrPermit2RecipientMismatch = "invalid_permit2_recipient_mismatch";
export const ErrPermit2InvalidSignature = "invalid_permit2_signature";
export const ErrPermit2AmountMismatch = "permit2_amount_mismatch";
export const ErrPermit2NotYetValid = "permit2_not_yet_valid";
export const ErrPermit2DeadlineExpired = "permit2_deadline_expired";
export const ErrPermit2InvalidNonce = "permit2_invalid_nonce";
export const ErrPermit2AllowanceRequired = "permit2_allowance_required";
export const ErrPermit2SimulationFailed = "permit2_simulation_failed";

export const ErrFacilitatorMismatch = "upto_facilitator_mismatch";
export const ErrSelfPayment = "invalid_upto_casper_payload_self_payment";
export const ErrInvalidDeadline = "invalid_upto_casper_payload_deadline";
export const ErrSettlementExceedsAmount = "invalid_upto_casper_payload_settlement_exceeds_amount";
export const ErrPermit2Paused = "invalid_upto_casper_permit2_paused";
export const ErrDuplicateSettlement = "duplicate_settlement";
export const ErrSettlementPending = "settlement_pending";

/** Chain state could not be read, so verification cannot conclude either way. */
export const ErrPreflightFailed = "invalid_upto_casper_preflight_failed";
