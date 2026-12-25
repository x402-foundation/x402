package ledger

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestClassifyCompletion(t *testing.T) {
	settled := completion{kind: completionSettled, updateID: "1220-u"}
	malformed := completion{kind: completionMalformed, message: "completion carries no updateId or a non-numeric status"}
	rejected := func(message string) completion { return completion{kind: completionRejected, message: message} }
	duplicate := func(message string) completion { return completion{kind: completionDuplicate, message: message} }
	for name, tc := range map[string]struct {
		value string
		want  completion
	}{
		"OK code with an updateId":            {`{"updateId":"1220-u","status":{"code":0}}`, settled},
		"empty status with an updateId":       {`{"updateId":"1220-u","status":{}}`, settled},
		"no status with an updateId":          {`{"updateId":"1220-u"}`, settled},
		"null code with an updateId":          {`{"updateId":"1220-u","status":{"code":null}}`, settled},
		"negative zero code":                  {`{"updateId":"1220-u","status":{"code":-0}}`, settled},
		"a status that is not an object":      {`{"updateId":"1220-u","status":5}`, settled},
		"empty status without an updateId":    {`{"status":{}}`, malformed},
		"OK code without an updateId":         {`{"status":{"code":0}}`, malformed},
		"an empty updateId":                   {`{"updateId":"","status":{"code":0}}`, malformed},
		"an updateId that is not a string":    {`{"updateId":5}`, malformed},
		"a non-numeric code":                  {`{"updateId":"1220-u","status":{"code":"ABORTED"}}`, malformed},
		"a boolean code":                      {`{"updateId":"1220-u","status":{"code":true}}`, malformed},
		"a fractional code":                   {`{"status":{"code":9.5}}`, malformed},
		"an infinite code":                    {`{"status":{"code":1e400}}`, malformed},
		"ALREADY_EXISTS":                      {`{"status":{"code":6,"message":"dup"}}`, duplicate("dup")},
		"ALREADY_EXISTS written 6.0":          {`{"status":{"code":6.0}}`, duplicate("status 6")},
		"a non-zero code":                     {`{"status":{"code":9,"message":"no"}}`, rejected("no")},
		"a non-zero code without a message":   {`{"status":{"code":9}}`, rejected("status 9")},
		"a non-zero code with an empty one":   {`{"status":{"code":9,"message":""}}`, rejected("status 9")},
		"a non-zero code with an updateId":    {`{"updateId":"1220-u","status":{"code":3,"message":"m"}}`, rejected("m")},
		"a negative code":                     {`{"status":{"code":-2}}`, rejected("status -2")},
		"a large code":                        {`{"status":{"code":1e21}}`, rejected("status 1e+21")},
		"keys in another letter case":         {`{"UpdateId":"1220-u","Status":{"Code":9}}`, malformed},
		"the last of duplicate statuses wins": {`{"updateId":"1220-u","status":{"code":9},"status":{"message":"x"}}`, settled},
	} {
		t.Run(name, func(t *testing.T) {
			v, err := parseJSON([]byte(tc.value))
			require.NoError(t, err)
			assert.Equal(t, tc.want, classifyCompletion(v))
		})
	}
}

func completionEntry(value string) string {
	return `{"completionResponse":{"Completion":{"value":` + value + `}}}`
}

func TestParseCompletions(t *testing.T) {
	a, b := completionEntry(`{"submissionId":"a"}`), completionEntry(`{"submissionId":"b"}`)
	for name, tc := range map[string]struct {
		stream string
		want   int
	}{
		"a whole array":                            {"[" + a + "," + b + "]", 2},
		"cut after a comma":                        {"[" + a + ",", 1},
		"cut after a comma and spaces":             {"[" + a + ", \n", 1},
		"cut after an element":                     {"[" + a, 1},
		"cut inside an element":                    {"[" + a + `,{"completionResponse":{"Compl`, 0},
		"two commas at the cut":                    {"[" + a + ",,", 0},
		"wrapped in JavaScript whitespace":         {string(rune(0xFEFF)) + "\u00a0 [" + a + "]\u2028\u3000", 1},
		"NEL is not JavaScript whitespace":         {"\u0085[" + a + "]", 0},
		"not an array":                             {`{"error":"x"}`, 0},
		"empty":                                    {"", 0},
		"an empty array":                           {"[]", 0},
		"just the opening bracket":                 {"[", 0},
		"a null entry voids the read":              {"[" + a + ",null]", 0},
		"entries without a completion are skipped": {`[{"completionResponse":{"OffsetCheckpoint":{}}},1,"s",[],` + a + "]", 1},
		"falsy completions are skipped":            {"[" + completionEntry("0") + "," + completionEntry(`""`) + "," + completionEntry("false") + "]", 0},
		"truthy non-objects are kept":              {"[" + completionEntry("1") + "," + completionEntry(`"x"`) + "]", 2},
	} {
		t.Run(name, func(t *testing.T) {
			assert.Len(t, parseCompletions([]byte(tc.stream), testSync).values, tc.want)
		})
	}
}

