package facilitator

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
	"github.com/x402-foundation/x402/go/v2/types"
)

// BatchSettlementEvmSchemeConfig holds optional facilitator configuration.
type BatchSettlementEvmSchemeConfig struct {
	// EIP6492AllowedFactories is the allowlist of factory contract addresses (hex strings,
	// case-insensitive) the facilitator will call to deploy an undeployed (ERC-6492
	// counterfactual) smart wallet before an ERC-3009 deposit. A non-empty list enables
	// counterfactual deposit support; an empty list (the default) denies all factory
	// deployment, so counterfactual deposits are rejected with ErrFactoryNotAllowed.
	EIP6492AllowedFactories []string
	PendingSettlementStore  x402.PendingSettlementStore
	// VoucherStore enables facilitator-managed custody. Nil keeps self-managed mode.
	// Every field on VoucherStoreConfig is read only when this is set.
	VoucherStore *VoucherStoreConfig
	// ResolveCallerIdentity resolves a stable caller identity for a delegated settle.
	// With an authorizer signer, /supported advertises extra.delegatedRefund: true. Self-managed: an unsigned
	// cooperative refund is accepted only from the caller that created the channel.
	// Facilitator-managed: also authorizes refunds on channels whose 402 omits
	// extra.refundAuthorizer.
	ResolveCallerIdentity ResolveCallerIdentity
	DelegatedAuthStore    storage.DelegatedAuthStore
	SubmitMode            SubmitMode
	AuthorizerSubmitter   evm.FacilitatorEvmSigner
	// Logger receives facilitator events. Nil uses slog.Default().
	Logger *slog.Logger
	// OnStorageError is called when removing a binding after a failed deposit
	// fails; the deposit error is returned to the caller instead. Nil logs it through Logger.
	OnStorageError func(err error, network, channelId string)
}

type voucherStoreRuntime struct {
	storage             storage.ChannelStorage[*FacilitatorChannel]
	lockStorage         storage.ChannelLockStorage
	settleTargetStorage storage.SettleTargetStorage
	withdrawDelay       int
	onchainStateTtlMs   *int64
	keepFinishedRows    bool
}

// BatchSettlementEvmScheme implements SchemeNetworkFacilitator for batch settlement on EVM.
type BatchSettlementEvmScheme struct {
	signer                evm.FacilitatorEvmSigner
	authorizerSigner      batchsettlement.AuthorizerSigner
	config                BatchSettlementEvmSchemeConfig
	submitMode            SubmitMode
	authorizerSubmitter   evm.FacilitatorEvmSigner
	pendingStore          x402.PendingSettlementStore
	voucherStore          *voucherStoreRuntime
	resolveCallerIdentity ResolveCallerIdentity
	delegatedAuthStore    storage.DelegatedAuthStore
	onStorageError        func(err error, network, channelId string)
	logger                *slog.Logger
}

// NewBatchSettlementEvmScheme creates a new batch settlement facilitator scheme.
func NewBatchSettlementEvmScheme(signer evm.FacilitatorEvmSigner, authorizerSigner batchsettlement.AuthorizerSigner) *BatchSettlementEvmScheme {
	s, err := NewBatchSettlementEvmSchemeWithConfig(signer, authorizerSigner, nil)
	if err != nil {
		panic(err)
	}
	return s
}

