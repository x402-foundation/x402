package facilitator

import (
	"context"

	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
)

func usesDelegatedAuthorizer(authorizerSigner batchsettlement.AuthorizerSigner, config batchsettlement.ChannelConfig) bool {
	return authorizerSigner != nil && sameAddress(config.ReceiverAuthorizer, authorizerSigner.Address())
}

func resolveDelegatedCaller(
	resolve ResolveCallerIdentity,
	store storage.DelegatedAuthStore,
	dctx DelegatedSettleContext,
) (string, string) {
	identity, err := resolve(dctx)
	if err != nil || identity == "" {
		return "", ErrDelegatedSettleUnauthenticated
	}
	if store == nil {
		return "", ErrVoucherStoreUnavailable
	}
	return identity, ""
}

func checkDelegatedChannelCaller(
	resolve ResolveCallerIdentity,
	store storage.DelegatedAuthStore,
	dctx DelegatedSettleContext,
	requireExisting bool,
) string {
	if resolve == nil {
		return ""
	}
	identity, reason := resolveDelegatedCaller(resolve, store, dctx)
	if reason != "" {
		return reason
	}
	return checkDelegatedChannelBinding(dctx.Ctx, store, dctx.ChannelId, dctx.Network, identity, requireExisting)
}

func checkDelegatedChannelBinding(
	ctx context.Context,
	store storage.DelegatedAuthStore,
	channelId string,
	network string,
	identity string,
	requireExisting bool,
) string {
	binding, err := store.Get(ctx, channelId, network)
	if err != nil {
		return ErrVoucherStoreUnavailable
	}
	if binding == nil {
		if requireExisting {
			return ErrDelegatedSettleUnauthenticated
		}
		return ""
	}
	if binding.CallerIdentity != identity {
		return ErrDelegatedSettleUnauthenticated
	}
	return ""
}
