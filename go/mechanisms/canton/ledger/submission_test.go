package ledger

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

func TestExecuteSubmission(t *testing.T) {
	ctx := context.Background()
	key, err := hex.DecodeString("a3f720fa38c341339af9d1e9da65374e50bb7ba5cc5c17b39445b0efe7cc076f")
	require.NoError(t, err)
	req := canton.ExecuteSubmissionRequest{
		Payer:                    testParty,
		PreparedTransactionBytes: []byte{0, 1, 2},
		SignatureB64:             "c2ln",
		SigningKey:               key,
		HashingSchemeVersion:     "HASHING_SCHEME_VERSION_V2",
		SubmissionID:             "x402-settle-ab",
	}
	execute := func(t *testing.T, rt routes) (string, *fakeServer, error) {
		t.Helper()
		srv := newFakeServer(t, rt.serve)
		c, _ := newTestClient(t, srv.URL)
		res, err := c.ExecuteSubmission(ctx, req)
		return res.UpdateID, srv, err
	}
	withExecute := func(answer http.HandlerFunc) routes {
		return routes{
			"GET /v2/state/ledger-end":                ok(`{"offset": 42}`),
			"POST /v2/interactive-submission/execute": answer,
		}
	}
	requireUnknown := func(t *testing.T, err error) *canton.SubmissionOutcomeUnknownError {
		t.Helper()
		var unknown *canton.SubmissionOutcomeUnknownError
		require.ErrorAs(t, err, &unknown)
		assert.Equal(t, int64(42), unknown.BeginOffset)
		return unknown
	}

	t.Run("relays the signed transaction", func(t *testing.T) {
		id, srv, err := execute(t, withExecute(ok(`{"updateId":"1220-u","completionOffset":43}`)))
		require.NoError(t, err)
		assert.Equal(t, "1220-u", id)
		reqs := srv.recorded()
		require.Len(t, reqs, 2)
		assert.Equal(t, "/v2/state/ledger-end", reqs[0].URI)
		assert.Equal(t, "/v2/interactive-submission/execute", reqs[1].URI)
		assert.Equal(t, "Bearer LEDGER", reqs[1].Header.Get("Authorization"))
		assert.Equal(t, `{"userId":"user-1","preparedTransaction":"AAEC","hashingSchemeVersion":"HASHING_SCHEME_VERSION_V2",`+
			`"partySignatures":{"signatures":[{"party":"`+testParty+`","signatures":[{"format":"SIGNATURE_FORMAT_CONCAT",`+
			`"signature":"c2ln","signingAlgorithmSpec":"SIGNING_ALGORITHM_SPEC_ED25519",`+
			`"signedBy":"1220ee6e28beea64a00657dc7ccc47f8502d21a2c29a56375456b2c61907758ec45d"}]}]},`+
			`"submissionId":"x402-settle-ab","deduplicationPeriod":{"Empty":{}}}`, string(reqs[1].Body))
	})

	for _, status := range []int{400, 401, 403, 404, 413, 422, 429} {
		t.Run(fmt.Sprintf("HTTP %d is a definite refusal", status), func(t *testing.T) {
			_, _, err := execute(t, withExecute(reply(status, `{"cause":"x"}`)))
			e := requireCode(t, err, CodeHTTPError)
			assert.Equal(t, status, e.Status)
			var unknown *canton.SubmissionOutcomeUnknownError
			assert.False(t, errors.As(err, &unknown))
		})
	}

	for _, status := range []int{408, 409, 418, 499, 500, 502, 503} {
		t.Run(fmt.Sprintf("HTTP %d is an unknown outcome", status), func(t *testing.T) {
			_, _, err := execute(t, withExecute(reply(status, `{"code":"SUBMISSION_ALREADY_IN_FLIGHT"}`)))
			unknown := requireUnknown(t, err)
			assert.Equal(t, status == http.StatusConflict, unknown.Duplicate)
			assert.Equal(t, status, requireCode(t, unknown.Cause, CodeHTTPError).Status)
		})
	}

	for _, code := range []string{"HEAP_MEMORY_OVER_LIMIT", "PARTICIPANT_BACKPRESSURE", "THREADPOOL_OVERLOADED"} {
		t.Run(code+" is a definite refusal", func(t *testing.T) {
			_, _, err := execute(t, withExecute(reply(http.StatusConflict, `{"code":"`+code+`","cause":"`+strings.Repeat("x", 2000)+`"}`)))
			assert.Equal(t, code, requireCode(t, err, CodeHTTPError).LedgerCode)
			assert.True(t, IsLedgerFailure(err))
			var unknown *canton.SubmissionOutcomeUnknownError
			assert.False(t, errors.As(err, &unknown))
		})
	}

	for name, tc := range map[string]struct {
		answer http.HandlerFunc
		code   string
	}{
		"a dropped connection":             {dropConnection, CodeTransportError},
		"an unreadable answer":             {ok(`{"updateId":`), CodeTransportError},
		"a null answer":                    {ok(`null`), CodeInvalidResponse},
		"an updateId that is not a string": {ok(`{"updateId":5}`), CodeInvalidResponse},
	} {
		t.Run(name+" is an unknown outcome", func(t *testing.T) {
			_, _, err := execute(t, withExecute(tc.answer))
			unknown := requireUnknown(t, err)
			assert.False(t, unknown.Duplicate)
			requireCode(t, unknown.Cause, tc.code)
		})
	}

	t.Run("a timeout is an unknown outcome", func(t *testing.T) {
		srv := newFakeServer(t, withExecute(hang).serve)
		c := NewClient(Config{ParticipantURL: srv.URL, Timeout: 100 * time.Millisecond})
		_, err := c.ExecuteSubmission(ctx, req)
		unknown := requireUnknown(t, err)
		requireCode(t, unknown.Cause, CodeTimeout)
		assert.True(t, strings.HasPrefix(err.Error(), "interactive submission accepted but its outcome could not be read: POST /v2/interactive-submission/execute aborted after 100ms"), err.Error())
	})

	t.Run("a failed ledger end is returned as is and nothing is submitted", func(t *testing.T) {
		_, srv, err := execute(t, routes{
			"GET /v2/state/ledger-end":                reply(http.StatusServiceUnavailable, ""),
			"POST /v2/interactive-submission/execute": ok(`{"updateId":"1220-u"}`),
		})
		assert.Equal(t, http.StatusServiceUnavailable, requireCode(t, err, CodeHTTPError).Status)
		assert.True(t, IsLedgerFailure(err))
		var unknown *canton.SubmissionOutcomeUnknownError
		assert.False(t, errors.As(err, &unknown))
		assert.Empty(t, srv.to("/v2/interactive-submission/execute"))
	})

	withCompletions := func(answer string, completions http.HandlerFunc) routes {
		rt := withExecute(ok(answer))
		rt["POST /v2/commands/completions"] = completions
		return rt
	}
	settled := completionsReply(`{"submissionId":"x402-settle-ab","updateId":"1220-polled"}`)

	for _, answer := range []string{`{}`, `{"updateId":""}`, `{"updateId":null}`, `{"updateId":0}`, `{"updateId":false}`, `[]`, `"x"`} {
		t.Run("the answer "+answer+" polls the completion from the offset read before", func(t *testing.T) {
			id, srv, err := execute(t, withCompletions(answer, settled))
			require.NoError(t, err)
			assert.Equal(t, "1220-polled", id)
			completions := srv.to("/v2/commands/completions")
			require.Len(t, completions, 1)
			assert.Equal(t, `{"userId":"user-1","parties":["`+testParty+`"],"beginExclusive":42}`, string(completions[0].Body))
		})
	}

	t.Run("a rejecting completion is a definite rejection", func(t *testing.T) {
		_, _, err := execute(t, withCompletions(`{}`, completionsReply(`{"submissionId":"x402-settle-ab","status":{"code":9,"message":"no"}}`)))
		e := requireCode(t, err, CodeSubmissionFailed)
		assert.Equal(t, "interactive submission rejected: no", e.Message)
		var unknown *canton.SubmissionOutcomeUnknownError
		assert.False(t, errors.As(err, &unknown))
	})

	t.Run("a poll ended by cancellation is an unknown outcome", func(t *testing.T) {
		srv := newFakeServer(t, withCompletions(`{}`, completionsReply()).serve)
		c, _ := newTestClient(t, srv.URL)
		c.sleep = func(context.Context, time.Duration) error { return context.Canceled }
		_, err := c.ExecuteSubmission(ctx, req)
		unknown := requireUnknown(t, err)
		assert.False(t, unknown.Duplicate)
		assert.ErrorIs(t, err, context.Canceled)
	})

	for name, tc := range map[string]struct {
		completions http.HandlerFunc
		duplicate   bool
		cause       string
	}{
		"a duplicate completion":   {completionsReply(`{"submissionId":"x402-settle-ab","status":{"code":6}}`), true, CodeDuplicateSubmission},
		"an unreadable completion": {completionsReply(`{"submissionId":"x402-settle-ab","status":{"code":0}}`), false, CodeInvalidResponse},
		"no completion in time":    {completionsReply(), false, CodeInvalidResponse},
	} {
		t.Run(name+" is an unknown outcome", func(t *testing.T) {
			_, _, err := execute(t, withCompletions(`{}`, tc.completions))
			unknown := requireUnknown(t, err)
			assert.Equal(t, tc.duplicate, unknown.Duplicate)
			requireCode(t, unknown.Cause, tc.cause)
		})
	}
}