// NewBatchSettlementEvmSchemeWithConfig creates a batch settlement facilitator scheme with
// optional configuration (e.g. the ERC-6492 factory allowlist for counterfactual deposits).
// A nil config behaves identically to NewBatchSettlementEvmScheme.
//
// WaitForTransactionReceipt on signer (and on config.AuthorizerSubmitter) must return the
// receipt's Logs: deposit and refund settle responses derive channelState from the Deposited,
// Claimed and Refunded events, and a receipt with nil Logs fails with ErrReceiptLogsUnavailable.
func NewBatchSettlementEvmSchemeWithConfig(
	signer evm.FacilitatorEvmSigner,
	authorizerSigner batchsettlement.AuthorizerSigner,
	config *BatchSettlementEvmSchemeConfig,
) (*BatchSettlementEvmScheme, error) {
	s := &BatchSettlementEvmScheme{
		signer:           signer,
		authorizerSigner: authorizerSigner,
		pendingStore:     x402.NewInMemoryPendingSettlementStore(),
		submitMode:       SubmitModeRelay,
	}
	if config != nil {
		s.config = *config
		if err := AssertDirectAuthorizerSubmitter(config.SubmitMode, authorizerSigner, config.AuthorizerSubmitter); err != nil {
			return nil, err
		}
		if config.VoucherStore != nil && authorizerSigner == nil {
			return nil, fmt.Errorf("voucherStore requires authorizerSigner")
		}
		if config.SubmitMode != "" {
			s.submitMode = config.SubmitMode
		}
		s.authorizerSubmitter = config.AuthorizerSubmitter
		if config.PendingSettlementStore != nil {
			s.pendingStore = config.PendingSettlementStore
		}
		if config.ResolveCallerIdentity != nil && config.DelegatedAuthStore == nil {
			return nil, fmt.Errorf("resolveCallerIdentity requires delegatedAuthStore")
		}
		s.resolveCallerIdentity = config.ResolveCallerIdentity
		s.delegatedAuthStore = config.DelegatedAuthStore
		s.logger = config.Logger
		s.onStorageError = config.OnStorageError
		if config.VoucherStore != nil {
			if config.VoucherStore.Storage == nil {
				return nil, fmt.Errorf("voucherStore.storage is required")
			}
			lockStorage := channelLockStorage(config.VoucherStore.LockStorage, config.VoucherStore.Storage)
			if lockStorage == nil {
				return nil, fmt.Errorf("voucherStore.lockStorage is required when storage does not implement ChannelLockStorage")
			}
			withdrawDelay := config.VoucherStore.WithdrawDelay
			if withdrawDelay == 0 {
				withdrawDelay = batchsettlement.MinWithdrawDelay
			}
			settleTargets := config.VoucherStore.SettleTargetStorage
			if settleTargets == nil {
				settleTargets = storage.NewChannelSettleTargets(config.VoucherStore.Storage)
			}
			s.voucherStore = &voucherStoreRuntime{
				storage:             config.VoucherStore.Storage,
				lockStorage:         lockStorage,
				settleTargetStorage: settleTargets,
				withdrawDelay:       withdrawDelay,
				onchainStateTtlMs:   config.VoucherStore.OnchainStateTtlMs,
				keepFinishedRows:    config.VoucherStore.KeepFinishedRows,
			}
		}
	}
	if s.onStorageError == nil {
		s.onStorageError = s.logStorageError
	}
	return s, nil
}

func channelLockStorage(explicit storage.ChannelLockStorage, store any) storage.ChannelLockStorage {
	if explicit != nil {
		return explicit
	}
	lockStorage, _ := store.(storage.ChannelLockStorage)
	return lockStorage
}

func (f *BatchSettlementEvmScheme) log() *slog.Logger {
	if f.logger == nil {
		return slog.Default()
	}
	return f.logger
}

func (f *BatchSettlementEvmScheme) logStorageError(err error, network, channelId string) {
	f.log().Error("batch-settlement: delegated auth store operation failed", "error", err, "network", network, "channelId", channelId)
}

// SetPendingSettlementStore overrides the default in-memory PendingSettlementStore.
func (f *BatchSettlementEvmScheme) SetPendingSettlementStore(store x402.PendingSettlementStore) {
	if store != nil {
		f.pendingStore = store
	}
}

// Scheme returns the scheme identifier.
func (f *BatchSettlementEvmScheme) Scheme() string {
	return batchsettlement.SchemeBatched
}

// CaipFamily returns the CAIP family pattern this facilitator supports.
func (f *BatchSettlementEvmScheme) CaipFamily() string {
	return "eip155:*"
}

