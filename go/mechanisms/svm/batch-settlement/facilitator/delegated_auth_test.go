package facilitator

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	solana "github.com/gagliardetto/solana-go"
	"github.com/gagliardetto/solana-go/rpc"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/svm/batch-settlement"
	batchclient "github.com/x402-foundation/x402/go/v2/mechanisms/svm/batch-settlement/client"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels/generated"
	"github.com/x402-foundation/x402/go/v2/types"
)

const (
	delegatedNow    int64 = 1_800_000_000
	delegatedCaller       = "service-a"
	delegatedSig          = svm.USDCDevnetAddress
)

// tokenOwnerSigner returns mint/ATA accounts owned by the SPL token program:
// a healthy, funded token account for the devnet-USDC settlement ATAs of
// payer, the USDC-mainnet-address receiver and the devnet treasury.
type tokenOwnerSigner struct {
	*scriptedSigner
	payer         solana.PublicKey
	simulateCalls int
}

func (s *tokenOwnerSigner) SimulateTransaction(
	ctx context.Context,
	tx *solana.Transaction,
	network string,
	opts *svm.FacilitatorSimulateTransactionOptions,
) error {
	s.simulateCalls++
	return s.scriptedSigner.SimulateTransaction(ctx, tx, network, opts)
}

func newTokenOwnerSigner(keys ...solana.PrivateKey) *tokenOwnerSigner {
	return &tokenOwnerSigner{scriptedSigner: &scriptedSigner{
		keys:      keys,
		blockhash: solana.MustHashFromBase58("11111111111111111111111111111111"),
	}}
}

func (s *tokenOwnerSigner) GetAccountInfo(
	ctx context.Context,
	account solana.PublicKey,
	network string,
	opts *rpc.GetAccountInfoOpts,
) (*rpc.GetAccountInfoResult, error) {
	_, _ = s.scriptedSigner.GetAccountInfo(ctx, account, network, opts)
	tokenProgram := solana.MustPublicKeyFromBase58(svm.TokenProgramAddress)
	if ata := healthyTokenAccount(
		account,
		solana.MustPublicKeyFromBase58(svm.USDCDevnetAddress),
		tokenProgram,
		s.payer,
		solana.MustPublicKeyFromBase58(svm.USDCMainnetAddress),
		paymentchannels.ResolveTreasuryOwner(solana.PublicKey{}, network),
	); ata != nil {
		return &rpc.GetAccountInfoResult{Value: ata}, nil
	}
	return &rpc.GetAccountInfoResult{Value: &rpc.Account{Owner: tokenProgram}}, nil
}

// SignTransaction co-signs only the fee payer so open simulation can leave the payer slot empty.
func (s *tokenOwnerSigner) SignTransaction(_ context.Context, tx *solana.Transaction, feePayer solana.PublicKey, _ string) error {
	for i := range s.keys {
		if !s.keys[i].PublicKey().Equals(feePayer) {
			continue
		}
		_, err := tx.PartialSign(func(key solana.PublicKey) *solana.PrivateKey {
			if key.Equals(feePayer) {
				return &s.keys[i]
			}
			return nil
		})
		return err
	}
	return errors.New("no signer for fee payer " + feePayer.String())
}

