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

type delegatedChannelBindingCheck struct {
	channelID       string
	requireExisting bool
}

func checkDelegatedChannelBindings(
	ctx context.Context,
	storage paymentchannels.PaymentChannelStorage,
	network string,
	checks []delegatedChannelBindingCheck,
	identity string,
) error {
	if len(checks) == 0 {
		return nil
	}
	if len(checks) == 1 {
		c := checks[0]
		return checkDelegatedChannelBinding(ctx, storage, network, c.channelID, identity, c.requireExisting, c.requireExisting)
	}
	if batchGetter, ok := storage.(paymentchannels.PaymentChannelBatchGetter); ok {
		ids := make([]string, len(checks))
		for i, c := range checks {
			ids[i] = c.channelID
		}
		records, err := batchGetter.GetMany(ctx, network, ids)
		if err != nil {
			return err
		}
		for _, c := range checks {
			if err := validateDelegatedChannelBinding(records[c.channelID], identity, c.requireExisting, c.requireExisting); err != nil {
				return err
			}
		}
		return nil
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
		firstErr  error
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
				if err := checkDelegatedChannelBinding(lookupCtx, storage, network, c.channelID, identity, c.requireExisting, c.requireExisting); err != nil {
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
	if firstErr != nil {
		return firstErr
	}
	if ctx.Err() != nil {
		return ctx.Err()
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
	checks := make([]delegatedChannelBindingCheck, 0, len(prepared))
	var seen map[string]int
	anyDelegated := false
	firstIdx := 0
	for i, item := range prepared {
		isDelegated := IsDelegatedAuthorizer(f.delegated, item.Terms.ReceiverAuthorizer)
		if isDelegated && !anyDelegated {
			anyDelegated = true
			firstIdx = i
		}
		if len(prepared) > 1 {
			if seen == nil {
				seen = make(map[string]int, len(prepared))
			}
			if idx, ok := seen[item.ChannelID]; ok {
				checks[idx].requireExisting = checks[idx].requireExisting || isDelegated
				continue
			}
			seen[item.ChannelID] = len(checks)
		}
		checks = append(checks, delegatedChannelBindingCheck{
			channelID:       item.ChannelID,
			requireExisting: isDelegated,
		})
	}
	first := prepared[firstIdx]
	identity, err := resolveDelegatedCaller(ctx, f.delegated, DelegatedSettleContext{
		Step:               DelegatedStepClaim,
		ChannelID:          first.ChannelID,
		Network:            requirements.Network,
		Payer:              first.Claim.ChannelConfig.Payer,
		FacilitatorContext: facilitatorContext,
	}, anyDelegated)
	if err != nil {
		return err
	}
	return checkDelegatedChannelBindings(ctx, f.channelStorage, requirements.Network, checks, identity)
}
