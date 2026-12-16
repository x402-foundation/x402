// Package facilitator emits canonical batch-settlement EVM rejection tokens.
// Every facilitator-emitted reason starts with `invalid_batch_settlement_evm_`,
// mirroring the `invalid_exact_evm_*` shape used by the exact EVM facilitator
// (see go/mechanisms/evm/exact/facilitator/errors.go). Exported symbols stay
// `Err…` (Go-idiomatic) — only the string values are part of the wire contract;
// the constants here describe mechanism-level failures only and intentionally
// carry no policy/business semantics.
package facilitator

import (
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
)

const (
	// Payload parsing errors
	ErrInvalidPayload        = "invalid_batch_settlement_evm_payload_type"
	ErrInvalidDepositPayload = "invalid_batch_settlement_evm_deposit_payload"
	ErrInvalidVoucherPayload = "invalid_batch_settlement_evm_voucher_payload"
	ErrInvalidClaimPayload   = "invalid_batch_settlement_evm_claim_payload"
	ErrInvalidSettlePayload  = "invalid_batch_settlement_evm_settle_payload"
	ErrInvalidRefundPayload  = "invalid_batch_settlement_evm_refund_payload"
	ErrInvalidScheme         = "invalid_batch_settlement_evm_scheme"
	ErrNetworkMismatch       = "invalid_batch_settlement_evm_network_mismatch"

	// Channel config validation errors
	ErrReceiverMismatch           = batchsettlement.ErrReceiverMismatch
	ErrReceiverAuthorizerMismatch = batchsettlement.ErrReceiverAuthorizerMismatch
	ErrTokenMismatch              = batchsettlement.ErrTokenMismatch
	ErrWithdrawDelayOutOfRange    = batchsettlement.ErrWithdrawDelayOutOfRange
	ErrWithdrawDelayMismatch      = batchsettlement.ErrWithdrawDelayMismatch
	ErrChannelIdMismatch          = "invalid_batch_settlement_evm_channel_id_mismatch"

	// ERC-3009 authorization errors
	ErrValidBeforeExpired           = "invalid_batch_settlement_evm_payload_authorization_valid_before"
	ErrValidAfterInFuture           = "invalid_batch_settlement_evm_payload_authorization_valid_after"
	ErrErc3009SignatureInvalid      = "invalid_batch_settlement_evm_receive_authorization_signature"
	ErrErc3009AuthorizationRequired = "invalid_batch_settlement_evm_erc3009_authorization_required"

	// ErrMissingEip712Domain signals that the resource server omitted the
	// token's EIP-712 domain (`name` / `version`) from
	// `paymentRequirements.extra`. The ERC-3009 deposit collector verifies the
	// `ReceiveWithAuthorization` signature against the token's EIP-712 domain,
	// so the facilitator cannot proceed without these fields.
	ErrMissingEip712Domain = "invalid_batch_settlement_evm_missing_eip712_domain"

	// Voucher errors
	ErrVoucherSignatureInvalid = "invalid_batch_settlement_evm_voucher_signature"
	// ErrMaxClaimableTooLow is aliased from batchsettlement.ErrCumulativeBelowClaimed
	// so the corrective-recovery client check (client/scheme.go) and the
	// facilitator emitter share a single source of truth and can never drift.
	ErrMaxClaimableTooLow     = batchsettlement.ErrCumulativeBelowClaimed
	ErrMaxClaimableExceedsBal = batchsettlement.ErrCumulativeExceedsBalance
	ErrInsufficientBalance    = "invalid_batch_settlement_evm_insufficient_balance"
	ErrWithdrawalPending      = batchsettlement.ErrWithdrawalPending

	// Permit2 deposit authorization errors.
	ErrPermit2AuthorizationRequired = "invalid_batch_settlement_evm_permit2_authorization_required"
	ErrPermit2InvalidSpender        = "invalid_batch_settlement_evm_permit2_invalid_spender"
	ErrPermit2AmountMismatch        = "invalid_batch_settlement_evm_permit2_amount_mismatch"
	ErrPermit2DeadlineExpired       = "invalid_batch_settlement_evm_permit2_deadline_expired"
	ErrPermit2InvalidSignature      = "invalid_batch_settlement_evm_permit2_invalid_signature"
	ErrPermit2AllowanceRequired     = "invalid_batch_settlement_evm_permit2_allowance_required"

	// EIP-2612 permit segment errors (gas-sponsored Permit2 branch).
	ErrEip2612AmountMismatch   = "invalid_batch_settlement_evm_eip2612_amount_mismatch"
	ErrEip2612OwnerMismatch    = "invalid_batch_settlement_evm_eip2612_owner_mismatch"
	ErrEip2612AssetMismatch    = "invalid_batch_settlement_evm_eip2612_asset_mismatch"
	ErrEip2612SpenderMismatch  = "invalid_batch_settlement_evm_eip2612_spender_mismatch"
	ErrEip2612DeadlineExpired  = "invalid_batch_settlement_evm_eip2612_deadline_expired"
	ErrEip2612InvalidFormat    = "invalid_batch_settlement_evm_eip2612_invalid_format"
	ErrEip2612InvalidSignature = "invalid_batch_settlement_evm_eip2612_invalid_signature"

	// ERC-20 approval gas-sponsoring errors. The facilitator extension signer
	// broadcasts a pre-signed `approve(Permit2, max)` then the deposit() tx;
	// these errors surface format/payer/asset mismatches and missing signers.
	ErrErc20ApprovalUnavailable     = "invalid_batch_settlement_evm_erc20_approval_unavailable"
	ErrErc20ApprovalInvalidFormat   = "invalid_batch_settlement_evm_erc20_approval_invalid_format"
	ErrErc20ApprovalFromMismatch    = "invalid_batch_settlement_evm_erc20_approval_from_mismatch"
	ErrErc20ApprovalAssetMismatch   = "invalid_batch_settlement_evm_erc20_approval_asset_mismatch"
	ErrErc20ApprovalWrongSpender    = "invalid_batch_settlement_evm_erc20_approval_wrong_spender"
	ErrErc20ApprovalBroadcastFailed = "invalid_batch_settlement_evm_erc20_approval_broadcast_failed"

	// Channel state errors
	ErrChannelStateReadFailed = "invalid_batch_settlement_evm_channel_state_read_failed"
	ErrChannelNotFound        = "invalid_batch_settlement_evm_channel_not_found"
	ErrRpcReadFailed          = "invalid_batch_settlement_evm_rpc_read_failed"

	// Transaction errors
	ErrDepositTransactionFailed = "invalid_batch_settlement_evm_deposit_transaction_failed"
	ErrClaimTransactionFailed   = "invalid_batch_settlement_evm_claim_transaction_failed"
	ErrSettleTransactionFailed  = "invalid_batch_settlement_evm_settle_transaction_failed"
	ErrRefundTransactionFailed  = "invalid_batch_settlement_evm_refund_transaction_failed"
	ErrTransactionReverted      = "invalid_batch_settlement_evm_transaction_reverted"
	// Reserved wire value; do not reassign.
	ErrWaitForReceipt    = "invalid_batch_settlement_evm_wait_for_receipt_failed"
	ErrSettlementPending = evm.ErrSettlementPending

	// Simulation errors
	ErrDepositSimulationFailed = "invalid_batch_settlement_evm_deposit_simulation_failed"
	ErrClaimSimulationFailed   = "invalid_batch_settlement_evm_claim_simulation_failed"
	ErrSettleSimulationFailed  = "invalid_batch_settlement_evm_settle_simulation_failed"
	ErrRefundSimulationFailed  = "invalid_batch_settlement_evm_refund_simulation_failed"

	// ERC-6492 counterfactual deployment errors (ERC-3009 deposit path). Wire values keep the
	// scheme prefix to match the rest of this package's contract.
	//
	// ErrFactoryNotAllowed is returned when a counterfactual deposit references a factory
	// that is not in the facilitator's EIP6492AllowedFactories allowlist.
	ErrFactoryNotAllowed = "invalid_batch_settlement_evm_eip6492_factory_not_allowed"
	// ErrSmartWalletDeploymentFailed is returned when the ERC-6492 factory deployment
	// transaction itself fails or reverts.
	ErrSmartWalletDeploymentFailed = "invalid_batch_settlement_evm_smart_wallet_deployment_failed"

	// Authorizer errors
	ErrAuthorizerAddressMismatch = "invalid_batch_settlement_evm_authorizer_address_mismatch"
	ErrAuthorizerNotConfigured   = "invalid_batch_settlement_evm_authorizer_not_configured"

	// Settle action errors
	ErrUnknownSettleAction   = "invalid_batch_settlement_evm_unknown_settle_action"
	ErrNothingToSettle       = "invalid_batch_settlement_evm_nothing_to_settle"
	ErrRefundedEventMismatch = "invalid_batch_settlement_evm_refunded_event_mismatch"
	// ErrReceiptLogsUnavailable is returned when the signer's confirmed receipt has no Logs,
	// so channelState cannot be derived from the receipt events.
	ErrReceiptLogsUnavailable = "invalid_batch_settlement_evm_receipt_logs_unavailable"
	ErrRefundNoBalance        = batchsettlement.ErrRefundNoBalance

	// Managed voucher-store / refund-authorizer reasons. Aliased from the root
	// package so facilitator callers share a single wire value.
	ErrUnexpectedPendingId           = batchsettlement.ErrUnexpectedPendingId
	ErrUnexpectedCancel              = batchsettlement.ErrUnexpectedCancel
	ErrChannelBusy                   = batchsettlement.ErrChannelBusy
	ErrCumulativeAmountMismatch      = batchsettlement.ErrCumulativeAmountMismatch
	ErrPendingIdMismatch             = batchsettlement.ErrPendingIdMismatch
	ErrVoucherStoreUnavailable       = batchsettlement.ErrVoucherStoreUnavailable
	ErrVoucherStoreModeMismatch      = batchsettlement.ErrVoucherStoreModeMismatch
	ErrRefundAuthorizerMismatch      = batchsettlement.ErrRefundAuthorizerMismatch
	ErrRefundAuthorizerSignature     = batchsettlement.ErrRefundAuthorizerSignature
	ErrRefundAmountInvalid           = batchsettlement.ErrRefundAmountInvalid
	ErrMissingChannel                = batchsettlement.ErrMissingChannel
	ErrChargeExceedsSignedCumulative = batchsettlement.ErrChargeExceedsSignedCumulative
	ErrChargeNotRevertible           = batchsettlement.ErrChargeNotRevertible
	// ErrDelegatedSettleUnauthenticated rejects a delegated verify or settle whose caller
	// identity is missing, unbound when required, or different from the channel binding.
	ErrDelegatedSettleUnauthenticated = "invalid_batch_settlement_evm_delegated_settle_unauthenticated"
)
