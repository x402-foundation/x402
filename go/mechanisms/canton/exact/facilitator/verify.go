package facilitator

import (
	"context"
	"errors"
	"slices"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/prepared"
	"github.com/x402-foundation/x402/go/v2/types"
)

// executeBeforeMarginMs is the time executeBefore must leave for the relay.
const executeBeforeMarginMs = 5000

// verified is a payload verify proved, with what settle needs to relay it and
// find its outcome.
type verified struct {
	payer   string
	payload *canton.DecodedInlinePayload
	// hash is the hash recomputed from the signed bytes, which the signature covers.
	hash      string
	commandID string
	// commitDeadlineMs is the latest time the transaction may commit at, before
	// the ledger-time tolerance: the earliest of its executeBefore, maximum
	// ledger effective time and maximum record time.
	commitDeadlineMs int64
}

// requirement is what verify reads from the payment requirements.
type requirement struct {
	instrument canton.InstrumentID
	// amount is the requirements' amount as a ledger Decimal.
	amount            string
	memo              string
	synchronizerID    any
	hasSynchronizerID bool
}

// verify proves the payload at now. The checks run in a fixed order and the
// first refusal decides the reason.
func (s *ExactCantonScheme) verify(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	now time.Time,
) (*verified, *x402.VerifyError) {
	fail := func(reason, payer string) (*verified, *x402.VerifyError) {
		return nil, x402.NewVerifyError(reason, payer, "")
	}
	if payload.Accepted.Scheme != canton.SchemeExact || requirements.Scheme != canton.SchemeExact {
		return fail(canton.ErrUnsupportedScheme, "")
	}
	if payload.Accepted.Network != requirements.Network ||
		!slices.Contains(s.config.Networks, x402.Network(requirements.Network)) {
		return fail(canton.ErrInvalidNetwork, "")
	}

	inline, err := canton.DecodeInlinePaymentPayload(payload.Payload, canton.InlineDecodeOptions{})
	if err != nil {
		reason := canton.ErrMalformedPayload
		var pe *canton.InlinePayloadError
		if errors.As(err, &pe) {
			reason = pe.Code
		}
		return fail(reason, "")
	}
	d, err := prepared.DecodeStrict(inline.PreparedTransactionBytes)
	if err != nil {
		return fail(canton.ErrMalformedPayload, "")
	}

	// The payer is the transaction's only submitter, as signed.
	if len(d.ActAs) != 1 || d.ActAs[0] == "" {
		return fail(canton.ErrMalformedPayload, "")
	}
	payer := d.ActAs[0]
	parties := s.facilitatorParties()
	if parties[payer] {
		return fail(canton.ErrSelfPayment, payer)
	}
	req, reason := readRequirements(requirements, parties)
	if reason != "" {
		return fail(reason, payer)
	}

	// The facilitator's own synchronizer is authoritative, extra's the
	// fallback; when both are set the transaction must match both.
	expect := prepared.Expectation{
		Sender:               payer,
		Receiver:             requirements.PayTo,
		Amount:               req.amount,
		InstrumentID:         req.instrument.ID,
		InstrumentAdmin:      req.instrument.Admin,
		RequireInputHoldings: true,
		Memo:                 req.memo,
		SynchronizerID:       req.synchronizerID,
		HasSynchronizerID:    req.hasSynchronizerID,
		Now:                  now,
	}
	if s.config.SynchronizerID != "" {
		expect.SynchronizerID, expect.HasSynchronizerID = s.config.SynchronizerID, true
	}
	if trusted, ok := s.config.RegistryTrustedParties[req.instrument.Admin]; ok {
		expect.TrustedRegistryParties = trusted
	}
	transfer, err := d.AssertTransfer(expect)
	if err == nil && s.config.SynchronizerID != "" && req.hasSynchronizerID {
		err = prepared.AssertSynchronizerMatches(d.SynchronizerID, req.synchronizerID)
	}
	if err != nil {
		return fail(prepared.ReasonCode(err), payer)
	}

	root := d.RootExercise()
	if root == nil || root.ContractID == nil || *root.ContractID == "" {
		return fail(canton.ErrMalformedPayload, payer)
	}
	nowMs := now.UnixMilli()
	provider, reason := proveSettlementPath(d, settlementExpectation{
		payer:             payer,
		payTo:             requirements.PayTo,
		instrument:        req.instrument,
		amount:            req.amount,
		inputHoldingCids:  transfer.InputHoldingCids,
		rootContractID:    *root.ContractID,
		trustedRegistrars: s.config.RegistryTrustedParties,
		nowMs:             nowMs,
	})
	if reason != "" {
		return fail(reason, payer)
	}
	if !s.merchantServed(requirements.PayTo, provider, parties) {
		return fail(canton.ErrMerchantNotRegistered, payer)
	}

	if transfer.ExecuteBeforeMs == nil {
		return fail(canton.ErrExpired, payer)
	}
	if reason := s.executeBeforeReason(*transfer.ExecuteBeforeMs, nowMs); reason != "" {
		return fail(reason, payer)
	}

	// The signature comes last: a failure to read the payer's keys says
	// nothing about the payload, so it must not mask a refusal above.
	proof, err := s.signer.VerifySignature(ctx, canton.VerifySignatureRequest{
		PreparedTransactionBytes: inline.PreparedTransactionBytes,
		ClaimedPreparedTxHash:    inline.ClaimedPreparedTxHash,
		SignatureB64:             inline.SignatureB64,
		Payer:                    payer,
		HashingSchemeVersion:     inline.HashingSchemeVersion,
	})
	if err != nil {
		return fail(canton.ErrUnexpectedLedgerError, payer)
	}
	if !proof.Verified || proof.PreparedTxHashHex == "" {
		return fail(canton.ErrSignatureInvalid, payer)
	}
	// Settle finds the committed transaction by its command id.
	if d.CommandID == nil {
		return fail(canton.ErrMalformedPayload, payer)
	}

	deadline := *transfer.ExecuteBeforeMs
	for _, t := range []*uint64{d.MaxLedgerEffectiveTime, d.MaxRecordTime} {
		if t != nil && int64(*t/1000) < deadline {
			deadline = int64(*t / 1000)
		}
	}
	return &verified{
		payer:            payer,
		payload:          inline,
		hash:             proof.PreparedTxHashHex,
		commandID:        *d.CommandID,
		commitDeadlineMs: deadline,
	}, nil
}

