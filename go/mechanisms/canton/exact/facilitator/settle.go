package facilitator

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
	"github.com/x402-foundation/x402/go/v2/types"
)

// pendingMessage is the errorMessage of a settlement_pending answer.
const pendingMessage = "the transfer was relayed but its outcome is not known yet"

// pendingKind marks a pending record among other values a shared store holds.
const pendingKind = "pending"

// rememberTimeout bounds the store write that outlives the caller's context.
const rememberTimeout = 5 * time.Second

// pendingRecord is what settle remembers, as JSON under the prepared
// transaction hash, about a relay whose outcome it could not read.
type pendingRecord struct {
	Kind         string `json:"kind"`
	SubmissionID string `json:"submissionId"`
	// BeginOffset is the ledger offset read before submitting; the outcome,
	// if any, lies after it.
	BeginOffset int64 `json:"beginOffset"`
	// FinalAfterMs is the time after which the transaction can no longer commit.
	FinalAfterMs int64 `json:"finalAfterMs"`
	// VerifiedAtMs is when the payload was verified; a retry re-proves it as
	// it stood then.
	VerifiedAtMs int64 `json:"verifiedAtMs"`
	// Duplicate means the participant reported the command as already
	// accepted: an earlier relay may have committed before BeginOffset, so
	// its absence after it proves nothing.
	Duplicate bool `json:"duplicate"`
}

// Settle verifies the payload, relays the signed transaction and succeeds once
// it is committed, with its updateId as the transaction. When the relay's
// outcome cannot be read it answers settlement_pending with the prepared
// transaction hash, and a retry of the same payload reconciles against that
// relay instead of submitting again. Once the transaction can no longer
// commit, a relay still absent from the ledger is a final failure.
func (s *ExactCantonScheme) Settle(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	_ *x402.FacilitatorContext,
) (*x402.SettleResponse, error) {
	network := x402.Network(requirements.Network)
	v, err := s.verifyForSettle(ctx, payload, requirements)
	if err != nil {
		return nil, err
	}
	// One settle of a transaction at a time.
	if _, running := s.settling.LoadOrStore(v.hash, v.verifiedAtMs); running {
		return nil, pendingError(v.hash, v.payer, network)
	}
	defer s.settling.Delete(v.hash)
	// Read under that guard, since another settle may have resolved the relay
	// or left one while this payload was verified.
	record, err := s.pendingRelay(ctx, v.hash)
	if err != nil {
		return nil, pendingError(v.hash, v.payer, network)
	}
	if record != nil {
		return s.reconcile(ctx, v, *record, network)
	}
	return s.relay(ctx, v, network)
}

// relay submits the signed transaction and waits for its commit.
func (s *ExactCantonScheme) relay(ctx context.Context, v *verified, network x402.Network) (*x402.SettleResponse, error) {
	// Derived from the signed transaction, so every relay of it uses one id.
	submissionID := "x402-settle-" + v.hash
	result, err := s.signer.ExecuteSubmission(ctx, canton.ExecuteSubmissionRequest{
		PreparedTransactionBytes: v.payload.PreparedTransactionBytes,
		SignatureB64:             v.payload.SignatureB64,
		SigningKey:               v.signingKey,
		Payer:                    v.payer,
		HashingSchemeVersion:     v.payload.HashingSchemeVersion,
		SubmissionID:             submissionID,
	})
	if err == nil {
		// A commit is not remembered: answering a later settle of the same
		// payload from memory would make the payment replayable. That retry
		// relays again, and the ledger answers it as a duplicate or a spend
		// of archived inputs.
		return &x402.SettleResponse{Success: true, Payer: v.payer, Transaction: result.UpdateID, Network: network}, nil
	}
	var unknown *canton.SubmissionOutcomeUnknownError
	if !errors.As(err, &unknown) {
		reason := canton.ErrExecuteFailed
		if ledger.IsLedgerFailure(err) {
			// Not submitted, for a reason that says nothing about the payment.
			reason = canton.ErrUnexpectedLedgerError
		}
		return nil, x402.NewSettleError(reason, v.payer, network, "", "")
	}
	s.remember(ctx, v.hash, pendingRecord{
		Kind:         pendingKind,
		SubmissionID: submissionID,
		BeginOffset:  unknown.BeginOffset,
		FinalAfterMs: v.commitDeadlineMs + s.config.LedgerTimeTolerance.Milliseconds(),
		VerifiedAtMs: v.verifiedAtMs,
		Duplicate:    unknown.Duplicate,
	})
	return nil, pendingError(v.hash, v.payer, network)
}

// verifyForSettle verifies the payload, as of its first verification while a
// relay of it is open. That relay may still commit, so until its outcome is
// known no refusal is final.
func (s *ExactCantonScheme) verifyForSettle(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
) (*verified, error) {
	network := x402.Network(requirements.Network)
	key := claimedHash(payload)
	asOf, open, err := s.openRelay(ctx, key)
	if err != nil {
		return nil, pendingError(key, "", network)
	}
	v, verr := s.verify(ctx, payload, requirements, asOf)
	if verr == nil {
		return v, nil
	}
	if !open {
		// Another settle may have relayed it in the meantime.
		_, open, err = s.openRelay(ctx, key)
	}
	if open || err != nil {
		return nil, pendingError(key, verr.Payer, network)
	}
	return nil, x402.NewSettleError(verr.InvalidReason, verr.Payer, network, "", "")
}

