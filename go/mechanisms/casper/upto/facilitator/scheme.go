package facilitator

import (
	"context"
	"math/big"
	"regexp"
	"strings"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/types"
)

// defaultUptoPaymentMotes is the gas payment for a proxy settle call, used for
// both the speculative execution and the settlement transaction.
const defaultUptoPaymentMotes uint64 = 5_500_000_000

// defaultDeadlineSkewSeconds is the clock skew tolerated beyond
// maxTimeoutSeconds when bounding an authorization's deadline.
const defaultDeadlineSkewSeconds uint64 = 60

type UptoCasperSchemeConfig struct {
	// LimitedPaymentMotes overrides the gas payment for proxy settle calls.
	LimitedPaymentMotes *uint64
	SettlementCache     *casper.SettlementCache
	// DeadlineSkewSeconds is the clock skew allowed beyond maxTimeoutSeconds
	// when bounding deadline. Zero means the default of 60 seconds.
	DeadlineSkewSeconds uint64
}

// UptoCasperScheme implements the SchemeNetworkFacilitator interface for
// Casper upto payments (V2), settled through the x402UptoPermit2Proxy.
type UptoCasperScheme struct {
	signer          casper.FacilitatorCasperSigner
	config          UptoCasperSchemeConfig
	settlementCache *casper.SettlementCache
	pendingStore    x402.PendingSettlementStore
	chainReader     func(ctx context.Context, rpcURL string, contracts casper.UptoContracts, asset string, owner [33]byte, nonce *big.Int) (chainView, error)
}

func NewUptoCasperScheme(signer casper.FacilitatorCasperSigner, config *UptoCasperSchemeConfig) *UptoCasperScheme {
	cfg := UptoCasperSchemeConfig{}
	if config != nil {
		cfg = *config
	}
	if cfg.DeadlineSkewSeconds == 0 {
		cfg.DeadlineSkewSeconds = defaultDeadlineSkewSeconds
	}
	cache := cfg.SettlementCache
	if cache == nil {
		cache = casper.NewSettlementCache()
	}
	return &UptoCasperScheme{
		signer:          signer,
		config:          cfg,
		settlementCache: cache,
		pendingStore:    x402.NewInMemoryPendingSettlementStore(),
		chainReader:     readChainView,
	}
}

// SetPendingSettlementStore overrides the default in-memory store. A nil store is a no-op.
func (f *UptoCasperScheme) SetPendingSettlementStore(store x402.PendingSettlementStore) {
	if store != nil {
		f.pendingStore = store
	}
}

func (f *UptoCasperScheme) Scheme() string {
	return casper.SchemeUpto
}

// CaipFamily returns the CAIP family pattern this facilitator supports.
func (f *UptoCasperScheme) CaipFamily() string {
	return "casper:*"
}

// GetSigners returns the signer's addresses unchanged (bare account hashes,
// like exact) so the core merges one entry per account in /supported.
func (f *UptoCasperScheme) GetSigners(network x402.Network) []string {
	return f.signer.GetAddresses(context.Background(), string(network))
}

// GetExtra announces the facilitator account clients must sign as
// witness.facilitator; only that account can settle the authorization.
func (f *UptoCasperScheme) GetExtra(network x402.Network) map[string]interface{} {
	if _, err := casper.GetUptoContracts(string(network)); err != nil {
		return nil
	}
	addresses := f.facilitatorAddresses(context.Background(), string(network))
	if len(addresses) == 0 {
		return nil
	}
	return map[string]interface{}{"facilitatorAddress": addresses[0]}
}

// Verify runs full Phase 3 verification, where requirements.Amount must equal
// the signed permitted.amount.
func (f *UptoCasperScheme) Verify(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	_ *x402.FacilitatorContext,
) (*x402.VerifyResponse, error) {
	v, err := f.verify(ctx, payload, requirements, phaseVerify)
	if err != nil {
		return nil, err
	}
	return &x402.VerifyResponse{IsValid: true, Payer: v.payer}, nil
}

var accountHashRegex = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)

// facilitatorAddresses returns the signer's accounts as lowercase 00-tagged
// addresses. casperSigners.FacilitatorSigner reports bare 64-hex account
// hashes, so those are tagged here; entries already tagged are kept.
func (f *UptoCasperScheme) facilitatorAddresses(ctx context.Context, network string) []string {
	raw := f.signer.GetAddresses(ctx, network)
	out := make([]string, 0, len(raw))
	for _, address := range raw {
		if accountHashRegex.MatchString(address) {
			address = "00" + address
		}
		address = strings.ToLower(address)
		if strings.HasPrefix(address, "00") && casper.IsValidAddress(address) {
			out = append(out, address)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
