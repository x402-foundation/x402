package facilitator

import (
	"context"
	"sync"

	solana "github.com/gagliardetto/solana-go"

	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/svm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels"
	"github.com/x402-foundation/x402/go/v2/types"
)

// mintOwnerTTLSeconds expires so a mint recreated under another token program is read again.
const mintOwnerTTLSeconds int64 = 600

// mintOwnerCacheMaxEntries caps the cache; entries are written before the
// request is fully validated. A full cache skips remembering.
const mintOwnerCacheMaxEntries = 4096

// mintOwnerCache stores positive mint-owner matches. The zero value is ready to use.
// Mismatches and read errors are re-read.
type mintOwnerCache struct {
	mu       sync.Mutex
	verified map[string]int64
}

func mintOwnerCacheKey(network string, mint, tokenProgram solana.PublicKey) string {
	return network + ":" + mint.String() + ":" + tokenProgram.String()
}

func (c *mintOwnerCache) fresh(key string, now int64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	expiry, ok := c.verified[key]
	if !ok {
		return false
	}
	if now >= expiry {
		delete(c.verified, key)
		return false
	}
	return true
}

func (c *mintOwnerCache) remember(key string, now int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.verified == nil {
		c.verified = map[string]int64{}
	}
	if _, refresh := c.verified[key]; !refresh && len(c.verified) >= mintOwnerCacheMaxEntries {
		for k, expiry := range c.verified {
			if now >= expiry {
				delete(c.verified, k)
			}
		}
		if len(c.verified) >= mintOwnerCacheMaxEntries {
			return
		}
	}
	c.verified[key] = now + mintOwnerTTLSeconds
}

// startSettlementAccountsRead reads the payer, recipient, and treasury ATAs before the sponsor co-signs.
func (f *BatchSvmScheme) startSettlementAccountsRead(ctx context.Context, requirements types.PaymentRequirements, payer, tokenProgram string) *paymentchannels.SettlementAccountsRead {
	return paymentchannels.StartSettlementAccountsRead(ctx, f.signer, requirements, paymentchannels.SettlementAccountsArgs{
		Payer:         payer,
		TokenProgram:  tokenProgram,
		TreasuryOwner: f.config.PaymentChannelsTreasuryOwner,
		Reason:        batchsettlement.ErrSettlementSimulation,
	})
}

type clusterSlotRead struct {
	slot uint64
	err  error
	done chan struct{}
}

func (f *BatchSvmScheme) startClusterSlotRead(ctx context.Context, network string) *clusterSlotRead {
	read := &clusterSlotRead{done: make(chan struct{})}
	go func() {
		defer close(read.done)
		read.slot, read.err = f.signer.GetSlot(ctx, network, paymentchannels.SlotCommitment)
	}()
	return read
}

func (r *clusterSlotRead) result(ctx context.Context) (uint64, error) {
	select {
	case <-r.done:
	default:
		select {
		case <-r.done:
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	}
	return r.slot, r.err
}

func recentSlotHint(requirements types.PaymentRequirements) (*uint64, error) {
	if requirements.Extra == nil {
		return nil, nil
	}
	return ParseOptionalSlot(requirements.Extra[batchsettlement.ExtraRecentSlot])
}
