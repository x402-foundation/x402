package authcapture

import (
	"math/big"
	"strings"

	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
)

// Reasons for a submitted fee that the server refuses to send and the facilitator refuses to settle.
const (
	ErrPayloadFormat    = "invalid_auth_capture_evm_payload_format"
	ErrFeeBpsOutOfRange = "invalid_auth_capture_evm_fee_bps_out_of_range"
	ErrZeroFeeReceiver  = "invalid_auth_capture_evm_zero_fee_receiver"
	ErrFeeReceiver      = "invalid_auth_capture_evm_fee_receiver"
)

// feeWithinBounds applies the escrow's fee range: feeBps in [min, max] on v1.0, and
// feeAmount in [amount*min/10000, amount*max/10000] on v1.1.
func feeWithinBounds(fee CaptureFee, amount *big.Int, extra AuthCaptureExtra) bool {
	if fee.Bps != nil {
		return *fee.Bps >= extra.MinFeeBps && *fee.Bps <= extra.MaxFeeBps
	}
	lowest := FeeAmountFromBps(amount, extra.MinFeeBps)
	highest := FeeAmountFromBps(amount, extra.MaxFeeBps)
	return fee.Amount.Cmp(lowest) >= 0 && fee.Amount.Cmp(highest) <= 0
}

// FeeAmountOf is the absolute fee the escrow takes from amount for a submitted fee.
func FeeAmountOf(fee CaptureFee, amount *big.Int) *big.Int {
	if fee.Bps != nil {
		return FeeAmountFromBps(amount, *fee.Bps)
	}
	return fee.Amount
}

// ValidateSubmittedFee returns the invalidReason for a charge or capture fee the escrow would
// reject or the extra does not allow, or "" when it is valid. A zero extra.feeRecipient lets the
// submitter name any receiver, which the escrow then requires to be non-zero for a non-zero fee.
func ValidateSubmittedFee(extra AuthCaptureExtra, amount *big.Int, fee CaptureFee, feeReceiver string) string {
	switch {
	case !evm.IsValidAddress(feeReceiver):
		return ErrFeeReceiver
	case IsNonZeroAddress(extra.FeeRecipient) && !strings.EqualFold(feeReceiver, extra.FeeRecipient):
		return ErrFeeReceiver
	case !feeWithinBounds(fee, amount, extra):
		return ErrFeeBpsOutOfRange
	case !IsNonZeroAddress(feeReceiver) && FeeAmountOf(fee, amount).Sign() != 0:
		return ErrZeroFeeReceiver
	}
	return ""
}
