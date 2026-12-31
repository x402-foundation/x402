package ledger

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

const (
	defaultTimeout = 10 * time.Second
	// An error body is read up to 16 KiB and kept to 1024 UTF-16 code units.
	errorBodyMaxUnits  = 1024
	errorBodyReadLimit = 16 << 10
)

// TokenProvider returns the bearer token for one request.
type TokenProvider func(ctx context.Context) (string, error)

func bearer(ctx context.Context, token string, provider TokenProvider) (string, error) {
	if provider != nil {
		return provider(ctx)
	}
	return token, nil
}

// headerFunc sets the headers of one request; an error fails the request.
type headerFunc func(ctx context.Context, h http.Header) error

type transport struct {
	client  *http.Client
	timeout time.Duration
}

func newTransport(client *http.Client, timeout time.Duration) transport {
	if client == nil {
		client = http.DefaultClient
	}
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	// A redirect would send the request, and maybe the token, to another host.
	direct := *client
	direct.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return transport{client: &direct, timeout: timeout}
}

// do sends one request within the transport timeout and returns the parsed
// body of a 2xx answer. A non-2xx answer is HTTP_ERROR, the deadline TIMEOUT,
// anything else (token, connection, unreadable body) TRANSPORT_ERROR.
func (t transport) do(ctx context.Context, method, base, path string, body any, headers headerFunc) (any, error) {
	ctx, cancel := context.WithTimeout(ctx, t.timeout)
	defer cancel()
	failed := func(err error) error {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return &Error{Code: CodeTimeout, Message: fmt.Sprintf("%s %s aborted after %dms", method, path, t.timeout.Milliseconds()), Err: err}
		}
		return transportError(method, path, err)
	}
	req, err := newRequest(ctx, method, base+path, body, headers)
	if err != nil {
		return nil, transportError(method, path, err)
	}
	resp, err := t.client.Do(req)
	if err != nil {
		return nil, failed(err)
	}
	defer resp.Body.Close()
	if !isSuccess(resp.StatusCode) {
		body := readErrorBody(resp.Body)
		return nil, &Error{
			Code:         CodeHTTPError,
			Message:      fmt.Sprintf("%s %s returned HTTP %d", method, path, resp.StatusCode),
			Status:       resp.StatusCode,
			LedgerCode:   ledgerCode(body),
			ResponseBody: truncateUTF16(body, errorBodyMaxUnits),
		}
	}
	const maxResponseBytes = 64 << 20 // defense in depth: a ledger or Scan JSON response is far smaller
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, failed(err)
	}
	if int64(len(raw)) > maxResponseBytes {
		return nil, &Error{Code: CodeInvalidResponse, Message: fmt.Sprintf("%s %s response exceeds %d bytes", method, path, maxResponseBytes)}
	}
	v, err := parseJSON(raw)
	if err != nil {
		return nil, transportError(method, path, err)
	}
	return v, nil
}

func transportError(method, path string, err error) *Error {
	return &Error{Code: CodeTransportError, Message: fmt.Sprintf("%s %s failed: %v", method, path, err), Err: err}
}

// newRequest builds a request with a JSON body (none when body is nil).
func newRequest(ctx context.Context, method, url string, body any, headers headerFunc) (*http.Request, error) {
	h := http.Header{}
	if err := headers(ctx, h); err != nil {
		return nil, err
	}
	var r io.Reader
	if body != nil {
		b, err := encodeJSON(body)
		if err != nil {
			return nil, err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, r)
	if err != nil {
		return nil, err
	}
	req.Header = h
	return req, nil
}

func isSuccess(status int) bool {
	return status >= 200 && status <= 299
}

// readErrorBody reads the start of an error response; a failed read keeps nothing.
func readErrorBody(r io.Reader) string {
	b, err := io.ReadAll(io.LimitReader(r, errorBodyReadLimit))
	if err != nil {
		return ""
	}
	return string(bytes.TrimPrefix(b, utf8BOM))
}

// ledgerCode is the error id in a participant's error body, "" when it names none.
func ledgerCode(body string) string {
	v, err := parseJSON([]byte(body))
	if err != nil {
		return ""
	}
	code, _ := get(v, "code").(string)
	return code
}

func sleepContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