// GetExtra returns mechanism-specific extra data for the supported kinds endpoint.
func (f *BatchSettlementEvmScheme) GetExtra(_ x402.Network) map[string]interface{} {
	if f.authorizerSigner == nil {
		return nil
	}
	extra := map[string]interface{}{
		"receiverAuthorizer": f.authorizerSigner.Address(),
		"delegatedRefund":    f.resolveCallerIdentity != nil,
	}
	if f.voucherStore != nil {
		extra["withdrawDelay"] = f.voucherStore.withdrawDelay
		extra["voucherManager"] = []string{batchsettlement.VoucherManagerServer, batchsettlement.VoucherManagerFacilitator}
	}
	return extra
}

// GetSigners returns signer addresses used by this facilitator.
func (f *BatchSettlementEvmScheme) GetSigners(_ x402.Network) []string {
	return f.signer.GetAddresses()
}

// Verify verifies a batched payment payload.
func (f *BatchSettlementEvmScheme) Verify(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
) (*x402.VerifyResponse, error) {
	if payload.Accepted.Scheme != batchsettlement.SchemeBatched || requirements.Scheme != batchsettlement.SchemeBatched {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrInvalidScheme}, nil
	}
	if payload.Accepted.Network != requirements.Network {
		return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrNetworkMismatch}, nil
	}

	if storage.IsFacilitatorManaged(requirements.Extra) {
		if f.voucherStore == nil || f.authorizerSigner == nil {
			return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrVoucherStoreUnavailable}, nil
		}
		return VerifyManaged(ctx, f.voucherStoreDeps(), payload, requirements, fctx)
	}

	data := payload.Payload

	if batchsettlement.IsDepositPayload(data) {
		depositPayload, err := batchsettlement.DepositPayloadFromMap(data)
		if err != nil {
			return nil, x402.NewVerifyError(ErrInvalidDepositPayload, "",
				fmt.Sprintf("failed to parse deposit payload: %s", err))
		}
		hasBinding, authErr := f.checkSelfManagedVerifyCaller(ctx, payload, depositPayload.ChannelConfig, depositPayload.Voucher.ChannelId, depositPayload.Deposit.Amount, requirements, fctx, false)
		if authErr != "" {
			return &x402.VerifyResponse{IsValid: false, InvalidReason: authErr, Payer: depositPayload.ChannelConfig.Payer}, nil
		}
		resp, err := VerifyDeposit(ctx, f.signer, depositPayload, requirements, payload.Extensions, fctx, f.config.EIP6492AllowedFactories)
		if err != nil || !resp.IsValid {
			return resp, err
		}
		if f.resolveCallerIdentity != nil && !hasBinding && usesDelegatedAuthorizer(f.authorizerSigner, depositPayload.ChannelConfig) && isVerifyExtraChannelOpen(resp.Extra) {
			return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrDelegatedSettleUnauthenticated, Payer: depositPayload.ChannelConfig.Payer}, nil
		}
		return resp, nil
	}

	if batchsettlement.IsVoucherPayload(data) {
		voucherPayload, err := batchsettlement.VoucherPayloadFromMap(data)
		if err != nil {
			return nil, x402.NewVerifyError(ErrInvalidVoucherPayload, "",
				fmt.Sprintf("failed to parse voucher payload: %s", err))
		}
		if _, authErr := f.checkSelfManagedVerifyCaller(ctx, payload, voucherPayload.ChannelConfig, voucherPayload.Voucher.ChannelId, requirements.Amount, requirements, fctx, true); authErr != "" {
			return &x402.VerifyResponse{IsValid: false, InvalidReason: authErr, Payer: voucherPayload.ChannelConfig.Payer}, nil
		}
		return VerifyVoucher(ctx, f.signer, voucherPayload, requirements, voucherPayload.ChannelConfig)
	}

	if batchsettlement.IsRefundPayload(data) {
		refundPayload, err := batchsettlement.RefundPayloadFromMap(data)
		if err != nil {
			return nil, x402.NewVerifyError(ErrInvalidRefundPayload, "",
				fmt.Sprintf("failed to parse refund payload: %s", err))
		}
		if _, authErr := f.checkSelfManagedVerifyCaller(ctx, payload, refundPayload.ChannelConfig, refundPayload.Voucher.ChannelId, "", requirements, fctx, true); authErr != "" {
			return &x402.VerifyResponse{IsValid: false, InvalidReason: authErr, Payer: refundPayload.ChannelConfig.Payer}, nil
		}
		resp, err := VerifyRefundVoucher(ctx, f.signer, refundPayload, requirements, refundPayload.ChannelConfig)
		if err != nil || !resp.IsValid {
			return resp, err
		}
		if storeErr := f.voucherStoreRefundError(ctx, refundPayload.Voucher.ChannelId); storeErr != "" {
			return &x402.VerifyResponse{IsValid: false, InvalidReason: storeErr, Payer: resp.Payer}, nil
		}
		return resp, nil
	}

	return &x402.VerifyResponse{IsValid: false, InvalidReason: ErrInvalidPayload}, nil
}