func TestBatchSettlementDelegatedReceiverAuthorization(t *testing.T) {
	ctx := context.Background()
	network := string(svm.SolanaDevnetCAIP2)
	payerKey := mustKey(t)
	payer, err := batchclient.NewPrivateKeySigner(payerKey.String())
	require.NoError(t, err)
	feeKey := mustKey(t)
	server := mustKey(t)
	salt := uint64(0)

	requirements := func(receiverAuthorizer string) types.PaymentRequirements {
		return types.PaymentRequirements{
			Amount: "1000",
			Asset:  svm.USDCDevnetAddress,
			Extra: map[string]any{
				batchsettlement.ExtraFeePayer:           feeKey.PublicKey().String(),
				batchsettlement.ExtraReceiverAuthorizer: receiverAuthorizer,
				batchsettlement.ExtraTokenProgram:       svm.TokenProgramAddress,
				batchsettlement.ExtraWithdrawDelay:      900,
			},
			MaxTimeoutSeconds: 300,
			Network:           network,
			PayTo:             svm.USDCMainnetAddress,
			Scheme:            batchsettlement.Scheme,
		}
	}

	buildOpen := func(t *testing.T, openSlot uint64) *batchclient.BuiltDeposit {
		t.Helper()
		built, err := batchclient.BuildDepositPayload(ctx, batchclient.BuildDepositArgs{
			Payer:              payer,
			Receiver:           svm.USDCMainnetAddress,
			ReceiverAuthorizer: server.PublicKey().String(),
			Mint:               svm.USDCDevnetAddress,
			FeePayer:           feeKey.PublicKey().String(),
			TokenProgram:       svm.TokenProgramAddress,
			Blockhash:          solana.MustHashFromBase58(svm.USDCMainnetAddress),
			OpenSlot:           openSlot,
			DepositAmount:      10_000,
			FirstCharge:        1_000,
			WithdrawDelay:      900,
			Salt:               &salt,
		})
		require.NoError(t, err)
		return built
	}

	channelOf := func(config batchsettlement.BatchChannelConfig, status generated.ChannelStatus, closureStartedAt int64) *generated.Channel {
		hash, err := paymentchannels.GetChannelDistributionHash([]paymentchannels.Split{{
			Recipient: svm.USDCMainnetAddress, BPS: batchsettlement.FullSplitBPS,
		}})
		require.NoError(t, err)
		openSlot, err := paymentchannels.ParseU64(config.OpenSlot, "openSlot")
		require.NoError(t, err)
		channelSalt, err := paymentchannels.ParseU64(config.Salt, "salt")
		require.NoError(t, err)
		return &generated.Channel{
			Discriminator:    uint8(generated.AccountDiscriminator_Channel),
			Bump:             1,
			Version:          1,
			Status:           uint8(status),
			Salt:             channelSalt,
			Deposit:          10_000,
			Settlement:       generated.SettlementWatermarks{},
			ClosureStartedAt: closureStartedAt,
			GracePeriod:      900,
			DistributionHash: hash,
			Payer:            payer.Address(),
			Payee:            feeKey.PublicKey(),
			AuthorizedSigner: payer.Address(),
			Mint:             solana.MustPublicKeyFromBase58(svm.USDCDevnetAddress),
			RentPayer:        feeKey.PublicKey(),
			OpenSlot:         openSlot,
		}
	}

	type delegatedFixture struct {
		storage paymentchannels.PaymentChannelStorage
		scheme  *BatchSvmScheme
		signer  *tokenOwnerSigner
	}

	delegatedScheme := func(identity string, delegate bool) *delegatedFixture {
		storage := paymentchannels.NewInMemoryPaymentChannelStorage()
		signer := newTokenOwnerSigner(feeKey)
		signer.payer = payer.Address()
		cfg := &Config{ChannelStorage: storage}
		if delegate {
			cfg.DelegatedReceiverAuth = &DelegatedReceiverAuth{
				ReceiverAuthorizer: server.PublicKey().String(),
				ResolveCallerIdentity: func(context.Context, DelegatedSettleContext) (string, error) {
					return identity, nil
				},
			}
		}
		scheme := NewBatchSvmScheme(ctx, signer, cfg)
		scheme.now = func() int64 { return delegatedNow }
		fixture := &delegatedFixture{storage: storage, scheme: scheme, signer: signer}
		return fixture
	}

	stubClose := func(fixture *delegatedFixture, channelID string, live *generated.Channel) {
		fixture.scheme.hooks.deriveChannelID = func(context.Context, batchsettlement.BatchChannelConfig, string) (string, error) {
			return channelID, nil
		}
		fixture.scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return live, nil
		}
		fixture.scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return nil, nil
		}
		fixture.scheme.hooks.distributeInstruction = func(context.Context, string, *generated.Channel, BatchTerms, types.PaymentRequirements) (solana.Instruction, error) {
			return solana.NewInstruction(solana.MustPublicKeyFromBase58(svm.USDCMainnetAddress), nil, []byte{9}), nil
		}
		fixture.scheme.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
			return durableResult{OK: true, Signature: delegatedSig}, nil
		}
		fixture.scheme.hooks.sealDependencies = func() SealDependencies {
			deps := fixture.scheme.defaultSealDependencies()
			deps.NowSeconds = func() int64 { return delegatedNow }
			deps.AttributeClose = func(context.Context, string, types.PaymentRequirements, BatchTerms, string) (CloseAttribution, error) {
				return CloseAttribution{PaidToReceiver: 1_000}, nil
			}
			return deps
		}
	}

	signedVoucher := func(t *testing.T, channelID string, cumulative uint64) batchsettlement.BatchVoucher {
		t.Helper()
		voucher, err := batchclient.SignBatchVoucher(ctx, payer, channelID, cumulative, batchsettlement.ClientVoucherExpiresAt)
		require.NoError(t, err)
		return voucher
	}

	settle := func(t *testing.T, scheme *BatchSvmScheme, payload any, req types.PaymentRequirements) *x402.SettleResponse {
		t.Helper()
		response, err := scheme.Settle(ctx, types.PaymentPayload{
			X402Version: 2,
			Accepted:    req,
			Payload:     asMap(t, payload),
		}, req, nil)
		require.NoError(t, err)
		return response
	}

	t.Run("advertises the delegated key and binds the caller on open", func(t *testing.T) {
		fixture := delegatedScheme(delegatedCaller, true)
		extra := fixture.scheme.getExtra(ctx, x402.Network(network))
		require.Equal(t, server.PublicKey().String(), extra[batchsettlement.ExtraReceiverAuthorizer])

		opened := buildOpen(t, 123)
		live := channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Open, 0)
		fixture.scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return nil, nil
		}
		fixture.scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return live, nil
		}

		req := requirements(server.PublicKey().String())
		response := settle(t, fixture.scheme, opened.Payload, req)
		require.True(t, response.Success, "%+v", response)
		require.NotEmpty(t, response.Transaction)

		bound, err := fixture.storage.Get(ctx, network, opened.ChannelID)
		require.NoError(t, err)
		require.NotNil(t, bound)
		require.Equal(t, delegatedCaller, bound.CallerIdentity)
	})

	t.Run("rejects a delegated open with no caller identity", func(t *testing.T) {
		fixture := delegatedScheme("", true)
		opened := buildOpen(t, 124)
		fixture.scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return nil, nil
		}
		sendsBefore := len(fixture.signer.sentTransactions())

		req := requirements(server.PublicKey().String())
		response := settle(t, fixture.scheme, opened.Payload, req)
		require.False(t, response.Success)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, response.ErrorReason)
		require.Equal(t, sendsBefore, len(fixture.signer.sentTransactions()))

		bound, err := fixture.storage.Get(ctx, network, opened.ChannelID)
		require.NoError(t, err)
		require.Nil(t, bound)
	})

	t.Run("answers a retried delegated open only for the caller that opened the channel", func(t *testing.T) {
		opened := buildOpen(t, 127)
		req := requirements(server.PublicKey().String())
		live := channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Open, 0)
		storage := paymentchannels.NewInMemoryPaymentChannelStorage()
		pendingStore := x402.NewInMemoryPendingSettlementStore()
		signer := newTokenOwnerSigner(feeKey)
		signer.payer = payer.Address()
		schemeFor := func(identity string) *BatchSvmScheme {
			scheme := NewBatchSvmScheme(ctx, signer, &Config{
				ChannelStorage:         storage,
				PendingSettlementStore: pendingStore,
				DelegatedReceiverAuth: &DelegatedReceiverAuth{
					ReceiverAuthorizer: server.PublicKey().String(),
					ResolveCallerIdentity: func(context.Context, DelegatedSettleContext) (string, error) {
						return identity, nil
					},
				},
			})
			scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return live, nil }
			scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return live, nil }
			return scheme
		}

		signer.confirmErr = errors.New("Transaction confirmation timeout")
		first := schemeFor(delegatedCaller)
		first.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		_, err := first.Settle(ctx, types.PaymentPayload{X402Version: 2, Accepted: req, Payload: asMap(t, opened.Payload)}, req, nil)
		var pending *x402.SettleError
		require.ErrorAs(t, err, &pending)
		require.Equal(t, x402.ErrSettlementPending, pending.ErrorReason)

		signer.confirmErr = nil
		pendingKey := depositKey(network, opened.ChannelID)
		for _, identity := range []string{"someone-else", ""} {
			response := settle(t, schemeFor(identity), opened.Payload, req)
			require.False(t, response.Success)
			require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, response.ErrorReason)
			_, recorded, getErr := pendingStore.Get(ctx, pendingKey)
			require.NoError(t, getErr)
			require.True(t, recorded, "a rejected caller must not consume the pending signature")
		}

		response := settle(t, schemeFor(delegatedCaller), opened.Payload, req)
		require.True(t, response.Success, "%+v", response)
		require.Equal(t, pending.Transaction, response.Transaction)
	})

	t.Run("fails a retried delegated open closed when the channel row is lost or has no caller identity", func(t *testing.T) {
		opened := buildOpen(t, 128)
		req := requirements(server.PublicKey().String())
		live := channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Open, 0)
		pendingStore := x402.NewInMemoryPendingSettlementStore()
		signer := newTokenOwnerSigner(feeKey)
		signer.payer = payer.Address()
		schemeOver := func(storage paymentchannels.PaymentChannelStorage) *BatchSvmScheme {
			scheme := NewBatchSvmScheme(ctx, signer, &Config{
				ChannelStorage:         storage,
				PendingSettlementStore: pendingStore,
				DelegatedReceiverAuth: &DelegatedReceiverAuth{
					ReceiverAuthorizer: server.PublicKey().String(),
					ResolveCallerIdentity: func(context.Context, DelegatedSettleContext) (string, error) {
						return delegatedCaller, nil
					},
				},
			})
			scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return live, nil }
			scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return live, nil }
			return scheme
		}

		signer.confirmErr = errors.New("Transaction confirmation timeout")
		first := schemeOver(paymentchannels.NewInMemoryPaymentChannelStorage())
		first.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		_, err := first.Settle(ctx, types.PaymentPayload{X402Version: 2, Accepted: req, Payload: asMap(t, opened.Payload)}, req, nil)
		var pending *x402.SettleError
		require.ErrorAs(t, err, &pending)
		require.Equal(t, x402.ErrSettlementPending, pending.ErrorReason)
		signer.confirmErr = nil

		withoutIdentity := paymentchannels.NewInMemoryPaymentChannelStorage()
		_, err = withoutIdentity.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			ChannelID: opened.ChannelID, Network: network, ReceiverAuthorizer: server.PublicKey().String(), LastActivityAt: time.Now(),
		})
		require.NoError(t, err)
		for name, storage := range map[string]paymentchannels.PaymentChannelStorage{
			"lost row":                      paymentchannels.NewInMemoryPaymentChannelStorage(),
			"row without a caller identity": withoutIdentity,
		} {
			response := settle(t, schemeOver(storage), opened.Payload, req)
			require.False(t, response.Success, name)
			require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, response.ErrorReason, name)
			_, recorded, getErr := pendingStore.Get(ctx, depositKey(network, opened.ChannelID))
			require.NoError(t, getErr)
			require.True(t, recorded, "%s: the pending signature must stay unconsumed", name)
		}
	})

	t.Run("seals and refunds a matching caller without closeAuthorization", func(t *testing.T) {
		opened := buildOpen(t, 125)
		fixture := delegatedScheme(delegatedCaller, true)
		_, err := fixture.storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			ChannelID: opened.ChannelID, Network: network, ReceiverAuthorizer: server.PublicKey().String(),
			CallerIdentity: delegatedCaller, LastActivityAt: time.Now(),
		})
		require.NoError(t, err)
		live := channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Closing, delegatedNow-60)
		stubClose(fixture, opened.ChannelID, live)

		voucher := signedVoucher(t, opened.ChannelID, 1_000)
		req := requirements(server.PublicKey().String())
		seal := batchsettlement.BatchSealPayload{
			Type:          batchsettlement.PayloadTypeSeal,
			ChannelConfig: opened.Payload.ChannelConfig,
			ChannelID:     opened.ChannelID,
			Voucher:       voucher,
		}
		response := settle(t, fixture.scheme, seal, req)
		require.True(t, response.Success)
		require.Equal(t, delegatedSig, response.Transaction)

		stubClose(fixture, opened.ChannelID, channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Open, 0))
		refund := batchsettlement.BatchRefundPayload{
			Type:          batchsettlement.PayloadTypeRefund,
			ChannelConfig: opened.Payload.ChannelConfig,
			Voucher:       &voucher,
		}
		response = settle(t, fixture.scheme, refund, req)
		require.True(t, response.Success)
	})

	t.Run("rejects a delegated close whose caller does not match, and a facilitator that does not delegate", func(t *testing.T) {
		opened := buildOpen(t, 126)
		mismatched := delegatedScheme("someone-else", true)
		_, err := mismatched.storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			ChannelID: opened.ChannelID, Network: network, ReceiverAuthorizer: server.PublicKey().String(),
			CallerIdentity: delegatedCaller, LastActivityAt: time.Now(),
		})
		require.NoError(t, err)
		stubClose(mismatched, opened.ChannelID, channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Closing, delegatedNow-60))
		voucher := signedVoucher(t, opened.ChannelID, 1_000)
		seal := batchsettlement.BatchSealPayload{
			Type:          batchsettlement.PayloadTypeSeal,
			ChannelConfig: opened.Payload.ChannelConfig,
			ChannelID:     opened.ChannelID,
			Voucher:       voucher,
		}
		req := requirements(server.PublicKey().String())
		response := settle(t, mismatched.scheme, seal, req)
		require.False(t, response.Success)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, response.ErrorReason)

		plain := delegatedScheme(delegatedCaller, false)
		_, err = plain.storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			ChannelID: opened.ChannelID, Network: network, ReceiverAuthorizer: server.PublicKey().String(),
			LastActivityAt: time.Now(),
		})
		require.NoError(t, err)
		stubClose(plain, opened.ChannelID, channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Closing, delegatedNow-60))
		response = settle(t, plain.scheme, seal, req)
		require.False(t, response.Success)
		require.Equal(t, batchsettlement.ErrCloseAuthorization, response.ErrorReason)
	})

	t.Run("channel storage keeps the first caller identity for a channel", func(t *testing.T) {
		store := paymentchannels.NewInMemoryPaymentChannelStorage()
		channelID := payer.Address().String()
		first := paymentchannels.PaymentChannelRecord{
			CallerIdentity: delegatedCaller,
			ChannelID:      channelID,
			Network:        network,
			LastActivityAt: time.Now(),
		}
		_, err := store.RecordOpen(ctx, first)
		require.NoError(t, err)
		_, err = store.RecordOpen(ctx, first)
		require.NoError(t, err)
		conflict, err := store.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			CallerIdentity: "other",
			ChannelID:      channelID,
			Network:        network,
			LastActivityAt: time.Now(),
		})
		require.NoError(t, err)
		require.ErrorIs(t, paymentchannels.CheckOpenBindings(paymentchannels.PaymentChannelRecord{
			CallerIdentity: "other", ChannelID: channelID, Network: network,
		}, conflict.Record), paymentchannels.ErrCallerIdentityConflict)
		got, err := store.Get(ctx, network, channelID)
		require.NoError(t, err)
		require.NotNil(t, got)
		require.Equal(t, delegatedCaller, got.CallerIdentity)
		require.NoError(t, store.Delete(ctx, network, channelID))
		got, err = store.Get(ctx, network, channelID)
		require.NoError(t, err)
		require.Nil(t, got)
	})

	t.Run("drops the caller identity when rent cleanup deletes the channel", func(t *testing.T) {
		storage := paymentchannels.NewInMemoryPaymentChannelStorage()
		signer := newScriptedSigner(t, 1)
		scheme := NewBatchSvmScheme(ctx, signer, &Config{
			ChannelStorage: storage,
			DelegatedReceiverAuth: &DelegatedReceiverAuth{
				ReceiverAuthorizer: server.PublicKey().String(),
				ResolveCallerIdentity: func(context.Context, DelegatedSettleContext) (string, error) {
					return delegatedCaller, nil
				},
			},
		})
		channelID := payer.Address().String()
		_, err := scheme.GetChannelStorage().RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			ChannelID:      channelID,
			PayTo:          svm.USDCMainnetAddress,
			TokenProgram:   svm.TokenProgramAddress,
			LastActivityAt: time.Now().Add(-time.Duration(paymentchannels.OpenIndexGraceSecs+1) * time.Second),
			ExpiresAt:      4_102_444_800,
			Network:        network,
			CallerIdentity: delegatedCaller,
		})
		require.NoError(t, err)
		manager := scheme.CreateRentCleanupManager(x402.Network(network))
		require.NoError(t, manager.Cleanup(ctx, CleanupOptions{}))
		got, err := storage.Get(ctx, network, channelID)
		require.NoError(t, err)
		require.Nil(t, got)
	})

	verify := func(t *testing.T, scheme *BatchSvmScheme, payload any, req types.PaymentRequirements) *x402.VerifyResponse {
		t.Helper()
		response, err := scheme.Verify(ctx, types.PaymentPayload{
			X402Version: 2,
			Accepted:    req,
			Payload:     asMap(t, payload),
		}, req, nil)
		require.NoError(t, err)
		return response
	}

	t.Run("blocks cross-project voucher verify after delegated deposit open", func(t *testing.T) {
		storage := paymentchannels.NewInMemoryPaymentChannelStorage()
		signer := newTokenOwnerSigner(feeKey)
		signer.payer = payer.Address()
		opened := buildOpen(t, 130)
		live := channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Open, 0)
		req := requirements(server.PublicKey().String())

		schemeA := NewBatchSvmScheme(ctx, signer, &Config{
			ChannelStorage: storage,
			DelegatedReceiverAuth: &DelegatedReceiverAuth{
				ReceiverAuthorizer: server.PublicKey().String(),
				ResolveCallerIdentity: func(context.Context, DelegatedSettleContext) (string, error) {
					return "project-a", nil
				},
			},
		})
		schemeA.now = func() int64 { return delegatedNow }
		schemeA.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		schemeA.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return live, nil }

		settled := settle(t, schemeA, opened.Payload, req)
		require.True(t, settled.Success, "%+v", settled)

		var gotStep DelegatedSettleStep
		fetchCalls := 0
		schemeB := NewBatchSvmScheme(ctx, signer, &Config{
			ChannelStorage: storage,
			DelegatedReceiverAuth: &DelegatedReceiverAuth{
				ReceiverAuthorizer: server.PublicKey().String(),
				ResolveCallerIdentity: func(_ context.Context, dctx DelegatedSettleContext) (string, error) {
					gotStep = dctx.Step
					return "project-b", nil
				},
			},
		})
		schemeB.now = func() int64 { return delegatedNow }
		schemeB.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			fetchCalls++
			return live, nil
		}

		voucher := signedVoucher(t, opened.ChannelID, 1_000)
		voucherPayload := batchsettlement.BatchVoucherPayload{
			Type:          batchsettlement.PayloadTypeVoucher,
			ChannelConfig: opened.Payload.ChannelConfig,
			Voucher:       voucher,
		}
		respB := verify(t, schemeB, voucherPayload, req)
		require.False(t, respB.IsValid)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, respB.InvalidReason)
		require.Equal(t, DelegatedStepVerify, gotStep)
		require.Zero(t, fetchCalls, "unauthorized verify must reject before channel RPC")

		respA := verify(t, schemeA, voucherPayload, req)
		require.True(t, respA.IsValid, "%+v", respA)
	})

	t.Run("rejects unbound delegated channel on verify and settle claim, and fails closed on store error", func(t *testing.T) {
		opened := buildOpen(t, 131)
		live := channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Open, 0)
		req := requirements(server.PublicKey().String())
		voucher := signedVoucher(t, opened.ChannelID, 1_000)

		fixture := delegatedScheme("project-a", true)
		fixture.scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return live, nil }
		fixture.scheme.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
			t.Fatal("unbound claim must not submit redemption")
			return durableResult{}, nil
		}

		vResp := verify(t, fixture.scheme, batchsettlement.BatchVoucherPayload{
			Type:          batchsettlement.PayloadTypeVoucher,
			ChannelConfig: opened.Payload.ChannelConfig,
			Voucher:       voucher,
		}, req)
		require.False(t, vResp.IsValid)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, vResp.InvalidReason)

		operatorKey := mustKey(t)
		serverConfig := opened.Payload.ChannelConfig
		serverConfig.VoucherSigner = batchsettlement.VoucherSignerServer
		serverConfig.PayerAuthorizer = operatorKey.PublicKey().String()
		serverReq := requirements(server.PublicKey().String())
		serverReq.Extra[batchsettlement.ExtraVoucherSigner] = batchsettlement.VoucherSignerServer
		serverReq.Extra[batchsettlement.ExtraOperator] = operatorKey.PublicKey().String()
		authProof, err := batchsettlement.SignBatchAuthorization(ctx, payer, opened.ChannelID, operatorKey.PublicKey().String(), "req-1", 1_000, delegatedNow+60)
		require.NoError(t, err)
		aResp := verify(t, fixture.scheme, map[string]any{
			"type":          batchsettlement.PayloadTypeAuthorization,
			"channelConfig": serverConfig,
			"authorization": authProof,
		}, serverReq)
		require.False(t, aResp.IsValid)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, aResp.InvalidReason)

		rResp := verify(t, fixture.scheme, batchsettlement.BatchRefundPayload{
			Type:          batchsettlement.PayloadTypeRefund,
			ChannelConfig: opened.Payload.ChannelConfig,
			Voucher:       &voucher,
		}, req)
		require.False(t, rResp.IsValid)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, rResp.InvalidReason)

		claimPayload := batchsettlement.BatchClaimPayload{
			Type: batchsettlement.PayloadTypeClaim,
			Claims: []batchsettlement.BatchVoucherClaim{{
				ChannelID:     opened.ChannelID,
				ChannelConfig: opened.Payload.ChannelConfig,
				Voucher:       voucher,
			}},
		}
		cResp := settle(t, fixture.scheme, claimPayload, req)
		require.False(t, cResp.Success)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, cResp.ErrorReason)

		storageErr := errors.New("storage down")
		failingStorage := &failingChannelStorage{err: storageErr}
		failingSigner := newTokenOwnerSigner(feeKey)
		failingSigner.payer = payer.Address()
		failingScheme := NewBatchSvmScheme(ctx, failingSigner, &Config{
			ChannelStorage: failingStorage,
			DelegatedReceiverAuth: &DelegatedReceiverAuth{
				ReceiverAuthorizer: server.PublicKey().String(),
				ResolveCallerIdentity: func(context.Context, DelegatedSettleContext) (string, error) {
					return "project-a", nil
				},
			},
		})
		_, err = failingScheme.Verify(ctx, types.PaymentPayload{
			X402Version: 2,
			Accepted:    req,
			Payload: asMap(t, batchsettlement.BatchVoucherPayload{
				Type:          batchsettlement.PayloadTypeVoucher,
				ChannelConfig: opened.Payload.ChannelConfig,
				Voucher:       voucher,
			}),
		}, req, nil)
		require.ErrorIs(t, err, storageErr)

		_, err = failingScheme.Settle(ctx, types.PaymentPayload{
			X402Version: 2,
			Accepted:    req,
			Payload:     asMap(t, claimPayload),
		}, req, nil)
		require.ErrorIs(t, err, storageErr)
	})

	t.Run("allows self-authorizing seller without binding, rejects conflicting binding", func(t *testing.T) {
		selfAuth := mustKey(t)
		opened, err := batchclient.BuildDepositPayload(ctx, batchclient.BuildDepositArgs{
			Payer:              payer,
			Receiver:           svm.USDCMainnetAddress,
			ReceiverAuthorizer: selfAuth.PublicKey().String(),
			Mint:               svm.USDCDevnetAddress,
			FeePayer:           feeKey.PublicKey().String(),
			TokenProgram:       svm.TokenProgramAddress,
			Blockhash:          solana.MustHashFromBase58(svm.USDCMainnetAddress),
			OpenSlot:           132,
			DepositAmount:      10_000,
			FirstCharge:        1_000,
			WithdrawDelay:      900,
			Salt:               &salt,
		})
		require.NoError(t, err)
		live := channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Open, 0)
		req := requirements(selfAuth.PublicKey().String())
		voucher := signedVoucher(t, opened.ChannelID, 1_000)

		fixture := delegatedScheme("seller-b", true)
		fixture.scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return live, nil }
		claimed := channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Open, 0)
		claimed.Settlement.Settled = 1_000
		fixture.scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return claimed, nil }
		fixture.scheme.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
			return durableResult{OK: true, Signature: delegatedSig}, nil
		}

		vResp := verify(t, fixture.scheme, batchsettlement.BatchVoucherPayload{
			Type:          batchsettlement.PayloadTypeVoucher,
			ChannelConfig: opened.Payload.ChannelConfig,
			Voucher:       voucher,
		}, req)
		require.True(t, vResp.IsValid, "%+v", vResp)

		claimPayload := batchsettlement.BatchClaimPayload{
			Type: batchsettlement.PayloadTypeClaim,
			Claims: []batchsettlement.BatchVoucherClaim{{
				ChannelID:     opened.ChannelID,
				ChannelConfig: opened.Payload.ChannelConfig,
				Voucher:       voucher,
			}},
		}
		cResp := settle(t, fixture.scheme, claimPayload, req)
		require.True(t, cResp.Success, "%+v", cResp)

		require.NoError(t, fixture.storage.Delete(ctx, network, opened.ChannelID))
		_, err = fixture.storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			ChannelID:          opened.ChannelID,
			Network:            network,
			ReceiverAuthorizer: selfAuth.PublicKey().String(),
			CallerIdentity:     "project-a",
			LastActivityAt:     time.Now(),
		})
		require.NoError(t, err)

		vConflict := verify(t, fixture.scheme, batchsettlement.BatchVoucherPayload{
			Type:          batchsettlement.PayloadTypeVoucher,
			ChannelConfig: opened.Payload.ChannelConfig,
			Voucher:       voucher,
		}, req)
		require.False(t, vConflict.IsValid, "%+v", vConflict)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, vConflict.InvalidReason)

		cConflict := settle(t, fixture.scheme, claimPayload, req)
		require.False(t, cConflict.Success, "%+v", cConflict)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, cConflict.ErrorReason)
	})

	t.Run("gates verify deposit and settle top-up by caller identity", func(t *testing.T) {
		opened := buildOpen(t, 133)
		live := channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Open, 0)
		req := requirements(server.PublicKey().String())
		storage := paymentchannels.NewInMemoryPaymentChannelStorage()
		signer := newTokenOwnerSigner(feeKey)
		signer.payer = payer.Address()

		makeScheme := func(identity string, isTopUp bool) *BatchSvmScheme {
			s := NewBatchSvmScheme(ctx, signer, &Config{
				ChannelStorage: storage,
				DelegatedReceiverAuth: &DelegatedReceiverAuth{
					ReceiverAuthorizer: server.PublicKey().String(),
					ResolveCallerIdentity: func(context.Context, DelegatedSettleContext) (string, error) {
						return identity, nil
					},
				},
			})
			s.now = func() int64 { return delegatedNow }
			s.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
				v := ValidatedDeposit{
					Payload: opened.Payload,
					Terms: BatchTerms{
						FeePayer:           feeKey.PublicKey().String(),
						ReceiverAuthorizer: server.PublicKey().String(),
						TokenProgram:       svm.TokenProgramAddress,
						WithdrawDelay:      900,
					},
					ChannelID:       opened.ChannelID,
					Deposit:         10_000,
					ExpectedDeposit: 10_000,
					IsTopUp:         isTopUp,
				}
				if isTopUp {
					v.Existing = live
				}
				return v, nil
			}
			return s
		}

		require.True(t, verify(t, makeScheme("project-a", false), opened.Payload, req).IsValid)
		unauth := verify(t, makeScheme("", false), opened.Payload, req)
		require.False(t, unauth.IsValid)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, unauth.InvalidReason)

		unboundVerify := verify(t, makeScheme("project-a", true), opened.Payload, req)
		require.False(t, unboundVerify.IsValid)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, unboundVerify.InvalidReason)

		sendsBefore := len(signer.sentTransactions())
		unboundSettle := settle(t, makeScheme("project-a", true), opened.Payload, req)
		require.False(t, unboundSettle.Success)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, unboundSettle.ErrorReason)
		require.Equal(t, sendsBefore, len(signer.sentTransactions()))

		_, err := storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			ChannelID:          opened.ChannelID,
			Network:            network,
			ReceiverAuthorizer: server.PublicKey().String(),
			CallerIdentity:     "project-a",
			LastActivityAt:     time.Now(),
		})
		require.NoError(t, err)

		require.True(t, verify(t, makeScheme("project-a", true), opened.Payload, req).IsValid)
		wrongVerify := verify(t, makeScheme("project-b", true), opened.Payload, req)
		require.False(t, wrongVerify.IsValid)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, wrongVerify.InvalidReason)

		wrongSettle := settle(t, makeScheme("project-b", true), opened.Payload, req)
		require.False(t, wrongSettle.Success)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, wrongSettle.ErrorReason)
		require.Equal(t, sendsBefore, len(signer.sentTransactions()))
	})

	t.Run("rejects multi-channel claim batch when any channel belongs to another caller", func(t *testing.T) {
		openedA := buildOpen(t, 134)
		openedB := buildOpen(t, 135)
		req := requirements(server.PublicKey().String())
		storage := paymentchannels.NewInMemoryPaymentChannelStorage()
		_, err := storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			ChannelID:          openedA.ChannelID,
			Network:            network,
			ReceiverAuthorizer: server.PublicKey().String(),
			CallerIdentity:     "project-a",
			LastActivityAt:     time.Now(),
		})
		require.NoError(t, err)
		_, err = storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			ChannelID:          openedB.ChannelID,
			Network:            network,
			ReceiverAuthorizer: server.PublicKey().String(),
			CallerIdentity:     "project-b",
			LastActivityAt:     time.Now(),
		})
		require.NoError(t, err)

		var gotStep DelegatedSettleStep
		resolveCalls := 0
		submitCalls := 0
		signer := newTokenOwnerSigner(feeKey)
		signer.payer = payer.Address()
		scheme := NewBatchSvmScheme(ctx, signer, &Config{
			ChannelStorage: storage,
			DelegatedReceiverAuth: &DelegatedReceiverAuth{
				ReceiverAuthorizer: server.PublicKey().String(),
				ResolveCallerIdentity: func(_ context.Context, dctx DelegatedSettleContext) (string, error) {
					resolveCalls++
					gotStep = dctx.Step
					return "project-a", nil
				},
			},
		})
		scheme.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
			submitCalls++
			return durableResult{OK: true, Signature: delegatedSig}, nil
		}

		claimPayload := batchsettlement.BatchClaimPayload{
			Type: batchsettlement.PayloadTypeClaim,
			Claims: []batchsettlement.BatchVoucherClaim{
				{
					ChannelID:     openedA.ChannelID,
					ChannelConfig: openedA.Payload.ChannelConfig,
					Voucher:       signedVoucher(t, openedA.ChannelID, 1_000),
				},
				{
					ChannelID:     openedB.ChannelID,
					ChannelConfig: openedB.Payload.ChannelConfig,
					Voucher:       signedVoucher(t, openedB.ChannelID, 1_000),
				},
			},
		}
		resp := settle(t, scheme, claimPayload, req)
		require.False(t, resp.Success)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, resp.ErrorReason)
		require.Zero(t, submitCalls)
		require.Equal(t, DelegatedStepClaim, gotStep)
		require.Equal(t, 1, resolveCalls)
	})

	t.Run("allows unauthenticated caller on unbound self-authorizing channel, rejects when bound", func(t *testing.T) {
		selfAuth := mustKey(t)
		opened, err := batchclient.BuildDepositPayload(ctx, batchclient.BuildDepositArgs{
			Payer:              payer,
			Receiver:           svm.USDCMainnetAddress,
			ReceiverAuthorizer: selfAuth.PublicKey().String(),
			Mint:               svm.USDCDevnetAddress,
			FeePayer:           feeKey.PublicKey().String(),
			TokenProgram:       svm.TokenProgramAddress,
			Blockhash:          solana.MustHashFromBase58(svm.USDCMainnetAddress),
			OpenSlot:           136,
			DepositAmount:      10_000,
			FirstCharge:        1_000,
			WithdrawDelay:      900,
			Salt:               &salt,
		})
		require.NoError(t, err)
		live := channelOf(opened.Payload.ChannelConfig, generated.ChannelStatus_Open, 0)
		req := requirements(selfAuth.PublicKey().String())
		voucher := signedVoucher(t, opened.ChannelID, 1_000)

		fixture := delegatedScheme("", true)
		fixture.scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return live, nil }

		voucherPayload := batchsettlement.BatchVoucherPayload{
			Type:          batchsettlement.PayloadTypeVoucher,
			ChannelConfig: opened.Payload.ChannelConfig,
			Voucher:       voucher,
		}
		vResp := verify(t, fixture.scheme, voucherPayload, req)
		require.True(t, vResp.IsValid, "expected unbound self-authorizing channel to allow unauthenticated verify, got %+v", vResp)

		_, err = fixture.storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			ChannelID:          opened.ChannelID,
			Network:            network,
			ReceiverAuthorizer: selfAuth.PublicKey().String(),
			CallerIdentity:     "project-a",
			LastActivityAt:     time.Now(),
		})
		require.NoError(t, err)

		vStillOK := verify(t, fixture.scheme, voucherPayload, req)
		require.False(t, vStillOK.IsValid, "%+v", vStillOK)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, vStillOK.InvalidReason)

		depErr := fixture.scheme.checkDelegatedStep(ctx, DelegatedStepVerify, opened.ChannelID, selfAuth.PublicKey().String(), opened.Payload.ChannelConfig.Payer, network, false, nil)
		require.Error(t, depErr)
		require.Contains(t, depErr.Error(), batchsettlement.ErrDelegatedUnauthenticated)

		spoofClaimErr := fixture.scheme.checkClaimDelegatedCaller(ctx, []PreparedClaim{
			{
				ChannelID: opened.ChannelID,
				Claim: batchsettlement.BatchVoucherClaim{
					ChannelID:     opened.ChannelID,
					ChannelConfig: opened.Payload.ChannelConfig,
					Voucher:       voucher,
				},
				Terms: BatchTerms{ReceiverAuthorizer: selfAuth.PublicKey().String()},
			},
		}, req, nil)
		require.Error(t, spoofClaimErr)
		require.Contains(t, spoofClaimErr.Error(), batchsettlement.ErrDelegatedUnauthenticated)
	})

	t.Run("mixed claim batch enforces binding for delegated channels after non-delegated first claim", func(t *testing.T) {
		selfAuth := mustKey(t)
		openedSelf, err := batchclient.BuildDepositPayload(ctx, batchclient.BuildDepositArgs{
			Payer:              payer,
			Receiver:           svm.USDCMainnetAddress,
			ReceiverAuthorizer: selfAuth.PublicKey().String(),
			Mint:               svm.USDCDevnetAddress,
			FeePayer:           feeKey.PublicKey().String(),
			TokenProgram:       svm.TokenProgramAddress,
			Blockhash:          solana.MustHashFromBase58(svm.USDCMainnetAddress),
			OpenSlot:           137,
			DepositAmount:      10_000,
			FirstCharge:        1_000,
			WithdrawDelay:      900,
			Salt:               &salt,
		})
		require.NoError(t, err)
		openedDelegated := buildOpen(t, 138)
		req := requirements(server.PublicKey().String())
		prepared := []PreparedClaim{
			{
				ChannelID: openedSelf.ChannelID,
				Claim: batchsettlement.BatchVoucherClaim{
					ChannelID:     openedSelf.ChannelID,
					ChannelConfig: openedSelf.Payload.ChannelConfig,
					Voucher:       signedVoucher(t, openedSelf.ChannelID, 1_000),
				},
				Terms: BatchTerms{ReceiverAuthorizer: selfAuth.PublicKey().String()},
			},
			{
				ChannelID: openedDelegated.ChannelID,
				Claim: batchsettlement.BatchVoucherClaim{
					ChannelID:     openedDelegated.ChannelID,
					ChannelConfig: openedDelegated.Payload.ChannelConfig,
					Voucher:       signedVoucher(t, openedDelegated.ChannelID, 1_000),
				},
				Terms: BatchTerms{ReceiverAuthorizer: server.PublicKey().String()},
			},
		}

		for _, tc := range []struct {
			name     string
			identity string
		}{
			{name: "unauthenticated", identity: ""},
			{name: "authenticated but delegated channel unbound", identity: delegatedCaller},
		} {
			t.Run(tc.name, func(t *testing.T) {
				fixture := delegatedScheme(tc.identity, true)
				err := fixture.scheme.checkClaimDelegatedCaller(ctx, prepared, req, nil)
				require.Error(t, err)
				require.Contains(t, err.Error(), batchsettlement.ErrDelegatedUnauthenticated)
			})
		}
	})
	t.Run("rejects conflicting non-top-up open before simulateOpen", func(t *testing.T) {
		opened := buildOpen(t, 139)
		fixture := delegatedScheme("service-b", true)
		_, err := fixture.storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			Network:        network,
			ChannelID:      opened.ChannelID,
			PayTo:          svm.USDCMainnetAddress,
			TokenProgram:   svm.TokenProgramAddress,
			ExpiresAt:      batchsettlement.ClientVoucherExpiresAt,
			CallerIdentity: delegatedCaller,
		})
		require.NoError(t, err)
		fixture.scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return nil, nil
		}
		resp := settle(t, fixture.scheme, opened.Payload, requirements(server.PublicKey().String()))
		require.False(t, resp.Success)
		require.Equal(t, batchsettlement.ErrDelegatedUnauthenticated, resp.ErrorReason)
		require.Zero(t, fixture.signer.simulateCalls, "conflicting open must fail before simulateOpen")
		require.Empty(t, fixture.signer.sent)
	})
	t.Run("claim batch uses GetMany fast path and falls back to bounded-concurrency Get", func(t *testing.T) {
		base := paymentchannels.NewInMemoryPaymentChannelStorage()
		req := requirements(server.PublicKey().String())
		prepared := make([]PreparedClaim, 0, 20)
		for i := 0; i < 20; i++ {
			opened := buildOpen(t, uint64(200+i))
			_, err := base.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
				ChannelID:          opened.ChannelID,
				Network:            network,
				ReceiverAuthorizer: server.PublicKey().String(),
				CallerIdentity:     delegatedCaller,
				LastActivityAt:     time.Now(),
			})
			require.NoError(t, err)
			prepared = append(prepared, PreparedClaim{
				ChannelID: opened.ChannelID,
				Claim: batchsettlement.BatchVoucherClaim{
					ChannelID:     opened.ChannelID,
					ChannelConfig: opened.Payload.ChannelConfig,
					Voucher:       signedVoucher(t, opened.ChannelID, 1_000),
				},
				Terms: BatchTerms{ReceiverAuthorizer: server.PublicKey().String()},
			})
		}

		spy := &spySvmBatchStorage{InMemoryPaymentChannelStorage: base}
		scheme := NewBatchSvmScheme(ctx, newTokenOwnerSigner(feeKey), &Config{
			ChannelStorage: spy,
			DelegatedReceiverAuth: &DelegatedReceiverAuth{
				ReceiverAuthorizer: server.PublicKey().String(),
				ResolveCallerIdentity: func(context.Context, DelegatedSettleContext) (string, error) {
					return delegatedCaller, nil
				},
			},
		})
		require.NoError(t, scheme.checkClaimDelegatedCaller(ctx, prepared, req, nil))
		require.Equal(t, 1, spy.getManyCalls)
		require.Equal(t, 0, spy.getCalls)

		getOnly := &getOnlySvmChannelStorage{inner: base}
		fallbackScheme := NewBatchSvmScheme(ctx, newTokenOwnerSigner(feeKey), &Config{
			ChannelStorage: getOnly,
			DelegatedReceiverAuth: &DelegatedReceiverAuth{
				ReceiverAuthorizer: server.PublicKey().String(),
				ResolveCallerIdentity: func(context.Context, DelegatedSettleContext) (string, error) {
					return delegatedCaller, nil
				},
			},
		})
		require.NoError(t, fallbackScheme.checkClaimDelegatedCaller(ctx, prepared, req, nil))
		require.Equal(t, 20, getOnly.getCalls)

		cancelledCtx, cancel := context.WithCancel(ctx)
		cancel()
		err := fallbackScheme.checkClaimDelegatedCaller(cancelledCtx, prepared, req, nil)
		require.ErrorIs(t, err, context.Canceled)
	})
}

