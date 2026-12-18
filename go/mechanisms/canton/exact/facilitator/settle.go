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

// pendingRecord is what settle remembers, as JSON under the prepared
// transaction hash, about a relay whose outcome it could not read.
type pendingRecord struct {
	Kind         string `json:"kind"`
	SubmissionID string `json:"submissionId"`
	CommandID    string `json:"commandId"`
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

// earlierRelay is a relay of the payload that ended settlement_pending.
type earlierRelay struct {
	key    string
	payer  string
	record pendingRecord
	// reverified is false when the payload could not be re-verified because
	// a ledger read failed.
	reverified bool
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
	if earlier := s.earlierRelay(ctx, payload, requirements); earlier != nil {
		if !earlier.reverified {
			return nil, pendingError(earlier.key, earlier.payer, network)
		}
		return s.reconcile(ctx, earlier, network)
	}

	now := s.now()
	v, verr := s.verify(ctx, payload, requirements, now)
	if verr != nil {
		return nil, x402.NewSettleError(verr.InvalidReason, verr.Payer, network, "", "")
	}
	// Derived from the signed transaction, so every relay of it uses one id.
	submissionID := "x402-settle-" + v.hash
	result, err := s.signer.ExecuteSubmission(ctx, canton.ExecuteSubmissionRequest{
		PreparedTransactionBytes: v.payload.PreparedTransactionBytes,
		SignatureB64:             v.payload.SignatureB64,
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
		// A refusal for the facilitator's own access (credentials, a missing
		// route, a rate limit) is not the payment's fault.
		reason := canton.ErrExecuteFailed
		if ledger.IsFacilitatorSideRefusal(err) {
			reason = canton.ErrUnexpectedLedgerError
		}
		return nil, x402.NewSettleError(reason, v.payer, network, "", "")
	}
	s.remember(ctx, v.hash, pendingRecord{
		Kind:         pendingKind,
		SubmissionID: submissionID,
		CommandID:    v.commandID,
		BeginOffset:  unknown.BeginOffset,
		FinalAfterMs: v.commitDeadlineMs + s.config.LedgerTimeTolerance.Milliseconds(),
		VerifiedAtMs: now.UnixMilli(),
		Duplicate:    unknown.Duplicate,
	})
	return nil, pendingError(v.hash, v.payer, network)
}

// earlierRelay returns the pending relay of this payload, if settle remembers
// one. The payload's claimed hash only finds the entry: the relay counts only
// when the payload re-verifies against these requirements, as of its first
// verification, to that same hash, so a different payload claiming the hash
// cannot take over its outcome. A store that cannot be read is treated as
// holding nothing: a second relay of the transaction is deduplicated by the
// participant or refused for spent inputs.
func (s *ExactCantonScheme) earlierRelay(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
) *earlierRelay {
	claimed, _ := payload.Payload["preparedTxHash"].(string)
	if claimed == "" {
		return nil
	}
	key := strings.ToLower(claimed)
	stored, ok, err := s.store.Get(ctx, key)
	if err != nil || !ok {
		return nil
	}
	record, ok := parsePendingRecord(stored)
	if !ok {
		return nil
	}
	v, verr := s.verify(ctx, payload, requirements, time.UnixMilli(record.VerifiedAtMs))
	switch {
	case verr == nil && v.hash == key:
		return &earlierRelay{key: key, payer: v.payer, record: record, reverified: true}
	case verr != nil && verr.InvalidReason == canton.ErrUnexpectedLedgerError:
		return &earlierRelay{key: key, payer: verr.Payer}
	}
	return nil
}

// reconcile resolves a relay that ended settlement_pending. The entry is
// removed first, so a concurrent retry cannot reconcile it twice, and stored
// again only while the outcome is open: a commit is answered as success once.
func (s *ExactCantonScheme) reconcile(ctx context.Context, earlier *earlierRelay, network x402.Network) (*x402.SettleResponse, error) {
	if err := s.store.Delete(ctx, earlier.key); err != nil {
		// An entry that cannot be removed could answer a commit twice, so the
		// outcome stays open.
		return nil, pendingError(earlier.key, earlier.payer, network)
	}
	// Read the clock before the ledger: an absence seen after this instant
	// covers every commit that could still have happened before it.
	checkedAtMs := s.now().UnixMilli()
	record := earlier.record
	found, err := s.signer.LookupSubmission(ctx, canton.LookupSubmissionRequest{
		Payer:        earlier.payer,
		SubmissionID: record.SubmissionID,
		CommandID:    record.CommandID,
		BeginOffset:  record.BeginOffset,
	})
	if err != nil {
		// Nothing was read, so the outcome stays open and the entry is kept.
		found = canton.SubmissionLookup{Status: canton.SubmissionUnknown}
	}
	switch {
	case found.Status == canton.SubmissionCommitted:
		// The entry stays removed, so this commit is never answered again.
		return &x402.SettleResponse{Success: true, Payer: earlier.payer, Transaction: found.UpdateID, Network: network}, nil
	case found.Status == canton.SubmissionRejected:
		return nil, x402.NewSettleError(canton.ErrExecuteFailed, earlier.payer, network, "", "")
	case found.Status == canton.SubmissionAbsent && !record.Duplicate && checkedAtMs > record.FinalAfterMs:
		// Past its deadline and nowhere on the ledger, it can never commit,
		// so the payer may safely pay again.
		return nil, x402.NewSettleError(canton.ErrExecuteFailed, earlier.payer, network, "", "")
	}
	s.remember(ctx, earlier.key, record)
	return nil, pendingError(earlier.key, earlier.payer, network)
}

// remember stores a relay whose outcome is open. Best effort: without the
// entry a retry relays the transaction again, which the participant
// deduplicates or refuses for spent inputs.
func (s *ExactCantonScheme) remember(ctx context.Context, key string, record pendingRecord) {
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
	commandID, okCommand := m["commandId"].(string)
	duplicate, okDuplicate := m["duplicate"].(bool)
	beginOffset, okBegin := m["beginOffset"].(float64)
	finalAfterMs, okFinal := m["finalAfterMs"].(float64)
	verifiedAtMs, okVerified := m["verifiedAtMs"].(float64)
	if !okSubmission || !okCommand || !okDuplicate || !okBegin || !okFinal || !okVerified {
		return pendingRecord{}, false
	}
	return pendingRecord{
		Kind:         pendingKind,
		SubmissionID: submissionID,
		CommandID:    commandID,
		BeginOffset:  int64(beginOffset),
		FinalAfterMs: int64(finalAfterMs),
		VerifiedAtMs: int64(verifiedAtMs),
		Duplicate:    duplicate,
	}, true
}
