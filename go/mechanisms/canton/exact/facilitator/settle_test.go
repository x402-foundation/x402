package facilitator

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
)

const tolerance = 10 * time.Second

// unknownOutcome is a relay that may have been submitted but whose outcome
// was not read.
func unknownOutcome(beginOffset int64, duplicate bool) func(canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
	return func(canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
		return canton.ExecuteResult{}, &canton.SubmissionOutcomeUnknownError{Cause: errors.New("timed out"), BeginOffset: beginOffset, Duplicate: duplicate}
	}
}

func refusedWith(err error) func(canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
	return func(canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
		return canton.ExecuteResult{}, err
	}
}

func found(lookup canton.SubmissionLookup) func(canton.LookupSubmissionRequest) (canton.SubmissionLookup, error) {
	return func(canton.LookupSubmissionRequest) (canton.SubmissionLookup, error) {
		return lookup, nil
	}
}

// faultyStore is an in-memory store whose operations can be made to fail.
type faultyStore struct {
	*x402.InMemoryPendingSettlementStore
	getErr, setErr, deleteErr error
}

func newFaultyStore() *faultyStore {
	return &faultyStore{InMemoryPendingSettlementStore: x402.NewInMemoryPendingSettlementStore()}
}

func (s *faultyStore) Get(ctx context.Context, key string) (string, bool, error) {
	if s.getErr != nil {
		return "", false, s.getErr
	}
	return s.InMemoryPendingSettlementStore.Get(ctx, key)
}

func (s *faultyStore) Set(ctx context.Context, key, value string) error {
	if s.setErr != nil {
		return s.setErr
	}
	return s.InMemoryPendingSettlementStore.Set(ctx, key, value)
}

func (s *faultyStore) Delete(ctx context.Context, key string) error {
	if s.deleteErr != nil {
		return s.deleteErr
	}
	return s.InMemoryPendingSettlementStore.Delete(ctx, key)
}

func stored(t *testing.T, store x402.PendingSettlementStore, key string) (string, bool) {
	t.Helper()
	v, ok, err := store.Get(context.Background(), key)
	require.NoError(t, err)
	return v, ok
}

func pendingOutcome(payer string) settleOutcome {
	return settleOutcome{reason: canton.ErrSettlementPending, message: pendingMessage, transaction: hash, payer: payer, network: network}
}

func failedOutcome(reason string) settleOutcome {
	return settleOutcome{reason: reason, payer: ccSender, network: network}
}

