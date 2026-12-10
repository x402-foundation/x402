package nethttp

// Regression test: SyncFacilitatorOnStart: false must be honoured when a facilitator is configured.
//
// THE BUG: the Config field was a plain bool, so "unset" and "explicitly false" were the same value. The
// defaulting logic then treated any configured facilitator as "the caller wants syncing" and forced
// syncOnStart = true, silently discarding an explicit false. The same fix landed in gin and echo; this file
// gives net/http the coverage the review asked for, using the package's existing mockFacilitatorClient so
// there is one mock and one place to change it.
//
// WHY BEHAVIOURAL: the observable consequence of syncing at construction is a call to the facilitator's
// GetSupported. Counting those calls tests the behaviour, not the implementation. The control test proves
// the harness can see a sync at all, so the first test cannot pass for the wrong reason.
//
// RED BEFORE THE FIX, GREEN AFTER — that transition is the receipt.

import (
	"context"
	"net/http"
	"sync/atomic"
	"testing"

	x402 "github.com/x402-foundation/x402/go/v2"
	x402http "github.com/x402-foundation/x402/go/v2/http"
)

func TestSyncFacilitatorOnStartFalseIsHonoured(t *testing.T) {
	var calls int64
	fac := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			atomic.AddInt64(&calls, 1)
			return x402.SupportedResponse{
				Kinds:      []x402.SupportedKind{{X402Version: 2, Scheme: "exact", Network: "eip155:1"}},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mux := http.NewServeMux()
	mux.Handle("GET /paid", X402Payment(Config{
		Routes:                 countingRoutes(),
		Facilitator:            fac,
		SyncFacilitatorOnStart: spb(false), // explicitly disabled
	})(http.NotFoundHandler()))

	if n := atomic.LoadInt64(&calls); n != 0 {
		t.Fatalf("SyncFacilitatorOnStart: false was ignored — GetSupported called %d time(s) during construction; want 0", n)
	}
}

// Control: nil (unset) with a facilitator MUST sync, which is the documented default. If this ever stops
// calling GetSupported, the test above proves nothing.
func TestSyncFacilitatorOnStartDefaultStillSyncs(t *testing.T) {
	var calls int64
	fac := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			atomic.AddInt64(&calls, 1)
			return x402.SupportedResponse{
				Kinds:      []x402.SupportedKind{{X402Version: 2, Scheme: "exact", Network: "eip155:1"}},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mux := http.NewServeMux()
	mux.Handle("GET /paid", X402Payment(Config{
		Routes:      countingRoutes(),
		Facilitator: fac,
		Schemes:     []SchemeConfig{{Network: "eip155:1", Server: &mockSchemeServer{scheme: "exact"}}},
	})(http.NotFoundHandler()))

	if n := atomic.LoadInt64(&calls); n == 0 {
		t.Fatal("default (nil) did not sync with a facilitator configured — the harness can no longer detect a sync")
	}
}

// countingRoutes is the smallest route that makes the middleware construct a server.
func countingRoutes() x402http.RoutesConfig {
	return x402http.RoutesConfig{
		"GET /paid": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0x0000000000000000000000000000000000000001",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}
}
