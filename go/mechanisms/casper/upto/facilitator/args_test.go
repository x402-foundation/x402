package facilitator

import (
	"math/big"
	"strings"
	"testing"

	"github.com/make-software/casper-go-sdk/v2/types/clvalue/cltype"
	"github.com/make-software/casper-go-sdk/v2/types/keypair"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func address33(t *testing.T, hexAddr string) [33]byte {
	t.Helper()
	var out [33]byte
	b, err := decodeAddress(hexAddr)
	require.NoError(t, err)
	copy(out[:], b[:])
	return out
}

func TestBuildSettleArgs(t *testing.T) {
	pk, err := keypair.NewPublicKey("01" + strings.Repeat("ab", 32))
	require.NoError(t, err)
	var sig [65]byte
	sig[0] = 0x01
	for i := 1; i < 65; i++ {
		sig[i] = byte(i)
	}
	v := &verified{
		permittedAmount: big.NewInt(1_000_000),
		nonce:           new(big.Int).Lsh(big.NewInt(1), 255),
		deadline:        1793802207,
		validAfter:      1793798547,
		from:            address33(t, "00"+strings.Repeat("11", 32)),
		token:           address33(t, "01"+strings.Repeat("22", 32)),
		to:              address33(t, "00"+strings.Repeat("33", 32)),
		facilitator:     address33(t, "00"+strings.Repeat("44", 32)),
		signature:       sig,
		publicKey:       pk,
	}

	args, err := buildSettleArgs(v, big.NewInt(1858))
	require.NoError(t, err)

	want := []struct{ name, clType string }{
		{"token", cltype.Key.String()},
		{"amount", cltype.UInt256.String()},
		{"nonce", cltype.UInt256.String()},
		{"deadline", cltype.UInt64.String()},
		{"owner", cltype.Key.String()},
		{"public_key", cltype.PublicKey.String()},
		{"signature", cltype.NewList(cltype.UInt8).String()},
		{"settlement_amount", cltype.UInt256.String()},
		{"to", cltype.Key.String()},
		{"facilitator", cltype.Key.String()},
		{"valid_after", cltype.UInt64.String()},
	}
	require.Len(t, args, len(want))
	for i, w := range want {
		name, err := args[i].Name()
		require.NoError(t, err)
		assert.Equal(t, w.name, name, "argument %d", i)
		value, err := args[i].Value()
		require.NoError(t, err)
		assert.Equal(t, w.clType, value.GetType().String(), "argument %s", name)
	}

	tokenArg, _ := args.Find("token")
	tokenVal, _ := tokenArg.Value()
	assert.Equal(t, "hash-"+strings.Repeat("22", 32), tokenVal.Key.String())

	ownerArg, _ := args.Find("owner")
	ownerVal, _ := ownerArg.Value()
	assert.Equal(t, "account-hash-"+strings.Repeat("11", 32), ownerVal.Key.String())

	toArg, _ := args.Find("to")
	toVal, _ := toArg.Value()
	assert.Equal(t, "account-hash-"+strings.Repeat("33", 32), toVal.Key.String())

	facArg, _ := args.Find("facilitator")
	facVal, _ := facArg.Value()
	assert.Equal(t, "account-hash-"+strings.Repeat("44", 32), facVal.Key.String())

	amountArg, _ := args.Find("amount")
	amountVal, _ := amountArg.Value()
	assert.Equal(t, "1000000", amountVal.UI256.Value().String())

	settleArg, _ := args.Find("settlement_amount")
	settleVal, _ := settleArg.Value()
	assert.Equal(t, "1858", settleVal.UI256.Value().String())

	nonceArg, _ := args.Find("nonce")
	nonceVal, _ := nonceArg.Value()
	assert.Equal(t, v.nonce.String(), nonceVal.UI256.Value().String())

	deadlineArg, _ := args.Find("deadline")
	deadlineVal, _ := deadlineArg.Value()
	assert.Equal(t, uint64(1793802207), deadlineVal.UI64.Value())

	validAfterArg, _ := args.Find("valid_after")
	validAfterVal, _ := validAfterArg.Value()
	assert.Equal(t, uint64(1793798547), validAfterVal.UI64.Value())

	pkArg, _ := args.Find("public_key")
	pkVal, _ := pkArg.Value()
	assert.Equal(t, pk.ToHex(), pkVal.PublicKey.ToHex())

	sigArg, _ := args.Find("signature")
	sigVal, _ := sigArg.Value()
	require.Len(t, sigVal.List.Elements, 65)
	got := make([]byte, 0, 65)
	for _, e := range sigVal.List.Elements {
		got = append(got, byte(*e.UI8))
	}
	assert.Equal(t, sig[:], got)
}

func TestBuildSettleArgs_RejectsNilAmount(t *testing.T) {
	_, err := buildSettleArgs(&verified{permittedAmount: big.NewInt(1), nonce: big.NewInt(1)}, nil)
	assert.Error(t, err)
}

func TestMapRevert(t *testing.T) {
	for _, test := range []struct{ message, want string }{
		{"User error: 40230", ErrInvalidPayload},
		{"User error: 40231", ErrSettlementExceedsAmount},
		{"User error: 40232", ErrFacilitatorMismatch},
		{"User error: 40233", ErrPermit2NotYetValid},
		{"User error: 40500", ErrPermit2DeadlineExpired},
		{"User error: 40501", ErrPermit2InvalidSignature},
		{"User error: 40502", ErrPermit2InvalidSignature},
		{"User error: 40503", ErrPermit2InvalidNonce},
		{"User error: 40507", ErrSettlementExceedsAmount},
		{"User error: 21001", ErrPermit2Paused},
		{"User error: 60001", ErrInsufficientFunds},
		{"User error: 60002", ErrPermit2AllowanceRequired},
		{"User error: 60003", ErrSelfPayment},
		{"User error: 40504", ErrInvalidTransactionState},
		{"User error: 402300", ErrInvalidTransactionState},
		// Codes of the retired 2026-11-04 deployment.
		{"User error: 38003", ErrInvalidTransactionState},
		{"User error: 39002", ErrInvalidTransactionState},
		// Odra Pauseable's other error: unpause when not paused.
		{"User error: 21000", ErrInvalidTransactionState},
		{"Out of gas error", ErrInvalidTransactionState},
		{"", ErrInvalidTransactionState},
	} {
		t.Run(test.message, func(t *testing.T) {
			assert.Equal(t, test.want, mapRevert(test.message))
			reason, listed := revertReason(test.message)
			assert.Equal(t, test.want != ErrInvalidTransactionState, listed)
			if listed {
				assert.Equal(t, test.want, reason)
			}
		})
	}
}
