package facilitator

import (
	"cmp"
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

// faultyStore is an in-memory store whose operations can be made to fail. Its
// writes fail once their context is done, as those of a shared store do.
type faultyStore struct {
	*x402.InMemoryPendingSettlementStore
	getErr, setErr, deleteErr error
	afterGet                  func() // runs before a read returns
}

func newFaultyStore() *faultyStore {
	return &faultyStore{InMemoryPendingSettlementStore: x402.NewInMemoryPendingSettlementStore()}
}

func (s *faultyStore) Get(ctx context.Context, key string) (string, bool, error) {
	if s.getErr != nil {
		return "", false, s.getErr
	}
	value, ok, err := s.InMemoryPendingSettlementStore.Get(ctx, key)
	if s.afterGet != nil {
		s.afterGet()
	}
	return value, ok, err
}

func (s *faultyStore) Set(ctx context.Context, key, value string) error {
	if err := cmp.Or(s.setErr, ctx.Err()); err != nil {
		return err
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

	t.Run("any other failure before the relay is a ledger error", func(t *testing.T) {
		for _, err := range []error{
			&ledger.Error{Code: ledger.CodeHTTPError, Status: http.StatusUnauthorized},
			&ledger.Error{Code: ledger.CodeHTTPError, Status: http.StatusTooManyRequests},
			fmt.Errorf("relay: %w", &ledger.Error{Code: ledger.CodeHTTPError, Status: http.StatusServiceUnavailable}),
			&ledger.Error{Code: ledger.CodeTimeout},
		} {
			signer := newStub()
			signer.execute = refusedWith(err)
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
		require.Equal(t, fmt.Sprintf(`{"kind":"pending","submissionId":"x402-settle-%s",`+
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

	t.Run("remembers the relay even when the caller has gone", func(t *testing.T) {
		store := newFaultyStore()
		ctx, cancel := context.WithCancel(context.Background())
		signer := newStub()
		signer.execute = func(r canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
			cancel()
			return unknownOutcome(77, false)(r)
		}
		_, err := newScheme(signer, Config{PendingSettlementStore: store}, at(start)).Settle(ctx, payload, req, nil)
		require.Error(t, err)
		_, ok := stored(t, store, hash)
		require.True(t, ok)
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
	finalAfter := deadline.Add(tolerance)
	afterFinal := finalAfter.Add(time.Second)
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
			Payer:          ccSender,
			SubmissionID:   "x402-settle-" + hash,
			PreparedTxHash: hash,
			BeginOffset:    77,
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

	// What the participant has seen decides, not the facilitator's clock.
	for name, tc := range map[string]struct {
		seenUntil time.Time
		retryAt   time.Time
		final     bool
	}{
		"has not said how far it has seen": {time.UnixMilli(0), afterFinal, false},
		"is behind the deadline":           {start, afterFinal, false},
		"has seen just the deadline":       {finalAfter, afterFinal, false},
		"has seen past the deadline":       {finalAfter.Add(time.Millisecond), start.Add(5 * time.Second), true},
	} {
		t.Run("an absent relay when the participant "+name, func(t *testing.T) {
			got, store, second := retry(t, canton.SubmissionLookup{Status: canton.SubmissionAbsent, AbsentUntilMs: tc.seenUntil.UnixMilli()}, tc.retryAt)
			_, ok := stored(t, store, hash)
			require.Empty(t, second.executed)
			if tc.final {
				require.Equal(t, failedOutcome(canton.ErrExecuteFailed), got)
				require.False(t, ok)
				return
			}
			require.Equal(t, pendingOutcome(ccSender), got)
			require.True(t, ok)
		})
	}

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
		second := newStub()
		second.lookup = found(canton.SubmissionLookup{Status: canton.SubmissionAbsent, AbsentUntilMs: afterFinal.UnixMilli()})
		require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(second, cfg, clk), payload, req))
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

	for name, verify := range map[string]func(canton.VerifySignatureRequest) (canton.VerifySignatureResult, error){
		"the payer's keys cannot be read": keysUnreadable,
		"the payer has another key now":   signatureRefused,
	} {
		t.Run("stays pending when the retry does not verify: "+name, func(t *testing.T) {
			store := x402.NewInMemoryPendingSettlementStore()
			cfg, clk := pendingRelay(t, store, unknownOutcome(77, false))
			second := newStub()
			second.verify = verify
			require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(second, cfg, clk), payload, req))
			require.Empty(t, second.executed)
			require.Empty(t, second.lookups)
			_, ok := stored(t, store, hash)
			require.True(t, ok)
		})
	}

	for _, entry := range []string{"not json", `{"kind":"settled","updateId":"1220-old","verifiedAtMs":1}`} {
		t.Run("stays pending on an entry that is not a pending record: "+entry, func(t *testing.T) {
			store := x402.NewInMemoryPendingSettlementStore()
			require.NoError(t, store.Set(context.Background(), hash, entry))
			signer := newStub()
			require.Equal(t, pendingOutcome(""), settle(t, newScheme(signer, Config{PendingSettlementStore: store}, at(start)), payload, req))
			require.Empty(t, signer.executed)
		})
	}

	t.Run("finds the relay of a hash written as a multihash", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		cfg, clk := pendingRelay(t, store, unknownOutcome(77, false))
		clk.set(deadline.Add(time.Second))
		second := newStub()
		second.verify = func(canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
			return canton.VerifySignatureResult{Verified: true, PreparedTxHashHex: hash}, nil
		}
		second.lookup = found(canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-c"})
		got := settle(t, newScheme(second, cfg, clk), inlinePayload(t, raw, "1220"+hash), req)
		require.Equal(t, settleOutcome{success: true, transaction: "1220-c", payer: ccSender, network: network}, got)
	})

	t.Run("refuses an upper-case claimed hash, as verify does", func(t *testing.T) {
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

// A resource server verifies again before it settles again, so verify accepts
// a payment whose relay is still open, even past its deadline.
func TestVerifyWhileARelayIsPending(t *testing.T) {
	raw := readFixture(t, fxCC)
	start := preparedAt(t, raw)
	expired := maxLedgerTime(t, raw).Add(time.Second)
	payload := inlinePayload(t, raw, hash)
	req := ccRequirements()

	store := newFaultyStore()
	clk := at(start)
	signer := newStub()
	signer.execute = unknownOutcome(77, false)
	scheme := newScheme(signer, Config{PendingSettlementStore: store}, clk)

	clk.set(expired)
	reason, _ := verifyReason(t, scheme, payload, req)
	require.Equal(t, canton.ErrExpired, reason)

	clk.set(start)
	require.Equal(t, pendingOutcome(ccSender), settle(t, scheme, payload, req))
	clk.set(expired)
	reason, payer := verifyReason(t, scheme, payload, req)
	require.Empty(t, reason)
	require.Equal(t, ccSender, payer)

	signer.verify = signatureRefused
	reason, _ = verifyReason(t, scheme, payload, req)
	require.Equal(t, canton.ErrSignatureInvalid, reason, "the rest of the proof still decides")

	store.getErr = errors.New("store down")
	reason, _ = verifyReason(t, scheme, payload, req)
	require.Equal(t, canton.ErrUnexpectedLedgerError, reason)
}

// Settles of one payload that run at the same time.
func TestSettleConcurrently(t *testing.T) {
	raw := readFixture(t, fxCC)
	start := preparedAt(t, raw)
	payload := inlinePayload(t, raw, hash)
	req := ccRequirements()

	t.Run("a settle during another one is pending and relays nothing", func(t *testing.T) {
		store := x402.NewInMemoryPendingSettlementStore()
		signer := newStub()
		scheme := newScheme(signer, Config{PendingSettlementStore: store}, at(start))
		signer.execute = func(canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
			require.Equal(t, pendingOutcome(ccSender), settle(t, scheme, payload, req))
			return canton.ExecuteResult{UpdateID: "1220-settled"}, nil
		}
		require.True(t, settle(t, scheme, payload, req).success)
		require.Len(t, signer.executed, 1)
		_, ok := stored(t, store, hash)
		require.False(t, ok)
	})

	t.Run("a relay keeps the payment valid and pending when its deadline passes", func(t *testing.T) {
		signer, clk := newStub(), at(start)
		scheme := newScheme(signer, Config{}, clk)
		signer.execute = func(canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
			clk.set(maxLedgerTime(t, raw).Add(time.Second))
			reason, _ := verifyReason(t, scheme, payload, req)
			require.Empty(t, reason)
			require.Equal(t, pendingOutcome(ccSender), settle(t, scheme, payload, req))
			return canton.ExecuteResult{UpdateID: "1220-settled"}, nil
		}
		require.True(t, settle(t, scheme, payload, req).success)
	})

	t.Run("a settle that fails to verify while another one relays is pending", func(t *testing.T) {
		signer := newStub()
		scheme := newScheme(signer, Config{}, at(start))
		signer.execute = unknownOutcome(77, false)
		signer.verify = func(r canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
			signer.verify = nil
			require.Equal(t, pendingOutcome(ccSender), settle(t, scheme, payload, req))
			return keysUnreadable(r)
		}
		require.Equal(t, pendingOutcome(ccSender), settle(t, scheme, payload, req))
		require.Len(t, signer.executed, 1)
	})

	t.Run("a settle that fails to verify once another one has committed is pending", func(t *testing.T) {
		signer := newStub()
		scheme := newScheme(signer, Config{}, at(start))
		committed, second := make(chan struct{}), make(chan settleOutcome)
		signer.execute = func(canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
			verifying := make(chan struct{})
			signer.verify = func(r canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
				close(verifying)
				<-committed
				return keysUnreadable(r)
			}
			go func() { second <- settle(t, scheme, payload, req) }()
			<-verifying
			return canton.ExecuteResult{UpdateID: "1220-settled"}, nil
		}
		require.True(t, settle(t, scheme, payload, req).success)
		close(committed)
		require.Equal(t, pendingOutcome(ccSender), <-second)
	})

	t.Run("a settle that fails to verify while another one ends its relay is pending", func(t *testing.T) {
		store, signer := newFaultyStore(), newStub()
		scheme := newScheme(signer, Config{PendingSettlementStore: store}, at(start))
		relaying, end, first := make(chan struct{}), make(chan struct{}), make(chan settleOutcome)
		signer.execute = func(r canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
			close(relaying)
			<-end
			return unknownOutcome(77, false)(r)
		}
		signer.verify = func(r canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
			signer.verify = nil
			go func() { first <- settle(t, scheme, payload, req) }()
			<-relaying
			// The next read of the store comes just before the other settle writes to it.
			store.afterGet = func() {
				store.afterGet = nil
				close(end)
				require.Equal(t, pendingOutcome(ccSender), <-first)
			}
			return keysUnreadable(r)
		}
		require.Equal(t, pendingOutcome(ccSender), settle(t, scheme, payload, req))
	})

	t.Run("two retries that found the same relay", func(t *testing.T) {
		signer := newStub()
		scheme := newScheme(signer, Config{}, at(start))
		signer.execute = unknownOutcome(77, false)
		require.Equal(t, pendingOutcome(ccSender), settle(t, scheme, payload, req))

		signer.execute = unknownOutcome(900, true)
		signer.lookup = found(canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-c"})
		// The second retry runs in full while the first one verifies.
		signer.verify = func(r canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
			signer.verify = nil
			require.True(t, settle(t, scheme, payload, req).success)
			return canton.VerifySignatureResult{Verified: true, PreparedTxHashHex: r.ClaimedPreparedTxHash}, nil
		}
		require.Equal(t, pendingOutcome(ccSender), settle(t, scheme, payload, req))
		require.Len(t, signer.lookups, 1)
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

	t.Run("a store that cannot be read keeps the relay pending", func(t *testing.T) {
		store := newFaultyStore()
		cfg := pendingIn(t, store)
		store.getErr = errors.New("store down")
		signer := newStub()
		require.Equal(t, pendingOutcome(""), settle(t, newScheme(signer, cfg, at(start)), payload, req))
		require.Empty(t, signer.executed)
	})

	for _, verified := range []bool{true, false} {
		t.Run(fmt.Sprintf("a store that fails during the verification (%t) keeps it pending", verified), func(t *testing.T) {
			store := newFaultyStore()
			signer := newStub()
			signer.verify = func(canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
				store.getErr = errors.New("store down")
				return canton.VerifySignatureResult{Verified: verified, PreparedTxHashHex: hash}, nil
			}
			require.Equal(t, pendingOutcome(ccSender), settle(t, newScheme(signer, Config{PendingSettlementStore: store}, at(start)), payload, req))
			require.Empty(t, signer.executed)
		})
	}

	t.Run("an entry that cannot be removed stays pending", func(t *testing.T) {
		store := newFaultyStore()
		cfg := pendingIn(t, store)
		store.deleteErr = errors.New("store down")
		signer := newStub()
		signer.lookup = found(canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-c"})
		scheme := newScheme(signer, cfg, at(start))
		require.Equal(t, pendingOutcome(ccSender), settle(t, scheme, payload, req))
		require.Empty(t, signer.executed)

		store.deleteErr = nil
		require.True(t, settle(t, scheme, payload, req).success)
	})

	t.Run("the entry stays while the ledger is read", func(t *testing.T) {
		store := newFaultyStore()
		cfg := pendingIn(t, store)
		signer := newStub()
		signer.lookup = func(canton.LookupSubmissionRequest) (canton.SubmissionLookup, error) {
			_, ok := stored(t, store, hash)
			require.True(t, ok)
			return canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-c"}, nil
		}
		require.True(t, settle(t, newScheme(signer, cfg, at(start)), payload, req).success)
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
	valid := `{"kind":"pending","submissionId":"s","beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`
	record, ok := parsePendingRecord(valid)
	require.True(t, ok)
	require.Equal(t, pendingRecord{Kind: pendingKind, SubmissionID: "s", BeginOffset: 7, FinalAfterMs: 9, VerifiedAtMs: 8, Duplicate: true}, record)

	for _, bad := range []string{
		"", "not json", "null", "[]", "5", `"pending"`,
		`{"kind":"settled","submissionId":"s","beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
		`{"KIND":"pending","submissionId":"s","beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
		`{"kind":"pending","beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
		`{"kind":"pending","submissionId":7,"beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
		`{"kind":"pending","submissionId":"s","beginOffset":"7","finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
		`{"kind":"pending","submissionId":"s","beginOffset":7,"finalAfterMs":null,"verifiedAtMs":8,"duplicate":true}`,
		`{"kind":"pending","submissionId":"s","beginOffset":7,"finalAfterMs":9,"duplicate":true}`,
		`{"kind":"pending","submissionId":"s","beginOffset":7,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":"true"}`,
		`{"kind":"pending","submissionId":"s","beginOffset":1e400,"finalAfterMs":9,"verifiedAtMs":8,"duplicate":true}`,
	} {
		_, ok := parsePendingRecord(bad)
		require.False(t, ok, bad)
	}
}