// Settle settles a batched payment onchain.
func (f *BatchSettlementEvmScheme) Settle(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
) (*x402.SettleResponse, error) {
	data := payload.Payload
	network := x402.Network(requirements.Network)

	dataSuffix, err := evm.ResolveDataSuffix(fctx, evm.DataSuffixContext{Payload: payload, Requirements: requirements})
	if err != nil {
		return nil, x402.NewSettleError(ErrInvalidPayload, "", network, "", err.Error())
	}

	managed := storage.IsFacilitatorManaged(requirements.Extra)
	if managed {
		if f.voucherStore == nil || f.authorizerSigner == nil {
			return &x402.SettleResponse{
				Success:     false,
				ErrorReason: ErrVoucherStoreUnavailable,
				Transaction: "",
				Network:     network,
			}, nil
		}
		if !batchsettlement.IsClaimPayload(data) && !batchsettlement.IsSettlePayload(data) {
			return SettleManaged(ctx, f.voucherStoreDeps(), payload, requirements, fctx, dataSuffix)
		}
	}

	if batchsettlement.IsDepositPayload(data) {
		depositPayload, err := batchsettlement.DepositPayloadFromMap(data)
		if err != nil {
			return nil, x402.NewSettleError(ErrInvalidDepositPayload, "", network, "",
				fmt.Sprintf("failed to parse deposit payload: %s", err))
		}
		var delegatedBinding *DelegatedDepositBinding
		if usesDelegatedAuthorizer(f.authorizerSigner, depositPayload.ChannelConfig) {
			delegatedCaller, bindErr := ResolveDepositDelegatedCaller(ctx, f.resolveCallerIdentity, f.delegatedAuthStore,
				payload, depositPayload, requirements, fctx)
			if bindErr != nil {
				return nil, bindErr
			}
			delegatedBinding = newDelegatedDepositBinding(f.delegatedAuthStore, delegatedCaller, f.onStorageError)
		} else if f.resolveCallerIdentity != nil {
			if bindErr := batchsettlement.ChannelIdBindingError(depositPayload.ChannelConfig, depositPayload.Voucher.ChannelId, requirements.Network); bindErr != "" {
				return nil, x402.NewSettleError(bindErr, depositPayload.ChannelConfig.Payer, network, "",
					"channelId does not match channelConfig")
			}
			if authErr := checkDelegatedChannelCaller(ctx, f.resolveCallerIdentity, f.delegatedAuthStore, DelegatedSettleContext{
				Ctx:                ctx,
				Step:               DelegatedSettleStepDeposit,
				ChannelId:          depositPayload.Voucher.ChannelId,
				Network:            requirements.Network,
				Payer:              depositPayload.ChannelConfig.Payer,
				Amount:             depositPayload.Deposit.Amount,
				Payload:            payload,
				Requirements:       requirements,
				FacilitatorContext: fctx,
			}, false, false); authErr != "" {
				return nil, x402.NewSettleError(authErr, depositPayload.ChannelConfig.Payer, network, "",
					"delegated deposit settle is unauthenticated")
			}
		}
		settled, _, err := SettleDeposit(ctx, f.signer, depositPayload, requirements, payload.Extensions, fctx, dataSuffix, f.config.EIP6492AllowedFactories, f.pendingStore,
			delegatedBinding)
		if err != nil {
			return nil, err
		}
		return settled, nil
	}

	if batchsettlement.IsClaimPayload(data) {
		claimPayload, err := batchsettlement.ClaimPayloadFromMap(data)
		if err != nil {
			return nil, x402.NewSettleError(ErrInvalidClaimPayload, "", network, "",
				fmt.Sprintf("failed to parse claim payload: %s", err))
		}
		claimChannelIDs, authErr := f.checkClaimDelegatedCaller(ctx, payload, claimPayload, requirements, fctx, managed)
		if authErr != "" {
			return failSettle(requirements, authErr), nil
		}
		if managed {
			begun := make([]attestedClaim, 0, len(claimPayload.Claims))
			counts := make([]uint64, 0, len(claimPayload.Claims))
			now := time.Now().UnixMilli()
			for i, claim := range claimPayload.Claims {
				var channelID string
				if i < len(claimChannelIDs) {
					channelID = claimChannelIDs[i]
				} else {
					var idErr error
					channelID, idErr = batchsettlement.ComputeChannelId(claim.Voucher.Channel, requirements.Network)
					if idErr != nil {
						_ = abortAttestedClaims(ctx, f.voucherStore.storage, begun)
						return nil, idErr
					}
				}
				one, result, beginErr := beginAttestedClaim(ctx, f.voucherStore.storage, channelID, claim, now)
				if beginErr != nil {
					_ = abortAttestedClaims(ctx, f.voucherStore.storage, begun)
					return nil, beginErr
				}
				switch result {
				case beginStarted:
				case beginBusy, beginSuperseded, beginAlreadyClaimed, beginMissing:
					_ = abortAttestedClaims(ctx, f.voucherStore.storage, begun)
					return &x402.SettleResponse{
						Success:     false,
						ErrorReason: ErrChannelBusy,
						Transaction: "",
						Network:     network,
					}, nil
				default:
					_ = abortAttestedClaims(ctx, f.voucherStore.storage, begun)
					return nil, fmt.Errorf("unexpected begin result %d", result)
				}
				begun = append(begun, one)
				counts = append(counts, chargeCountUint(one.Count))
			}
			claimSuffix, suffixErr := evm.ResolveDataSuffix(fctx, evm.DataSuffixContext{
				Payload:      payload,
				Requirements: requirements,
				Metadata:     batchsettlement.ChargeCountsMetadata(counts),
			})
			if suffixErr != nil {
				_ = abortAttestedClaims(ctx, f.voucherStore.storage, begun)
				return nil, x402.NewSettleError(ErrInvalidPayload, "", network, "", suffixErr.Error())
			}
			claimed := map[string]struct{}{}
			settled, err := SubmitClaim(ctx, SubmitClaimInput{
				Network:    requirements.Network,
				Claims:     claimPayload.Claims,
				Signature:  claimPayload.ClaimAuthorizerSignature,
				DataSuffix: claimSuffix,
				OnClaimed:  func(ids map[string]struct{}) { claimed = ids },
			}, f.submitContext())
			landed, releaseErr := releaseAttestedClaims(ctx, f.voucherStore.storage, begun, err, settled)
			if err != nil {
				if releaseErr != nil {
					return nil, releaseErr
				}
				return nil, err
			}
			if !landed {
				if releaseErr != nil {
					return nil, releaseErr
				}
				return f.withFailedClaimState(ctx, settled, claimPayload.Claims, requirements.Network), nil
			}
			if afterErr := afterClaim(ctx, f.voucherStore.storage, claimPayload.Claims, requirements.Network, f.voucherStore.settleTargetStorage, nil, begun, claimed); afterErr != nil || releaseErr != nil {
				f.log().Error("batch-settlement: claim landed but attested bookkeeping failed", "error", errors.Join(afterErr, releaseErr), "network", requirements.Network)
			}
			return settled, nil
		}
		settled, err := SubmitClaim(ctx, SubmitClaimInput{
			Network:    requirements.Network,
			Claims:     claimPayload.Claims,
			Signature:  claimPayload.ClaimAuthorizerSignature,
			DataSuffix: dataSuffix,
		}, f.submitContext())
		if err != nil {
			return nil, err
		}
		return f.withFailedClaimState(ctx, settled, claimPayload.Claims, requirements.Network), nil
	}

	if batchsettlement.IsEnrichedRefundPayload(data) {
		refundPayload, err := batchsettlement.EnrichedRefundPayloadFromMap(data)
		if err != nil {
			return nil, x402.NewSettleError(ErrInvalidRefundPayload, "", network, "",
				fmt.Sprintf("failed to parse refund payload: %s", err))
		}
		if consentErr := f.checkSelfManagedRefundCaller(ctx, payload, refundPayload, requirements, fctx); consentErr != "" {
			return &x402.SettleResponse{
				Success:     false,
				ErrorReason: consentErr,
				Transaction: "",
				Network:     network,
			}, nil
		}
		if len(refundPayload.Claims) > 0 {
			if _, claimAuthErr := f.checkClaimDelegatedCaller(ctx, payload, &batchsettlement.BatchSettlementClaimPayload{
				Claims:                   refundPayload.Claims,
				ClaimAuthorizerSignature: refundPayload.ClaimAuthorizerSignature,
			}, requirements, fctx, false); claimAuthErr != "" {
				return failSettle(requirements, claimAuthErr), nil
			}
		}
		return SubmitRefund(ctx, SubmitRefundInput{
			Network:    requirements.Network,
			Payload:    refundPayload,
			DataSuffix: dataSuffix,
		}, f.submitContext())
	}

	if batchsettlement.IsSettlePayload(data) {
		settlePayload, err := batchsettlement.SettlePayloadFromMap(data)
		if err != nil {
			return nil, x402.NewSettleError(ErrInvalidSettlePayload, "", network, "",
				fmt.Sprintf("failed to parse settle payload: %s", err))
		}
		return ExecuteSettle(ctx, f.signer, settlePayload, requirements, dataSuffix)
	}

	return nil, x402.NewSettleError(ErrUnknownSettleAction, "", network, "",
		"unrecognized batch-settlement settle action or payload type")
}