func checkpointEntry(synchronizerID, recordTime string) string {
	return `{"completionResponse":{"OffsetCheckpoint":{"value":{"offset":7,"synchronizerTimes":[{"synchronizerId":"other::1220","recordTime":"2026-12-25T09:00:00Z"},` +
		`{"synchronizerId":"` + synchronizerID + `","recordTime":"` + recordTime + `"}]}}}}`
}

func TestParseCompletionsReadsHowFarTheParticipantHasSeen(t *testing.T) {
	const seen = 1798166751413
	entry, checkpoint := completionEntry(`{"submissionId":"a"}`), checkpointEntry(testSync, "2026-12-25T02:45:51.413722Z")
	for name, tc := range map[string]struct {
		stream string
		want   int64
	}{
		"the checkpoint of the synchronizer":    {"[" + entry + "," + checkpoint + "]", seen},
		"a stream cut after it":                 {"[" + checkpoint + ",", seen},
		"the last of several":                   {"[" + checkpointEntry(testSync, "2026-12-25T02:45:00Z") + "," + checkpoint + "]", seen},
		"kept over a later unusable one":        {"[" + checkpoint + "," + checkpointEntry("other::1221", "2026-12-25T02:46:00Z") + "]", seen},
		"none":                                  {"[" + entry + "]", 0},
		"another synchronizer":                  {"[" + checkpointEntry("other::1221", "2026-12-25T02:45:51Z") + "]", 0},
		"a time that does not parse":            {"[" + checkpointEntry(testSync, "yesterday") + "]", 0},
		"a checkpoint without times":            {`[{"completionResponse":{"OffsetCheckpoint":{"value":{"offset":7,"synchronizerTimes":[]}}}}]`, 0},
		"an unreadable stream has seen nothing": {"[" + checkpoint + ",null]", 0},
	} {
		t.Run(name, func(t *testing.T) {
			assert.Equal(t, tc.want, parseCompletions([]byte(tc.stream), testSync).seenUntilMs)
		})
	}
}

// streamCutAt is a completion stream whose first n bytes end with a comma,
// starting with the completion value and ending with a completion for "late".
func streamCutAt(t *testing.T, n int, value string) string {
	t.Helper()
	const head, tail = `{"completionResponse":{"Checkpoint":{"f":"`, `"}}},`
	base := len(head) + len(tail)
	var b strings.Builder
	b.WriteString("[" + completionEntry(value) + ",")
	for {
		rest := n - b.Len()
		require.GreaterOrEqual(t, rest, base)
		if rest >= 2*base+1000 {
			b.WriteString(head + strings.Repeat("x", 1000) + tail)
			continue
		}
		b.WriteString(head + strings.Repeat("x", rest-base) + tail)
		break
	}
	require.Equal(t, n, b.Len())
	b.WriteString(completionEntry(`{"submissionId":"late","updateId":"1220-late"}`) + "]")
	return b.String()
}

