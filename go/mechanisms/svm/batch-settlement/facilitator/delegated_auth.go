package facilitator

import (
	"context"
	"fmt"

	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/svm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels"
	"github.com/x402-foundation/x402/go/v2/types"
)

func resolveDelegatedCaller(
	ctx context.Context,
	delegated *DelegatedReceiverAuth,
	settle DelegatedSettleContext,
	requireIdentity bool,
) (string, error) {
	identity, err := ResolveDelegatedIdentity(ctx, delegated, settle)
	if err != nil {
		return "", err
	}
	if identity == "" && requireIdentity {
		return "", fmt.Errorf("%s: caller identity is required", batchsettlement.ErrDelegatedUnauthenticated)
	}
	return identity, nil
}

func checkDelegatedChannelBinding(
	ctx context.Context,
	storage paymentchannels.PaymentChannelStorage,
	network string,
	channelID string,
	identity string,
	requireIdentity bool,
	requireExisting bool,
) error {
	record, err := storage.Get(ctx, network, channelID)
	if err != nil {
		return err
	}
	bound := ""
	if record != nil {
		bound = record.CallerIdentity
	}
	if bound != "" {
		if identity != "" && bound == identity {
			return nil
		}
		return fmt.Errorf("%s: caller identity does not match the channel binding", batchsettlement.ErrDelegatedUnauthenticated)
	}
	if requireExisting || (requireIdentity && identity == "") {
		return fmt.Errorf("%s: caller identity does not match the channel binding", batchsettlement.ErrDelegatedUnauthenticated)
	}
	return nil
}

func (f *BatchSvmScheme) checkDelegatedStep(
	ctx context.Context,
	step DelegatedSettleStep,
	channelID string,
	receiverAuthorizer string,
	payer string,
	network string,
	requireIfDelegated bool,
	facilitatorContext any,
) error {
	if f.delegated == nil {
		return nil
	}
	isDelegated := IsDelegatedAuthorizer(f.delegated, receiverAuthorizer)
	identity, err := resolveDelegatedCaller(ctx, f.delegated, DelegatedSettleContext{
		Step:               step,
		ChannelID:          channelID,
		Network:            network,
		Payer:              payer,
		FacilitatorContext: facilitatorContext,
	}, isDelegated)
	if err != nil {
		return err
	}
	requireExisting := requireIfDelegated && isDelegated
	return checkDelegatedChannelBinding(ctx, f.channelStorage, network, channelID, identity, isDelegated, requireExisting)
}

func (f *BatchSvmScheme) checkClaimDelegatedCaller(
	ctx context.Context,
	prepared []PreparedClaim,
	requirements types.PaymentRequirements,
	facilitatorContext any,
) error {
	if f.delegated == nil || len(prepared) == 0 {
		return nil
	}
	first := prepared[0]
	isDelegated := IsDelegatedAuthorizer(f.delegated, first.Terms.ReceiverAuthorizer)
	identity, err := resolveDelegatedCaller(ctx, f.delegated, DelegatedSettleContext{
		Step:               DelegatedStepClaim,
		ChannelID:          first.ChannelID,
		Network:            requirements.Network,
		Payer:              first.Claim.ChannelConfig.Payer,
		FacilitatorContext: facilitatorContext,
	}, isDelegated)
	if err != nil {
		return err
	}
	seen := make(map[string]struct{}, len(prepared))
	for _, item := range prepared {
		if _, ok := seen[item.ChannelID]; ok {
			continue
		}
		seen[item.ChannelID] = struct{}{}
		if err := checkDelegatedChannelBinding(ctx, f.channelStorage, requirements.Network, item.ChannelID, identity, isDelegated, isDelegated); err != nil {
			return err
		}
	}
	return nil
}
