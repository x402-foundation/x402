package canton

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/stretchr/testify/require"
)

const (
	testPayer     = "payer::1220aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	testMerchant  = "merchant::1220bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	testAdmin     = "dso::1220cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	testRegistrar = "registrar::1220dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
	testSync      = "global-domain::1220sync"
	testUser      = "user-1"
	ledgerToken   = "LEDGER-SECRET"
)

// The four MainNet prepared transactions and their V2 hashes, shared with the
// prepared package.
const fixturesDir = "../../mechanisms/canton/prepared/testdata"

type fixture struct {
	File string `json:"file"`
	Hash string `json:"hash"`
	raw  []byte
}

func readFixtures(t *testing.T) []fixture {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(fixturesDir, "fixtures.json"))
	require.NoError(t, err)
	var set struct {
		Vectors []fixture `json:"vectors"`
	}
	require.NoError(t, json.Unmarshal(b, &set))
	require.Len(t, set.Vectors, 4)
	for i := range set.Vectors {
		b64, err := os.ReadFile(filepath.Join(fixturesDir, set.Vectors[i].File))
		require.NoError(t, err)
		set.Vectors[i].raw, err = base64.StdEncoding.DecodeString(strings.TrimSpace(string(b64)))
		require.NoError(t, err)
	}
	return set.Vectors
}

type testKey struct {
	pub ed25519.PublicKey
	pem string
}

func newTestKey(t *testing.T) testKey {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	require.NoError(t, err)
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	require.NoError(t, err)
	return testKey{pub: pub, pem: string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))}
}

// recordedRequest is a request as it reached the fake server.
type recordedRequest struct {
	Method string
	Path   string
	Header http.Header
	Body   []byte
}

// routes answers by "METHOD path", the path as sent.
type routes map[string]http.HandlerFunc

// fakeServer serves routes and records every request.
type fakeServer struct {
	*httptest.Server
	mu       sync.Mutex
	requests []recordedRequest
}

func newFakeServer(t *testing.T, rt routes) *fakeServer {
	t.Helper()
	f := &fakeServer{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		path := r.URL.EscapedPath()
		f.mu.Lock()
		f.requests = append(f.requests, recordedRequest{Method: r.Method, Path: path, Header: r.Header.Clone(), Body: body})
		f.mu.Unlock()
		h, ok := rt[r.Method+" "+path]
		if !ok {
			http.Error(w, "no route", http.StatusNotFound)
			return
		}
		h(w, r)
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeServer) recorded() []recordedRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]recordedRequest(nil), f.requests...)
}

// to returns the recorded requests whose path starts with prefix.
func (f *fakeServer) to(prefix string) []recordedRequest {
	var out []recordedRequest
	for _, r := range f.recorded() {
		if strings.HasPrefix(r.Path, prefix) {
			out = append(out, r)
		}
	}
	return out
}

func reply(status int, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
}

func ok(body string) http.HandlerFunc { return reply(http.StatusOK, body) }
