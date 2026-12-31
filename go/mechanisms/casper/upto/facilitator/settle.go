package facilitator

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	casperSDK "github.com/make-software/casper-go-sdk/v2/casper"
	casperrpc "github.com/make-software/casper-go-sdk/v2/rpc"
	caspertypes "github.com/make-software/casper-go-sdk/v2/types"
	"github.com/make-software/casper-go-sdk/v2/types/keypair"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/types"
)

// settleTransactionTTL is how long the node may hold the settlement
// transaction before it expires, as for the exact scheme.
const settleTransactionTTL = 15 * time.Minute

// maxDedupeDeadline caps the deadline used as a dedupe expiry so it stays a
// valid time.Time. Verification rejects any deadline anywhere near it.
const maxDedupeDeadline uint64 = 1 << 62

// errSettlingAccountMismatch reports that the signer's key is not the
// witness.facilitator account, so the proxy would reject the settle call.
var errSettlingAccountMismatch = errors.New("settling account is not witness.facilitator")

// Settle re-runs full verification with requirements.Amount as the amount to
// charge, then settles it through the proxy's settle entry point. A zero
// amount submits nothing. Each authorization (network, from, nonce) is tracked
// so it is settled at most once.
func (f *UptoCasperScheme) Settle(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	_ *x402.FacilitatorContext,
) (*x402.SettleResponse, error) {
	network := x402.Network(requirements.Network)

	p, err := casper.UptoPayloadFromMap(payload.Payload)
	if err != nil {
		return nil, x402.NewSettleError(ErrInvalidPayload, "", network, "", err.Error())
	}
	auth := p.Permit2Authorization
	payer := auth.From

	pendingKey := strings.ToLower(p.Signature)
	settlementKey := strings.ToLower(strings.Join([]string{requirements.Network, auth.From, auth.Nonce}, ":"))

	if txHash, ok, _ := f.pendingStore.Get(ctx, pendingKey); ok {
		// Remove before reconciling so a concurrent retry misses here and is
		// rejected by the duplicate settlement check below instead.
		_ = f.pendingStore.Delete(ctx, pendingKey)
		return f.awaitSettlement(ctx, pendingKey, settlementKey, txHash, payer, network, requirements.Amount)
	}

	deadline, err := casper.ParseCanonicalU64(auth.Deadline)
	if err != nil {
		return nil, x402.NewSettleError(ErrInvalidPayload, payer, network, "", fmt.Sprintf("invalid deadline: %v", err))
	}
	if f.settlementCache.IsDuplicateUntil(settlementKey, dedupeExpiry(deadline, requirements.Amount != "0")) {
		return nil, x402.NewSettleError(ErrDuplicateSettlement, payer, network, "", "authorization is already settled or being settled")
	}
	release := true
	defer func() {
		if release {
			f.settlementCache.Delete(settlementKey)
		}
	}()

	v, err := f.verify(ctx, payload, requirements, phaseSettle)
	if err != nil {
		var ve *x402.VerifyError
		if errors.As(err, &ve) {
			return nil, x402.NewSettleError(ve.InvalidReason, ve.Payer, network, "", ve.InvalidMessage)
		}
		return nil, x402.NewSettleError(ErrInvalidTransactionState, payer, network, "", err.Error())
	}

	// Zero settlement: nothing to submit, and the nonce stays unused, so the
	// authorization stays tracked until its deadline.
	if v.transferAmount.Sign() == 0 {
		release = false
		return &x402.SettleResponse{
			Success:     true,
			Transaction: "",
			Network:     network,
			Payer:       v.payer,
			Amount:      requirements.Amount,
		}, nil
	}

	tx, err := f.buildSettleTransaction(ctx, v)
	if err != nil {
		reason := ErrInvalidTransactionState
		if errors.Is(err, errSettlingAccountMismatch) {
			reason = ErrFacilitatorMismatch
		}
		return nil, x402.NewSettleError(reason, v.payer, network, "", err.Error())
	}
	if err := f.signer.SignTransaction(tx, v.network); err != nil {
		return nil, x402.NewSettleError(ErrInvalidTransactionState, v.payer, network, "", err.Error())
	}
	txHash := tx.Hash.String()
	if _, err := f.signer.PutTransaction(ctx, v.network, *tx); err != nil {
		var rpcErr *casperrpc.RpcError
		if errors.As(err, &rpcErr) {
			// The node answered and rejected the transaction: nothing was broadcast.
			return nil, x402.NewSettleError(ErrInvalidTransactionState, v.payer, network, txHash, err.Error())
		}
		// Transport failure: the node may have accepted it. Keep the
		// authorization tracked and let a retry reconcile instead of rebroadcasting.
		release = false
		return nil, f.markPending(ctx, pendingKey, txHash, v.payer, network, err)
	}
	// Broadcast: keep the authorization tracked until its expiry, whatever
	// the outcome, unless execution fails terminally.
	release = false

	return f.awaitSettlement(ctx, pendingKey, settlementKey, txHash, v.payer, network, requirements.Amount)
}

