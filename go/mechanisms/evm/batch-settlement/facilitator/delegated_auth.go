package facilitator

import (
	"context"

	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
)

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
	resolve ResolveCallerIdentity,
	store storage.DelegatedAuthStore,
	dctx DelegatedSettleContext,
	requireIdentity bool,
	requireExisting bool,
) string {
	if resolve == nil {
		return ""
	}
	identity, reason := resolveDelegatedCaller(resolve, store, dctx, requireIdentity || requireExisting)
	if reason != "" {
		return reason
	}
	return checkDelegatedChannelBinding(
		withDelegatedSettleStep(dctx.Ctx, dctx.Step),
		store,
		dctx.ChannelId,
		dctx.Network,
		identity,
		requireIdentity,
		requireExisting,
	)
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
	binding, err := store.Get(ctx, channelId, network)
	if err != nil {
		return ErrVoucherStoreUnavailable
	}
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
