package authcapture

import (
	"math/big"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestValidateSubmittedFee(t *testing.T) {
	const feeRecipient = "0x3333333333333333333333333333333333333333"
	extra := AuthCaptureExtra{FeeRecipient: feeRecipient, MinFeeBps: 10, MaxFeeBps: 100}
	amount := big.NewInt(1_000_000)
	bps := func(v uint16) CaptureFee { return CaptureFee{Bps: &v} }
	flat := func(v int64) CaptureFee { return CaptureFee{Amount: big.NewInt(v)} }

	tests := []struct {
		name     string
		extra    AuthCaptureExtra
		fee      CaptureFee
		receiver string
		want     string
	}{
		{name: "bps at the lower bound", extra: extra, fee: bps(10), receiver: feeRecipient},
		{name: "bps at the upper bound", extra: extra, fee: bps(100), receiver: feeRecipient},
		{name: "amount at the lower bound", extra: extra, fee: flat(1000), receiver: feeRecipient},
		{name: "amount at the upper bound", extra: extra, fee: flat(10000), receiver: feeRecipient},
		{name: "receiver compared case-insensitively", extra: extra, fee: bps(50), receiver: "0x" + "3333333333333333333333333333333333333333"},
		{name: "bps below the range", extra: extra, fee: bps(9), receiver: feeRecipient, want: ErrFeeBpsOutOfRange},
		{name: "bps above the range", extra: extra, fee: bps(101), receiver: feeRecipient, want: ErrFeeBpsOutOfRange},
		{name: "amount below the range", extra: extra, fee: flat(999), receiver: feeRecipient, want: ErrFeeBpsOutOfRange},
		{name: "amount above the range", extra: extra, fee: flat(10001), receiver: feeRecipient, want: ErrFeeBpsOutOfRange},
		{name: "receiver differs from feeRecipient", extra: extra, fee: bps(50), receiver: "0x" + "8888888888888888888888888888888888888888", want: ErrFeeReceiver},
		{name: "receiver is not an address", extra: extra, fee: bps(50), receiver: "nope", want: ErrFeeReceiver},
		{
			name:     "an open feeRecipient accepts any receiver",
			extra:    AuthCaptureExtra{FeeRecipient: ZeroAddress, MaxFeeBps: 100},
			fee:      bps(50),
			receiver: "0x" + "8888888888888888888888888888888888888888",
		},
		{
			name:     "a fee needs a receiver",
			extra:    AuthCaptureExtra{FeeRecipient: ZeroAddress, MaxFeeBps: 100},
			fee:      bps(50),
			receiver: ZeroAddress,
			want:     ErrZeroFeeReceiver,
		},
		{
			name:     "no fee needs no receiver",
			extra:    AuthCaptureExtra{FeeRecipient: ZeroAddress, MaxFeeBps: 100},
			fee:      bps(0),
			receiver: ZeroAddress,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			assert.Equal(t, test.want, ValidateSubmittedFee(test.extra, amount, test.fee, test.receiver))
		})
	}
}

func TestFeeAmountOf(t *testing.T) {
	amount := big.NewInt(1_000_000)
	bps := uint16(50)

	assert.Equal(t, int64(5000), FeeAmountOf(CaptureFee{Bps: &bps}, amount).Int64())
	assert.Equal(t, int64(42), FeeAmountOf(CaptureFee{Amount: big.NewInt(42)}, amount).Int64())
}