func TestSettle(t *testing.T) {
	raw := readFixture(t, fxCC)
	start := preparedAt(t, raw)
	deadline := maxLedgerTime(t, raw)
	payload := inlinePayload(t, raw, hash)
	req := ccRequirements()

	t.Run("succeeds with the committed updateId under a submission id derived from the hash", func(t *testing.T) {
		signer := newStub()
		got := settle(t, newScheme(signer, Config{}, at(start)), payload, req)
		require.Equal(t, settleOutcome{success: true, transaction: "1220-settled", payer: ccSender, network: network}, got)
		require.Equal(t, []string{"x402-settle-" + hash}, signer.executed)
	})

	t.Run("relays the decoded payload", func(t *testing.T) {
		var got canton.ExecuteSubmissionRequest
		signer := newStub()
		signer.execute = func(r canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
			got = r
			return canton.ExecuteResult{UpdateID: "1220-x"}, nil
		}
		settle(t, newScheme(signer, Config{}, at(start)), payload, req)
		require.Equal(t, canton.ExecuteSubmissionRequest{
			PreparedTransactionBytes: raw,
			SignatureB64:             payload.Payload["signature"].(string),
			Payer:                    ccSender,
			HashingSchemeVersion:     canton.HashingSchemeVersionV2,
			SubmissionID:             "x402-settle-" + hash,
		}, got)
	})

	t.Run("a definite refusal is the retryable execute failure", func(t *testing.T) {
		for _, err := range []error{
			errors.New("SUBMISSION_FAILED"),
			&ledger.Error{Code: ledger.CodeSubmissionFailed, Message: "rejected"},
			&ledger.Error{Code: ledger.CodeHTTPError, Status: http.StatusBadRequest},
			&ledger.Error{Code: ledger.CodeHTTPError, Status: http.StatusRequestEntityTooLarge},
			&ledger.Error{Code: ledger.CodeHTTPError, Status: http.StatusUnprocessableEntity},
		} {
			signer := newStub()
			signer.execute = refusedWith(err)
			require.Equal(t, failedOutcome(canton.ErrExecuteFailed), settle(t, newScheme(signer, Config{}, at(start)), payload, req))
		}
	})

	t.Run("a refusal on the facilitator's side is a ledger error", func(t *testing.T) {
		for _, status := range []int{401, 403, 404, 429} {
			signer := newStub()
			signer.execute = refusedWith(fmt.Errorf("relay: %w", &ledger.Error{Code: ledger.CodeHTTPError, Status: status}))
			require.Equal(t, failedOutcome(canton.ErrUnexpectedLedgerError), settle(t, newScheme(signer, Config{}, at(start)), payload, req))
		}
	})

	t.Run("does not relay a payload that fails verification", func(t *testing.T) {
		signer := newStub()
		signer.verify = signatureRefused
		require.Equal(t, failedOutcome(canton.ErrSignatureInvalid), settle(t, newScheme(signer, Config{}, at(start)), payload, req))
		require.Empty(t, signer.executed)

		bare := payload
		bare.Payload = map[string]interface{}{}
		got := settle(t, newScheme(signer, Config{}, at(start)), bare, req)
		require.Equal(t, settleOutcome{reason: canton.ErrMissingProof, network: network}, got)
	})

	t.Run("an unknown outcome is settlement_pending, keyed and identified by the hash", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		signer := newStub()
		signer.execute = unknownOutcome(77, false)
		s := newScheme(signer, Config{PendingSettlementStore: store, LedgerTimeTolerance: tolerance}, at(start))
		require.Equal(t, pendingOutcome(ccSender), settle(t, s, payload, req))
		record, ok := stored(t, store, hash)
		require.True(t, ok)
		require.Equal(t, fmt.Sprintf(`{"kind":"pending","submissionId":"x402-settle-%s","commandId":"tfpay-c15f20a9-7a6e-4bcc-b7be-9bb3fe3b6248",`+
			`"beginOffset":77,"finalAfterMs":%d,"verifiedAtMs":%d,"duplicate":false}`,
			hash, deadline.Add(tolerance).UnixMilli(), start.UnixMilli()), record)
	})

	t.Run("an unknown outcome wrapped by the signer is still pending", func(t *testing.T) {
		signer := newStub()
		signer.execute = func(r canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
			_, err := unknownOutcome(5, false)(r)
			return canton.ExecuteResult{}, fmt.Errorf("relay: %w", err)
		}
		require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(signer, Config{}, at(start)), payload, req))
	})

	t.Run("the default tolerance is two minutes", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		signer := newStub()
		signer.execute = unknownOutcome(1, false)
		settle(t, newScheme(signer, Config{PendingSettlementStore: store}, at(start)), payload, req)
		v, _ := stored(t, store, hash)
		record, ok := parsePendingRecord(v)
		require.True(t, ok)
		require.Equal(t, deadline.Add(2*time.Minute).UnixMilli(), record.FinalAfterMs)
	})

	t.Run("stays pending when the relay cannot be remembered", func(t *testing.T) {
		store := newFaultyStore()
		store.setErr = errors.New("store down")
		signer := newStub()
		signer.execute = unknownOutcome(77, false)
		require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(signer, Config{PendingSettlementStore: store}, at(start)), payload, req))
	})
}