// dedupeExpiry tracks an authorization until its deadline has passed. A
// nonzero settlement is also kept at least SettlementTTL so an in-flight
// broadcast stays tracked.
func dedupeExpiry(deadline uint64, nonzero bool) time.Time {
	if deadline > maxDedupeDeadline {
		deadline = maxDedupeDeadline
	}
	// Verify judges the deadline on chain time, which can lag the wall clock,
	// so keep the entry a further SettlementTTL past the deadline.
	expiresAt := time.Unix(int64(deadline), 0).Add(casper.SettlementTTL)
	if inFlight := time.Now().Add(casper.SettlementTTL); nonzero && expiresAt.Before(inFlight) {
		return inFlight
	}
	return expiresAt
}

// awaitSettlement waits for the settlement transaction to execute. A terminal
// execution failure maps its revert and releases the authorization; any other
// wait failure records the hash so a retry reconciles instead of rebroadcasting.
func (f *UptoCasperScheme) awaitSettlement(
	ctx context.Context,
	pendingKey string,
	settlementKey string,
	txHash string,
	payer string,
	network x402.Network,
	amount string,
) (*x402.SettleResponse, error) {
	if err := f.signer.WaitForTransaction(ctx, string(network), txHash); err != nil {
		var execErr *casper.TransactionExecutionError
		if errors.As(err, &execErr) {
			_ = f.pendingStore.Delete(ctx, pendingKey)
			f.settlementCache.Delete(settlementKey)
			return nil, x402.NewSettleError(mapRevert(execErr.Message), payer, network, txHash, err.Error())
		}
		return nil, f.markPending(ctx, pendingKey, txHash, payer, network, err)
	}

	_ = f.pendingStore.Delete(ctx, pendingKey)
	return &x402.SettleResponse{
		Success:     true,
		Transaction: txHash,
		Network:     network,
		Payer:       payer,
		Amount:      amount,
	}, nil
}

// markPending records txHash so a retry reconciles it instead of
// rebroadcasting, and returns settlement_pending carrying the hash.
func (f *UptoCasperScheme) markPending(ctx context.Context, pendingKey, txHash, payer string, network x402.Network, cause error) error {
	if setErr := f.pendingStore.Set(ctx, pendingKey, txHash); setErr != nil {
		// The authorization stays tracked, so a retry is rejected as a
		// duplicate rather than broadcast again; reconcile with txHash.
		return x402.NewSettleError(ErrSettlementPending, payer, network, txHash,
			fmt.Sprintf("%s; failed to persist for retry: %s", cause.Error(), setErr.Error()))
	}
	return x402.NewSettleError(ErrSettlementPending, payer, network, txHash, cause.Error())
}

// buildSettleTransaction builds the unsigned TransactionV1 that calls the
// proxy package's settle entry point for v.transferAmount.
func (f *UptoCasperScheme) buildSettleTransaction(ctx context.Context, v *verified) (*caspertypes.TransactionV1, error) {
	publicKey, err := f.settlingPublicKey(ctx, v)
	if err != nil {
		return nil, err
	}
	args, err := buildSettleArgs(v, v.transferAmount)
	if err != nil {
		return nil, err
	}
	proxy, err := casperSDK.NewHash(v.contracts.ProxyPackage)
	if err != nil {
		return nil, fmt.Errorf("invalid proxy package hash: %w", err)
	}
	entryPoint := "settle"

	payload, err := caspertypes.NewTransactionV1Payload(
		caspertypes.InitiatorAddr{PublicKey: &publicKey},
		caspertypes.Timestamp(time.Now().UTC()),
		caspertypes.Duration(settleTransactionTTL),
		casper.ChainNameFromNetwork(v.networkConfig.ChainName),
		caspertypes.PricingMode{
			Limited: &caspertypes.LimitedMode{
				GasPriceTolerance: 1,
				StandardPayment:   true,
				PaymentAmount:     f.paymentMotes(),
			},
		},
		caspertypes.NewNamedArgs(&args),
		caspertypes.TransactionTarget{
			Stored: &caspertypes.StoredTarget{
				ID: caspertypes.TransactionInvocationTarget{
					ByPackageHash: &caspertypes.ByPackageHashInvocationTarget{Addr: proxy},
				},
				Runtime: caspertypes.NewVmCasperV1TransactionRuntime(),
			},
		},
		caspertypes.TransactionEntryPoint{Custom: &entryPoint},
		caspertypes.TransactionScheduling{Standard: &struct{}{}},
	)
	if err != nil {
		return nil, err
	}
	return caspertypes.MakeTransactionV1(payload)
}

// settlingPublicKey returns the key the signer settles with, which must be the
// account signed as witness.facilitator: the proxy rejects any other caller.
func (f *UptoCasperScheme) settlingPublicKey(ctx context.Context, v *verified) (keypair.PublicKey, error) {
	publicKeyHex, err := f.signer.GetPublicKeyHex(ctx, v.network)
	if err != nil || publicKeyHex == "" {
		return keypair.PublicKey{}, fmt.Errorf("no facilitator public key: %v", err)
	}
	publicKey, err := keypair.NewPublicKey(publicKeyHex)
	if err != nil {
		return keypair.PublicKey{}, fmt.Errorf("invalid facilitator public key: %w", err)
	}
	if account := "00" + publicKey.AccountHash().ToHex(); account != v.payload.Permit2Authorization.Witness.Facilitator {
		return keypair.PublicKey{}, fmt.Errorf("%w: signer account %s, witness.facilitator %s",
			errSettlingAccountMismatch, account, v.payload.Permit2Authorization.Witness.Facilitator)
	}
	return publicKey, nil
}