// claimedHash is the transaction hash the payload claims, without the 1220
// prefix of a multihash. It only finds a pending relay: verify proves it.
func claimedHash(payload types.PaymentPayload) string {
	claimed, _ := payload.Payload["preparedTxHash"].(string)
	if len(claimed) == 68 {
		return strings.TrimPrefix(claimed, "1220")
	}
	return claimed
}

// openRelay tells whether a relay of a transaction is open: running now, or
// ended without a known outcome. asOf is the time to verify the payment at:
// when it was verified for that relay, else now.
func (s *ExactCantonScheme) openRelay(ctx context.Context, key string) (asOf time.Time, open bool, err error) {
	// In this order: a settle leaves its record before it leaves settling.
	verifiedAtMs, running := s.settling.Load(key)
	record, err := s.pendingRelay(ctx, key)
	switch {
	case err != nil:
		return time.Time{}, false, err
	case record != nil:
		return time.UnixMilli(record.VerifiedAtMs), true, nil
	case running:
		return time.UnixMilli(verifiedAtMs.(int64)), true, nil
	}
	return s.now(), false, nil
}

// pendingRelay returns the record of a relay whose outcome is open, nil when
// there is none. An error means there may be one that cannot be read.
func (s *ExactCantonScheme) pendingRelay(ctx context.Context, key string) (*pendingRecord, error) {
	stored, ok, err := s.store.Get(ctx, key)
	if err != nil || !ok {
		return nil, err
	}
	record, ok := parsePendingRecord(stored)
	if !ok {
		return nil, errors.New("unreadable record of a pending relay")
	}
	return &record, nil
}

// reconcile resolves a relay that ended settlement_pending. Its record is
// removed right before the final answer.
func (s *ExactCantonScheme) reconcile(ctx context.Context, v *verified, record pendingRecord, network x402.Network) (*x402.SettleResponse, error) {
	found, err := s.signer.LookupSubmission(ctx, canton.LookupSubmissionRequest{
		Payer:          v.payer,
		SubmissionID:   record.SubmissionID,
		PreparedTxHash: v.hash,
		BeginOffset:    record.BeginOffset,
	})
	if err != nil {
		// Nothing was read, so the outcome stays open.
		found = canton.SubmissionLookup{Status: canton.SubmissionUnknown}
	}
	committed := found.Status == canton.SubmissionCommitted
	// The participant has seen the deadline pass without the transaction, so
	// it can never commit and the payer may safely pay again.
	expired := found.Status == canton.SubmissionAbsent && !record.Duplicate && found.AbsentUntilMs > record.FinalAfterMs
	if !committed && !expired && found.Status != canton.SubmissionRejected {
		s.remember(ctx, v.hash, record)
		return nil, pendingError(v.hash, v.payer, network)
	}
	if err := s.store.Delete(ctx, v.hash); err != nil {
		// The answer is final only without the record.
		return nil, pendingError(v.hash, v.payer, network)
	}
	if !committed {
		return nil, x402.NewSettleError(canton.ErrExecuteFailed, v.payer, network, "", "")
	}
	return &x402.SettleResponse{Success: true, Payer: v.payer, Transaction: found.UpdateID, Network: network}, nil
}

// remember stores a relay whose outcome is open, even when the caller has gone.
// Best effort: without the record a retry relays the transaction again, which
// the ledger refuses, until its deadline. From then on the retry is answered as
// expired, even if the transaction committed.
func (s *ExactCantonScheme) remember(ctx context.Context, key string, record pendingRecord) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), rememberTimeout)
	defer cancel()
	b, _ := json.Marshal(record)
	_ = s.store.Set(ctx, key, string(b))
}

// pendingError is the settlement_pending answer. No updateId exists until the
// transaction commits; the prepared transaction hash identifies it until then.
func pendingError(key, payer string, network x402.Network) error {
	return x402.NewSettleError(canton.ErrSettlementPending, payer, network, key, pendingMessage)
}

// parsePendingRecord reads a stored pending record. Any other value, such as
// one a different version wrote or JSON null, is not one.
func parsePendingRecord(stored string) (pendingRecord, bool) {
	var m map[string]any
	if json.Unmarshal([]byte(stored), &m) != nil || m["kind"] != pendingKind {
		return pendingRecord{}, false
	}
	submissionID, okSubmission := m["submissionId"].(string)
	duplicate, okDuplicate := m["duplicate"].(bool)
	beginOffset, okBegin := m["beginOffset"].(float64)
	finalAfterMs, okFinal := m["finalAfterMs"].(float64)
	verifiedAtMs, okVerified := m["verifiedAtMs"].(float64)
	if !okSubmission || !okDuplicate || !okBegin || !okFinal || !okVerified {
		return pendingRecord{}, false
	}
	return pendingRecord{
		Kind:         pendingKind,
		SubmissionID: submissionID,
		BeginOffset:  int64(beginOffset),
		FinalAfterMs: int64(finalAfterMs),
		VerifiedAtMs: int64(verifiedAtMs),
		Duplicate:    duplicate,
	}, true
}