func TestSettleRetryAfterPending(t *testing.T) {
	raw := readFixture(t, fxCC)
	start := preparedAt(t, raw)
	deadline := maxLedgerTime(t, raw)
	afterFinal := deadline.Add(tolerance + time.Second)
	payload := inlinePayload(t, raw, hash)
	req := ccRequirements()

	// pendingRelay leaves a relay with an unknown outcome in a fresh store.
	pendingRelay := func(t *testing.T, store x402.PendingSettlementStore, execute func(canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error)) (Config, *clock) {
		t.Helper()
		cfg := Config{PendingSettlementStore: store, LedgerTimeTolerance: tolerance}
		clk := at(start)
		first := newStub()
		first.execute = execute
		require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(first, cfg, clk), payload, req))
		return cfg, clk
	}
	// retry settles again at retryAt, the ledger answering lookup.
	retry := func(t *testing.T, lookup canton.SubmissionLookup, retryAt time.Time) (settleOutcome, *x402.InMemoryPendingSettlementStore, *stubSigner) {
		t.Helper()
		store := x402.NewInMemoryPendingSettlementStore()
		cfg, clk := pendingRelay(t, store, unknownOutcome(77, false))
		clk.set(retryAt)
		second := newStub()
		second.lookup = found(lookup)
		return settle(t, newScheme(second, cfg, clk), payload, req), store, second
	}

	t.Run("a committed relay settles without a second submission", func(t *testing.T) {
		got, store, second := retry(t, canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-c"}, start.Add(5*time.Second))
		require.Equal(t, settleOutcome{success: true, transaction: "1220-c", payer: ccSender, network: network}, got)
		require.Empty(t, second.executed)
		require.Equal(t, []canton.LookupSubmissionRequest{{
			Payer:        ccSender,
			SubmissionID: "x402-settle-" + hash,
			CommandID:    "tfpay-c15f20a9-7a6e-4bcc-b7be-9bb3fe3b6248",
			BeginOffset:  77,
		}}, second.lookups)
		// Answered once, then forgotten: the commit is never served again.
		_, ok := stored(t, store, hash)
		require.False(t, ok)
	})

	t.Run("reconciles even after the transfer's executeBefore has passed", func(t *testing.T) {
		got, _, _ := retry(t, canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-c"}, deadline.Add(time.Second))
		require.True(t, got.success)
		require.Equal(t, "1220-c", got.transaction)
	})

	t.Run("a rejected relay is a final execute failure", func(t *testing.T) {
		got, store, _ := retry(t, canton.SubmissionLookup{Status: canton.SubmissionRejected}, start.Add(5*time.Second))
		require.Equal(t, failedOutcome(canton.ErrExecuteFailed), got)
		_, ok := stored(t, store, hash)
		require.False(t, ok)
	})

	t.Run("an absent relay before its deadline stays pending", func(t *testing.T) {
		got, store, second := retry(t, canton.SubmissionLookup{Status: canton.SubmissionAbsent}, deadline.Add(tolerance-time.Second))
		require.Equal(t, pendingOutcome(ccSender), got)
		_, ok := stored(t, store, hash)
		require.True(t, ok)
		require.Empty(t, second.executed)
	})

	t.Run("an absent relay at its deadline stays pending", func(t *testing.T) {
		got, _, _ := retry(t, canton.SubmissionLookup{Status: canton.SubmissionAbsent}, deadline.Add(tolerance))
		require.Equal(t, pendingOutcome(ccSender), got)
	})

	t.Run("an absent relay past its deadline can never commit: final failure", func(t *testing.T) {
		got, store, _ := retry(t, canton.SubmissionLookup{Status: canton.SubmissionAbsent}, afterFinal)
		require.Equal(t, failedOutcome(canton.ErrExecuteFailed), got)
		_, ok := stored(t, store, hash)
		require.False(t, ok)
	})

	t.Run("an unreadable ledger stays pending, even past the deadline", func(t *testing.T) {
		got, store, _ := retry(t, canton.SubmissionLookup{Status: canton.SubmissionUnknown}, afterFinal)
		require.Equal(t, pendingOutcome(ccSender), got)
		_, ok := stored(t, store, hash)
		require.True(t, ok)
	})

	t.Run("a different payload claiming the same hash does not take over the pending relay", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		cfg, clk := pendingRelay(t, store, unknownOutcome(77, false))
		// The bytes are the same, but the signature does not authenticate the hash.
		other := newStub()
		other.verify = func(canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
			return canton.VerifySignatureResult{Verified: true, PreparedTxHashHex: strings.Repeat("ef", 32)}, nil
		}
		other.lookup = found(canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-someone-else"})
		got := settle(t, newScheme(other, cfg, clk), payload, req)
		require.NotEqual(t, "1220-someone-else", got.transaction)
		require.Len(t, other.executed, 1)
		require.Empty(t, other.lookups)
		_, ok := stored(t, store, hash)
		require.True(t, ok)
	})

	t.Run("a duplicate relay never becomes a final failure, even past the deadline", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		cfg, clk := pendingRelay(t, store, unknownOutcome(900, true))
		v, _ := stored(t, store, hash)
		record, ok := parsePendingRecord(v)
		require.True(t, ok)
		require.True(t, record.Duplicate)
		clk.set(afterFinal)
		require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(newStub(), cfg, clk), payload, req))
	})

	t.Run("a second settle of a committed payload relays again and is not a success", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		cfg := Config{PendingSettlementStore: store}
		require.True(t, settle(t, newScheme(newStub(), cfg, at(start)), payload, req).success)
		_, ok := stored(t, store, hash)
		require.False(t, ok)
		// The ledger refuses the replay: its inputs are already archived.
		second := newStub()
		second.execute = refusedWith(errors.New("INACTIVE_CONTRACTS"))
		require.False(t, settle(t, newScheme(second, cfg, at(start)), payload, req).success)
		require.Len(t, second.executed, 1)
	})

	t.Run("a pending relay found committed answers success once, then never again", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		cfg, clk := pendingRelay(t, store, unknownOutcome(77, false))
		clk.set(start.Add(5 * time.Second))
		committed := newStub()
		committed.lookup = found(canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-c"})
		require.True(t, settle(t, newScheme(committed, cfg, clk), payload, req).success)
		// A later retry is not answered from the commit: it relays, and a
		// duplicate stays pending instead of becoming a second success.
		dup := newStub()
		dup.execute = unknownOutcome(900, true)
		require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(dup, cfg, clk), payload, req))
		require.Len(t, dup.executed, 1)
	})

	t.Run("a settled record left in a shared store by an older version is ignored", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		require.NoError(t, store.Set(context.Background(), hash, `{"kind":"settled","updateId":"1220-old","verifiedAtMs":1}`))
		signer := newStub()
		signer.execute = refusedWith(errors.New("INACTIVE_CONTRACTS"))
		got := settle(t, newScheme(signer, Config{PendingSettlementStore: store}, at(start)), payload, req)
		require.False(t, got.success)
		require.NotEqual(t, "1220-old", got.transaction)
		require.Len(t, signer.executed, 1)
	})

	t.Run("stays pending when the retry cannot re-verify for a ledger read failure", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		cfg, clk := pendingRelay(t, store, unknownOutcome(77, false))
		second := newStub()
		second.verify = keysUnreadable
		require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(second, cfg, clk), payload, req))
		require.Empty(t, second.executed)
		require.Empty(t, second.lookups)
	})

	t.Run("a retry that fails re-verification for another reason is verified afresh", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		cfg, clk := pendingRelay(t, store, unknownOutcome(77, false))
		second := newStub()
		second.verify = signatureRefused
		require.Equal(t, failedOutcome(canton.ErrSignatureInvalid), settle(t, newScheme(second, cfg, clk), payload, req))
		_, ok := stored(t, store, hash)
		require.True(t, ok)
	})

	t.Run("ignores a store entry that is not a pending record", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		require.NoError(t, store.Set(context.Background(), hash, "not json"))
		signer := newStub()
		got := settle(t, newScheme(signer, Config{PendingSettlementStore: store, LedgerTimeTolerance: tolerance}, at(start)), payload, req)
		require.True(t, got.success)
		require.Len(t, signer.executed, 1)
	})

	t.Run("finds the entry under an upper-case claimed hash, but the payload is refused", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		cfg, clk := pendingRelay(t, store, unknownOutcome(77, false))
		upper := inlinePayload(t, raw, hash)
		upper.Payload["preparedTxHash"] = strings.ToUpper(hash)
		second := newStub()
		got := settle(t, newScheme(second, cfg, clk), upper, req)
		require.Equal(t, settleOutcome{reason: canton.ErrMalformedPayload, network: network}, got)
		require.Empty(t, second.lookups)
	})
}

