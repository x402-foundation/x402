package facilitator

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"

	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/svm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels"
	"github.com/x402-foundation/x402/go/v2/types"
)

const maxConcurrentDelegatedBindingLookups = 16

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

func validateDelegatedChannelBinding(
	record *paymentchannels.PaymentChannelRecord,
	identity string,
	requireIdentity bool,
	requireExisting bool,
) error {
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
	return validateDelegatedChannelBinding(record, identity, requireIdentity, requireExisting)
}

func checkDelegatedChannelBindings(
	ctx context.Context,
	storage paymentchannels.PaymentChannelStorage,
	network string,
	channelIDs []string,
	identity string,
) error {
	if len(channelIDs) == 0 {
		return nil
	}
	if len(channelIDs) == 1 {
		return checkDelegatedChannelBinding(ctx, storage, network, channelIDs[0], identity, true, true)
	}
	if batchGetter, ok := storage.(paymentchannels.PaymentChannelBatchGetter); ok {
		records, err := batchGetter.GetMany(ctx, network, channelIDs)
		if err != nil {
			return err
		}
		for _, channelID := range channelIDs {
			if err := validateDelegatedChannelBinding(records[channelID], identity, true, true); err != nil {
				return err
			}
		}
		return nil
	}

	lookupCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	concurrency := maxConcurrentDelegatedBindingLookups
	if len(channelIDs) < concurrency {
		concurrency = len(channelIDs)
	}
	var (
		nextIdx   atomic.Int64
		wg        sync.WaitGroup
		firstOnce sync.Once
		firstErr  error
	)
	wg.Add(concurrency)
	for range concurrency {
		go func() {
			defer wg.Done()
			for lookupCtx.Err() == nil {
				idx := int(nextIdx.Add(1) - 1)
				if idx >= len(channelIDs) {
					return
				}
				if err := checkDelegatedChannelBinding(lookupCtx, storage, network, channelIDs[idx], identity, true, true); err != nil {
					firstOnce.Do(func() {
						firstErr = err
						cancel()
					})
					return
				}
			}
		}()
	}
	wg.Wait()
	return firstErr
}

func (f *BatchSvmScheme) checkDelegatedStep(
	ctx context.Context,
	step DelegatedSettleStep,
	channelID string,
	receiverAuthorizer string,
	payer string,
	network string,
	requireIfDelegated bool,
	skipIfNonDelegated bool,
	facilitatorContext any,
) error {
	if f.delegated == nil {
		return nil
	}
	isDelegated := IsDelegatedAuthorizer(f.delegated, receiverAuthorizer)
	if skipIfNonDelegated && !isDelegated {
		return nil
	}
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
	var delegatedIDs []string
	var seen map[string]struct{}
	firstDelegatedIdx := -1
	for i, item := range prepared {
		if !IsDelegatedAuthorizer(f.delegated, item.Terms.ReceiverAuthorizer) {
			continue
		}
		if firstDelegatedIdx == -1 {
			firstDelegatedIdx = i
		}
		if len(prepared) > 1 {
			if seen == nil {
				seen = make(map[string]struct{}, len(prepared))
			}
			if _, ok := seen[item.ChannelID]; ok {
				continue
			}
			seen[item.ChannelID] = struct{}{}
		}
		delegatedIDs = append(delegatedIDs, item.ChannelID)
	}
	if len(delegatedIDs) == 0 {
		return nil
	}
	first := prepared[firstDelegatedIdx]
	identity, err := resolveDelegatedCaller(ctx, f.delegated, DelegatedSettleContext{
		Step:               DelegatedStepClaim,
		ChannelID:          first.ChannelID,
		Network:            requirements.Network,
		Payer:              first.Claim.ChannelConfig.Payer,
		FacilitatorContext: facilitatorContext,
	}, true)
	if err != nil {
		return err
	}
	return checkDelegatedChannelBindings(ctx, f.channelStorage, requirements.Network, delegatedIDs, identity)
}
