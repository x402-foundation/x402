package facilitator

import (
	"context"
	crand "crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	mrand "math/rand/v2"
	"sync"
	"time"

	solana "github.com/gagliardetto/solana-go"
	"github.com/gagliardetto/solana-go/rpc"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/svm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels/generated"
	"github.com/x402-foundation/x402/go/v2/types"
)

// DefaultFacilitatorTransactionVersion is used when Config.FacilitatorTransactionVersion
// is unset.
const DefaultFacilitatorTransactionVersion = paymentchannels.FacilitatorTransactionVersion1

// PayoutRetention is how long the default PayoutStore keeps a payout record.
// The shared in-memory store keeps entries for five minutes, which is too short for a failing payout hook.
const PayoutRetention = 24 * time.Hour

// Config is the optional configuration of the batch-settlement SVM facilitator.
type Config struct {
	// PaymentChannelsTreasuryOwner overrides the treasury owner the
	// payment-channels program was built with, used to derive the treasury
	// token account distribute pays. The zero key uses the deployed program's
	// owner for the requirement's network; set it for a custom or local build.
	PaymentChannelsTreasuryOwner solana.PublicKey
	// PendingSettlementStore remembers a broadcast whose confirmation was not
	// observed, so a retry reconciles that signature instead of sending again.
	// It is read once per settle and written only on a confirmation timeout.
	// Unset uses x402.NewInMemoryPendingSettlementStore.
	PendingSettlementStore x402.PendingSettlementStore
	// PayoutStore holds each observed payout until OnDistributionConfirmed has
	// run, so its retention bounds how long a failing hook can be retried. It is
	// used only with OnDistributionConfirmed set. It may be the same instance as
	// PendingSettlementStore, whose TTL must then be at least PayoutRetention.
	// Unset uses an in-memory store that keeps entries for PayoutRetention.
	PayoutStore x402.PendingSettlementStore
	// DuplicateSettlementStore rejects concurrent settles of one operation
	// across workers: a worker reserves the signature it is about to send and
	// a loser answers duplicate_settlement. Share one backed by a networked store
	// across facilitator replicas. Unset uses svm.NewInMemoryDuplicateSettlementStore.
	DuplicateSettlementStore svm.DuplicateSettlementStore
	// OnDistributionConfirmed records a confirmed payout. Setting it also
	// makes the facilitator keep each observed payout until the hook has run.
	// A payout that confirms after the process stopped without observing it
	// does not reach the hook.
	OnDistributionConfirmed OnDistributionConfirmed
	// ChannelStorage is the one channel store for every use case: the lifecycle
	// index, the receiver-authorizer binding, the delegated caller identity,
	// and rent cleanup. Unset uses one in-memory instance of this same store.
	// Opens and activity are written here before broadcast. A failed write
	// does not broadcast the transaction.
	ChannelStorage              paymentchannels.PaymentChannelStorage
	OnStorageError              paymentchannels.OnStorageError
	MaxIdleSecs                 *int64
	MaxPriorityFeeMicroLamports *uint64
	MaxComputeUnits             *uint32
	MaxRequiredSignatures       *int
	// TransactionVersions is the set of message versions this facilitator
	// accepts for client-built setup transactions (open, top_up,
	// request_close) and advertises as extra.transactionVersions. Any other
	// version is rejected with unsupported_transaction_version before any
	// instruction is inspected; legacy is accepted exactly when 0 is. Nil
	// means [0, 1].
	TransactionVersions []int
	// ReceiverBindingHistoryReader is the optional archive-RPC fallback for a
	// channel row with no receiver-authorizer binding. A binding read from
	// history is written back when the row is absent. Nil leaves history off;
	// the facilitator does not adopt a reader from the signer.
	ReceiverBindingHistoryReader ReceiverBindingHistoryReader
	// DelegatedReceiverAuth opts in to facilitator-delegated closes. Advertised
	// only when ResolveCallerIdentity is set. The identity is written on
	// ChannelStorage, the same store as every other channel write.
	DelegatedReceiverAuth *DelegatedReceiverAuth
	// FacilitatorTransactionVersion is the message version (0 or 1) of the
	// claim, settle, seal, refund, and rent-cleanup transactions the
	// facilitator builds and signs itself. It does not affect which
	// client-built versions are accepted. Unset defaults to
	// DefaultFacilitatorTransactionVersion; any other value panics. Version 0,
	// for a network without transaction v1 (SIMD-0385), lowers the advertised
	// maxClaimChannels and maxSettleChannels to 4.
	FacilitatorTransactionVersion *int
	// ComputeUnitPriceMicroLamports prices facilitator-built transactions. Nil uses the default; 0 omits it.
	// A value above MaxPriorityFeeMicroLamports, including that default, panics at construction.
	ComputeUnitPriceMicroLamports *uint64
}

type schemeHooks struct {
	resolveTerms          func(context.Context, batchsettlement.BatchChannelConfig, types.PaymentRequirements, VoucherModeBinding) (BatchTerms, error)
	deriveChannelID       func(context.Context, batchsettlement.BatchChannelConfig, string) (string, error)
	fetchChannel          func(context.Context, string, string) (*generated.Channel, error)
	readChannel           func(context.Context, string, string) (*generated.Channel, error)
	distributeInstruction func(context.Context, string, *generated.Channel, BatchTerms, types.PaymentRequirements) (solana.Instruction, error)
	submitRedemption      func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error)
	reconcileBroadcast    func(context.Context, string, string, string, string) (durableResult, error)
	waitForChannelRead    func(int) error
	sealDependencies      func() SealDependencies
	validateDeposit       func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error)
	broadcastDurably      func(context.Context, string, string, string, func(func(string, string) error) (string, error)) (durableResult, error)
}

// batchFacilitatorSigner is the payment-channel signer narrowed to the caps batch
// settlement also requires: the confirmed-transaction read payout attribution uses.
type batchFacilitatorSigner interface {
	paymentchannels.PaymentChannelFacilitatorSigner
	svm.FacilitatorConfirmedTransactionReader
}

// BatchSvmScheme is the facilitator role of SVM batch settlement.
type BatchSvmScheme struct {
	config         Config
	raw            batchFacilitatorSigner
	signer         *recordingSigner
	channelStorage paymentchannels.PaymentChannelStorage
	pendingStore   x402.PendingSettlementStore
	payoutStore    x402.PendingSettlementStore
	duplicateStore svm.DuplicateSettlementStore
	maxIdleSecs    int64
	history        ReceiverBindingHistoryReader
	delegated      *DelegatedReceiverAuth
	// transactionVersions is the normalized Config.TransactionVersions.
	transactionVersions []int
	// facilitatorTransactionVersion is the resolved
	// Config.FacilitatorTransactionVersion.
	facilitatorTransactionVersion int

	mintOwners mintOwnerCache

	mu                sync.Mutex
	confirmationSlots map[string]uint64
	hooks             schemeHooks
	now               func() int64
}

