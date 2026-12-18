package canton

import (
	"errors"
	"fmt"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestReasonCodes(t *testing.T) {
	codes := map[string]string{
		ErrAmountMismatch:        "invalid_exact_canton_amount_mismatch",
		ErrExecuteBeforeTooFar:   "invalid_exact_canton_execute_before_too_far",
		ErrExecuteFailed:         "invalid_exact_canton_execute_failed",
		ErrExpired:               "invalid_exact_canton_expired",
		ErrFeePayerMismatch:      "invalid_exact_canton_fee_payer_mismatch",
		ErrInstrumentIDMismatch:  "invalid_exact_canton_instrument_id_mismatch",
		ErrInsufficientInputs:    "invalid_exact_canton_insufficient_inputs",
		ErrMalformedPayload:      "invalid_exact_canton_malformed_payload",
		ErrMemoMismatch:          "invalid_exact_canton_memo_mismatch",
		ErrMerchantMismatch:      "invalid_exact_canton_merchant_mismatch",
		ErrMerchantNotRegistered: "invalid_exact_canton_merchant_not_registered",
		ErrMissingProof:          "invalid_exact_canton_missing_proof",
		ErrPreapprovalMissing:    "invalid_exact_canton_preapproval_missing",
		ErrSelfPayment:           "invalid_exact_canton_self_payment",
		ErrSignatureInvalid:      "invalid_exact_canton_signature_invalid",
		ErrUnexpectedLedgerError: "unexpected_canton_ledger_error",
		ErrInvalidNetwork:        "invalid_network",
		ErrSettlementPending:     "settlement_pending",
		ErrUnsupportedScheme:     "unsupported_scheme",
	}
	assert.Len(t, codes, 19)
	for got, want := range codes {
		assert.Equal(t, want, got)
	}
}

func TestSubmissionOutcomeUnknownError(t *testing.T) {
	cause := errors.New("read timed out")
	err := fmt.Errorf("settle: %w", &SubmissionOutcomeUnknownError{Cause: cause, BeginOffset: 42, Duplicate: true})

	var unknown *SubmissionOutcomeUnknownError
	assert.ErrorAs(t, err, &unknown)
	assert.Equal(t, int64(42), unknown.BeginOffset)
	assert.True(t, unknown.Duplicate)
	assert.ErrorIs(t, err, cause)
	assert.Equal(t, "interactive submission accepted but its outcome could not be read: read timed out", unknown.Error())
	assert.Equal(t, "interactive submission accepted but its outcome could not be read", (&SubmissionOutcomeUnknownError{}).Error())
}

func TestInlineErrors(t *testing.T) {
	assert.EqualError(t, &InlineCodecError{Reason: "too short to be a gzip member"}, "inline payload rejected: too short to be a gzip member")
	assert.EqualError(t, &InlinePayloadError{Code: ErrMissingProof, Reason: "payload is not an object"},
		"invalid_exact_canton_missing_proof: payload is not an object")
}
