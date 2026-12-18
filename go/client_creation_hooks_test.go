package x402

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/x402-foundation/x402/go/v2/types"
)

// creationHookScheme is a V1 and V2 scheme whose payload creation and failure
// handler are set per test.
type creationHookScheme struct {
	create    func() error
	creates   atomic.Int32
	onFailure func(PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error)
}

func (s *creationHookScheme) Scheme() string { return "mock" }

func (s *creationHookScheme) run() error {
	s.creates.Add(1)
	if s.create == nil {
		return nil
	}
	return s.create()
}

func (s *creationHookScheme) OnPaymentCreationFailure(_ context.Context, failure PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error) {
	if s.onFailure == nil {
		return nil, nil
	}
	return s.onFailure(failure)
}

type creationHookSchemeV1 struct{ *creationHookScheme }

func (s creationHookSchemeV1) CreatePaymentPayload(context.Context, types.PaymentRequirementsV1, PaymentPayloadContext) (types.PaymentPayloadV1, error) {
	return types.PaymentPayloadV1{X402Version: 1}, s.run()
}

type creationHookSchemeV2 struct{ *creationHookScheme }

func (s creationHookSchemeV2) CreatePaymentPayload(context.Context, types.PaymentRequirements, PaymentPayloadContext) (types.PaymentPayload, error) {
	return types.PaymentPayload{X402Version: 2}, s.run()
}

func newCreationHookClient(scheme *creationHookScheme) *x402Client {
	return Newx402Client().
		RegisterV1(Network("test"), creationHookSchemeV1{scheme}).
		Register(Network("test"), creationHookSchemeV2{scheme})
}

// createWithVersion creates a payment for the same requirements on the V1 or V2 path.
func createWithVersion(c *x402Client, version int) (any, error) {
	if version == 1 {
		return c.CreatePaymentPayloadV1(context.Background(), types.PaymentRequirementsV1{Scheme: "mock", Network: "test"})
	}
	return c.CreatePaymentPayload(context.Background(), types.PaymentRequirements{Scheme: "mock", Network: "test"}, nil, nil)
}

func recoveredPayload(version int) PaymentPayloadView {
	if version == 1 {
		return types.PaymentPayloadV1{X402Version: 1, Scheme: "recovered"}
	}
	return types.PaymentPayload{X402Version: 2, Accepted: types.PaymentRequirements{Scheme: "recovered"}}
}

type reservationKey struct{}

func forEachVersion(t *testing.T, test func(t *testing.T, version int)) {
	t.Helper()
	for _, version := range []int{1, 2} {
		t.Run(fmt.Sprintf("V%d", version), func(t *testing.T) { test(t, version) })
	}
}

func TestPaymentCreationHooksShareOneCall(t *testing.T) {
	forEachVersion(t, func(t *testing.T, version int) {
		t.Run("before and after hooks", func(t *testing.T) {
			client := newCreationHookClient(&creationHookScheme{})
			var calls []*PaymentCreationCall
			before := func(ctx PaymentCreationContext) (*BeforePaymentCreationHookResult, error) {
				require.Equal(t, version, ctx.Version)
				calls = append(calls, ctx.Call)
				return nil, nil
			}
			client.OnBeforePaymentCreation(before)
			client.OnBeforePaymentCreation(func(ctx PaymentCreationContext) (*BeforePaymentCreationHookResult, error) {
				ctx.Call.Set(reservationKey{}, "held")
				return before(ctx)
			})
			client.OnAfterPaymentCreation(func(ctx PaymentCreatedContext) error {
				calls = append(calls, ctx.Call)
				value, ok := ctx.Call.Value(reservationKey{})
				require.True(t, ok)
				require.Equal(t, "held", value)
				return nil
			})

			_, err := createWithVersion(client, version)
			require.NoError(t, err)
			require.Len(t, calls, 3)
			require.NotNil(t, calls[0])
			require.Same(t, calls[0], calls[1])
			require.Same(t, calls[0], calls[2])

			_, err = createWithVersion(client, version)
			require.NoError(t, err)
			require.Len(t, calls, 6)
			require.NotSame(t, calls[0], calls[3], "each call gets its own state")
		})

		t.Run("before and failure hooks, user and scheme", func(t *testing.T) {
			failure := errors.New("scheme failed")
			var seen []*PaymentCreationCall
			scheme := &creationHookScheme{create: func() error { return failure }}
			scheme.onFailure = func(ctx PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error) {
				seen = append(seen, ctx.Call)
				return nil, nil
			}
			client := newCreationHookClient(scheme)
			client.OnBeforePaymentCreation(func(ctx PaymentCreationContext) (*BeforePaymentCreationHookResult, error) {
				seen = append(seen, ctx.Call)
				return nil, nil
			})
			client.OnPaymentCreationFailure(func(ctx PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error) {
				require.Same(t, failure, ctx.Error)
				seen = append(seen, ctx.Call)
				return nil, nil
			})

			_, err := createWithVersion(client, version)
			require.Same(t, failure, err)
			require.Len(t, seen, 3)
			require.NotNil(t, seen[0])
			require.Same(t, seen[0], seen[1])
			require.Same(t, seen[0], seen[2])
		})
	})
}