// CreateChannelManager creates a FacilitatorChannelManager wired to this scheme's voucher store.
func (f *BatchSettlementEvmScheme) CreateChannelManager(fctx *x402.FacilitatorContext) (*FacilitatorChannelManager, error) {
	if f.voucherStore == nil || f.authorizerSigner == nil {
		return nil, fmt.Errorf("createChannelManager requires voucherStore and authorizerSigner")
	}
	return NewFacilitatorChannelManager(FacilitatorChannelManagerConfig{
		Storage:             f.voucherStore.storage,
		LockStorage:         f.voucherStore.lockStorage,
		Signer:              f.signer,
		AuthorizerSigner:    f.authorizerSigner,
		AuthorizerSubmitter: f.authorizerSubmitter,
		SubmitMode:          f.submitMode,
		Context:             fctx,
		KeepFinishedRows:    f.voucherStore.keepFinishedRows,
		SettleTargetStorage: f.voucherStore.settleTargetStorage,
		Logger:              f.logger,
	})
}

func (f *BatchSettlementEvmScheme) voucherStoreDeps() VoucherStoreDeps {
	return VoucherStoreDeps{
		Signer:                  f.signer,
		AuthorizerSigner:        f.authorizerSigner,
		AuthorizerSubmitter:     f.authorizerSubmitter,
		SubmitMode:              f.submitMode,
		Storage:                 f.voucherStore.storage,
		LockStorage:             f.voucherStore.lockStorage,
		WithdrawDelay:           f.voucherStore.withdrawDelay,
		OnchainStateTtlMs:       f.voucherStore.onchainStateTtlMs,
		ResolveCallerIdentity:   f.resolveCallerIdentity,
		DelegatedAuthStore:      f.delegatedAuthStore,
		EIP6492AllowedFactories: f.config.EIP6492AllowedFactories,
		PendingStore:            f.pendingStore,
		KeepFinishedRows:        f.voucherStore.keepFinishedRows,
		SettleTargetStorage:     f.voucherStore.settleTargetStorage,
		OnStorageError:          f.onStorageError,
		Logger:                  f.logger,
	}
}

