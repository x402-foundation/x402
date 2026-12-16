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

// readCompletions reads party's completions after beginExclusive. The stream
// may stay open, so what arrived within the read window (at most 500 KB) is
// parsed; any failure reads as no completions.
func (c *Client) readCompletions(ctx context.Context, party string, beginExclusive int64) []any {
	ctx, cancel := context.WithTimeout(ctx, c.readWindow)
	defer cancel()
	req, err := newRequest(ctx, http.MethodPost, c.cfg.ParticipantURL+"/v2/commands/completions",
		completionsBody{UserID: c.cfg.UserID, Parties: []string{party}, BeginExclusive: beginExclusive}, c.headers)
	if err != nil {
		return nil
	}
	resp, err := c.transport.client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if !isSuccess(resp.StatusCode) {
		return nil
	}
	// A read cut short by the window keeps what arrived.
	buf, _ := io.ReadAll(io.LimitReader(resp.Body, completionsMaxBytes+1))
	return parseCompletions(buf)
}

// parseCompletions reads a completion array that may be cut short: a trailing
// comma is dropped and the array closed. Anything unreadable is no completions.
func parseCompletions(buf []byte) []any {
	s := jsTrim(string(buf))
	if !strings.HasPrefix(s, "[") {
		return nil
	}
	if !strings.HasSuffix(s, "]") {
		s = strings.TrimSuffix(s, ",") + "]"
	}
	v, err := parseJSON([]byte(s))
	if err != nil {
		return nil
	}
	entries, _ := v.([]any)
	var out []any
	for _, e := range entries {
		if e == nil {
			return nil
		}
		if value := get(get(get(e, "completionResponse"), "Completion"), "value"); truthy(value) {
			out = append(out, value)
		}
	}
	return out
}

// findCompletion is one pass over the completion stream for submissionID: the
// first completion carrying it decides.
func (c *Client) findCompletion(ctx context.Context, party, submissionID string, beginExclusive int64) completion {
	for _, v := range c.readCompletions(ctx, party, beginExclusive) {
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
		found := c.findCompletion(ctx, party, submissionID, beginExclusive)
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