// NewBatchSvmScheme creates a batch-settlement facilitator. It panics when the
// signer cannot settle, delegated auth is incomplete, or the idle window is invalid.
func NewBatchSvmScheme(ctx context.Context, signer svm.FacilitatorSvmSigner, config *Config) *BatchSvmScheme {
	if config == nil {
		config = &Config{}
	}
	channelSigner := paymentchannels.AssertPaymentChannelFacilitatorSigner(signer, "BatchSvmScheme")
	raw, ok := channelSigner.(batchFacilitatorSigner)
	if !ok {
		panic("BatchSvmScheme requires GetConfirmedTransaction on the signer")
	}
	if len(raw.GetAddresses(ctx, "")) == 0 {
		panic("BatchSvmScheme requires at least one fee payer signer")
	}
	delegated, err := AssertDelegatedReceiverAuth(config.DelegatedReceiverAuth)
	if err != nil {
		panic(err)
	}
	idle, err := paymentchannels.AssertMaxIdleSecs(config.MaxIdleSecs)
	if err != nil {
		panic(err)
	}
	transactionVersions, err := svm.NormalizeAcceptedTransactionVersions(config.TransactionVersions)
	if err != nil {
		panic("BatchSvmScheme: " + err.Error())
	}
	if err := paymentchannels.AssertComputeUnitPriceWithinCap(config.ComputeUnitPriceMicroLamports, config.MaxPriorityFeeMicroLamports); err != nil {
		panic("BatchSvmScheme: " + err.Error())
	}
	facilitatorVersion := resolveFacilitatorTransactionVersion(config.FacilitatorTransactionVersion)
	if config.ChannelStorage == nil {
		config.ChannelStorage = paymentchannels.NewInMemoryPaymentChannelStorage()
	}
	pending := config.PendingSettlementStore
	if pending == nil {
		pending = x402.NewInMemoryPendingSettlementStore()
	}
	payouts := config.PayoutStore
	if payouts == nil && config.OnDistributionConfirmed != nil {
		payouts = x402.NewInMemoryPendingSettlementStore(x402.WithPendingSettlementTTL(PayoutRetention))
	}
	duplicates := config.DuplicateSettlementStore
	if duplicates == nil {
		duplicates = svm.NewInMemoryDuplicateSettlementStore()
	}
	scheme := &BatchSvmScheme{
		config:              *config,
		raw:                 raw,
		channelStorage:      config.ChannelStorage,
		pendingStore:        pending,
		payoutStore:         payouts,
		duplicateStore:      duplicates,
		maxIdleSecs:         idle,
		history:             config.ReceiverBindingHistoryReader,
		delegated:           delegated,
		transactionVersions: transactionVersions,
		confirmationSlots:   map[string]uint64{},
		now:                 func() int64 { return time.Now().Unix() },

		facilitatorTransactionVersion: facilitatorVersion,
	}
	scheme.signer = &recordingSigner{PaymentChannelFacilitatorSigner: raw, scheme: scheme}
	return scheme
}

// resolveFacilitatorTransactionVersion applies the default to an unset version
// and panics on anything but 0 or 1.
func resolveFacilitatorTransactionVersion(version *int) int {
	if version == nil {
		return DefaultFacilitatorTransactionVersion
	}
	switch *version {
	case paymentchannels.FacilitatorTransactionVersion0, paymentchannels.FacilitatorTransactionVersion1:
		return *version
	default:
		panic(fmt.Sprintf("BatchSvmScheme: facilitatorTransactionVersion must be 0 or 1, received %d", *version))
	}
}

// buildsTransactionV0 reports whether facilitator-built redemptions use version 0.
func (f *BatchSvmScheme) buildsTransactionV0() bool {
	return f.facilitatorTransactionVersion == paymentchannels.FacilitatorTransactionVersion0
}

func (f *BatchSvmScheme) Scheme() string { return batchsettlement.Scheme }

func (f *BatchSvmScheme) CaipFamily() string { return "solana:*" }

// GetExtra returns the fee payer and, when set, the idle window and delegated authorizer.
func (f *BatchSvmScheme) GetExtra(network x402.Network) map[string]any {
	return f.getExtra(context.Background(), network)
}

func (f *BatchSvmScheme) getExtra(ctx context.Context, network x402.Network) map[string]any {
	addresses := f.raw.GetAddresses(ctx, string(network))
	extra := map[string]any{
		batchsettlement.ExtraFeePayer: addresses[mrand.IntN(len(addresses))].String(),
		// Transaction message versions accepted in client-built deposit,
		// top-up, and close transactions. Servers copy it into the 402.
		svm.ExtraTransactionVersions: append([]int(nil), f.transactionVersions...),
	}
	// Redemption capacity of the message version this facilitator builds.
	// Servers copy it and author claim/settle batches no longer than it.
	extra[batchsettlement.ExtraMaxClaimChannels] = f.maxClaimChannels()
	extra[batchsettlement.ExtraMaxSettleChannels] = f.maxSettleChannels()
	if f.maxIdleSecs > 0 {
		extra[batchsettlement.ExtraMaxIdleSecs] = f.maxIdleSecs
	}
	if f.delegated != nil {
		extra[batchsettlement.ExtraReceiverAuthorizer] = f.delegated.ReceiverAuthorizer
	}
	return extra
}

// maxClaimChannels is the claim capacity this facilitator advertises and enforces.
func (f *BatchSvmScheme) maxClaimChannels() int {
	if f.buildsTransactionV0() {
		return batchsettlement.DefaultBatchChannels
	}
	return batchsettlement.V1MaxClaimChannels
}

// maxSettleChannels is the settle capacity this facilitator advertises and enforces.
func (f *BatchSvmScheme) maxSettleChannels() int {
	if f.buildsTransactionV0() {
		return batchsettlement.DefaultBatchChannels
	}
	return batchsettlement.V1MaxSettleChannels
}

// redemptionOptions sizes a facilitator-built redemption. Version 1 carries a
// compute budget sized for the batch: 25,000 units per payment-channels
// instruction plus 25,000, never below the single-channel default and capped
// at the runtime maximum.
func (f *BatchSvmScheme) redemptionOptions(instructions []solana.Instruction, onPrepared func(string, string) error) paymentchannels.SubmitSettleOptions {
	opts := paymentchannels.SubmitSettleOptions{
		OnPrepared:                    onPrepared,
		FacilitatorTransactionVersion: f.facilitatorTransactionVersion,
		ComputeUnitPriceMicroLamports: f.config.ComputeUnitPriceMicroLamports,
	}
	if f.buildsTransactionV0() {
		return opts
	}
	limit := RedemptionComputeUnitLimit(instructions)
	opts.ComputeUnitLimit = &limit
	return opts
}