// The store and the lookup are the facilitator's own dependencies; when one
// fails, the relay's outcome stays open rather than the request failing.
func TestSettleDependencyFailures(t *testing.T) {
	raw := readFixture(t, fxCC)
	start := preparedAt(t, raw)
	payload := inlinePayload(t, raw, hash)
	req := ccRequirements()
	pendingIn := func(t *testing.T, store x402.PendingSettlementStore) Config {
		t.Helper()
		cfg := Config{PendingSettlementStore: store, LedgerTimeTolerance: tolerance}
		first := newStub()
		first.execute = unknownOutcome(77, false)
		require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(first, cfg, at(start)), payload, req))
		return cfg
	}

	t.Run("a store that cannot be read holds nothing", func(t *testing.T) {
		store := newFaultyStore()
		cfg := pendingIn(t, store)
		store.getErr = errors.New("store down")
		signer := newStub()
		got := settle(t, newScheme(signer, cfg, at(start)), payload, req)
		require.True(t, got.success)
		require.Len(t, signer.executed, 1)
	})

	t.Run("an entry that cannot be removed is not reconciled", func(t *testing.T) {
		store := newFaultyStore()
		cfg := pendingIn(t, store)
		store.deleteErr = errors.New("store down")
		signer := newStub()
		signer.lookup = found(canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-c"})
		require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(signer, cfg, at(start)), payload, req))
		require.Empty(t, signer.lookups)
		require.Empty(t, signer.executed)
	})

	t.Run("a lookup that fails keeps the relay pending", func(t *testing.T) {
		store := newFaultyStore()
		cfg := pendingIn(t, store)
		signer := newStub()
		signer.lookup = func(canton.LookupSubmissionRequest) (canton.SubmissionLookup, error) {
			return canton.SubmissionLookup{}, errors.New("participant unreachable")
		}
		require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(signer, cfg, at(start)), payload, req))
		_, ok := stored(t, store, hash)
		require.True(t, ok)
	})
}