func (s *ExactCantonScheme) facilitatorParties() map[string]bool {
	parties := map[string]bool{}
	for _, p := range s.signer.GetAddresses() {
		parties[p] = true
	}
	return parties
}

// readRequirements checks that the requirements name this facilitator as fee
// payer, the transfer-factory method, both halves of the instrument id and
// an atomic amount, in that order.
func readRequirements(requirements types.PaymentRequirements, parties map[string]bool) (requirement, string) {
	if feePayer, ok := requirements.Extra["feePayer"].(string); !ok || !parties[feePayer] {
		return requirement{}, canton.ErrFeePayerMismatch
	}
	extra := canton.ReadRequirementsExtra(requirements.Extra)
	if extra.AssetTransferMethod != canton.TransferMethod {
		return requirement{}, canton.ErrMalformedPayload
	}
	if extra.InstrumentID.Admin == "" || extra.InstrumentID.ID == "" {
		return requirement{}, canton.ErrInstrumentIDMismatch
	}
	amount, err := canton.WireAmountToLedgerDecimal(requirements.Scheme, requirements.Amount)
	if err != nil {
		return requirement{}, canton.ErrAmountMismatch
	}
	return requirement{
		instrument:        extra.InstrumentID,
		amount:            amount,
		memo:              extra.Memo,
		synchronizerID:    extra.SynchronizerID,
		hasSynchronizerID: extra.HasSynchronizerID,
	}, ""
}

// merchantServed reports whether this facilitator relays for payTo, paying
// its traffic: any merchant under the open policy, else one whose preapproval
// it provides or one on its allowlist, as the policy says.
func (s *ExactCantonScheme) merchantServed(payTo, provider string, parties map[string]bool) bool {
	policy := s.config.MerchantPolicy
	if policy == "" || policy == canton.MerchantPolicyOpen {
		return true
	}
	byProvider := (policy == canton.MerchantPolicyProvider || policy == canton.MerchantPolicyProviderOrAllowlist) &&
		provider != "" && parties[provider]
	byAllowlist := (policy == canton.MerchantPolicyAllowlist || policy == canton.MerchantPolicyProviderOrAllowlist) &&
		slices.Contains(s.config.MerchantAllowlist, payTo)
	return byProvider || byAllowlist
}

// executeBeforeReason refuses an executeBefore that leaves less than the relay
// margin or sits further ahead than MaxExecuteBeforeSeconds. It compares in
// float64 milliseconds, so a large ceiling cannot overflow.
func (s *ExactCantonScheme) executeBeforeReason(executeBeforeMs, nowMs int64) string {
	at, now := float64(executeBeforeMs), float64(nowMs)
	if at <= now+executeBeforeMarginMs {
		return canton.ErrExpired
	}
	if limit := s.config.MaxExecuteBeforeSeconds; limit > 0 && at > now+float64(limit)*1000 {
		return canton.ErrExecuteBeforeTooFar
	}
	return ""
}