func TestReadCompletions(t *testing.T) {
	ctx := context.Background()
	settledS := `{"submissionId":"s","updateId":"1220-u"}`
	find := func(t *testing.T, handler http.HandlerFunc, submissionID string) (completion, *fakeServer) {
		t.Helper()
		srv := newFakeServer(t, handler)
		c, _ := newTestClient(t, srv.URL)
		return c.readCompletions(ctx, testParty, 12).find(submissionID), srv
	}

	t.Run("reads the party's completions after the offset", func(t *testing.T) {
		found, srv := find(t, completionsReply(settledS), "s")
		assert.Equal(t, completion{kind: completionSettled, updateID: "1220-u"}, found)
		req := srv.recorded()[0]
		assert.Equal(t, http.MethodPost, req.Method)
		assert.Equal(t, "/v2/commands/completions", req.URI)
		assert.Equal(t, "Bearer LEDGER", req.Header.Get("Authorization"))
		assert.Equal(t, "application/json", req.Header.Get("Content-Type"))
		assert.Equal(t, `{"userId":"user-1","parties":["`+testParty+`"],"beginExclusive":12}`, string(req.Body))
	})

	t.Run("the first completion of the submission decides", func(t *testing.T) {
		found, _ := find(t, completionsReply(
			`{"submissionId":"other","status":{"code":9}}`,
			`{"submissionId":"s","status":{"code":9,"message":"first"}}`,
			settledS,
		), "s")
		assert.Equal(t, completion{kind: completionRejected, message: "first"}, found)
	})

	for name, handler := range map[string]http.HandlerFunc{
		"no completion of the submission": completionsReply(`{"submissionId":"other","updateId":"1220-o"}`),
		"a non-2xx answer":                reply(http.StatusInternalServerError, "["+completionEntry(settledS)+"]"),
		"a 204 answer":                    reply(http.StatusNoContent, ""),
		"a dropped connection":            dropConnection,
		"an answer that is not an array":  ok(`{"completions":[]}`),
	} {
		t.Run(name+" is absent", func(t *testing.T) {
			found, _ := find(t, handler, "s")
			assert.Equal(t, completionAbsent, found.kind)
		})
	}

	t.Run("a failing token provider is absent and sends nothing", func(t *testing.T) {
		srv := newFakeServer(t, completionsReply(settledS))
		c, _ := newTestClient(t, srv.URL)
		c.cfg.TokenProvider = func(context.Context) (string, error) { return "", errors.New("oidc down") }
		assert.Equal(t, completionAbsent, c.readCompletions(ctx, testParty, 0).find("s").kind)
		assert.Empty(t, srv.recorded())
	})

	t.Run("a stream left open is read until the window ends", func(t *testing.T) {
		start := time.Now()
		found, _ := find(t, func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte("[" + completionEntry(settledS) + ","))
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		}, "s")
		assert.Equal(t, completion{kind: completionSettled, updateID: "1220-u"}, found)
		assert.GreaterOrEqual(t, time.Since(start), 300*time.Millisecond)
	})

	t.Run("a stream cut inside an element at the window end is absent", func(t *testing.T) {
		found, _ := find(t, func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte("[" + completionEntry(settledS) + `,{"completionResponse":`))
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		}, "s")
		assert.Equal(t, completionAbsent, found.kind)
	})

	t.Run("reads at most 500,001 bytes", func(t *testing.T) {
		found, _ := find(t, ok(streamCutAt(t, completionsMaxBytes+1, settledS)), "s")
		assert.Equal(t, completion{kind: completionSettled, updateID: "1220-u"}, found, "a cut right after a comma parses")

		found, _ = find(t, ok(streamCutAt(t, completionsMaxBytes, settledS)), "s")
		assert.Equal(t, completionAbsent, found.kind, "the 500,001st byte opens the next element")
	})

	t.Run("a completion beyond the read limit is not seen", func(t *testing.T) {
		found, _ := find(t, ok(streamCutAt(t, 1000, settledS)), "late")
		assert.Equal(t, completionSettled, found.kind)

		found, _ = find(t, ok(streamCutAt(t, 600_000, settledS)), "late")
		assert.Equal(t, completionAbsent, found.kind)
	})
}

func TestPollCompletionUpdateID(t *testing.T) {
	ctx := context.Background()
	poll := func(t *testing.T, ctx context.Context, handler http.HandlerFunc) (string, []time.Duration, *fakeServer, error) {
		t.Helper()
		srv := newFakeServer(t, handler)
		c, pauses := newTestClient(t, srv.URL)
		id, err := c.pollCompletionUpdateID(ctx, testParty, "s", 12)
		return id, *pauses, srv, err
	}

	t.Run("returns the updateId once its completion arrives", func(t *testing.T) {
		id, pauses, srv, err := poll(t, ctx, sequence(
			completionsReply(),
			reply(http.StatusInternalServerError, ""),
			completionsReply(`{"submissionId":"s","updateId":"1220-u"}`),
		))
		require.NoError(t, err)
		assert.Equal(t, "1220-u", id)
		assert.Len(t, srv.recorded(), 3)
		assert.Equal(t, []time.Duration{completionPollPause, completionPollPause}, pauses)
	})

	t.Run("gives up after 20 reads, pausing 600 ms after each", func(t *testing.T) {
		_, pauses, srv, err := poll(t, ctx, completionsReply())
		e := requireCode(t, err, CodeInvalidResponse)
		assert.Equal(t, "no completion for submissionId within timeout", e.Message)
		assert.Len(t, srv.recorded(), 20)
		assert.Len(t, pauses, 20)
		assert.Equal(t, 600*time.Millisecond, pauses[0])
	})

	for name, tc := range map[string]struct {
		value   string
		code    string
		message string
	}{
		"a rejection":           {`{"submissionId":"s","status":{"code":9,"message":"no"}}`, CodeSubmissionFailed, "interactive submission rejected: no"},
		"a duplicate":           {`{"submissionId":"s","status":{"code":6,"message":"dup"}}`, CodeDuplicateSubmission, "duplicate submission: dup"},
		"an unreadable outcome": {`{"submissionId":"s","status":{"code":0}}`, CodeInvalidResponse, "unreadable completion: completion carries no updateId or a non-numeric status"},
	} {
		t.Run(name+" ends the poll", func(t *testing.T) {
			_, pauses, _, err := poll(t, ctx, completionsReply(tc.value))
			e := requireCode(t, err, tc.code)
			assert.Equal(t, tc.message, e.Message)
			assert.Empty(t, pauses)
		})
	}

	t.Run("a cancelled context ends the poll", func(t *testing.T) {
		cancelled, cancel := context.WithCancel(ctx)
		cancel()
		_, pauses, srv, err := poll(t, cancelled, completionsReply())
		assert.ErrorIs(t, err, context.Canceled)
		assert.Len(t, pauses, 1)
		assert.Empty(t, srv.recorded())
	})
}