func (f *BatchSettlementEvmScheme) submitContext() SubmitContext {
	return SubmitContext{
		SubmitMode:          f.submitMode,
		Signer:              f.signer,
		AuthorizerSigner:    f.authorizerSigner,
		AuthorizerSubmitter: f.authorizerSubmitter,
		PendingStore:        f.pendingStore,
	}
}

func (f *BatchSettlementEvmScheme) checkSelfManagedVerifyCaller(
	ctx context.Context,
	payload types.PaymentPayload,
	channelConfig batchsettlement.ChannelConfig,
	channelId string,
	amount string,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	requireExisting bool,
) (bool, string) {
	if f.resolveCallerIdentity == nil {
		return false, ""
	}
	isDelegated := usesDelegatedAuthorizer(f.authorizerSigner, channelConfig)
	if requireExisting && !isDelegated {
		return false, ""
	}
	if bindErr := batchsettlement.ChannelIdBindingError(channelConfig, channelId, requirements.Network); bindErr != "" {
		return false, bindErr
	}
	return checkDelegatedChannelCallerWithStatus(ctx, f.resolveCallerIdentity, f.delegatedAuthStore, DelegatedSettleContext{
		Ctx:                ctx,
		Step:               DelegatedSettleStepVerify,
		ChannelId:          channelId,
		Network:            requirements.Network,
		Payer:              channelConfig.Payer,
		Amount:             amount,
		Payload:            payload,
		Requirements:       requirements,
		FacilitatorContext: fctx,
	}, isDelegated, requireExisting)
}