// RedemptionComputeUnitLimit is the version-1 compute unit limit for a
// redemption carrying instructions.
func RedemptionComputeUnitLimit(instructions []solana.Instruction) uint32 {
	channels := 0
	for _, instruction := range instructions {
		if instruction.ProgramID().Equals(paymentchannels.ProgramID) {
			channels++
		}
	}
	limit := uint64(RedemptionComputeUnitsBase) + uint64(RedemptionComputeUnitsPerChannel)*uint64(channels)
	if limit < uint64(paymentchannels.DefaultSettleComputeUnitLimit) {
		limit = uint64(paymentchannels.DefaultSettleComputeUnitLimit)
	}
	if limit > MaxRedemptionComputeUnits {
		limit = MaxRedemptionComputeUnits
	}
	return uint32(limit)
}

// GetSigners returns the fee payer addresses.
func (f *BatchSvmScheme) GetSigners(network x402.Network) []string {
	addresses := f.raw.GetAddresses(context.Background(), string(network))
	out := make([]string, len(addresses))
	for i, address := range addresses {
		out[i] = address.String()
	}
	return out
}

// GetChannelStorage returns the lifecycle index used for rent cleanup.
func (f *BatchSvmScheme) GetChannelStorage() paymentchannels.PaymentChannelStorage {
	return f.channelStorage
}

// CreateRentCleanupManager returns a manager bound to this scheme's storage.
func (f *BatchSvmScheme) CreateRentCleanupManager(network x402.Network) *BatchSvmRentCleanupManager {
	idle := f.maxIdleSecs
	return NewBatchSvmRentCleanupManager(RentCleanupConfig{
		Signer:                        f.raw,
		Network:                       string(network),
		MaxIdleSecs:                   &idle,
		Storage:                       f.channelStorage,
		FacilitatorTransactionVersion: &f.facilitatorTransactionVersion,
		TreasuryOwner:                 f.config.PaymentChannelsTreasuryOwner,
		ComputeUnitPriceMicroLamports: f.config.ComputeUnitPriceMicroLamports,
	})
}

// DiscoverChannels rebuilds the onchain lifecycle view after local index loss.
func (f *BatchSvmScheme) DiscoverChannels(ctx context.Context, network x402.Network) ([]paymentchannels.DiscoveredChannel, error) {
	getter, ok := f.raw.(interface {
		GetProgramAccounts(context.Context, string, solana.PublicKey, *rpc.GetProgramAccountsOpts) (rpc.GetProgramAccountsResult, error)
	})
	if !ok {
		return nil, errors.New("discoverChannels requires GetProgramAccounts on the signer")
	}
	querier := signerProgramQuerier{signer: getter, network: string(network)}
	seen := map[string]paymentchannels.DiscoveredChannel{}
	var ordered []paymentchannels.DiscoveredChannel
	for _, rentPayer := range f.raw.GetAddresses(ctx, string(network)) {
		found, err := paymentchannels.DiscoverChannelsByRentPayer(ctx, querier, rentPayer)
		if err != nil {
			return nil, err
		}
		for _, channel := range found {
			id := channel.ChannelID.String()
			if _, exists := seen[id]; exists {
				continue
			}
			seen[id] = channel
			ordered = append(ordered, channel)
		}
	}
	return ordered, nil
}

// Verify checks a client payload without broadcasting.
func (f *BatchSvmScheme) Verify(ctx context.Context, payload types.PaymentPayload, requirements types.PaymentRequirements, fctx *x402.FacilitatorContext) (*x402.VerifyResponse, error) {
	record, ok := payloadRecord(payload.Payload)
	if !ok || !batchsettlement.IsBatchPayload(record) {
		return VerifyFailure(batchsettlement.ErrPayloadType, "", ""), nil
	}
	parsed, err := batchsettlement.ParseBatchPayload(record)
	if err != nil {
		return VerifyFailure(batchsettlement.ErrPayloadType, "", ""), nil //nolint:nilerr // a malformed payload is an invalid payment, not a transport failure
	}
	payer := parsed.ChannelConfig.Payer
	if reason := EnvelopeFailure(payload.Accepted, requirements); reason != "" {
		return VerifyFailure(reason, payer, ""), nil
	}
	var facilitatorContext any
	if fctx != nil {
		facilitatorContext = fctx
	}
	response, err := f.verifyParsed(ctx, record, parsed, requirements, facilitatorContext)
	if err != nil {
		if reason, ok := classifyKnownError(err); ok {
			return VerifyFailure(reason, payer, err.Error()), nil
		}
		return nil, err
	}
	return response, nil
}

// Settle broadcasts or reconciles a facilitator payload.
func (f *BatchSvmScheme) Settle(ctx context.Context, payload types.PaymentPayload, requirements types.PaymentRequirements, fctx *x402.FacilitatorContext) (*x402.SettleResponse, error) {
	record, ok := payloadRecord(payload.Payload)
	if !ok || !batchsettlement.IsBatchFacilitatorPayload(record) {
		return SettleFailure(x402.Network(payload.Accepted.Network), batchsettlement.ErrPayloadType, "", ""), nil
	}
	payer := recordPayer(record)
	if reason := settleEnvelopeFailure(payload.Accepted, requirements); reason != "" {
		return SettleFailure(x402.Network(payload.Accepted.Network), reason, payer, ""), nil
	}
	var facilitatorContext any
	if fctx != nil {
		facilitatorContext = fctx
	}
	response, err := f.settleParsed(ctx, record, requirements, facilitatorContext)
	if err != nil {
		if reason, ok := classifyKnownError(err); ok {
			return SettleFailure(x402.Network(payload.Accepted.Network), reason, payer, err.Error()), nil
		}
		return nil, err
	}
	if !response.Success && response.Transaction != "" {
		return nil, x402.NewSettleError(response.ErrorReason, response.Payer, response.Network, response.Transaction, response.ErrorMessage)
	}
	return response, nil
}

func recordPayer(record map[string]any) string {
	config, ok := record["channelConfig"].(map[string]any)
	if !ok {
		return ""
	}
	payer, _ := config["payer"].(string)
	return payer
}

