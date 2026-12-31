package ledger

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	completionsReadWindow  = 2 * time.Second
	completionsMaxBytes    = 500_000
	completionPollAttempts = 20
	completionPollPause    = 600 * time.Millisecond
	// grpcAlreadyExists is the status of a command the participant already accepted.
	grpcAlreadyExists = 6
)

type completionKind int

const (
	completionAbsent completionKind = iota
	completionSettled
	completionRejected
	completionDuplicate
	completionMalformed
)

type completion struct {
	kind     completionKind
	updateID string
	message  string
}

type completionsBody struct {
	UserID         string   `json:"userId"`
	Parties        []string `json:"parties"`
	BeginExclusive int64    `json:"beginExclusive"`
}

// completions is one read of a party's completion stream.
type completions struct {
	values []any
	// seenUntilMs is the record time that the participant had seen of the
	// synchronizer, from the last checkpoint of the stream. Zero without one.
	seenUntilMs int64
}

// readCompletions reads party's completions after beginExclusive. The stream
// may stay open, so what arrived within the read window (at most 500 KB) is
// parsed; any failure reads as no completions.
func (c *Client) readCompletions(ctx context.Context, party string, beginExclusive int64) completions {
	ctx, cancel := context.WithTimeout(ctx, c.readWindow)
	defer cancel()
	req, err := newRequest(ctx, http.MethodPost, c.cfg.ParticipantURL+"/v2/commands/completions",
		completionsBody{UserID: c.cfg.UserID, Parties: []string{party}, BeginExclusive: beginExclusive}, c.headers)
	if err != nil {
		return completions{}
	}
	resp, err := c.transport.client.Do(req)
	if err != nil {
		return completions{}
	}
	defer resp.Body.Close()
	if !isSuccess(resp.StatusCode) {
		return completions{}
	}
	// A read cut short by the window keeps what arrived.
	buf, _ := io.ReadAll(io.LimitReader(resp.Body, completionsMaxBytes+1))
	return parseCompletions(buf, c.cfg.SynchronizerID)
}

// parseCompletions reads a completion array that may be cut short: a trailing
// comma is dropped and the array closed. Anything unreadable is no completions.
func parseCompletions(buf []byte, synchronizerID string) completions {
	s := jsTrim(string(buf))
	if !strings.HasPrefix(s, "[") {
		return completions{}
	}
	if !strings.HasSuffix(s, "]") {
		s = strings.TrimSuffix(s, ",") + "]"
	}
	v, err := parseJSON([]byte(s))
	if err != nil {
		return completions{}
	}
	entries, _ := v.([]any)
	var out completions
	for _, e := range entries {
		if e == nil {
			return completions{}
		}
		response := get(e, "completionResponse")
		if value := get(get(response, "Completion"), "value"); truthy(value) {
			out.values = append(out.values, value)
		}
		if seen := checkpointMs(get(get(response, "OffsetCheckpoint"), "value"), synchronizerID); seen != 0 {
			out.seenUntilMs = seen
		}
	}
	return out
}

// checkpointMs is the record time a checkpoint carries for synchronizerID,
// zero when it carries none.
func checkpointMs(checkpoint any, synchronizerID string) int64 {
	times, _ := get(checkpoint, "synchronizerTimes").([]any)
	for _, t := range times {
		recordTime, _ := get(t, "recordTime").(string)
		if seen, err := time.Parse(time.RFC3339, recordTime); err == nil && get(t, "synchronizerId") == synchronizerID {
			return seen.UnixMilli()
		}
	}
	return 0
}

// find returns the outcome of submissionID: the first completion carrying it
// decides.
func (r completions) find(submissionID string) completion {
	for _, v := range r.values {
		if get(v, "submissionId") == submissionID {
			return classifyCompletion(v)
		}
	}
	return completion{kind: completionAbsent}
}

// classifyCompletion reads one completion. proto3 JSON omits a zero code, so a
// missing status or code is OK; a rejection needs a non-zero integer code, and
// success needs OK and the updateId.
func classifyCompletion(v any) completion {
	status := get(v, "status")
	code := get(status, "code")
	if code == nil {
		code = json.Number("0")
	}
	n, isNumber := jsNumber(code)
	if isNumber && isInteger(n) && n != 0 {
		message, _ := get(status, "message").(string)
		if message == "" {
			message = "status " + jsNumberString(n)
		}
		// ALREADY_EXISTS: an earlier relay was accepted and may have committed.
		if n == grpcAlreadyExists {
			return completion{kind: completionDuplicate, message: message}
		}
		return completion{kind: completionRejected, message: message}
	}
	if updateID, ok := get(v, "updateId").(string); isNumber && n == 0 && ok && updateID != "" {
		return completion{kind: completionSettled, updateID: updateID}
	}
	return completion{kind: completionMalformed, message: "completion carries no updateId or a non-numeric status"}
}

// pollCompletionUpdateID polls the completion stream for the updateId of a
// submission whose /execute answered without one.
func (c *Client) pollCompletionUpdateID(ctx context.Context, party, submissionID string, beginExclusive int64) (string, error) {
	for range completionPollAttempts {
		found := c.readCompletions(ctx, party, beginExclusive).find(submissionID)
		switch found.kind {
		case completionSettled:
			return found.updateID, nil
		case completionRejected:
			return "", &Error{Code: CodeSubmissionFailed, Message: "interactive submission rejected: " + found.message}
		case completionDuplicate:
			return "", &Error{Code: CodeDuplicateSubmission, Message: "duplicate submission: " + found.message}
		case completionMalformed:
			return "", invalidResponse("unreadable completion: " + found.message)
		}
		if err := c.sleep(ctx, completionPollPause); err != nil {
			return "", err
		}
	}
	return "", invalidResponse("no completion for submissionId within timeout")
}
