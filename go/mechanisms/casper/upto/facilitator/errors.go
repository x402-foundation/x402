package facilitator

import x402 "github.com/x402-foundation/x402/go/v2"

// Error reasons from the Casper upto spec (§Error Codes, §On-Chain Reverts).
// Permit2 values match evm.ErrPermit2*; they are copied rather than imported
// so the Casper mechanism does not depend on the EVM package.
const (
	ErrUnsupportedScheme       = "unsupported_scheme"
	ErrInvalidNetwork          = "invalid_network"
	ErrInvalidPayload          = "invalid_payload"
	ErrInsufficientFunds       = "insufficient_funds"
	ErrInvalidTransactionState = "invalid_transaction_state"

	ErrPermit2InvalidSpender    = "invalid_permit2_spender"
	ErrPermit2TokenMismatch     = "permit2_token_mismatch"
	ErrPermit2RecipientMismatch = "invalid_permit2_recipient_mismatch"
	ErrPermit2InvalidSignature  = "invalid_permit2_signature"
	ErrPermit2AmountMismatch    = "permit2_amount_mismatch"
	ErrPermit2NotYetValid       = "permit2_not_yet_valid"
	ErrPermit2DeadlineExpired   = "permit2_deadline_expired"
	ErrPermit2InvalidNonce      = "permit2_invalid_nonce"
	ErrPermit2AllowanceRequired = "permit2_allowance_required"
	ErrPermit2SimulationFailed  = "permit2_simulation_failed"

	ErrFacilitatorMismatch     = "upto_facilitator_mismatch"
	ErrSelfPayment             = "invalid_upto_casper_payload_self_payment"
	ErrInvalidDeadline         = "invalid_upto_casper_payload_deadline"
	ErrSettlementExceedsAmount = "invalid_upto_casper_payload_settlement_exceeds_amount"
	ErrPermit2Paused           = "invalid_upto_casper_permit2_paused"
	ErrDuplicateSettlement     = "duplicate_settlement"
	ErrSettlementPending       = x402.ErrSettlementPending

	// ErrPreflightFailed reports that chain state could not be read, so
	// verification cannot conclude either way.
	ErrPreflightFailed = "invalid_upto_casper_preflight_failed"
)