type spySvmBatchStorage struct {
	*paymentchannels.InMemoryPaymentChannelStorage
	getCalls     int
	getManyCalls int
}

func (s *spySvmBatchStorage) Get(ctx context.Context, network, channelID string) (*paymentchannels.PaymentChannelRecord, error) {
	s.getCalls++
	return s.InMemoryPaymentChannelStorage.Get(ctx, network, channelID)
}

func (s *spySvmBatchStorage) GetMany(ctx context.Context, network string, channelIDs []string) (map[string]*paymentchannels.PaymentChannelRecord, error) {
	s.getManyCalls++
	return s.InMemoryPaymentChannelStorage.GetMany(ctx, network, channelIDs)
}

type getOnlySvmChannelStorage struct {
	inner    *paymentchannels.InMemoryPaymentChannelStorage
	mu       sync.Mutex
	getCalls int
}

func (s *getOnlySvmChannelStorage) RecordOpen(ctx context.Context, r paymentchannels.PaymentChannelRecord) (paymentchannels.PaymentChannelOpenWrite, error) {
	return s.inner.RecordOpen(ctx, r)
}

func (s *getOnlySvmChannelStorage) RevertOpen(ctx context.Context, w paymentchannels.PaymentChannelOpenWrite) error {
	return s.inner.RevertOpen(ctx, w)
}

func (s *getOnlySvmChannelStorage) RecordActivity(ctx context.Context, r ...paymentchannels.PaymentChannelRecord) error {
	return s.inner.RecordActivity(ctx, r...)
}

func (s *getOnlySvmChannelStorage) Get(ctx context.Context, network, channelID string) (*paymentchannels.PaymentChannelRecord, error) {
	s.mu.Lock()
	s.getCalls++
	s.mu.Unlock()
	return s.inner.Get(ctx, network, channelID)
}

func (s *getOnlySvmChannelStorage) List(ctx context.Context, network string) ([]paymentchannels.PaymentChannelRecord, error) {
	return s.inner.List(ctx, network)
}

func (s *getOnlySvmChannelStorage) Delete(ctx context.Context, network, channelID string) error {
	return s.inner.Delete(ctx, network, channelID)
}

type failingChannelStorage struct {
	paymentchannels.PaymentChannelStorage
	err error
}

func (s *failingChannelStorage) Get(context.Context, string, string) (*paymentchannels.PaymentChannelRecord, error) {
	return nil, s.err
}
