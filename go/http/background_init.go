package http

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
)

// processExit is os.Exit, overridable in tests so fatal-init coverage does not
// kill the test process.
var processExit = os.Exit

// IsFatalStartupInitError reports whether a resource-server Initialize failure
// is a permanent misconfiguration.
//
// Transient facilitator timeouts stay retryable on the next protected request.
// Capability and route mismatches will not become valid later and must not
// leave the process listening.
func IsFatalStartupInitError(err error) bool {
	if err == nil {
		return false
	}
	var capErr *x402.FacilitatorCapabilityError
	if errors.As(err, &capErr) {
		return true
	}
	var routeErr *RouteConfigurationError
	return errors.As(err, &routeErr)
}

// HandleBackgroundInitError handles an Initialize() failure from HTTP adapters.
//
// Retryable failures are logged so they are not silent; the original error is
// still available to the caller. Fatal configuration errors exit the process
// so a misconfigured server does not stay up until the first paid request.
func HandleBackgroundInitError(err error) {
	if err == nil {
		return
	}
	if !IsFatalStartupInitError(err) {
		fmt.Printf("Warning: failed to initialize x402 server: %v\n", err)
		return
	}
	fmt.Fprintln(os.Stderr, err)
	processExit(1)
}

// StartupInitializer retries a startup Initialize that failed with a
// retryable error, so a facilitator that was briefly unreachable at startup
// does not leave the server unable to accept payments until it restarts.
type StartupInitializer struct {
	server   *HTTPServer
	timeout  time.Duration
	done     atomic.Bool
	mu       sync.Mutex
	inflight chan struct{}
}

// InitializeOnStart runs Initialize when an adapter is built. Failures go
// through HandleBackgroundInitError; retryable ones are retried by Ensure.
func InitializeOnStart(server *HTTPServer, timeout time.Duration) *StartupInitializer {
	startup := &StartupInitializer{server: server, timeout: timeout}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if err := server.Initialize(ctx); err != nil {
		HandleBackgroundInitError(err)
	} else {
		startup.done.Store(true)
	}
	return startup
}

// Ensure retries Initialize until it succeeds, waiting for the attempt or for
// ctx. Concurrent callers share one attempt. A retryable failure leaves the
// next call to try again; a fatal one exits the process, as at startup. It is
// a no-op on a nil receiver (startup sync disabled) and after success.
func (i *StartupInitializer) Ensure(ctx context.Context) {
	if i == nil || i.done.Load() {
		return
	}

	i.mu.Lock()
	attempt := i.inflight
	if attempt == nil {
		attempt = make(chan struct{})
		i.inflight = attempt
		go i.retry(attempt)
	}
	i.mu.Unlock()

	select {
	case <-attempt:
	case <-ctx.Done():
	}
}

func (i *StartupInitializer) retry(attempt chan struct{}) {
	ctx, cancel := context.WithTimeout(context.Background(), i.timeout)
	defer cancel()
	err := i.server.Initialize(ctx)
	if err == nil {
		i.done.Store(true)
	} else if IsFatalStartupInitError(err) {
		HandleBackgroundInitError(err)
	}

	i.mu.Lock()
	i.inflight = nil
	i.mu.Unlock()
	close(attempt)
}