func (f *BatchSvmScheme) verifyParsed(ctx context.Context, record map[string]any, parsed batchsettlement.ParsedBatchPayload, requirements types.PaymentRequirements, facilitatorContext any) (*x402.VerifyResponse, error) {
	switch parsed.Type {
	case batchsettlement.PayloadTypeDeposit:
		validated, err := f.validateDeposit(ctx, parsed, requirements, ProofAmountExact)
		if err != nil {
			return nil, err
		}
		if err := f.checkDelegatedStep(ctx, DelegatedStepVerify, validated.ChannelID, validated.Terms.ReceiverAuthorizer, parsed.ChannelConfig.Payer, requirements.Network, validated.Existing != nil, facilitatorContext); err != nil {
			return nil, err
		}
		return &x402.VerifyResponse{
			IsValid: true,
			Payer:   parsed.ChannelConfig.Payer,
			Extra:   map[string]any{"channelId": validated.ChannelID},
		}, nil
	case batchsettlement.PayloadTypeVoucher:
		terms, err := f.resolveTerms(ctx, parsed.ChannelConfig, requirements, VoucherModeRequirements)
		if err != nil {
			return nil, err
		}
		channelID, err := f.deriveChannelID(ctx, parsed.ChannelConfig, terms.FeePayer)
		if err != nil {
			return nil, err
		}
		if parsed.Voucher.ChannelID != channelID {
			return VerifyFailure(batchsettlement.ErrChannelIDMismatch, parsed.ChannelConfig.Payer, ""), nil
		}
		if err := f.checkDelegatedStep(ctx, DelegatedStepVerify, channelID, terms.ReceiverAuthorizer, parsed.ChannelConfig.Payer, requirements.Network, true, facilitatorContext); err != nil {
			return nil, err
		}
		channel, err := f.validateVoucherOnly(ctx, parsed, requirements, terms, channelID)
		if err != nil {
			return nil, err
		}
		return &x402.VerifyResponse{
			IsValid: true,
			Payer:   parsed.ChannelConfig.Payer,
			Extra:   VerifiedChannelExtra(channelID, channel),
		}, nil
	case batchsettlement.PayloadTypeAuthorization:
		terms, err := f.resolveTerms(ctx, parsed.ChannelConfig, requirements, VoucherModeRequirements)
		if err != nil {
			return nil, err
		}
		channelID, err := f.deriveChannelID(ctx, parsed.ChannelConfig, terms.FeePayer)
		if err != nil {
			return nil, err
		}
		if err := f.checkDelegatedStep(ctx, DelegatedStepVerify, channelID, terms.ReceiverAuthorizer, parsed.ChannelConfig.Payer, requirements.Network, true, facilitatorContext); err != nil {
			return nil, err
		}
		if err := f.assertServerModeProof(parsed, channelID, requirements, ProofAmountExact); err != nil {
			return nil, err
		}
		channel, err := f.fetchChannel(ctx, requirements.Network, channelID)
		if err != nil {
			return nil, err
		}
		if err := AssertNotClosing(channel, channelID); err != nil {
			return nil, err
		}
		if err := f.assertClaimChannel(channel, parsed.ChannelConfig, terms, requirements, openStatuses); err != nil {
			return nil, err
		}
		ceiling, err := paymentchannels.ParseU64(requirements.Amount, "amount")
		if err != nil {
			return nil, fmt.Errorf("%s: %w", InvalidPaymentRequirements, err)
		}
		if ceiling > channel.Deposit {
			return nil, fmt.Errorf("%s", batchsettlement.ErrCumulativeExceedsDeposit)
		}
		return &x402.VerifyResponse{
			IsValid: true,
			Payer:   parsed.ChannelConfig.Payer,
			Extra:   VerifiedChannelExtra(channelID, channel),
		}, nil
	case batchsettlement.PayloadTypeRefund:
		if _, ok := record["amount"]; ok {
			return nil, fmt.Errorf("%s: refund returns the full unused escrow", batchsettlement.ErrCloseAmountUnsupported)
		}
		response, err := f.verifyRefund(ctx, parsed, requirements, facilitatorContext)
		if err != nil {
			return nil, err
		}
		return response, nil
	default:
		return nil, fmt.Errorf("%s", batchsettlement.ErrPayloadType)
	}
}

func (f *BatchSvmScheme) settleParsed(ctx context.Context, record map[string]any, requirements types.PaymentRequirements, facilitatorContext any) (*x402.SettleResponse, error) {
	payloadType, _ := record["type"].(string)
	if payloadType == batchsettlement.PayloadTypeRefund {
		if _, ok := record["amount"]; ok {
			return nil, fmt.Errorf("%s: refund returns the full unused escrow", batchsettlement.ErrCloseAmountUnsupported)
		}
	}
	needsParsed := payloadType == batchsettlement.PayloadTypeDeposit ||
		payloadType == batchsettlement.PayloadTypeVoucher ||
		payloadType == batchsettlement.PayloadTypeAuthorization ||
		payloadType == batchsettlement.PayloadTypeRefund
	var parsed batchsettlement.ParsedBatchPayload
	if needsParsed {
		var err error
		parsed, err = batchsettlement.ParseBatchPayload(record)
		if err != nil {
			return nil, err
		}
	}

	switch payloadType {
	case batchsettlement.PayloadTypeDeposit:
		return f.settleDeposit(ctx, parsed, requirements, facilitatorContext)
	case batchsettlement.PayloadTypeVoucher, batchsettlement.PayloadTypeAuthorization:
		return SettleFailure(x402.Network(requirements.Network), batchsettlement.ErrPayloadType, parsed.ChannelConfig.Payer, ""), nil
	case batchsettlement.PayloadTypeRefund:
		refund, err := decodeAs[batchsettlement.BatchRefundPayload](record)
		if err != nil {
			return nil, err
		}
		refund.ChannelConfig = parsed.ChannelConfig
		return f.settleRefund(ctx, refund, requirements, facilitatorContext)
	case batchsettlement.PayloadTypeClaim:
		claim, err := decodeAs[batchsettlement.BatchClaimPayload](record)
		if err != nil {
			return nil, err
		}
		return f.settleClaimsWithContext(ctx, claim, requirements, facilitatorContext)
	case batchsettlement.PayloadTypeSettle:
		settle, err := decodeAs[batchsettlement.BatchSettlePayload](record)
		if err != nil {
			return nil, err
		}
		return f.settleDistributions(ctx, settle, requirements)
	case batchsettlement.PayloadTypeSeal:
		seal, err := decodeAs[batchsettlement.BatchSealPayload](record)
		if err != nil {
			return nil, err
		}
		return SettleSeal(ctx, f.sealDependencies(), seal, requirements, CloseIntentSeal, facilitatorContext)
	default:
		return nil, fmt.Errorf("%s", batchsettlement.ErrPayloadType)
	}
}