func TestParsePendingRecord(t *testing.T) {
	valid := `{"kind":"pending","submissionId":"s","commandId":"c","beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`
	record, ok := parsePendingRecord(valid)
	require.True(t, ok)
	require.Equal(t, pendingRecord{Kind: pendingKind, SubmissionID: "s", CommandID: "c", BeginOffset: 7, FinalAfterMs: 9, VerifiedAtMs: 8, Duplicate: true}, record)

	for _, bad := range []string{
		"", "not json", "null", "[]", "5", `"pending"`,
		`{"kind":"settled","submissionId":"s","commandId":"c","beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
		`{"KIND":"pending","submissionId":"s","commandId":"c","beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
		`{"kind":"pending","commandId":"c","beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
		`{"kind":"pending","submissionId":"s","commandId":7,"beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
		`{"kind":"pending","submissionId":"s","commandId":"c","beginOffset":"7","finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
		`{"kind":"pending","submissionId":"s","commandId":"c","beginOffset":7,"finalAfterMs":null,"verifiedAtMs":8,"duplicate":true}`,
		`{"kind":"pending","submissionId":"s","commandId":"c","beginOffset":7,"finalAfterMs":9,"duplicate":true}`,
		`{"kind":"pending","submissionId":"s","commandId":"c","beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":"true"}`,
		`{"kind":"pending","submissionId":"s","commandId":"c","beginOffset":1e400,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
	} {
		_, ok := parsePendingRecord(bad)
		require.False(t, ok, bad)
	}
}