// Two calls with the same requirements run at once and the first one fails.
// Each failure or after hook must find the reservation of its own call.
func TestPaymentCreationHooksKeepConcurrentCallsSeparate(t *testing.T) {
	forEachVersion(t, func(t *testing.T, version int) {
		failure := errors.New("scheme failed")
		bothStarted := make(chan struct{})
		releaseSecond := make(chan struct{})
		scheme := &creationHookScheme{}
		var attempts atomic.Int32
		scheme.create = func() error {
			attempt := attempts.Add(1)
			if attempt == 2 {
				close(bothStarted)
			}
			<-bothStarted
			if attempt == 1 {
				return failure
			}
			<-releaseSecond
			return nil
		}

		var mu sync.Mutex
		holds := map[*PaymentCreationCall]bool{}
		var failed *PaymentCreationCall
		release := func(call *PaymentCreationCall) bool {
			mu.Lock()
			defer mu.Unlock()
			held := holds[call]
			delete(holds, call)
			return held
		}

		client := newCreationHookClient(scheme)
		client.OnBeforePaymentCreation(func(ctx PaymentCreationContext) (*BeforePaymentCreationHookResult, error) {
			mu.Lock()
			defer mu.Unlock()
			holds[ctx.Call] = true
			return nil, nil
		})
		client.OnAfterPaymentCreation(func(ctx PaymentCreatedContext) error {
			require.True(t, release(ctx.Call))
			return nil
		})
		client.OnPaymentCreationFailure(func(ctx PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error) {
			require.Same(t, failure, ctx.Error)
			require.True(t, release(ctx.Call))
			mu.Lock()
			failed = ctx.Call
			mu.Unlock()
			return nil, nil
		})

		results := make(chan error, 2)
		for range 2 {
			go func() {
				_, err := createWithVersion(client, version)
				results <- err
			}()
		}

		require.Same(t, failure, <-results, "the first call fails while the second is still creating")
		mu.Lock()
		require.Len(t, holds, 1)
		require.NotNil(t, failed)
		require.False(t, holds[failed], "the failed call released its own reservation")
		mu.Unlock()

		close(releaseSecond)
		require.NoError(t, <-results)
		mu.Lock()
		require.Empty(t, holds)
		mu.Unlock()
	})
}