func (f *BatchSvmScheme) resolveTerms(ctx context.Context, config batchsettlement.BatchChannelConfig, requirements types.PaymentRequirements, binding VoucherModeBinding) (BatchTerms, error) {
	if f.hooks.resolveTerms != nil {
		return f.hooks.resolveTerms(ctx, config, requirements, binding)
	}
	extra := requirements.Extra
	if extra == nil {
		return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrPaymentFlow)
	}
	if extraPresent(extra, batchsettlement.ExtraPaymentFlow) {
		flow, ok := extraString(extra, batchsettlement.ExtraPaymentFlow)
		if !ok || flow != "authorization" {
			return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrPaymentFlow)
		}
	}
	feePayer, ok := extraString(extra, batchsettlement.ExtraFeePayer)
	if !ok {
		return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrFeePayerMismatch)
	}
	if err := f.resolveFeePayer(ctx, feePayer); err != nil {
		return BatchTerms{}, err
	}
	voucherSigner, err := VoucherSignerFor(config, extra, binding)
	if err != nil {
		return BatchTerms{}, err
	}
	if config.Payer == feePayer || config.PayerAuthorizer == feePayer {
		return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrFeePayerMismatch)
	}
	withdrawDelay, ok := extraInt(extra, batchsettlement.ExtraWithdrawDelay)
	if !ok || withdrawDelay < batchsettlement.MinWithdrawDelay || withdrawDelay > batchsettlement.MaxWithdrawDelay || withdrawDelay < int64(requirements.MaxTimeoutSeconds) {
		return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrWithdrawDelayOutOfRange)
	}
	if int64(config.WithdrawDelay) != withdrawDelay {
		return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrWithdrawDelayMismatch)
	}
	if config.Receiver != requirements.PayTo || config.Token != requirements.Asset {
		return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrChannelState)
	}
	receiverAuthorizer, ok := extraString(extra, batchsettlement.ExtraReceiverAuthorizer)
	if !ok || receiverAuthorizer == "" || receiverAuthorizer != config.ReceiverAuthorizer {
		return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrReceiverAuthorizerMismatch)
	}
	tokenProgram, err := paymentchannels.RequireTokenProgramHint(extra, batchsettlement.ErrTokenProgram)
	if err != nil {
		return BatchTerms{}, err
	}
	mint, err := solana.PublicKeyFromBase58(requirements.Asset)
	if err != nil {
		return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrTokenProgram)
	}
	mintKey := mintOwnerCacheKey(requirements.Network, mint, tokenProgram)
	if !f.mintOwners.fresh(mintKey, f.now()) {
		account, err := f.signer.GetAccountInfo(ctx, mint, requirements.Network, &rpc.GetAccountInfoOpts{
			Encoding:   solana.EncodingBase64,
			Commitment: paymentchannels.StateCommitment,
		})
		if err != nil && !errors.Is(err, rpc.ErrNotFound) {
			return BatchTerms{}, err
		}
		if err != nil || account == nil || account.Value == nil || account.Value.Owner.String() != tokenProgram.String() {
			return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrTokenProgram)
		}
		f.mintOwners.remember(mintKey, f.now())
	}
	terms := BatchTerms{
		FeePayer:           feePayer,
		ReceiverAuthorizer: receiverAuthorizer,
		TokenProgram:       tokenProgram.String(),
		WithdrawDelay:      int(withdrawDelay),
		VoucherSigner:      voucherSigner,
	}
	if extraPresent(extra, batchsettlement.ExtraMemo) {
		memo, ok := extraString(extra, batchsettlement.ExtraMemo)
		if !ok {
			return BatchTerms{}, fmt.Errorf("%s", batchsettlement.ErrSetupTransaction)
		}
		terms.Memo = &memo
	}
	return terms, nil
}

func (f *BatchSvmScheme) deriveChannelID(ctx context.Context, config batchsettlement.BatchChannelConfig, feePayer string) (string, error) {
	if f.hooks.deriveChannelID != nil {
		return f.hooks.deriveChannelID(ctx, config, feePayer)
	}
	payer, err := solana.PublicKeyFromBase58(config.Payer)
	if err != nil {
		return "", fmt.Errorf("%s: %w", batchsettlement.ErrChannelIDMismatch, err)
	}
	payee, err := solana.PublicKeyFromBase58(feePayer)
	if err != nil {
		return "", fmt.Errorf("%s: %w", batchsettlement.ErrChannelIDMismatch, err)
	}
	mint, err := solana.PublicKeyFromBase58(config.Token)
	if err != nil {
		return "", fmt.Errorf("%s: %w", batchsettlement.ErrChannelIDMismatch, err)
	}
	authorizer, err := solana.PublicKeyFromBase58(config.PayerAuthorizer)
	if err != nil {
		return "", fmt.Errorf("%s: %w", batchsettlement.ErrChannelIDMismatch, err)
	}
	salt, err := paymentchannels.ParseU64(config.Salt, "channelConfig.salt")
	if err != nil {
		return "", fmt.Errorf("%s: %w", batchsettlement.ErrChannelIDMismatch, err)
	}
	openSlot, err := paymentchannels.ParseU64(config.OpenSlot, "channelConfig.openSlot")
	if err != nil {
		return "", fmt.Errorf("%s: %w", batchsettlement.ErrChannelIDMismatch, err)
	}
	pda, err := paymentchannels.FindChannelPDA(payer, payee, mint, authorizer, salt, openSlot)
	if err != nil {
		return "", fmt.Errorf("%s: %w", batchsettlement.ErrChannelIDMismatch, err)
	}
	return pda.String(), nil
}

func (f *BatchSvmScheme) resolveFeePayer(ctx context.Context, feePayer string) error {
	for _, address := range f.raw.GetAddresses(ctx, "") {
		if address.String() == feePayer {
			return nil
		}
	}
	return fmt.Errorf("%s", batchsettlement.ErrFeePayerMismatch)
}

func (f *BatchSvmScheme) readChannel(ctx context.Context, network, channelID string) (*generated.Channel, error) {
	if f.hooks.readChannel != nil {
		return f.hooks.readChannel(ctx, network, channelID)
	}
	accountKey, err := solana.PublicKeyFromBase58(channelID)
	if err != nil {
		return nil, err
	}
	var minSlot *uint64
	f.mu.Lock()
	if slot, ok := f.confirmationSlots[network]; ok {
		copied := slot
		minSlot = &copied
	}
	f.mu.Unlock()
	var account *rpc.GetAccountInfoResult
	for attempt := 0; ; attempt++ {
		account, err = f.signer.GetAccountInfo(ctx, accountKey, network, &rpc.GetAccountInfoOpts{
			Encoding:       solana.EncodingBase64,
			Commitment:     paymentchannels.StateCommitment,
			MinContextSlot: minSlot,
		})
		// solana-go turns a null account into ErrNotFound. A channel that has
		// not been opened yet is absent
		if errors.Is(err, rpc.ErrNotFound) {
			return nil, nil
		}
		if err == nil {
			break
		}
		if attempt+1 >= ChannelReadAttempts || (minSlot == nil && !isTransientRPCError(err)) {
			return nil, err
		}
		if err := f.waitForChannelRead(ctx, attempt); err != nil {
			return nil, err
		}
	}
	if account == nil || account.Value == nil {
		return nil, nil
	}
	return paymentchannels.DecodeChannel(account.Value.Data.GetBinary())
}