func (f *BatchSettlementEvmScheme) checkClaimDelegatedCaller(
	ctx context.Context,
	payload types.PaymentPayload,
	claimPayload *batchsettlement.BatchSettlementClaimPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
	managed bool,
) ([]string, string) {
	if f.resolveCallerIdentity == nil || len(claimPayload.Claims) == 0 {
		return nil, ""
	}
	var channelIDs []string
	if managed {
		channelIDs = make([]string, len(claimPayload.Claims))
	}
	var checks []delegatedChannelBindingCheck
	var seen map[string]int
	firstCheckedIdx := -1
	firstCheckedID := ""
	for i, claim := range claimPayload.Claims {
		requireExisting := claimPayload.ClaimAuthorizerSignature == "" || usesDelegatedAuthorizer(f.authorizerSigner, claim.Voucher.Channel)
		if !managed && !requireExisting {
			continue
		}
		channelID, err := batchsettlement.ComputeChannelId(claim.Voucher.Channel, requirements.Network)
		if err != nil {
			return nil, ErrInvalidClaimPayload
		}
		if managed {
			channelIDs[i] = channelID
		}
		if firstCheckedIdx == -1 {
			firstCheckedIdx = i
			firstCheckedID = channelID
		}
		lowerID := strings.ToLower(channelID)
		if len(claimPayload.Claims) > 1 {
			if seen == nil {
				seen = make(map[string]int, len(claimPayload.Claims))
			}
			if idx, ok := seen[lowerID]; ok {
				checks[idx].requireExisting = checks[idx].requireExisting || requireExisting
				continue
			}
			seen[lowerID] = len(checks)
		}
		checks = append(checks, delegatedChannelBindingCheck{
			channelID:       channelID,
			lowerID:         lowerID,
			requireExisting: requireExisting,
		})
	}
	if len(checks) == 0 {
		return channelIDs, ""
	}
	identity, reason := resolveDelegatedCaller(f.resolveCallerIdentity, f.delegatedAuthStore, DelegatedSettleContext{
		Ctx:                ctx,
		Step:               DelegatedSettleStepClaim,
		ChannelId:          firstCheckedID,
		Network:            requirements.Network,
		Payer:              claimPayload.Claims[firstCheckedIdx].Voucher.Channel.Payer,
		Amount:             claimPayload.Claims[firstCheckedIdx].TotalClaimed,
		Payload:            payload,
		Requirements:       requirements,
		FacilitatorContext: fctx,
	}, true)
	if reason != "" {
		return nil, reason
	}
	lookupCtx := withDelegatedSettleStep(ctx, DelegatedSettleStepClaim)
	if errReason := checkDelegatedChannelBindings(lookupCtx, f.delegatedAuthStore, checks, requirements.Network, identity); errReason != "" {
		return nil, errReason
	}
	return channelIDs, ""
}

