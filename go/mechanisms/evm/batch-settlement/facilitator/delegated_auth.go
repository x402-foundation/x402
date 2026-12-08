package facilitator

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"

	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
)

const maxConcurrentDelegatedBindingLookups = 16

type delegatedSettleStepContextKey struct{}

func withDelegatedSettleStep(ctx context.Context, step DelegatedSettleStep) context.Context {
	if ctx == nil || step == "" {
		return ctx
	}
	return context.WithValue(ctx, delegatedSettleStepContextKey{}, step)
}

// DelegatedSettleStepFromContext returns the facilitator step attached to ctx
// during a DelegatedAuthStore lookup, if present.
func DelegatedSettleStepFromContext(ctx context.Context) (DelegatedSettleStep, bool) {
	if ctx == nil {
		return "", false
	}
	step, ok := ctx.Value(delegatedSettleStepContextKey{}).(DelegatedSettleStep)
	return step, ok && step != ""
}

func usesDelegatedAuthorizer(authorizerSigner batchsettlement.AuthorizerSigner, config batchsettlement.ChannelConfig) bool {
	return authorizerSigner != nil && sameAddress(config.ReceiverAuthorizer, authorizerSigner.Address())
}

func resolveDelegatedCaller(
	resolve ResolveCallerIdentity,
	store storage.DelegatedAuthStore,
	dctx DelegatedSettleContext,
	requireIdentity bool,
) (string, string) {
	if store == nil {
		return "", ErrVoucherStoreUnavailable
	}
	identity, err := resolve(dctx)
	if err != nil || identity == "" {
		if requireIdentity {
			return "", ErrDelegatedSettleUnauthenticated
		}
		return "", ""
	}
	return identity, ""
}

func checkDelegatedChannelCaller(
	ctx context.Context,
	resolve ResolveCallerIdentity,
	store storage.DelegatedAuthStore,
	dctx DelegatedSettleContext,
	requireIdentity bool,
	requireExisting bool,
) string {
	_, reason := checkDelegatedChannelCallerWithStatus(ctx, resolve, store, dctx, requireIdentity, requireExisting)
	return reason
}

func checkDelegatedChannelCallerWithStatus(
	ctx context.Context,
	resolve ResolveCallerIdentity,
	store storage.DelegatedAuthStore,
	dctx DelegatedSettleContext,
	requireIdentity bool,
	requireExisting bool,
) (bool, string) {
	if resolve == nil {
		return false, ""
	}
	identity, reason := resolveDelegatedCaller(resolve, store, dctx, requireIdentity || requireExisting)
	if reason != "" {
		return false, reason
	}
	return checkDelegatedChannelBindingWithStatus(
		withDelegatedSettleStep(ctx, dctx.Step),
		store,
		dctx.ChannelId,
		dctx.Network,
		identity,
		requireIdentity,
		requireExisting,
	)
}

func validateDelegatedChannelBinding(
	binding *storage.DelegatedAuthBinding,
	identity string,
	requireIdentity bool,
	requireExisting bool,
) string {
	if binding == nil {
		if requireExisting || (requireIdentity && identity == "") {
			return ErrDelegatedSettleUnauthenticated
		}
		return ""
	}
	if identity == "" || binding.CallerIdentity != identity {
		return ErrDelegatedSettleUnauthenticated
	}
	return ""
}

func checkDelegatedChannelBinding(
	ctx context.Context,
	store storage.DelegatedAuthStore,
	channelId string,
	network string,
	identity string,
	requireIdentity bool,
	requireExisting bool,
) string {
	_, reason := checkDelegatedChannelBindingWithStatus(ctx, store, channelId, network, identity, requireIdentity, requireExisting)
	return reason
}

func checkDelegatedChannelBindingWithStatus(
	ctx context.Context,
	store storage.DelegatedAuthStore,
	channelId string,
	network string,
	identity string,
	requireIdentity bool,
	requireExisting bool,
) (bool, string) {
	binding, err := store.Get(ctx, channelId, network)
	if err != nil {
		return false, ErrVoucherStoreUnavailable
	}
	return binding != nil, validateDelegatedChannelBinding(binding, identity, requireIdentity, requireExisting)
}

type delegatedChannelBindingCheck struct {
	channelID       string
	lowerID         string
	requireExisting bool
}

func checkDelegatedChannelBindings(
	ctx context.Context,
	store storage.DelegatedAuthStore,
	checks []delegatedChannelBindingCheck,
	network string,
	identity string,
) string {
	if len(checks) == 0 {
		return ""
	}
	if len(checks) == 1 {
		c := checks[0]
		return checkDelegatedChannelBinding(ctx, store, c.channelID, network, identity, true, c.requireExisting)
	}
	if batchGetter, ok := store.(storage.DelegatedAuthBatchGetter); ok {
		ids := make([]string, len(checks))
		for i, c := range checks {
			ids[i] = c.channelID
		}
		bindings, err := batchGetter.GetMany(ctx, ids, network)
		if err != nil {
			return ErrVoucherStoreUnavailable
		}
		byLower := bindings
		for k := range bindings {
			if strings.ToLower(k) != k {
				byLower = make(map[string]*storage.DelegatedAuthBinding, len(bindings))
				for bk, bv := range bindings {
					byLower[strings.ToLower(bk)] = bv
				}
				break
			}
		}
		for _, c := range checks {
			if errReason := validateDelegatedChannelBinding(byLower[c.lowerID], identity, true, c.requireExisting); errReason != "" {
				return errReason
			}
		}
		return ""
	}

	lookupCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	concurrency := maxConcurrentDelegatedBindingLookups
	if len(checks) < concurrency {
		concurrency = len(checks)
	}
	var (
		nextIdx   atomic.Int64
		wg        sync.WaitGroup
		firstOnce sync.Once
		firstErr  string
	)
	wg.Add(concurrency)
	for range concurrency {
		go func() {
			defer wg.Done()
			for lookupCtx.Err() == nil {
				idx := int(nextIdx.Add(1) - 1)
				if idx >= len(checks) {
					return
				}
				c := checks[idx]
				if errReason := checkDelegatedChannelBinding(lookupCtx, store, c.channelID, network, identity, true, c.requireExisting); errReason != "" {
					firstOnce.Do(func() {
						firstErr = errReason
						cancel()
					})
					return
				}
			}
		}()
	}
	wg.Wait()
	if firstErr != "" {
		return firstErr
	}
	if ctx.Err() != nil {
		return ErrVoucherStoreUnavailable
	}
	return ""
}
