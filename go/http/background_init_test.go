package http

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
)

func TestIsFatalStartupInitErrorTreatsCapabilityAndRouteErrorsAsFatal(t *testing.T) {
	if !IsFatalStartupInitError(x402.NewFacilitatorCapabilityError([]string{"upto on solana:devnet: missing"})) {
		t.Fatal("expected FacilitatorCapabilityError to be fatal")
	}
	if !IsFatalStartupInitError(&RouteConfigurationError{
		Errors: []RouteValidationError{
			{
				RoutePattern: "GET /api/generate",
				Scheme:       "upto",
				Network:      "solana:devnet",
				Reason:       "missing_facilitator",
				Message:      "missing facilitator",
			},
		},
	}) {
		t.Fatal("expected RouteConfigurationError to be fatal")
	}
}

func TestIsFatalStartupInitErrorTreatsTimeoutsAsRetryable(t *testing.T) {
	if IsFatalStartupInitError(errors.New("facilitator request timed out")) {
		t.Fatal("expected facilitator timeouts to be retryable")
	}
}

func TestHandleBackgroundInitErrorExitsOnCapabilityMismatch(t *testing.T) {
	var exitCode int
	called := false
	orig := processExit
	processExit = func(code int) {
		called = true
		exitCode = code
	}
	t.Cleanup(func() { processExit = orig })

	HandleBackgroundInitError(x402.NewFacilitatorCapabilityError([]string{"upto on solana:devnet: missing"}))

	if !called {
		t.Fatal("expected process exit on capability mismatch")
	}
	if exitCode != 1 {
		t.Fatalf("expected exit code 1, got %d", exitCode)
	}
}

func TestHandleBackgroundInitErrorDoesNotExitOnRetryableTimeout(t *testing.T) {
	called := false
	orig := processExit
	processExit = func(int) { called = true }
	t.Cleanup(func() { processExit = orig })

	HandleBackgroundInitError(errors.New("facilitator request timed out"))

	if called {
		t.Fatal("expected no process exit on retryable facilitator timeout")
	}
}

func newStartupTestServer(supported func(ctx context.Context) (x402.SupportedResponse, error)) *HTTPServer {
	routes := RoutesConfig{
		"GET /api": {
			Accepts: PaymentOptions{{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:1"}},
		},
	}
	server := Newx402HTTPResourceServer(routes, x402.WithFacilitatorClient(&mockFacilitatorClient{supported: supported}))
	server.Register("eip155:1", &mockSchemeServer{scheme: "exact"})
	return server
}

func supportedKinds(networks ...string) x402.SupportedResponse {
	kinds := make([]x402.SupportedKind, 0, len(networks))
	for _, network := range networks {
		kinds = append(kinds, x402.SupportedKind{X402Version: 2, Scheme: "exact", Network: network})
	}
	return x402.SupportedResponse{Kinds: kinds, Extensions: []string{}, Signers: map[string][]string{}}
}

func TestStartupInitializerRetriesOnceForConcurrentCallers(t *testing.T) {
	var calls atomic.Int32
	release := make(chan struct{})
	server := newStartupTestServer(func(ctx context.Context) (x402.SupportedResponse, error) {
		if calls.Add(1) == 1 {
			return x402.SupportedResponse{}, errors.New("facilitator unavailable")
		}
		<-release
		return supportedKinds("eip155:1"), nil
	})

	startup := InitializeOnStart(server, 5*time.Second)

	var wg sync.WaitGroup
	for range 5 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			startup.Ensure(context.Background())
		}()
	}
	for calls.Load() < 2 {
		time.Sleep(time.Millisecond)
	}
	close(release)
	wg.Wait()
	startup.Ensure(context.Background())

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 /supported calls, got %d", got)
	}
	if !server.HasFacilitatorSupport("eip155:1", "exact") {
		t.Fatal("expected facilitator support after the retry")
	}
}

func TestStartupInitializerRetriesAgainWhileFacilitatorIsDown(t *testing.T) {
	var calls atomic.Int32
	server := newStartupTestServer(func(ctx context.Context) (x402.SupportedResponse, error) {
		calls.Add(1)
		return x402.SupportedResponse{}, errors.New("facilitator unavailable")
	})

	startup := InitializeOnStart(server, 5*time.Second)
	startup.Ensure(context.Background())
	startup.Ensure(context.Background())

	if got := calls.Load(); got != 3 {
		t.Fatalf("expected 3 /supported calls, got %d", got)
	}
}

func TestStartupInitializerEnsureReturnsWhenContextIsDone(t *testing.T) {
	var calls atomic.Int32
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	server := newStartupTestServer(func(ctx context.Context) (x402.SupportedResponse, error) {
		if calls.Add(1) == 1 {
			return x402.SupportedResponse{}, errors.New("facilitator unavailable")
		}
		<-release
		return supportedKinds("eip155:1"), nil
	})

	startup := InitializeOnStart(server, 5*time.Second)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	startup.Ensure(ctx)

	if ctx.Err() == nil {
		t.Fatal("expected Ensure to wait until the context is done")
	}
}

func TestStartupInitializerExitsOnFatalErrorDuringRetry(t *testing.T) {
	exited := make(chan int, 1)
	orig := processExit
	processExit = func(code int) { exited <- code }
	t.Cleanup(func() { processExit = orig })

	var calls atomic.Int32
	server := newStartupTestServer(func(ctx context.Context) (x402.SupportedResponse, error) {
		if calls.Add(1) == 1 {
			return x402.SupportedResponse{}, errors.New("facilitator unavailable")
		}
		return supportedKinds("eip155:8453"), nil
	})

	startup := InitializeOnStart(server, 5*time.Second)
	startup.Ensure(context.Background())

	select {
	case code := <-exited:
		if code != 1 {
			t.Fatalf("expected exit code 1, got %d", code)
		}
	default:
		t.Fatal("expected process exit when the retry finds a route the facilitator does not support")
	}
}

func TestStartupInitializerNilIsNoOp(t *testing.T) {
	var startup *StartupInitializer
	startup.Ensure(context.Background())
}
