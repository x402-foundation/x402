package ledger

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

const (
	testParty = "payer::1220aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	testSync  = "global-domain::1220sync"
	testUser  = "user-1"
)

// recordedRequest is a request as it reached the server.
type recordedRequest struct {
	Method string
	URI    string
	Header http.Header
	Body   []byte
}

// fakeServer serves a handler and records every request.
type fakeServer struct {
	*httptest.Server
	mu       sync.Mutex
	requests []recordedRequest
}

func newFakeServer(t *testing.T, handler http.HandlerFunc) *fakeServer {
	t.Helper()
	f := &fakeServer{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		f.requests = append(f.requests, recordedRequest{Method: r.Method, URI: r.RequestURI, Header: r.Header.Clone(), Body: body})
		f.mu.Unlock()
		r.Body = io.NopCloser(bytes.NewReader(body))
		handler(w, r)
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeServer) recorded() []recordedRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]recordedRequest(nil), f.requests...)
}

// to returns the recorded requests whose URI starts with prefix.
func (f *fakeServer) to(prefix string) []recordedRequest {
	var out []recordedRequest
	for _, r := range f.recorded() {
		if strings.HasPrefix(r.URI, prefix) {
			out = append(out, r)
		}
	}
	return out
}

// routes answers by "METHOD path", the path as sent.
type routes map[string]http.HandlerFunc

func (rt routes) serve(w http.ResponseWriter, r *http.Request) {
	key := r.Method + " " + r.URL.EscapedPath()
	h, ok := rt[key]
	if !ok {
		http.Error(w, "no route "+key, http.StatusNotFound)
		return
	}
	h(w, r)
}

func reply(status int, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
}

func ok(body string) http.HandlerFunc { return reply(http.StatusOK, body) }

// sequence answers with each handler in turn; the last one repeats.
func sequence(handlers ...http.HandlerFunc) http.HandlerFunc {
	var mu sync.Mutex
	i := 0
	return func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		h := handlers[min(i, len(handlers)-1)]
		i++
		mu.Unlock()
		h(w, r)
	}
}

// hang never answers; the request ends when the client gives up.
func hang(_ http.ResponseWriter, r *http.Request) {
	<-r.Context().Done()
}

// dropConnection closes the connection without an answer.
func dropConnection(w http.ResponseWriter, _ *http.Request) {
	conn, _, err := w.(http.Hijacker).Hijack()
	if err == nil {
		_ = conn.Close()
	}
}

// newTestClient is a client of url whose pauses are recorded instead of slept.
func newTestClient(t *testing.T, url string) (*Client, *[]time.Duration) {
	t.Helper()
	c := NewClient(Config{ParticipantURL: url, Token: "LEDGER", UserID: testUser, SynchronizerID: testSync})
	c.readWindow = 300 * time.Millisecond
	pauses := &[]time.Duration{}
	c.sleep = func(ctx context.Context, d time.Duration) error {
		*pauses = append(*pauses, d)
		return ctx.Err()
	}
	return c, pauses
}

// requireCode asserts err is an *Error with code.
func requireCode(t *testing.T, err error, code string) *Error {
	t.Helper()
	var e *Error
	require.True(t, errors.As(err, &e), "want *Error, got %T: %v", err, err)
	require.Equal(t, code, e.Code, e.Message)
	return e
}

// completionsReply is a completion stream with the given completion values.
func completionsReply(values ...string) http.HandlerFunc {
	items := make([]string, len(values))
	for i, v := range values {
		items[i] = `{"completionResponse":{"Completion":{"value":` + v + `}}}`
	}
	return ok("[" + strings.Join(items, ",") + "]")
}
