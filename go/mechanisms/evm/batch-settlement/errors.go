// Package batched holds shared batch-settlement error constants used across
// client / facilitator / server. All reasons share the
// `invalid_batch_settlement_evm_*` prefix and describe mechanism-level
// failures only — no policy/business semantics.
//
// A small subset is duplicated here (and authoritatively defined in
// `go/mechanisms/evm/batch-settlement/facilitator/errors.go`) so non-facilitator
// callers can reference them without importing facilitator (which would
// cycle: facilitator already imports batched).
package batchsettlement

const (
	// ── Facilitator-emitted reason shared with the client ─────────────────

	// ErrCumulativeBelowClaimed is the canonical value of
	// `facilitator.ErrMaxClaimableTooLow`. Surfaced both by the facilitator
	// (as a verify rejection) AND by the resource server's corrective 402
	// recovery handshake — clients accept it as a signal to refresh
	// channel state and retry. Defined here so `client/scheme.go` can match
	// it without importing the facilitator package.
	ErrCumulativeBelowClaimed = "invalid_batch_settlement_evm_cumulative_below_claimed"

	// ── Resource-server-emitted reasons ───────────────────────────────────
	//
	// Emitted by the resource server's lifecycle hooks (BeforeVerifyHook /
	// BeforeSettleHook / AfterVerifyHook) and surfaced to the client
	// through the PAYMENT-REQUIRED 402 `error` field. NOT facilitator
	// output.

	// ErrCumulativeAmountMismatch signals a recoverable 402 from the resource
	// server when the client's signed cumulative disagrees with the server's
	// tracked state. Clients refresh from the corrective ChannelState in
	// requirements.extra and retry.
	ErrCumulativeAmountMismatch = "invalid_batch_settlement_evm_cumulative_amount_mismatch"

	// ErrChannelBusy signals that another request is currently holding the
	// per-channel concurrency lock. Clients should back off briefly and
	// retry. Emitted by BeforeVerifyHook / BeforeSettleHook when a pending
	// request is in flight.
	ErrChannelBusy = "invalid_batch_settlement_evm_channel_busy"

	// ErrInvalidChannelId signals a non-canonical channel id (not `0x` + 64 hex).
	// Surfaced by binding checks and storage key normalization so untrusted
	// ids never reach path builders or map keys.
	ErrInvalidChannelId = "invalid_batch_settlement_evm_channel_id_invalid"

	// ErrChannelIdMismatch signals that a claimed channel id does not match
	// the EIP-712 hash of the payload's channelConfig for the payment network.
	// Duplicated from facilitator/errors.go so utils can reference it without
	// importing facilitator (which would cycle).
	ErrChannelIdMismatch = "invalid_batch_settlement_evm_channel_id_mismatch"

	// ErrVerificationStateUnavailable signals that the resource server could
	// not establish local verification state (storage failure, missing
	// reservation context). Fail-closed — clients should retry.
	ErrVerificationStateUnavailable = "invalid_batch_settlement_evm_verification_state_unavailable"

	// ErrMissingChannel signals that the server has no record of the
	// channel referenced by the payload. Emitted by BeforeSettleHook for
	// voucher and refund payloads when no session exists for the computed
	// channelId.
	ErrMissingChannel = "invalid_batch_settlement_evm_missing_channel"

	// ErrChargeExceedsSignedCumulative signals that committing this voucher
	// would push the server-tracked chargedCumulativeAmount above the
	// voucher's signed maxClaimableAmount cap. Emitted by BeforeSettleHook's
	// voucher-commit path; clients must re-sign with a larger cap.
	ErrChargeExceedsSignedCumulative = "invalid_batch_settlement_evm_charge_exceeds_signed_cumulative"

	// ErrChargeNotRevertible signals that a cancel settle could not roll back an
	// upfront charge: it is no longer the channel's tail charge, or onchain claims
	// already passed the pre-charge watermark.
	ErrChargeNotRevertible = "invalid_batch_settlement_evm_charge_not_revertible"

	// ErrRefundNoBalance signals that a cooperative refund request hit a
	// channel with no remaining refundable balance (post-claim). Non-
	// recoverable — the client must abandon the refund. Emitted by
	// BeforeSettleHook's refund-rewrite path.
	ErrRefundNoBalance = "invalid_batch_settlement_evm_refund_no_balance"

	// ErrRefundAmountInvalid signals the client requested a malformed refund
	// amount (non-numeric or non-positive). Non-recoverable — the client
	// must fix the request before retrying.
	ErrRefundAmountInvalid = "invalid_batch_settlement_evm_refund_amount_invalid"

	// ErrRefundAmountExceedsBalance signals the client requested a refund
	// larger than the channel's available balance. Non-recoverable; client
	// should retry with a smaller amount or omit `amount` for a full refund.
	ErrRefundAmountExceedsBalance = "invalid_batch_settlement_evm_refund_amount_exceeds_balance"

	// ErrDepositBelowMinDeposit signals that the resource server rejected a
	// deposit below its local extra.minDeposit policy. Opt-in via
	// EnforceMinDeposit; the facilitator never enforces this field.
	ErrDepositBelowMinDeposit = "invalid_batch_settlement_evm_deposit_below_min_deposit"

	// ── Shared validation reasons, re-exported by the facilitator package.

	ErrReceiverMismatch           = "invalid_batch_settlement_evm_receiver_mismatch"
	ErrReceiverAuthorizerMismatch = "invalid_batch_settlement_evm_receiver_authorizer_mismatch"
	ErrTokenMismatch              = "invalid_batch_settlement_evm_token_mismatch"
	ErrWithdrawDelayOutOfRange    = "invalid_batch_settlement_evm_withdraw_delay_out_of_range"
	ErrWithdrawDelayMismatch      = "invalid_batch_settlement_evm_withdraw_delay_mismatch"
	ErrCumulativeExceedsBalance   = "invalid_batch_settlement_evm_cumulative_exceeds_balance"

	// ErrWithdrawalPending rejects a voucher or deposit while onchain
	// withdrawRequestedAt is non-zero. Refunds are exempt.
	ErrWithdrawalPending = "invalid_batch_settlement_evm_withdrawal_pending"

	// ── v1.1 managed-voucher / refund-authorizer reasons ──────────────────

	ErrRefundAuthorizerMismatch  = "invalid_batch_settlement_evm_refund_authorizer_mismatch"
	ErrRefundAuthorizerSignature = "invalid_batch_settlement_evm_refund_authorizer_signature"
	ErrVoucherStoreUnavailable   = "invalid_batch_settlement_evm_voucher_store_unavailable"
	ErrVoucherStoreModeMismatch  = "invalid_batch_settlement_evm_voucher_store_mode_mismatch"
	ErrUnexpectedPendingId       = "invalid_batch_settlement_evm_unexpected_pending_id"
	ErrUnexpectedCancel          = "invalid_batch_settlement_evm_unexpected_cancel"
	ErrPendingIdMismatch         = "invalid_batch_settlement_evm_pending_id_mismatch"
)