func TestLookupSubmission(t *testing.T) {
	ctx := context.Background()
	req := canton.LookupSubmissionRequest{Payer: testParty, SubmissionID: "s", PreparedTxHash: "ab", BeginOffset: 5}
	following := ok(`{"connectedSynchronizers":[{"synchronizerId":"` + testSync + `"}]}`)
	notFollowing := ok(`{"connectedSynchronizers":[]}`)
	noUpdates := ok(`[]`)
	byHash := ok(`[` + updateTx("ab", "1220-by-hash") + `]`)
	absent := completionsReply()
	seen := ok("[" + checkpointEntry(testSync, "2026-12-25T02:45:51.413722Z") + "]")
	duplicate := completionsReply(`{"submissionId":"s","status":{"code":6,"message":"dup"}}`)
	lookup := func(t *testing.T, completions, updates, connected http.HandlerFunc) (canton.SubmissionLookup, *fakeServer) {
		t.Helper()
		srv := newFakeServer(t, routes{
			"POST /v2/commands/completions":         completions,
			"GET /v2/state/ledger-end":              ok(`{"offset": 30}`),
			"POST /v2/updates":                      updates,
			"GET /v2/state/connected-synchronizers": connected,
		}.serve)
		c, _ := newTestClient(t, srv.URL)
		return c.LookupSubmission(ctx, req), srv
	}

	for name, tc := range map[string]struct {
		completions, updates, connected http.HandlerFunc
		want                            canton.SubmissionLookup
	}{
		"a settled completion is committed": {completionsReply(`{"submissionId":"s","updateId":"1220-c"}`), noUpdates, following,
			canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-c"}},
		"a rejecting completion is rejected": {completionsReply(`{"submissionId":"s","status":{"code":9,"message":"no"}}`), noUpdates, following,
			canton.SubmissionLookup{Status: canton.SubmissionRejected}},
		"an unreadable completion is unknown": {completionsReply(`{"submissionId":"s","status":{"code":"X"}}`), noUpdates, following,
			canton.SubmissionLookup{Status: canton.SubmissionUnknown}},
		"the hash on the ledger is committed":                      {absent, byHash, following, canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-by-hash"}},
		"a duplicate completion still searches by hash":            {duplicate, byHash, following, canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: "1220-by-hash"}},
		"a duplicate with no transaction is unknown, never absent": {duplicate, noUpdates, following, canton.SubmissionLookup{Status: canton.SubmissionUnknown}},
		"nowhere on a participant following the payer is absent":   {absent, noUpdates, following, canton.SubmissionLookup{Status: canton.SubmissionAbsent}},
		"an absence says how far the participant has seen":         {seen, noUpdates, following, canton.SubmissionLookup{Status: canton.SubmissionAbsent, AbsentUntilMs: 1798166751413}},
		"a miss on a participant not following it is unknown":      {seen, noUpdates, notFollowing, canton.SubmissionLookup{Status: canton.SubmissionUnknown}},
		"a failed read of the synchronizers is unknown":            {absent, noUpdates, reply(http.StatusForbidden, ""), canton.SubmissionLookup{Status: canton.SubmissionUnknown}},
		"a failed update read is unknown":                          {absent, reply(http.StatusServiceUnavailable, ""), following, canton.SubmissionLookup{Status: canton.SubmissionUnknown}},
		"an unreadable update list is unknown":                     {absent, ok(`{}`), following, canton.SubmissionLookup{Status: canton.SubmissionUnknown}},
		"an unreadable completion stream reads as no completion":   {reply(http.StatusInternalServerError, ""), noUpdates, following, canton.SubmissionLookup{Status: canton.SubmissionAbsent}},
	} {
		t.Run(name, func(t *testing.T) {
			got, _ := lookup(t, tc.completions, tc.updates, tc.connected)
			assert.Equal(t, tc.want, got)
		})
	}

	t.Run("a settled completion reads nothing else", func(t *testing.T) {
		_, srv := lookup(t, completionsReply(`{"submissionId":"s","updateId":"1220-c"}`), noUpdates, following)
		assert.Len(t, srv.recorded(), 1)
	})

	t.Run("searches the payer's transactions from the offset read before submitting", func(t *testing.T) {
		_, srv := lookup(t, absent, byHash, following)
		completions := srv.to("/v2/commands/completions")
		require.Len(t, completions, 1)
		assert.Equal(t, `{"userId":"user-1","parties":["`+testParty+`"],"beginExclusive":5}`, string(completions[0].Body))
		updates := srv.to("/v2/updates")
		require.Len(t, updates, 1)
		assert.Contains(t, string(updates[0].Body), `"beginExclusive":5`)
		assert.Contains(t, string(updates[0].Body), `"endInclusive":30`)
	})

	t.Run("a failed ledger end is unknown", func(t *testing.T) {
		srv := newFakeServer(t, routes{
			"POST /v2/commands/completions": absent,
			"GET /v2/state/ledger-end":      reply(http.StatusBadGateway, ""),
		}.serve)
		c, _ := newTestClient(t, srv.URL)
		assert.Equal(t, canton.SubmissionLookup{Status: canton.SubmissionUnknown}, c.LookupSubmission(ctx, req))
	})
}

func TestRefusalClassification(t *testing.T) {
	for status, want := range map[int][2]bool{ // {definite at execute, not about the transaction}
		400: {true, false}, 401: {true, true}, 403: {true, true}, 404: {true, true}, 413: {true, false},
		422: {true, false}, 429: {true, true}, 408: {false, true}, 409: {false, true}, 418: {false, true},
		499: {false, true}, 500: {false, true}, 503: {false, true},
	} {
		err := &Error{Code: CodeHTTPError, Status: status}
		assert.Equal(t, want[0], isDefiniteExecuteRefusal(err), status)
		assert.Equal(t, want[1], IsLedgerFailure(err), status)
		assert.Equal(t, want[1], IsLedgerFailure(fmt.Errorf("relay: %w", err)), status)
	}
	for _, tc := range []struct {
		err     error
		failure bool
	}{
		{nil, false},
		{errors.New("boom"), false},
		{&Error{Code: CodeSubmissionFailed}, false},
		{&Error{Code: CodeTimeout}, true},
		{&Error{Code: CodeTransportError, Status: 401}, true},
		{&Error{Code: CodeInvalidResponse}, true},
	} {
		assert.False(t, isDefiniteExecuteRefusal(tc.err), "%v", tc.err)
		assert.Equal(t, tc.failure, IsLedgerFailure(tc.err), "%v", tc.err)
	}
}
