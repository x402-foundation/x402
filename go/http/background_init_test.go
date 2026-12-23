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

func newStartupTestServer(supported ...func(ctx context.Context) (x402.SupportedResponse, error)) *HTTPServer {
	routes := RoutesConfig{
		"GET /api": {
			Accepts: PaymentOptions{{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:1"}},
		},
	}
	opts := make([]x402.ResourceServerOption, 0, len(supported))
	for _, fn := range supported {
		opts = append(opts, x402.WithFacilitatorClient(&mockFacilitatorClient{supported: fn}))
	}
	server := Newx402HTTPResourceServer(routes, opts...)
	server.Register("eip155:1", &mockSchemeServer{scheme: "exact"})
	return server
}

func supportedKinds(network string) x402.SupportedResponse {
	return x402.SupportedResponse{
		Kinds:      []x402.SupportedKind{{X402Version: 2, Scheme: "exact", Network: network}},
		Extensions: []string{},
		Signers:    map[string][]string{},
	}
}

func unavailable(context.Context) (x402.SupportedResponse, error) {
	return x402.SupportedResponse{}, errors.New("facilitator unavailable")
}

func TestStartupInitializerRetriesOnceForConcurrentCallers(t *testing.T) {
	var calls atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})
	server := newStartupTestServer(func(ctx context.Context) (x402.SupportedResponse, error) {
		if calls.Add(1) == 1 {
			return unavailable(ctx)
		}
		close(started)
		<-release
		return supportedKinds("eip155:1"), nil
	})

	startup := InitializeOnStart(server, 5*time.Second)

	errs := make(chan error, 5)
	var wg sync.WaitGroup
	for range 5 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- startup.Ensure(context.Background())
		}()
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("retry did not start")
	}
	close(release)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("expected Ensure to succeed, got %v", err)
		}
	}

	if err := startup.Ensure(context.Background()); err != nil {
		t.Fatalf("expected Ensure to succeed, got %v", err)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 /supported calls, got %d", got)
	}
}

func TestStartupInitializerRetriesAgainWhileFacilitatorIsDown(t *testing.T) {
	var calls atomic.Int32
	server := newStartupTestServer(func(ctx context.Context) (x402.SupportedResponse, error) {
		calls.Add(1)
		return unavailable(ctx)
	})

	startup := InitializeOnStart(server, 5*time.Second)
	for range 2 {
		if err := startup.Ensure(context.Background()); err == nil {
			t.Fatal("expected Ensure to return the facilitator error")
		}
	}

	if got := calls.Load(); got != 3 {
		t.Fatalf("expected 3 /supported calls, got %d", got)
	}
}

func TestStartupInitializerSkipsRetryWhenAnotherFacilitatorLoaded(t *testing.T) {
	var calls atomic.Int32
	server := newStartupTestServer(
		func(ctx context.Context) (x402.SupportedResponse, error) {
			calls.Add(1)
			return supportedKinds("eip155:1"), nil
		},
		func(ctx context.Context) (x402.SupportedResponse, error) {
			calls.Add(1)
			return unavailable(ctx)
		},
	)

	startup := InitializeOnStart(server, 5*time.Second)
	if err := startup.Ensure(context.Background()); err != nil {
		t.Fatalf("expected Ensure to succeed, got %v", err)
	}

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected only the startup /supported calls, got %d", got)
	}
}

func TestStartupInitializerReturnsWhenContextEndsDuringRetry(t *testing.T) {
	var calls atomic.Int32
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	server := newStartupTestServer(func(ctx context.Context) (x402.SupportedResponse, error) {
		if calls.Add(1) == 1 {
			return unavailable(ctx)
		}
		<-release
		return supportedKinds("eip155:1"), nil
	})

	startup := InitializeOnStart(server, 5*time.Second)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()

	start := time.Now()
	err := startup.Ensure(ctx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("expected Ensure to return when ctx ends, took %v", elapsed)
	}
}

func TestStartupInitializerKeepsFatalRetryError(t *testing.T) {
	exited := false
	orig := processExit
	processExit = func(int) { exited = true }
	t.Cleanup(func() { processExit = orig })

	var calls atomic.Int32
	server := newStartupTestServer(func(ctx context.Context) (x402.SupportedResponse, error) {
		if calls.Add(1) == 1 {
			return unavailable(ctx)
		}
		return supportedKinds("eip155:8453"), nil
	})

	startup := InitializeOnStart(server, 5*time.Second)
	for range 2 {
		var routeErr *RouteConfigurationError
		if err := startup.Ensure(context.Background()); !errors.As(err, &routeErr) {
			t.Fatalf("expected RouteConfigurationError, got %v", err)
		}
	}

	if exited {
		t.Fatal("expected no process exit after startup")
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("expected no retry after a fatal error, got %d /supported calls", got)
	}
}

func TestStartupInitializerKeepsFatalStartupError(t *testing.T) {
	exited := false
	orig := processExit
	processExit = func(int) { exited = true }
	t.Cleanup(func() { processExit = orig })

	var calls atomic.Int32
	server := newStartupTestServer(func(context.Context) (x402.SupportedResponse, error) {
		calls.Add(1)
		return supportedKinds("eip155:8453"), nil
	})

	startup := InitializeOnStart(server, 5*time.Second)
	var routeErr *RouteConfigurationError
	err := startup.Ensure(context.Background())

	if !exited {
		t.Fatal("expected process exit on fatal startup error")
	}
	if !errors.As(err, &routeErr) {
		t.Fatalf("expected RouteConfigurationError, got %v", err)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected no retry after a fatal startup error, got %d /supported calls", got)
	}
}

func TestStartupInitializerKeepsFatalStartupErrorWhenAnotherRouteIsSupported(t *testing.T) {
	orig := processExit
	processExit = func(int) {}
	t.Cleanup(func() { processExit = orig })

	routes := RoutesConfig{
		"GET /api": {
			Accepts: PaymentOptions{{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:1"}},
		},
		"GET /other": {
			Accepts: PaymentOptions{{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:8453"}},
		},
	}
	server := Newx402HTTPResourceServer(routes, x402.WithFacilitatorClient(&mockFacilitatorClient{
		supported: func(context.Context) (x402.SupportedResponse, error) {
			return supportedKinds("eip155:1"), nil
		},
	}))
	server.Register("eip155:1", &mockSchemeServer{scheme: "exact"})
	server.Register("eip155:8453", &mockSchemeServer{scheme: "exact"})

	startup := InitializeOnStart(server, 5*time.Second)
	var routeErr *RouteConfigurationError
	err := startup.Ensure(context.Background())

	if !errors.As(err, &routeErr) {
		t.Fatalf("expected RouteConfigurationError, got %v", err)
	}
}

func TestStartupInitializerSkipsRetryWhenContextAlreadyEnded(t *testing.T) {
	var calls atomic.Int32
	server := newStartupTestServer(func(ctx context.Context) (x402.SupportedResponse, error) {
		calls.Add(1)
		return unavailable(ctx)
	})

	startup := InitializeOnStart(server, 5*time.Second)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if err := startup.Ensure(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected only the startup /supported call, got %d", got)
	}
}