func (f *BatchSvmScheme) fetchChannel(ctx context.Context, network, channelID string) (*generated.Channel, error) {
	if f.hooks.fetchChannel != nil {
		return f.hooks.fetchChannel(ctx, network, channelID)
	}
	channel, ok, err := f.fetchChannelUntil(ctx, network, channelID, func(ch *generated.Channel) bool {
		return ch != nil
	})
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, fmt.Errorf("%s: channel is not visible after confirmation", batchsettlement.ErrChannelState)
	}
	return channel, nil
}

// closeGateSlot remembers one cluster slot for a batch of close-gate checks.
type closeGateSlot struct {
	value uint64
	known bool
}

// Cache avoids a GetSlot per channel in one batch.
func (f *BatchSvmScheme) channelPastCloseGate(ctx context.Context, network string, openSlot int64, cache *closeGateSlot) bool {
	if openSlot <= 0 {
		return false
	}
	if cache == nil || !cache.known {
		current, err := f.signer.GetSlot(ctx, network, paymentchannels.SlotCommitment)
		if err != nil {
			return false
		}
		if cache != nil {
			cache.value = current
			cache.known = true
		}
		return current > uint64(openSlot)+paymentchannels.OpenSlotWindow
	}
	return cache.value > uint64(openSlot)+paymentchannels.OpenSlotWindow
}

// An account past the close gate is closed without polling, so the caller resyncs instead of waiting.
func (f *BatchSvmScheme) fetchChannelOrClosed(ctx context.Context, network, channelID string, openSlot int64, cache *closeGateSlot) (*generated.Channel, bool, error) {
	if f.hooks.fetchChannel != nil {
		channel, err := f.hooks.fetchChannel(ctx, network, channelID)
		return channel, false, err
	}
	channel, err := f.readChannel(ctx, network, channelID)
	if err != nil {
		return nil, false, err
	}
	if channel != nil {
		return channel, false, nil
	}
	if f.channelPastCloseGate(ctx, network, openSlot, cache) {
		return nil, true, nil
	}
	channel, err = f.fetchChannel(ctx, network, channelID)
	return channel, false, err
}

func (f *BatchSvmScheme) fetchChannelUntil(ctx context.Context, network, channelID string, predicate func(*generated.Channel) bool) (*generated.Channel, bool, error) {
	for attempt := 0; attempt < ChannelReadAttempts; attempt++ {
		channel, err := f.readChannel(ctx, network, channelID)
		if err == nil && predicate(channel) {
			return channel, true, nil
		}
		if attempt+1 < ChannelReadAttempts {
			if err := f.waitForChannelRead(ctx, attempt); err != nil {
				return nil, false, err
			}
		}
	}
	return nil, false, nil
}