func (f *BatchSettlementEvmScheme) checkSelfManagedRefundCaller(
	ctx context.Context,
	payload types.PaymentPayload,
	raw *batchsettlement.BatchSettlementEnrichedRefundPayload,
	requirements types.PaymentRequirements,
	fctx *x402.FacilitatorContext,
) string {
	if amountErr := refundAmountError(raw.Amount); amountErr != "" {
		return amountErr
	}
	if bindErr := batchsettlement.ChannelIdBindingError(raw.ChannelConfig, raw.Voucher.ChannelId, requirements.Network); bindErr != "" {
		return bindErr
	}
	if storeErr := f.voucherStoreRefundError(ctx, raw.Voucher.ChannelId); storeErr != "" {
		return storeErr
	}
	if raw.RefundAuthorizerSignature != "" {
		if f.resolveCallerIdentity != nil && usesDelegatedAuthorizer(f.authorizerSigner, raw.ChannelConfig) {
			return checkDelegatedChannelCaller(ctx, f.resolveCallerIdentity, f.delegatedAuthStore, DelegatedSettleContext{
				Ctx:                ctx,
				Step:               DelegatedSettleStepRefund,
				ChannelId:          raw.Voucher.ChannelId,
				Network:            requirements.Network,
				Payer:              raw.ChannelConfig.Payer,
				Amount:             raw.Amount,
				Payload:            payload,
				Requirements:       requirements,
				FacilitatorContext: fctx,
			}, true, true)
		}
		return ""
	}
	if f.resolveCallerIdentity == nil {
		return ErrRefundAuthorizerSignature
	}
	deps := RefundConsentDeps{ResolveCallerIdentity: f.resolveCallerIdentity, DelegatedAuthStore: f.delegatedAuthStore}
	if identErr := checkRefundCallerIdentity(ctx, deps, payload, raw, raw.Amount, requirements, fctx); identErr != "" {
		return identErr
	}
	return channelConfigReason(raw, requirements)
}

func channelConfigReason(
	raw *batchsettlement.BatchSettlementEnrichedRefundPayload,
	requirements types.PaymentRequirements,
) string {
	channelId, err := batchsettlement.ComputeChannelId(raw.ChannelConfig, requirements.Network)
	if err != nil {
		return ErrInvalidRefundPayload
	}
	if err := ValidateChannelConfig(raw.ChannelConfig, channelId, requirements); err != nil {
		var ve *x402.VerifyError
		if errors.As(err, &ve) && ve.InvalidReason != "" {
			return ve.InvalidReason
		}
		return ErrInvalidRefundPayload
	}
	return ""
}

// voucherStoreRefundError rejects a self-managed refund on a channel held in the voucher store.
// A lookup error fails closed so a store outage cannot route a managed channel around custody.
func (f *BatchSettlementEvmScheme) voucherStoreRefundError(ctx context.Context, channelId string) string {
	if f.voucherStore == nil {
		return ""
	}
	stored, err := f.voucherStore.storage.Get(ctx, channelId)
	if err != nil {
		return ErrVoucherStoreUnavailable
	}
	if stored != nil {
		return ErrVoucherStoreModeMismatch
	}
	return ""
}
