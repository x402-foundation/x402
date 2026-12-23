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

// StartupInitializer retries a startup Initialize that left no route with
// facilitator support, so a facilitator that was briefly unreachable at startup
// does not leave the server unable to accept payments until it restarts.
type StartupInitializer struct {
	server   *HTTPServer
	timeout  time.Duration
	done     atomic.Bool
	mu       sync.Mutex
	inflight chan struct{}
	err      error
	fatal    error
}

// InitializeOnStart runs Initialize when an adapter is built. Failures go
// through HandleBackgroundInitError.
func InitializeOnStart(server *HTTPServer, timeout time.Duration) *StartupInitializer {
	startup := &StartupInitializer{server: server, timeout: timeout}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	err := server.Initialize(ctx)
	if err != nil {
		HandleBackgroundInitError(err)
	}
	if IsFatalStartupInitError(err) {
		startup.fatal = err
	} else {
		startup.done.Store(err == nil || server.hasRouteFacilitatorSupport())
	}
	return startup
}

// Ensure retries Initialize while no route has facilitator support. Concurrent
// callers share one attempt, bounded by the startup timeout. It returns the
// attempt's error, or ctx's error if ctx ends first. A capability or route
// error is returned for every later call without retrying.
func (i *StartupInitializer) Ensure(ctx context.Context) error {
	if i == nil || i.done.Load() {
		return nil
	}
	// A caller that is already gone must not start an attempt.
	if err := ctx.Err(); err != nil {
		return err
	}

	i.mu.Lock()
	if fatal := i.fatal; fatal != nil {
		i.mu.Unlock()
		return fatal
	}
	attempt := i.inflight
	if attempt == nil {
		attempt = make(chan struct{})
		i.inflight = attempt
		// The attempt is shared by every caller, so one caller's cancellation
		// must not cut it short.
		go i.retry(context.WithoutCancel(ctx), attempt)
	}
	i.mu.Unlock()

	select {
	case <-attempt:
	case <-ctx.Done():
		return ctx.Err()
	}

	i.mu.Lock()
	defer i.mu.Unlock()
	// A later attempt may have succeeded before this caller took the lock.
	if i.done.Load() {
		return nil
	}
	if i.fatal != nil {
		return i.fatal
	}
	return i.err
}

func (i *StartupInitializer) retry(ctx context.Context, attempt chan struct{}) {
	ctx, cancel := context.WithTimeout(ctx, i.timeout)
	defer cancel()
	err := i.server.Initialize(ctx)

	i.mu.Lock()
	switch {
	case IsFatalStartupInitError(err):
		i.fatal = err
	case err == nil || i.server.hasRouteFacilitatorSupport():
		i.err = nil
		i.done.Store(true)
	default:
		i.err = err
	}
	i.inflight = nil
	i.mu.Unlock()
	close(attempt)
}