// A before hook that aborts or returns an error rejects the payment. The
// failure hooks still run so they can release what earlier before hooks held,
// but they can neither recover the payment nor replace the rejection.
func TestBeforePaymentCreationRejectionNotifiesFailureHooks(t *testing.T) {
	forEachVersion(t, func(t *testing.T, version int) {
		for _, mode := range []string{"abort", "error"} {
			t.Run(mode, func(t *testing.T) {
				rejection := errors.New("approval failed")
				var order []string
				var released []bool
				var failures []PaymentCreationFailureContext
				holds := map[*PaymentCreationCall]bool{}

				scheme := &creationHookScheme{}
				scheme.onFailure = func(ctx PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error) {
					order = append(order, "scheme-failure")
					return &PaymentCreationFailureHookResult{Recovered: true, Payload: recoveredPayload(version)}, nil
				}
				client := newCreationHookClient(scheme)
				client.OnBeforePaymentCreation(func(ctx PaymentCreationContext) (*BeforePaymentCreationHookResult, error) {
					holds[ctx.Call] = true
					return nil, nil
				})
				client.OnBeforePaymentCreation(func(PaymentCreationContext) (*BeforePaymentCreationHookResult, error) {
					if mode == "error" {
						return nil, rejection
					}
					return &BeforePaymentCreationHookResult{Abort: true, Reason: "approval denied"}, nil
				})
				client.OnBeforePaymentCreation(func(PaymentCreationContext) (*BeforePaymentCreationHookResult, error) {
					order = append(order, "later-before")
					return nil, nil
				})
				client.OnPaymentCreationFailure(func(PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error) {
					order = append(order, "recovering-failure")
					return &PaymentCreationFailureHookResult{Recovered: true, Payload: recoveredPayload(version)}, nil
				})
				client.OnPaymentCreationFailure(func(PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error) {
					order = append(order, "failing-failure")
					return nil, errors.New("cleanup failed")
				})
				client.OnPaymentCreationFailure(func(ctx PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error) {
					order = append(order, "releasing-failure")
					failures = append(failures, ctx)
					released = append(released, holds[ctx.Call])
					delete(holds, ctx.Call)
					return nil, nil
				})
				afterCalls := 0
				client.OnAfterPaymentCreation(func(PaymentCreatedContext) error {
					afterCalls++
					return nil
				})

				for range 2 {
					payload, err := createWithVersion(client, version)
					if mode == "error" {
						require.Same(t, rejection, err)
					} else {
						var paymentErr *PaymentError
						require.ErrorAs(t, err, &paymentErr)
						require.Equal(t, "approval denied", paymentErr.Message)
					}
					if version == 1 {
						require.Equal(t, types.PaymentPayloadV1{}, payload)
					} else {
						require.Equal(t, types.PaymentPayload{}, payload)
					}
					require.Empty(t, holds)
				}

				expected := []string{"recovering-failure", "failing-failure", "releasing-failure", "scheme-failure"}
				require.Equal(t, append(expected, expected...), order)
				require.Equal(t, []bool{true, true}, released)
				require.Len(t, failures, 2)
				for _, failure := range failures {
					require.Equal(t, version, failure.Version)
					require.Nil(t, failure.PaymentPayload)
					if mode == "error" {
						require.Same(t, rejection, failure.Error)
					} else {
						var paymentErr *PaymentError
						require.ErrorAs(t, failure.Error, &paymentErr)
						require.Equal(t, "approval denied", paymentErr.Message)
					}
				}
				require.Zero(t, scheme.creates.Load())
				require.Zero(t, afterCalls)
			})
		}
	})
}

func TestPaymentCreationFailureAfterBeforeHooksKeepsRecovery(t *testing.T) {
	forEachVersion(t, func(t *testing.T, version int) {
		t.Run("a failure hook recovers", func(t *testing.T) {
			failure := errors.New("scheme failed")
			scheme := &creationHookScheme{create: func() error { return failure }}
			client := newCreationHookClient(scheme)
			var beforeCall *PaymentCreationCall
			client.OnBeforePaymentCreation(func(ctx PaymentCreationContext) (*BeforePaymentCreationHookResult, error) {
				beforeCall = ctx.Call
				return nil, nil
			})
			client.OnPaymentCreationFailure(func(ctx PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error) {
				require.Same(t, beforeCall, ctx.Call)
				require.Same(t, failure, ctx.Error)
				return &PaymentCreationFailureHookResult{Recovered: true, Payload: recoveredPayload(version)}, nil
			})

			payload, err := createWithVersion(client, version)
			require.NoError(t, err)
			require.Equal(t, recoveredPayload(version), payload)
			require.EqualValues(t, 1, scheme.creates.Load())
		})

		t.Run("a failure hook error is returned", func(t *testing.T) {
			hookErr := errors.New("recovery failed")
			client := newCreationHookClient(&creationHookScheme{create: func() error { return errors.New("scheme failed") }})
			client.OnPaymentCreationFailure(func(PaymentCreationFailureContext) (*PaymentCreationFailureHookResult, error) {
				return nil, hookErr
			})

			_, err := createWithVersion(client, version)
			require.Same(t, hookErr, err)
		})
	})
}

func TestPaymentCreationCallNilHoldsNoValues(t *testing.T) {
	var call *PaymentCreationCall
	call.Set(reservationKey{}, "held")
	_, ok := call.Value(reservationKey{})
	require.False(t, ok)
}