func (f *BatchSvmScheme) rememberSlot(network string, slot uint64) {
	if slot == 0 {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if slot > f.confirmationSlots[network] {
		f.confirmationSlots[network] = slot
	}
}

func (f *BatchSvmScheme) waitForChannelRead(ctx context.Context, attempt int) error {
	if f.hooks.waitForChannelRead != nil {
		return f.hooks.waitForChannelRead(attempt)
	}
	timer := time.NewTimer(ChannelReadInitialBackoff << attempt)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (f *BatchSvmScheme) observeConfirmation(ctx context.Context, signature solana.Signature, network string, opts *svm.FacilitatorConfirmOptions) error {
	if caps, ok := f.raw.(svm.FacilitatorConfirmWithOptions); ok {
		status, err := caps.ConfirmTransactionWithOptions(ctx, signature, network, opts)
		if status != nil {
			f.rememberSlot(network, status.Slot)
		}
		return err
	}
	return f.raw.ConfirmTransaction(ctx, signature, network)
}

func (f *BatchSvmScheme) broadcastDurably(
	ctx context.Context,
	key, network, payer string,
	broadcast func(func(signature, wire string) error) (string, error),
) (durableResult, error) {
	if f.hooks.broadcastDurably != nil {
		return f.hooks.broadcastDurably(ctx, key, network, payer, broadcast)
	}
	if recorded, ok, err := f.pendingStore.Get(ctx, key); err != nil {
		return durableResult{}, err
	} else if ok {
		recovered, err := f.reconcileBroadcast(ctx, key, recorded, network, payer)
		if err == nil && recovered.OK {
			f.forgetPending(ctx, key, recorded)
		}
		return recovered, err
	}
	return f.broadcastUnchecked(ctx, key, network, payer, broadcast)
}

// broadcastUnchecked is broadcastDurably for callers that already read the pending key.
func (f *BatchSvmScheme) broadcastUnchecked(
	ctx context.Context,
	key, network, payer string,
	broadcast func(func(signature, wire string) error) (string, error),
) (durableResult, error) {
	return f.broadcastReserving(key)(ctx, key, network, payer, broadcast)
}

// broadcastReserving is broadcastUnchecked under a separate reservation key, for
// an operation whose pending record must outlive the chain state it was sent from.
func (f *BatchSvmScheme) broadcastReserving(reservation string) broadcaster {
	return func(ctx context.Context, key, network, payer string, broadcast func(func(signature, wire string) error) (string, error)) (durableResult, error) {
		if f.hooks.broadcastDurably != nil {
			return f.hooks.broadcastDurably(ctx, key, network, payer, broadcast)
		}
		return f.sendDurably(ctx, key, reservation, network, payer, broadcast)
	}
}

// sendDurably reserves reservation in the duplicate store before sending and
// keeps a timed-out broadcast under key in the pending store.
func (f *BatchSvmScheme) sendDurably(
	ctx context.Context,
	key, reservation, network, payer string,
	broadcast func(func(signature, wire string) error) (string, error),
) (durableResult, error) {
	var reserved, reservedWire string
	signature, err := broadcast(func(broadcastSignature, wire string) error {
		record := encodeBroadcastRecord(broadcastSignature, blockhashOfWire(wire), "")
		_, ok, err := f.duplicateStore.Reserve(ctx, reservation, record, ReservationTTL)
		if err != nil {
			return err
		}
		if ok {
			reserved, reservedWire = record, wire
			return nil
		}
		return errReservationHeld
	})
	if err != nil {
		if errors.Is(err, errReservationHeld) {
			return durableResult{Response: SettleFailure(x402.Network(network), ChannelBusy, payer, "another settlement of this operation is in flight")}, nil
		}
		pending, found := PendingSignatureOf(err)
		if !found {
			f.releaseReservation(ctx, reservation, reserved)
			return durableResult{}, err
		}
		// A retry needs the blockhash to tell that this broadcast can no longer land,
		// and the wire to send it again while it still can.
		if reservedSignature, blockhash, _ := parseBroadcastRecord(reserved); reservedSignature == pending {
			pending = encodeBroadcastRecord(pending, blockhash, reservedWire)
		}
		return durableResult{Response: f.recordPending(ctx, key, pending, payer, network, err)}, nil
	}
	return durableResult{OK: true, Signature: signature}, nil
}

// recordPending keeps record under key so a retry reconciles it, then answers settlement_pending
// for the record's signature.
func (f *BatchSvmScheme) recordPending(ctx context.Context, key, record, payer, network string, cause error) *x402.SettleResponse {
	recoveryCtx, cancel := recoveryContext(ctx)
	defer cancel()
	response := RecordPendingOrTerminal(recoveryCtx, f.pendingStore, key, record, payer, x402.Network(network), cause)
	response.Transaction, _, _ = parseBroadcastRecord(record)
	return response
}

// releaseReservation frees key after a broadcast that can no longer land. A store
// error is ignored (the reservation lapses); an empty key names no reservation.
func (f *BatchSvmScheme) releaseReservation(ctx context.Context, key, signature string) {
	if key == "" || signature == "" {
		return
	}
	recoveryCtx, cancel := recoveryContext(ctx)
	defer cancel()
	_ = f.duplicateStore.Release(recoveryCtx, key, signature)
}

func (f *BatchSvmScheme) reconcileBroadcast(ctx context.Context, key, signature, network, payer string) (durableResult, error) {
	return f.reconcileBroadcastAt(ctx, key, key, signature, network, payer)
}

// reconcileBroadcastAt awaits the confirmation of the broadcast record already
// held under key and reserved under reservationKey, sending its kept transaction
// again first. One that failed onchain, or expired without landing, clears the pending record and
// frees the reservation so a retry sends afresh. An unconfirmed one that may
// still land stays pending. The caller clears the pending record once it has
// finished the operation.
func (f *BatchSvmScheme) reconcileBroadcastAt(ctx context.Context, key, reservationKey, record, network, payer string) (durableResult, error) {
	if f.hooks.reconcileBroadcast != nil {
		return f.hooks.reconcileBroadcast(ctx, key, record, network, payer)
	}
	signature, blockhash, wire := parseBroadcastRecord(record)
	parsed, err := solana.SignatureFromBase58(signature)
	if err != nil {
		return durableResult{}, err
	}
	f.resendKept(ctx, parsed, wire, network)
	// The reservation holds the record without its wire.
	reservation := encodeBroadcastRecord(signature, blockhash, "")
	if err := f.observeConfirmation(ctx, parsed, network, &svm.FacilitatorConfirmOptions{SearchTransactionHistory: true}); err != nil {
		var onchain *svm.TransactionOnchainFailureError
		if errors.As(err, &onchain) {
			f.forgetPending(ctx, key, signature)
			f.releaseReservation(ctx, reservationKey, reservation)
			return durableResult{Response: SettleFailureWithTransaction(x402.Network(network), "transaction_failed", payer, onchain.Error(), signature)}, nil
		}
		if f.expiredWithoutLanding(ctx, parsed, blockhash, network) {
			f.forgetPending(ctx, key, signature)
			f.releaseReservation(ctx, reservationKey, reservation)
			return durableResult{Response: SettleFailureWithTransaction(
				x402.Network(network),
				"transaction_failed",
				payer,
				fmt.Sprintf("transaction %s expired before confirmation: its blockhash is no longer valid and the network has no record of it", signature),
				signature,
			)}, nil
		}
		return durableResult{Response: f.recordPending(ctx, key, record, payer, network, err)}, nil
	}
	return durableResult{OK: true, Signature: signature}, nil
}

// forgetPending deletes the pending record of key while it still names signature,
// given bare or as a broadcast record.
func (f *BatchSvmScheme) forgetPending(ctx context.Context, key, signature string) {
	recoveryCtx, cancel := recoveryContext(ctx)
	defer cancel()
	current, found, err := f.pendingStore.Get(recoveryCtx, key)
	if err != nil || !found {
		return
	}
	currentSignature, _, _ := parseBroadcastRecord(current)
	if wanted, _, _ := parseBroadcastRecord(signature); currentSignature != wanted {
		return
	}
	_ = f.pendingStore.Delete(recoveryCtx, key)
}

// broadcaster sends a prepared transaction under a durable operation key.
type broadcaster func(ctx context.Context, key, network, payer string, send func(func(signature, wire string) error) (string, error)) (durableResult, error)

// submitRedemption sends a redemption after checking the pending record of key.
func (f *BatchSvmScheme) submitRedemption(ctx context.Context, feePayer, network string, instructions []solana.Instruction, key, payer string) (durableResult, error) {
	return f.submitWith(ctx, f.broadcastDurably, feePayer, network, instructions, key, payer)
}

func (f *BatchSvmScheme) submitWith(ctx context.Context, broadcastWith broadcaster, feePayer, network string, instructions []solana.Instruction, key, payer string) (durableResult, error) {
	if f.hooks.submitRedemption != nil {
		return f.hooks.submitRedemption(ctx, feePayer, network, instructions, key, payer)
	}
	return broadcastWith(ctx, key, network, payer, func(onPrepared func(string, string) error) (string, error) {
		feeKey, err := solana.PublicKeyFromBase58(feePayer)
		if err != nil {
			return "", err
		}
		opts := f.redemptionOptions(instructions, onPrepared)
		if opts.FacilitatorTransactionVersion == paymentchannels.FacilitatorTransactionVersion1 && !paymentchannels.FacilitatorV1TransactionFits(feeKey, instructions, opts) {
			return "", fmt.Errorf("%s: redemption does not fit one version-1 transaction (%d bytes, %d account keys, %d instructions)", batchsettlement.ErrPayloadType, solana.MaxTransactionSizeV1, solana.MaxAddressesV1, solana.MaxInstructionsV1)
		}
		signature, err := paymentchannels.SubmitChannelTransactionWithSigner(ctx, f.raw, f.signer, feeKey, network, instructions, opts)
		if err != nil {
			var simulation *paymentchannels.ChannelSimulationError
			if errors.As(err, &simulation) {
				return "", fmt.Errorf("%s: %s", batchsettlement.ErrSettlementSimulation, simulation.Unwrap().Error())
			}
			return "", err
		}
		return signature, nil
	})
}

func (f *BatchSvmScheme) assertClaimChannel(channel *generated.Channel, config batchsettlement.BatchChannelConfig, terms BatchTerms, requirements types.PaymentRequirements, allowed []generated.ChannelStatus) error {
	hash, err := paymentchannels.GetChannelDistributionHash([]paymentchannels.Split{{
		Recipient: requirements.PayTo,
		BPS:       batchsettlement.FullSplitBPS,
	}})
	if err != nil {
		return fmt.Errorf("%s", batchsettlement.ErrChannelState)
	}
	salt, err := paymentchannels.ParseU64(config.Salt, "channelConfig.salt")
	if err != nil {
		return fmt.Errorf("%s", batchsettlement.ErrChannelState)
	}
	openSlot, err := paymentchannels.ParseU64(config.OpenSlot, "channelConfig.openSlot")
	if err != nil {
		return fmt.Errorf("%s", batchsettlement.ErrChannelState)
	}
	if channel.Discriminator != uint8(generated.AccountDiscriminator_Channel) ||
		!statusIn(channel, allowed) ||
		channel.Payer.String() != config.Payer ||
		channel.Payee.String() != terms.FeePayer ||
		channel.RentPayer.String() != terms.FeePayer ||
		channel.AuthorizedSigner.String() != config.PayerAuthorizer ||
		channel.Mint.String() != requirements.Asset ||
		channel.GracePeriod != uint32(terms.WithdrawDelay) ||
		channel.Salt != salt ||
		channel.OpenSlot != openSlot ||
		channel.DistributionHash != hash {
		return fmt.Errorf("%s", batchsettlement.ErrChannelState)
	}
	return nil
}

func (f *BatchSvmScheme) distributeInstruction(ctx context.Context, channelID string, channel *generated.Channel, terms BatchTerms, requirements types.PaymentRequirements) (solana.Instruction, error) {
	if f.hooks.distributeInstruction != nil {
		return f.hooks.distributeInstruction(ctx, channelID, channel, terms, requirements)
	}
	id, err := solana.PublicKeyFromBase58(channelID)
	if err != nil {
		return nil, err
	}
	tokenProgram, err := solana.PublicKeyFromBase58(terms.TokenProgram)
	if err != nil {
		return nil, err
	}
	return paymentchannels.BuildDistributeInstruction(paymentchannels.DistributeInstructionArgs{
		Channel:       id,
		Payer:         channel.Payer,
		Payee:         channel.Payee,
		RentPayer:     channel.RentPayer,
		Mint:          channel.Mint,
		TokenProgram:  tokenProgram,
		Splits:        []paymentchannels.Split{{Recipient: requirements.PayTo, BPS: batchsettlement.FullSplitBPS}},
		Network:       requirements.Network,
		TreasuryOwner: f.config.PaymentChannelsTreasuryOwner,
	})
}

func (f *BatchSvmScheme) sealDependencies() SealDependencies {
	if f.hooks.sealDependencies != nil {
		return f.hooks.sealDependencies()
	}
	return f.defaultSealDependencies()
}

func (f *BatchSvmScheme) defaultSealDependencies() SealDependencies {
	return SealDependencies{
		PendingStore: f.pendingStore,
		PayoutStore:  f.payoutStore,
		ResolveTerms: f.resolveTerms,
		ReadBinding: func(ctx context.Context, network, channelID string) (ChannelBinding, error) {
			return ReadReceiverAuthorizer(ctx, f.channelStorage, f.history, network, channelID, nil)
		},
		IsDelegatedAuthorizer: func(bound string) bool { return IsDelegatedAuthorizer(f.delegated, bound) },
		ResolveDelegatedIdentity: func(ctx context.Context, settle DelegatedSettleContext) (string, error) {
			return ResolveDelegatedIdentity(ctx, f.delegated, settle)
		},
		DeriveChannelID: f.deriveChannelID,
		FetchChannel:    f.fetchChannel,
		FetchChannelOrClosed: func(ctx context.Context, network, channelID string, openSlot int64) (*generated.Channel, bool, error) {
			return f.fetchChannelOrClosed(ctx, network, channelID, openSlot, nil)
		},
		AssertClaimChannel:      f.assertClaimChannel,
		DistributeInstruction:   f.distributeInstruction,
		SubmitRedemption:        f.submitRedemption,
		ReconcileBroadcast:      f.reconcileBroadcast,
		AttributeClose:          f.attributeClose,
		NowSeconds:              f.now,
		OnDistributionConfirmed: f.config.OnDistributionConfirmed,
	}
}

func (f *BatchSvmScheme) assertServerModeProof(payload batchsettlement.ParsedBatchPayload, channelID string, requirements types.PaymentRequirements, bound ProofAmountBound) error {
	return AssertServerModeProof(payload, channelID, requirements, bound, f.now())
}

type recordingSigner struct {
	paymentchannels.PaymentChannelFacilitatorSigner
	scheme *BatchSvmScheme
}

func (s *recordingSigner) ConfirmTransaction(ctx context.Context, signature solana.Signature, network string) error {
	return s.scheme.observeConfirmation(ctx, signature, network, nil)
}

type signerProgramQuerier struct {
	signer interface {
		GetProgramAccounts(context.Context, string, solana.PublicKey, *rpc.GetProgramAccountsOpts) (rpc.GetProgramAccountsResult, error)
	}
	network string
}

func (q signerProgramQuerier) GetProgramAccounts(ctx context.Context, opts *rpc.GetProgramAccountsOpts) (rpc.GetProgramAccountsResult, error) {
	return q.signer.GetProgramAccounts(ctx, q.network, paymentchannels.ProgramID, opts)
}

func payloadRecord(payload any) (map[string]any, bool) {
	record, ok := payload.(map[string]any)
	return record, ok
}

func decodeAs[T any](value any) (T, error) {
	var out T
	raw, err := json.Marshal(normalizeIntegralJSONNumbers(value))
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, err
	}
	return out, nil
}

func normalizeIntegralJSONNumbers(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(typed))
		for key, item := range typed {
			out[key] = normalizeIntegralJSONNumbers(item)
		}
		return out
	case []any:
		out := make([]any, len(typed))
		for i, item := range typed {
			out[i] = normalizeIntegralJSONNumbers(item)
		}
		return out
	case json.Number:
		if canon, ok := types.CanonicalIntegralJSONNumber(typed); ok {
			return canon
		}
		return typed
	default:
		return value
	}
}

func extraInt(extra map[string]any, key string) (int64, bool) {
	if !extraPresent(extra, key) {
		return 0, false
	}
	parsed, err := paymentchannels.ParseU64(extra[key], key)
	if err != nil {
		return 0, false
	}
	return int64(parsed), true
}

func randomBatchMemo() (string, error) {
	var buf [16]byte
	if _, err := crand.Read(buf[:]); err != nil {
		return "", err
	}
	return "x402:batch:" + hex.EncodeToString(buf[:]), nil
}
