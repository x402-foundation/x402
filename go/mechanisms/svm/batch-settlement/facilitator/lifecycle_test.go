package facilitator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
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

func TestBatchFacilitatorLifecycle(t *testing.T) {
	ctx := context.Background()
	network := string(svm.SolanaDevnetCAIP2)
	mint := svm.USDCDevnetAddress
	receiver := svm.USDCMainnetAddress
	fixedSig := solana.Signature{1, 2, 3, 4, 5, 6, 7, 8}
	fixedSigStr := fixedSig.String()

	payerKey := mustKey(t)
	feePayerKey := mustKey(t)
	receiverAuthorizerKey := mustKey(t)
	payer, err := batchclient.NewPrivateKeySigner(payerKey.String())
	require.NoError(t, err)
	receiverAuthorizerAddr := receiverAuthorizerKey.PublicKey().String()

	channelID := svm.USDCMainnetAddress
	channelConfig := batchsettlement.BatchChannelConfig{
		OpenSlot:           1,
		Payer:              payer.Address().String(),
		PayerAuthorizer:    payer.Address().String(),
		Receiver:           receiver,
		ReceiverAuthorizer: receiverAuthorizerAddr,
		Salt:               "0",
		Token:              mint,
		WithdrawDelay:      900,
	}
	built, err := batchclient.BuildDepositPayload(ctx, batchclient.BuildDepositArgs{
		Payer:              payer,
		Receiver:           receiver,
		ReceiverAuthorizer: receiverAuthorizerAddr,
		Mint:               mint,
		FeePayer:           feePayerKey.PublicKey().String(),
		TokenProgram:       solana.TokenProgramID.String(),
		Blockhash:          solana.MustHashFromBase58(svm.USDCMainnetAddress),
		OpenSlot:           123,
		DepositAmount:      10_000,
		FirstCharge:        1_000,
		WithdrawDelay:      900,
	})
	require.NoError(t, err)
	actualChannelID := built.ChannelID
	actualDeposit := built.Payload

	requirements := func(overrides ...func(*types.PaymentRequirements)) types.PaymentRequirements {
		req := types.PaymentRequirements{
			Amount: "1000",
			Asset:  mint,
			Extra: map[string]any{
				batchsettlement.ExtraFeePayer:           feePayerKey.PublicKey().String(),
				batchsettlement.ExtraReceiverAuthorizer: receiverAuthorizerAddr,
				batchsettlement.ExtraTokenProgram:       svm.TokenProgramAddress,
				batchsettlement.ExtraWithdrawDelay:      900,
			},
			MaxTimeoutSeconds: 300,
			Network:           network,
			PayTo:             receiver,
			Scheme:            batchsettlement.Scheme,
		}
		for _, override := range overrides {
			override(&req)
		}
		return req
	}

	distHash, err := paymentchannels.GetChannelDistributionHash([]paymentchannels.Split{{
		Recipient: receiver, BPS: batchsettlement.FullSplitBPS,
	}})
	require.NoError(t, err)

	channel := func(overrides ...func(*generated.Channel)) *generated.Channel {
		ch := &generated.Channel{
			Discriminator:    uint8(generated.AccountDiscriminator_Channel),
			Bump:             1,
			Version:          1,
			Status:           uint8(generated.ChannelStatus_Open),
			Salt:             0,
			Deposit:          10_000,
			Settlement:       generated.SettlementWatermarks{},
			GracePeriod:      900,
			DistributionHash: distHash,
			Payer:            payer.Address(),
			Payee:            feePayerKey.PublicKey(),
			AuthorizedSigner: payer.Address(),
			Mint:             solana.MustPublicKeyFromBase58(mint),
			RentPayer:        feePayerKey.PublicKey(),
			OpenSlot:         1,
		}
		for _, override := range overrides {
			override(ch)
		}
		return ch
	}

	newSigner := func(t *testing.T, opts ...func(*lifecycleSigner)) *lifecycleSigner {
		t.Helper()
		inner := newScriptedSigner(t, 1)
		inner.keys[0] = feePayerKey
		s := &lifecycleSigner{
			scriptedSigner: inner,
			owner:          solana.TokenProgramID,
			exist:          true,
			ataMint:        solana.MustPublicKeyFromBase58(mint),
			ataOwners: []solana.PublicKey{
				payer.Address(),
				solana.MustPublicKeyFromBase58(receiver),
				paymentchannels.ResolveTreasuryOwner(solana.PublicKey{}, network),
			},
		}
		for _, opt := range opts {
			opt(s)
		}
		return s
	}

	newScheme := func(t *testing.T, signer svm.FacilitatorSvmSigner, cfg *Config) *BatchSvmScheme {
		t.Helper()
		if cfg == nil {
			cfg = &Config{}
		}
		return NewBatchSvmScheme(ctx, signer, cfg)
	}

	recordReceiverBinding := func(t *testing.T, storage paymentchannels.PaymentChannelStorage, network, channelID, authorizer string) {
		t.Helper()
		_, err := storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
			Network: network, ChannelID: channelID, ReceiverAuthorizer: authorizer, LastActivityAt: time.Now(),
		})
		require.NoError(t, err)
	}

	defaultTerms := BatchTerms{
		FeePayer:           feePayerKey.PublicKey().String(),
		ReceiverAuthorizer: receiverAuthorizerAddr,
		TokenProgram:       svm.TokenProgramAddress,
		WithdrawDelay:      900,
		VoucherSigner:      batchsettlement.VoucherSignerClient,
	}

	hookTerms := func(scheme *BatchSvmScheme, terms BatchTerms) {
		scheme.hooks.resolveTerms = func(context.Context, batchsettlement.BatchChannelConfig, types.PaymentRequirements, VoucherModeBinding) (BatchTerms, error) {
			return terms, nil
		}
	}
	hookChannelID := func(scheme *BatchSvmScheme, id string) {
		scheme.hooks.deriveChannelID = func(context.Context, batchsettlement.BatchChannelConfig, string) (string, error) {
			return id, nil
		}
	}
	skipWait := func(scheme *BatchSvmScheme) {
		scheme.hooks.waitForChannelRead = func(int) error { return nil }
	}

	payment := func(payload any, req types.PaymentRequirements) types.PaymentPayload {
		return types.PaymentPayload{X402Version: 2, Accepted: req, Payload: asMap(t, payload)}
	}

	t.Run("requires a usable managed signer", func(t *testing.T) {
		require.Panics(t, func() {
			NewBatchSvmScheme(ctx, addressesOnlySigner{addrs: []solana.PublicKey{feePayerKey.PublicKey()}}, nil)
		})
		require.Panics(t, func() {
			s := newScriptedSigner(t, 1)
			s.keys = nil
			NewBatchSvmScheme(ctx, s, nil)
		})
		require.PanicsWithValue(t, "BatchSvmScheme requires GetConfirmedTransaction on the signer", func() {
			NewBatchSvmScheme(ctx, withoutConfirmedReads{newScriptedSigner(t, 1)}, nil)
		})
	})

	// assertAccounts runs the settlement-account preflight for the test payer.
	assertAccounts := func(ctx context.Context, scheme *BatchSvmScheme, deposit uint64) error {
		readCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		return scheme.startSettlementAccountsRead(readCtx, requirements(), payer.Address().String(), svm.TokenProgramAddress).result(ctx, deposit)
	}

	// settlementATA is the settlement token account of owner for the test mint.
	settlementATA := func(t *testing.T, owner solana.PublicKey) solana.PublicKey {
		t.Helper()
		ata, err := paymentchannels.FindATA(owner, solana.MustPublicKeyFromBase58(mint), solana.TokenProgramID)
		require.NoError(t, err)
		return ata
	}
	settlementOwners := func() []solana.PublicKey {
		return []solana.PublicKey{
			payer.Address(),
			solana.MustPublicKeyFromBase58(receiver),
			paymentchannels.ResolveTreasuryOwner(solana.PublicKey{}, network),
		}
	}
	// missingATAs serves every settlement ATA as healthy except the listed owners'.
	missingATAs := func(t *testing.T, signer *lifecycleSigner, missing ...solana.PublicKey) {
		t.Helper()
		gone := map[solana.PublicKey]bool{}
		for _, owner := range missing {
			gone[settlementATA(t, owner)] = true
		}
		signer.accountFn = func(account solana.PublicKey) *rpc.GetAccountInfoResult {
			if gone[account] {
				return &rpc.GetAccountInfoResult{}
			}
			return &rpc.GetAccountInfoResult{Value: healthyTokenAccount(account, signer.ataMint, solana.TokenProgramID, signer.ataOwners...)}
		}
	}

	for _, tc := range []struct {
		label string
		index int
	}{
		{"payer", 0},
		{"recipient", 1},
		{"payment-channel treasury", 2},
	} {
		label, missingIndex := tc.label, tc.index
		t.Run(fmt.Sprintf("identifies a missing %s settlement ATA", label), func(t *testing.T) {
			signer := newSigner(t)
			missingATAs(t, signer, settlementOwners()[missingIndex])
			scheme := newScheme(t, signer, nil)
			err := assertAccounts(ctx, scheme, 1)
			require.ErrorContains(t, err, "missing "+label+" ATA")
			require.Len(t, signer.accountCalls(), 3, "the three ATAs are read concurrently")
		})
	}

	t.Run("reports settlement ATA failures in payer, recipient, treasury order", func(t *testing.T) {
		owners := settlementOwners()
		for _, tc := range []struct {
			missing []solana.PublicKey
			want    string
		}{
			{owners, "missing payer ATA"},
			{owners[1:], "missing recipient ATA"},
			{owners[2:], "missing payment-channel treasury ATA"},
		} {
			signer := newSigner(t)
			missingATAs(t, signer, tc.missing...)
			// The earlier owners answer last, so a first-finished-wins join would report the wrong one.
			inner := signer.accountFn
			signer.accountFn = func(account solana.PublicKey) *rpc.GetAccountInfoResult {
				for i, owner := range owners {
					if account.Equals(settlementATA(t, owner)) {
						time.Sleep(time.Duration(len(owners)-i) * 30 * time.Millisecond)
					}
				}
				return inner(account)
			}
			err := assertAccounts(ctx, newScheme(t, signer, nil), 1)
			require.ErrorContains(t, err, tc.want)
		}
	})

	t.Run("reads the settlement ATAs at the same time", func(t *testing.T) {
		signer := &gatedAccountSigner{lifecycleSigner: newSigner(t), want: 3, all: make(chan struct{})}
		err := assertAccounts(ctx, newScheme(t, signer, nil), 1)
		require.NoError(t, err)
		require.True(t, signer.released.Load(), "all three reads were in flight together")
	})

	t.Run("returns promptly when the context is cancelled mid-read", func(t *testing.T) {
		for _, honorsContext := range []bool{true, false} {
			stuck := &stuckAccountSigner{lifecycleSigner: newSigner(t), honorsContext: honorsContext, release: make(chan struct{})}
			scheme := newScheme(t, stuck, nil)
			cancelCtx, cancel := context.WithCancel(ctx)
			errs := make(chan error, 1)
			go func() {
				errs <- assertAccounts(cancelCtx, scheme, 1)
			}()
			require.Eventually(t, func() bool { return stuck.started.Load() == 3 }, 2*time.Second, 5*time.Millisecond)
			cancel()
			select {
			case err := <-errs:
				require.ErrorContains(t, err, batchsettlement.ErrSettlementSimulation)
			case <-time.After(2 * time.Second):
				t.Fatalf("assertSettlementAccounts did not return after cancel (honorsContext=%v)", honorsContext)
			}
			close(stuck.release)
		}
	})

	t.Run("overlaps the settlement ATA reads with the channel read", func(t *testing.T) {
		signer := newSigner(t)
		scheme := newScheme(t, signer, nil)
		var overlapped bool
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			// One mint read from resolveTerms plus the three settlement ATAs.
			deadline := time.Now().Add(2 * time.Second)
			for time.Now().Before(deadline) {
				if len(signer.accountCalls()) >= 4 {
					overlapped = true
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			return nil, nil
		}
		req := requirements()
		result, err := scheme.Verify(ctx, payment(actualDeposit, req), req, nil)
		require.NoError(t, err)
		require.True(t, overlapped, "settlement ATA reads must start before the channel read returns")
		require.True(t, result.IsValid, "message=%s", result.InvalidMessage)
	})

	t.Run("does not read settlement accounts for a request rejected locally", func(t *testing.T) {
		signer := newSigner(t)
		scheme := newScheme(t, signer, nil)
		req := requirements()
		bad := payment(actualDeposit, req)
		delete(bad.Payload, "voucher")
		result, err := scheme.Verify(ctx, bad, req, nil)
		require.NoError(t, err)
		require.False(t, result.IsValid)
		for _, call := range signer.accountCalls() {
			for _, owner := range settlementOwners() {
				require.False(t, call.account.Equals(settlementATA(t, owner)), "no ATA read before local checks pass")
			}
		}
	})

	t.Run("caches only a positive mint owner match", func(t *testing.T) {
		mintKey := solana.MustPublicKeyFromBase58(mint)
		mintReads := func(signer *lifecycleSigner) int {
			count := 0
			for _, call := range signer.accountCalls() {
				if call.account.Equals(mintKey) {
					count++
				}
			}
			return count
		}
		resolve := func(scheme *BatchSvmScheme) error {
			_, err := scheme.resolveTerms(ctx, channelConfig, requirements(), VoucherModeRequirements)
			return err
		}

		signer := newSigner(t)
		scheme := newScheme(t, signer, nil)
		now := int64(1_000)
		scheme.now = func() int64 { return now }

		require.NoError(t, resolve(scheme))
		require.NoError(t, resolve(scheme))
		require.Equal(t, 1, mintReads(signer), "warm path makes no mint read")

		now += mintOwnerTTLSeconds - 1
		require.NoError(t, resolve(scheme))
		require.Equal(t, 1, mintReads(signer), "still cached just inside the TTL")

		now += 1
		require.NoError(t, resolve(scheme))
		require.Equal(t, 2, mintReads(signer), "an expired entry is re-read")

		// A different token program hint is a different cache key.
		token2022 := requirements(func(r *types.PaymentRequirements) {
			r.Extra = map[string]any{
				batchsettlement.ExtraFeePayer:           feePayerKey.PublicKey().String(),
				batchsettlement.ExtraReceiverAuthorizer: receiverAuthorizerAddr,
				batchsettlement.ExtraTokenProgram:       solana.Token2022ProgramID.String(),
				batchsettlement.ExtraWithdrawDelay:      900,
			}
		})
		_, err := scheme.resolveTerms(ctx, channelConfig, token2022, VoucherModeRequirements)
		require.ErrorContains(t, err, batchsettlement.ErrTokenProgram)
		_, err = scheme.resolveTerms(ctx, channelConfig, token2022, VoucherModeRequirements)
		require.ErrorContains(t, err, batchsettlement.ErrTokenProgram)
		require.Equal(t, 4, mintReads(signer), "a mismatch is never cached")

		failing := newSigner(t)
		failing.exist = false
		failScheme := newScheme(t, failing, nil)
		require.ErrorContains(t, resolve(failScheme), batchsettlement.ErrTokenProgram)
		require.ErrorContains(t, resolve(failScheme), batchsettlement.ErrTokenProgram)
		require.Equal(t, 2, mintReads(failing), "a failed read is never cached")
		failing.exist = true
		require.NoError(t, resolve(failScheme))
		require.Equal(t, 3, mintReads(failing))
	})

	t.Run("bounds the mint owner cache", func(t *testing.T) {
		var cache mintOwnerCache
		now := int64(1_000)

		for i := 0; i < mintOwnerCacheMaxEntries; i++ {
			cache.remember(fmt.Sprintf("expired-%d", i), now)
		}
		require.Len(t, cache.verified, mintOwnerCacheMaxEntries)

		now += mintOwnerTTLSeconds
		cache.remember("fresh", now)
		require.True(t, cache.fresh("fresh", now), "expired entries are swept to make room")
		require.Len(t, cache.verified, 1)

		for i := 0; i < 2*mintOwnerCacheMaxEntries; i++ {
			cache.remember(fmt.Sprintf("live-%d", i), now)
		}
		require.LessOrEqual(t, len(cache.verified), mintOwnerCacheMaxEntries, "live entries never exceed the cap")
		require.True(t, cache.fresh("fresh", now), "a full cache keeps its existing entries")
		require.False(t, cache.fresh(fmt.Sprintf("live-%d", 2*mintOwnerCacheMaxEntries-1), now), "a full cache skips new entries")

		cache.remember("fresh", now+1)
		require.Equal(t, now+1+mintOwnerTTLSeconds, cache.verified["fresh"], "refreshing an existing key works when full")
	})

	t.Run("identifies a settlement ATA owned by the wrong token program", func(t *testing.T) {
		signer := newSigner(t, func(s *lifecycleSigner) {
			s.owner = solana.Token2022ProgramID
		})
		scheme := newScheme(t, signer, nil)
		err := assertAccounts(ctx, scheme, 1)
		require.ErrorContains(t, err, "is not owned by "+svm.TokenProgramAddress)
		require.ErrorContains(t, err, "payer ATA ")
	})

	t.Run("requires account reads for settlement-path preflight", func(t *testing.T) {
		require.Panics(t, func() {
			NewBatchSvmScheme(ctx, noAccountSigner{inner: newScriptedSigner(t, 1)}, nil)
		})
	})

	t.Run("rejects a deposit during verify when its settlement path is unavailable", func(t *testing.T) {
		signer := newSigner(t)
		missingATAs(t, signer, settlementOwners()[1])
		ataFn := signer.accountFn
		mintKey := solana.MustPublicKeyFromBase58(mint)
		signer.accountFn = func(account solana.PublicKey) *rpc.GetAccountInfoResult {
			if account.Equals(mintKey) {
				return &rpc.GetAccountInfoResult{Value: &rpc.Account{Owner: solana.TokenProgramID}}
			}
			return ataFn(account)
		}
		scheme := newScheme(t, signer, nil)
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		req := requirements()
		result, err := scheme.Verify(ctx, payment(actualDeposit, req), req, nil)
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, batchsettlement.ErrSettlementSimulation, result.InvalidReason, "message=%s", result.InvalidMessage)
	})

	t.Run("resolves valid channel terms and rejects malformed requirements", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		terms, err := scheme.resolveTerms(ctx, channelConfig, requirements(), VoucherModeRequirements)
		require.NoError(t, err)
		require.Equal(t, feePayerKey.PublicKey().String(), terms.FeePayer)
		require.Equal(t, svm.TokenProgramAddress, terms.TokenProgram)
		require.Equal(t, 900, terms.WithdrawDelay)

		_, err = scheme.resolveTerms(ctx, channelConfig, requirements(func(r *types.PaymentRequirements) { r.Extra = nil }), VoucherModeRequirements)
		require.ErrorContains(t, err, batchsettlement.ErrPaymentFlow)

		_, err = scheme.resolveTerms(ctx, channelConfig, requirements(func(r *types.PaymentRequirements) {
			delete(r.Extra, batchsettlement.ExtraFeePayer)
		}), VoucherModeRequirements)
		require.ErrorContains(t, err, batchsettlement.ErrFeePayerMismatch)

		_, err = scheme.resolveTerms(ctx, channelConfig, requirements(func(r *types.PaymentRequirements) {
			r.Extra[batchsettlement.ExtraWithdrawDelay] = 10
		}), VoucherModeRequirements)
		require.ErrorContains(t, err, batchsettlement.ErrWithdrawDelayOutOfRange)

		badConfig := channelConfig
		badConfig.Receiver = payer.Address().String()
		_, err = scheme.resolveTerms(ctx, badConfig, requirements(), VoucherModeRequirements)
		require.ErrorContains(t, err, batchsettlement.ErrChannelState)

		_, err = scheme.resolveTerms(ctx, channelConfig, requirements(func(r *types.PaymentRequirements) {
			r.Extra[batchsettlement.ExtraTokenProgram] = payer.Address().String()
		}), VoucherModeRequirements)
		require.ErrorContains(t, err, batchsettlement.ErrTokenProgram)
	})

	t.Run("covers every facilitator term and channel-binding boundary", func(t *testing.T) {
		resolve := func(scheme *BatchSvmScheme, config batchsettlement.BatchChannelConfig, req types.PaymentRequirements) error {
			_, err := scheme.resolveTerms(ctx, config, req, VoucherModeRequirements)
			return err
		}
		valid := newScheme(t, newSigner(t), nil)
		token2022 := newScheme(t, newSigner(t, func(s *lifecycleSigner) { s.owner = solana.Token2022ProgramID }), nil)
		altAuthorizer := payer.Address().String()

		got, err := token2022.resolveTerms(ctx, func() batchsettlement.BatchChannelConfig {
			c := channelConfig
			c.ReceiverAuthorizer = altAuthorizer
			return c
		}(), requirements(func(r *types.PaymentRequirements) {
			r.Extra[batchsettlement.ExtraMemo] = "invoice"
			r.Extra[batchsettlement.ExtraReceiverAuthorizer] = altAuthorizer
			r.Extra[batchsettlement.ExtraTokenProgram] = svm.Token2022ProgramAddress
		}), VoucherModeRequirements)
		require.NoError(t, err)
		require.NotNil(t, got.Memo)
		require.Equal(t, "invoice", *got.Memo)
		require.Equal(t, altAuthorizer, got.ReceiverAuthorizer)

		cases := []struct {
			config batchsettlement.BatchChannelConfig
			req    types.PaymentRequirements
		}{
			{channelConfig, requirements(func(r *types.PaymentRequirements) {
				r.Extra[batchsettlement.ExtraPaymentFlow] = "upfront"
			})},
			{func() batchsettlement.BatchChannelConfig {
				c := channelConfig
				c.Payer = feePayerKey.PublicKey().String()
				return c
			}(), requirements()},
			{func() batchsettlement.BatchChannelConfig {
				c := channelConfig
				c.PayerAuthorizer = feePayerKey.PublicKey().String()
				return c
			}(), requirements()},
			{channelConfig, requirements(func(r *types.PaymentRequirements) {
				r.Extra[batchsettlement.ExtraWithdrawDelay] = 900.5
			})},
			{channelConfig, requirements(func(r *types.PaymentRequirements) {
				r.Extra[batchsettlement.ExtraWithdrawDelay] = 2_592_001
			})},
			{channelConfig, requirements(func(r *types.PaymentRequirements) { r.MaxTimeoutSeconds = 901 })},
			{func() batchsettlement.BatchChannelConfig {
				c := channelConfig
				c.WithdrawDelay = 901
				return c
			}(), requirements()},
			{func() batchsettlement.BatchChannelConfig {
				c := channelConfig
				c.ReceiverAuthorizer = altAuthorizer
				return c
			}(), requirements()},
			{channelConfig, requirements(func(r *types.PaymentRequirements) {
				r.Extra[batchsettlement.ExtraReceiverAuthorizer] = altAuthorizer
			})},
			{func() batchsettlement.BatchChannelConfig {
				c := channelConfig
				c.ReceiverAuthorizer = altAuthorizer
				return c
			}(), requirements(func(r *types.PaymentRequirements) {
				r.Extra[batchsettlement.ExtraReceiverAuthorizer] = feePayerKey.PublicKey().String()
			})},
			{channelConfig, requirements(func(r *types.PaymentRequirements) {
				r.Extra[batchsettlement.ExtraMemo] = 3
			})},
		}
		for _, c := range cases {
			require.Error(t, resolve(valid, c.config, c.req))
		}

		require.Panics(t, func() {
			NewBatchSvmScheme(ctx, noAccountSigner{inner: newScriptedSigner(t, 1)}, nil)
		})
		missingMint := newScheme(t, newSigner(t, func(s *lifecycleSigner) { s.exist = false }), nil)
		require.ErrorContains(t, resolve(missingMint, channelConfig, requirements()), batchsettlement.ErrTokenProgram)

		termsOK := defaultTerms
		assertClaim := func(value *generated.Channel, config batchsettlement.BatchChannelConfig, allowed []generated.ChannelStatus) error {
			return newScheme(t, newSigner(t), nil).assertClaimChannel(value, config, termsOK, requirements(), allowed)
		}
		mutations := []*generated.Channel{
			channel(func(c *generated.Channel) { c.Discriminator = 0 }),
			channel(func(c *generated.Channel) { c.Status = uint8(generated.ChannelStatus_Closing) }),
			channel(func(c *generated.Channel) { c.Payer = feePayerKey.PublicKey() }),
			channel(func(c *generated.Channel) { c.Payee = payer.Address() }),
			channel(func(c *generated.Channel) { c.RentPayer = payer.Address() }),
			channel(func(c *generated.Channel) { c.AuthorizedSigner = feePayerKey.PublicKey() }),
			channel(func(c *generated.Channel) { c.Mint = solana.MustPublicKeyFromBase58(receiver) }),
			channel(func(c *generated.Channel) { c.GracePeriod = 901 }),
			channel(func(c *generated.Channel) { c.Salt = 1 }),
			channel(func(c *generated.Channel) { c.OpenSlot = 2 }),
			channel(func(c *generated.Channel) { c.DistributionHash = [32]byte{} }),
			channel(func(c *generated.Channel) {
				var filled [32]byte
				for i := range filled {
					filled[i] = 1
				}
				c.DistributionHash = filled
			}),
		}
		for _, value := range mutations {
			require.ErrorContains(t, assertClaim(value, channelConfig, []generated.ChannelStatus{generated.ChannelStatus_Open}), batchsettlement.ErrChannelState)
		}
		require.NoError(t, assertClaim(channel(), channelConfig, []generated.ChannelStatus{generated.ChannelStatus_Open}))
	})

	t.Run("verifies scheme and network envelopes before channel reads", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		voucher, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 1_000, 0)
		require.NoError(t, err)
		req := requirements()
		payload := payment(batchsettlement.BatchVoucherPayload{
			Type: batchsettlement.PayloadTypeVoucher, ChannelConfig: channelConfig, Voucher: voucher,
		}, req)
		badScheme := req
		badScheme.Scheme = "exact"
		result, err := scheme.Verify(ctx, payload, badScheme, nil)
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, "unsupported_scheme", result.InvalidReason)

		badAccepted := payload
		badAccepted.Accepted.Scheme = "exact"
		result, err = scheme.Verify(ctx, badAccepted, req, nil)
		require.NoError(t, err)
		require.Equal(t, "unsupported_scheme", result.InvalidReason)

		// Spec 4.5: accepted must equal the requirements in every payment field.
		withExtra := func(key string, value any) func(*types.PaymentRequirements) {
			return func(r *types.PaymentRequirements) {
				extra := map[string]any{}
				for k, v := range r.Extra {
					extra[k] = v
				}
				extra[key] = value
				r.Extra = extra
			}
		}
		for _, override := range []func(*types.PaymentRequirements){
			func(r *types.PaymentRequirements) { r.Network = "solana:other" },
			func(r *types.PaymentRequirements) { r.Amount = "999" },
			func(r *types.PaymentRequirements) { r.Asset = receiver },
			func(r *types.PaymentRequirements) { r.PayTo = mint },
			func(r *types.PaymentRequirements) { r.MaxTimeoutSeconds = 301 },
			withExtra(batchsettlement.ExtraWithdrawDelay, 901),
			withExtra(batchsettlement.ExtraMemo, "extra"),
		} {
			result, err = scheme.Verify(ctx, payload, requirements(override), nil)
			require.NoError(t, err)
			require.False(t, result.IsValid)
			require.Equal(t, InvalidPaymentRequirements, result.InvalidReason)
			require.Equal(t, payer.Address().String(), result.Payer)
		}

		// Fields a server regenerates per 402 are not part of the comparison.
		hookTerms(scheme, defaultTerms)
		hookChannelID(scheme, channelID)
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(), nil
		}
		stale := payment(batchsettlement.BatchVoucherPayload{
			Type: batchsettlement.PayloadTypeVoucher, ChannelConfig: channelConfig, Voucher: voucher,
		}, requirements(withExtra(batchsettlement.ExtraRecentSlot, "1"), withExtra(batchsettlement.ExtraLastValidBlockHeight, "1")))
		fresh := requirements(
			withExtra(batchsettlement.ExtraRecentSlot, "2"),
			withExtra(batchsettlement.ExtraRecentBlockhash, "fresh"),
			withExtra(batchsettlement.ExtraLastValidBlockHeight, "2"),
		)
		result, err = scheme.Verify(ctx, stale, fresh, nil)
		require.NoError(t, err)
		require.True(t, result.IsValid, result.InvalidReason)
		// Neither is the facilitator's redemption capacity, which each server
		// process copies from /supported at its own time.
		larger := requirements(withExtra(batchsettlement.ExtraMaxClaimChannels, 18), withExtra(batchsettlement.ExtraMaxSettleChannels, 13))
		for _, held := range []types.PaymentRequirements{
			requirements(),
			requirements(withExtra(batchsettlement.ExtraMaxClaimChannels, 4), withExtra(batchsettlement.ExtraMaxSettleChannels, 4)),
		} {
			voucherPayload := batchsettlement.BatchVoucherPayload{
				Type: batchsettlement.PayloadTypeVoucher, ChannelConfig: channelConfig, Voucher: voucher,
			}
			result, err = scheme.Verify(ctx, payment(voucherPayload, held), larger, nil)
			require.NoError(t, err)
			require.True(t, result.IsValid, result.InvalidReason)
			result, err = scheme.Verify(ctx, payment(voucherPayload, larger), held, nil)
			require.NoError(t, err)
			require.True(t, result.IsValid, result.InvalidReason)
		}
		require.Empty(t, EnvelopeFailure(
			requirements(func(r *types.PaymentRequirements) { r.Extra = nil }),
			requirements(func(r *types.PaymentRequirements) { r.Extra = map[string]any{} }),
		))
	})

	t.Run("settle rejects a scheme or network that differs from the requirements before any work", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		req := requirements()
		voucher := batchsettlement.BatchVoucher{ChannelID: channelID, ExpiresAt: 0, MaxClaimableAmount: "1", Signature: "x"}
		claim := batchsettlement.BatchClaimPayload{Type: batchsettlement.PayloadTypeClaim, Claims: []batchsettlement.BatchVoucherClaim{{
			ChannelConfig: channelConfig, ChannelID: channelID, Voucher: voucher,
		}}}
		matching := payment(claim, req)

		for name, tamper := range map[string]func(*types.PaymentPayload){
			"network": func(p *types.PaymentPayload) { p.Accepted.Network = "solana:other" },
			"scheme":  func(p *types.PaymentPayload) { p.Accepted.Scheme = "exact" },
		} {
			t.Run(name, func(t *testing.T) {
				tampered := matching
				tamper(&tampered)

				result, err := scheme.Settle(ctx, tampered, req, nil)

				require.NoError(t, err)
				require.False(t, result.Success)
				wantReason := InvalidPaymentRequirements
				if name == "scheme" {
					wantReason = "unsupported_scheme"
				}
				require.Equal(t, wantReason, result.ErrorReason)
				require.Empty(t, result.Transaction)
				require.Equal(t, x402.Network(tampered.Accepted.Network), result.Network)
			})
		}
	})

	t.Run("maps setup-transaction failures to their spec codes", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		req := requirements()
		verifyDeposit := func(payload batchsettlement.BatchDepositPayload) string {
			t.Helper()
			result, err := scheme.Verify(ctx, payment(payload, req), req, nil)
			require.NoError(t, err)
			require.False(t, result.IsValid)
			return result.InvalidReason
		}
		garbage := actualDeposit
		garbage.Deposit.Transaction = "AAAA"
		require.Equal(t, batchsettlement.ErrSetupTransaction, verifyDeposit(garbage))

		// An open against an existing channel is a retry only with a pending signature,
		// exactly the channel's deposit and nothing settled; otherwise it is judged as a top_up.
		existing := func(overrides ...func(*generated.Channel)) {
			scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
				return channel(append([]func(*generated.Channel){func(c *generated.Channel) {
					c.AuthorizedSigner = payer.Address()
					c.OpenSlot = 123
					c.Salt = mustParseU64(t, actualDeposit.ChannelConfig.Salt)
				}}, overrides...)...), nil
			}
		}
		existing(func(c *generated.Channel) { c.Deposit = 20_000 })
		require.Equal(t, batchsettlement.ErrSetupTransaction, verifyDeposit(actualDeposit))
		existing(func(c *generated.Channel) { c.Settlement.Settled = 1_000 })
		require.Equal(t, batchsettlement.ErrCumulativeAmountMismatch, verifyDeposit(actualDeposit))
		existing()
		require.Equal(t, batchsettlement.ErrSetupTransaction, verifyDeposit(actualDeposit))
		require.NoError(t, scheme.pendingStore.Set(ctx, depositKey(network, actualChannelID), fixedSigStr))
		replayed, err := scheme.Verify(ctx, payment(actualDeposit, req), req, nil)
		require.NoError(t, err)
		require.True(t, replayed.IsValid, replayed.InvalidReason)

		for _, tc := range []struct {
			err    error
			reason string
		}{
			{errors.New("verifyOpenTransaction: the receiver binding Memo names another receiver authorizer"), batchsettlement.ErrReceiverAuthorizerMismatch},
			{errors.New("verifyOpenTransaction: expected exactly one receiver-binding Memo, found 0"), batchsettlement.ErrSetupTransaction},
			{errors.New("verifyOpenTransaction: gracePeriod 901 != expected withdrawDelay 900"), batchsettlement.ErrWithdrawDelayMismatch},
			{fmt.Errorf("%s: verifyOpenTransaction: unsupported transaction message version 2", svm.ErrUnsupportedTransactionVersion), svm.ErrUnsupportedTransactionVersion},
			{errors.New("verifyOpenTransaction: transaction is 4097 bytes, above the 4096-byte limit for version 1"), batchsettlement.ErrSetupTransaction},
			{errors.New("verifyTopUpTransaction: top-up amount mismatch"), batchsettlement.ErrSetupTransaction},
		} {
			mapped := batchsettlement.SetupTransactionError(tc.err)
			require.ErrorIs(t, mapped, tc.err)
			require.Equal(t, tc.reason, ClassifyError(mapped), tc.err.Error())
		}
	})

	t.Run("splits cumulative mismatches from deposits that cannot cover the proof", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		verifyDeposit := func(amount string, req types.PaymentRequirements) string {
			t.Helper()
			payload := actualDeposit
			payload.Deposit.Amount = amount
			result, err := scheme.Verify(ctx, payment(payload, req), req, nil)
			require.NoError(t, err)
			require.False(t, result.IsValid)
			return result.InvalidReason
		}
		// Open: a first voucher above the deposit, and one that is not the charge.
		require.Equal(t, batchsettlement.ErrCumulativeExceedsDeposit, verifyDeposit("999", requirements()))
		require.Equal(t, batchsettlement.ErrCumulativeAmountMismatch, verifyDeposit("10000", requirements(func(r *types.PaymentRequirements) { r.Amount = "999" })))
		// Top-up: a voucher behind the watermark, and one above the topped-up deposit.
		existing := func(overrides ...func(*generated.Channel)) {
			scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
				return channel(append([]func(*generated.Channel){func(c *generated.Channel) {
					c.AuthorizedSigner = payer.Address()
					c.OpenSlot = 123
					c.Salt = mustParseU64(t, actualDeposit.ChannelConfig.Salt)
				}}, overrides...)...), nil
			}
		}
		existing(func(c *generated.Channel) { c.Settlement = generated.SettlementWatermarks{Settled: 1_000} })
		require.Equal(t, batchsettlement.ErrCumulativeAmountMismatch, verifyDeposit("10000", requirements()))
		existing(func(c *generated.Channel) { c.Deposit = 0 })
		require.Equal(t, batchsettlement.ErrCumulativeExceedsDeposit, verifyDeposit("999", requirements()))

		// Server mode bounds the charge by the deposit, open or top-up.
		zero := uint64(0)
		for _, settled := range []*uint64{nil, &zero} {
			require.ErrorContains(t, AssertDepositProof(batchsettlement.VoucherSignerServer, 0, 2, 1, settled), batchsettlement.ErrCumulativeExceedsDeposit)
			require.NoError(t, AssertDepositProof(batchsettlement.VoucherSignerServer, 0, 1, 1, settled))
		}
		maxU64 := ^uint64(0)
		require.ErrorContains(t, AssertDepositProof(batchsettlement.VoucherSignerClient, maxU64, 1, maxU64, &maxU64), batchsettlement.ErrCumulativeAmountMismatch)
		require.ErrorContains(t, AssertDepositProof("nobody", 1, 1, 1, nil), batchsettlement.ErrVoucherSignature)
	})

	t.Run("refuses refunds of channels past Closing with the close-state code", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		blockhash := solana.MustHashFromBase58(svm.USDCMainnetAddress)
		fallback, err := batchclient.BuildRefundPayload(ctx, batchclient.BuildRefundArgs{
			ChannelConfig: actualDeposit.ChannelConfig,
			ChannelID:     actualChannelID,
			FeePayer:      feePayerKey.PublicKey().String(),
			Payer:         payer,
			Voucher:       actualDeposit.Voucher,
			Blockhash:     &blockhash,
		})
		require.NoError(t, err)
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		req := requirements()
		for _, status := range []generated.ChannelStatus{generated.ChannelStatus_Sealed, generated.ChannelStatus_Distributed} {
			scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
				return channel(func(c *generated.Channel) {
					c.AuthorizedSigner = payer.Address()
					c.OpenSlot = 123
					c.Salt = mustParseU64(t, actualDeposit.ChannelConfig.Salt)
					c.Status = uint8(status)
				}), nil
			}
			verified, err := scheme.Verify(ctx, payment(fallback, req), req, nil)
			require.NoError(t, err)
			require.Equal(t, batchsettlement.ErrCloseState, verified.InvalidReason)
			settled, err := scheme.Settle(ctx, payment(fallback, req), req, nil)
			require.NoError(t, err)
			require.False(t, settled.Success)
			require.Equal(t, batchsettlement.ErrCloseState, settled.ErrorReason)
		}
		require.NoError(t, AssertRefundable(channel(), actualChannelID))
		require.NoError(t, AssertRefundable(channel(func(c *generated.Channel) { c.Status = uint8(generated.ChannelStatus_Closing) }), actualChannelID))
	})

	t.Run("routes verify variants and classifies validation failures", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		voucher, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 1_000, 0)
		require.NoError(t, err)
		deposit := batchsettlement.BatchDepositPayload{
			Type:          batchsettlement.PayloadTypeDeposit,
			ChannelConfig: channelConfig,
			Deposit:       batchsettlement.BatchDeposit{Amount: "10000", Transaction: "setup"},
			Voucher:       &voucher,
		}
		scheme.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{ChannelID: channelID}, nil
		}
		req := requirements()
		result, err := scheme.Verify(ctx, payment(deposit, req), req, nil)
		require.NoError(t, err)
		require.True(t, result.IsValid)
		require.Equal(t, channelID, result.Extra["channelId"])

		hookTerms(scheme, defaultTerms)
		hookChannelID(scheme, channelID)
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(), nil
		}
		scheme.hooks.validateDeposit = nil
		voucherPayment := batchsettlement.BatchVoucherPayload{
			Type: batchsettlement.PayloadTypeVoucher, ChannelConfig: channelConfig, Voucher: voucher,
		}
		result, err = scheme.Verify(ctx, payment(voucherPayment, req), req, nil)
		require.NoError(t, err)
		require.True(t, result.IsValid, "message=%s reason=%s", result.InvalidMessage, result.InvalidReason)
		require.Equal(t, channelID, result.Extra["channelId"])

		hookChannelID(scheme, payer.Address().String())
		result, err = scheme.Verify(ctx, payment(voucherPayment, req), req, nil)
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, batchsettlement.ErrChannelIDMismatch, result.InvalidReason)

		scheme.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{}, errors.New(batchsettlement.ErrVoucherSignature)
		}
		result, err = scheme.Verify(ctx, payment(deposit, req), req, nil)
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, batchsettlement.ErrVoucherSignature, result.InvalidReason)
		require.Equal(t, batchsettlement.ErrVoucherSignature, result.InvalidMessage)

		scheme.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{}, errors.New("plain validation failure")
		}
		result, err = scheme.Verify(ctx, payment(deposit, req), req, nil)
		require.Nil(t, result)
		require.EqualError(t, err, "plain validation failure")
		require.Equal(t, UnexpectedSettleError, ClassifyError(err))
		require.Equal(t, UnexpectedSettleError, ClassifyError(errors.New("http 429 too many requests")))
		require.Equal(t, UnexpectedSettleError, ClassifyError(errors.New("http 503 service unavailable")))
		require.Equal(t, "transaction_failed", ClassifyError(&svm.TransactionOnchainFailureError{Message: "reverted"}))

		result, err = scheme.Verify(ctx, types.PaymentPayload{
			X402Version: 2, Accepted: req, Payload: map[string]any{"nope": true},
		}, req, nil)
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, batchsettlement.ErrPayloadType, result.InvalidReason)
	})

	t.Run("requires client vouchers to advance beyond the settled watermark", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		hookTerms(scheme, defaultTerms)
		hookChannelID(scheme, channelID)
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) {
				c.Settlement = generated.SettlementWatermarks{Settled: 500}
			}), nil
		}
		verifyVoucher := func(maxClaimableAmount uint64, amount string) (*x402.VerifyResponse, error) {
			req := requirements(func(r *types.PaymentRequirements) { r.Amount = amount })
			signed, err := batchclient.SignBatchVoucher(ctx, payer, channelID, maxClaimableAmount, 0)
			require.NoError(t, err)
			payload := batchsettlement.BatchVoucherPayload{
				Type: batchsettlement.PayloadTypeVoucher, ChannelConfig: channelConfig, Voucher: signed,
			}
			return scheme.Verify(ctx, payment(payload, req), req, nil)
		}
		result, err := verifyVoucher(599, "100")
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, batchsettlement.ErrCumulativeAmountMismatch, result.InvalidReason)
		result, err = verifyVoucher(600, "100")
		require.NoError(t, err)
		require.True(t, result.IsValid)
		result, err = verifyVoucher(601, "100")
		require.NoError(t, err)
		require.True(t, result.IsValid)
		result, err = verifyVoucher(500, "0")
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, batchsettlement.ErrCumulativeAmountMismatch, result.InvalidReason)
		result, err = verifyVoucher(501, "0")
		require.NoError(t, err)
		require.True(t, result.IsValid)
		result, err = verifyVoucher(499, "0")
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, batchsettlement.ErrCumulativeAmountMismatch, result.InvalidReason)
		for _, amount := range []string{"-1", "abc", "18446744073709551616"} {
			result, err = verifyVoucher(600, amount)
			require.NoError(t, err)
			require.False(t, result.IsValid)
		}

		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) {
				c.Settlement = generated.SettlementWatermarks{Settled: 500}
			}), nil
		}
		topUpDeposit := func(maxClaimableAmount uint64, amount string) error {
			signed, err := batchclient.SignBatchVoucher(ctx, payer, channelID, maxClaimableAmount, 0)
			require.NoError(t, err)
			_, err = scheme.validateDeposit(ctx, batchsettlement.ParsedBatchPayload{
				Type:          batchsettlement.PayloadTypeDeposit,
				ChannelConfig: channelConfig,
				Deposit:       &batchsettlement.BatchDeposit{Amount: "1000", Transaction: "topup-tx"},
				Voucher:       &signed,
			}, requirements(func(r *types.PaymentRequirements) { r.Amount = amount }), ProofAmountExact)
			return err
		}
		require.ErrorContains(t, topUpDeposit(599, "100"), batchsettlement.ErrCumulativeAmountMismatch)
		require.ErrorContains(t, topUpDeposit(500, "0"), batchsettlement.ErrCumulativeAmountMismatch)
	})

	t.Run("verifies the payer proof behind server-mode payloads", func(t *testing.T) {
		operatorKey := mustKey(t)
		operator, err := batchclient.NewPrivateKeySigner(operatorKey.String())
		require.NoError(t, err)
		storage := paymentchannels.NewInMemoryPaymentChannelStorage()
		recordReceiverBinding(t, storage, network, channelID, receiverAuthorizerAddr)
		scheme := newScheme(t, newSigner(t), &Config{ChannelStorage: storage})
		serverConfig := channelConfig
		serverConfig.PayerAuthorizer = operator.Address().String()
		serverConfig.VoucherSigner = batchsettlement.VoucherSignerServer
		serverReq := requirements(func(r *types.PaymentRequirements) {
			r.Extra[batchsettlement.ExtraOperator] = operator.Address().String()
			r.Extra[batchsettlement.ExtraVoucherSigner] = batchsettlement.VoucherSignerServer
		})
		hookTerms(scheme, BatchTerms{
			FeePayer:           feePayerKey.PublicKey().String(),
			ReceiverAuthorizer: receiverAuthorizerAddr,
			TokenProgram:       svm.TokenProgramAddress,
			VoucherSigner:      batchsettlement.VoucherSignerServer,
			WithdrawDelay:      900,
		})
		hookChannelID(scheme, channelID)
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) { c.AuthorizedSigner = operator.Address() }), nil
		}
		expiresAt := time.Now().Unix() + 600
		proof, err := batchsettlement.SignBatchAuthorization(ctx, payer, channelID, operator.Address().String(), "request-1", 1_000, expiresAt)
		require.NoError(t, err)
		verify := func(authorization any) *x402.VerifyResponse {
			t.Helper()
			payload := map[string]any{
				"type":          batchsettlement.PayloadTypeAuthorization,
				"channelConfig": asMap(t, serverConfig),
				"authorization": asMap(t, authorization),
			}
			result, err := scheme.Verify(ctx, types.PaymentPayload{X402Version: 2, Accepted: serverReq, Payload: payload}, serverReq, nil)
			require.NoError(t, err)
			return result
		}
		ok := verify(proof)
		require.True(t, ok.IsValid)
		require.Equal(t, channelID, ok.Extra["channelId"])

		forgedSig := proof.Signature
		if forgedSig[0] == '1' {
			forgedSig = "2" + forgedSig[1:]
		} else {
			forgedSig = "1" + forgedSig[1:]
		}
		wrongOp, err := batchsettlement.SignBatchAuthorization(ctx, payer, channelID, feePayerKey.PublicKey().String(), "request-1", 1_000, expiresAt)
		require.NoError(t, err)
		forged := []batchsettlement.BatchAuthorization{
			func() batchsettlement.BatchAuthorization { a := proof; a.AuthorizedAmount = "2000"; return a }(),
			func() batchsettlement.BatchAuthorization {
				a := proof
				a.ChannelID = payer.Address().String()
				return a
			}(),
			func() batchsettlement.BatchAuthorization {
				a := proof
				a.Payer = feePayerKey.PublicKey().String()
				return a
			}(),
			func() batchsettlement.BatchAuthorization { a := proof; a.RequestID = "request-2"; return a }(),
			func() batchsettlement.BatchAuthorization { a := proof; a.ExpiresAt = expiresAt - 1200; return a }(),
			func() batchsettlement.BatchAuthorization { a := proof; a.Signature = forgedSig; return a }(),
			wrongOp,
		}
		for _, authorization := range forged {
			result := verify(authorization)
			require.False(t, result.IsValid)
			require.Equal(t, batchsettlement.ErrVoucherSignature, result.InvalidReason)
		}
		blank := proof
		blank.RequestID = ""
		for _, authorization := range []any{blank, nil} {
			result := verify(authorization)
			require.False(t, result.IsValid)
			require.Equal(t, batchsettlement.ErrPayloadType, result.InvalidReason)
		}
		deposit := batchsettlement.ParsedBatchPayload{
			Type:          batchsettlement.PayloadTypeDeposit,
			Authorization: &proof,
			ChannelConfig: serverConfig,
			Deposit:       &batchsettlement.BatchDeposit{Amount: "10000", Transaction: "setup"},
		}
		require.NoError(t, scheme.assertServerModeProof(deposit, channelID, serverReq, ProofAmountExact))
		missing := deposit
		missing.Authorization = nil
		require.ErrorContains(t, scheme.assertServerModeProof(missing, channelID, serverReq, ProofAmountExact), "payer proof missing")
	})

	t.Run("treats a server-mode payer proof as a ceiling only at settle", func(t *testing.T) {
		operatorKey := mustKey(t)
		operator, err := batchclient.NewPrivateKeySigner(operatorKey.String())
		require.NoError(t, err)
		scheme := newScheme(t, newSigner(t), nil)
		serverConfig := channelConfig
		serverConfig.PayerAuthorizer = operator.Address().String()
		serverConfig.VoucherSigner = batchsettlement.VoucherSignerServer
		serverReq := requirements(func(r *types.PaymentRequirements) {
			r.Extra[batchsettlement.ExtraOperator] = operator.Address().String()
			r.Extra[batchsettlement.ExtraVoucherSigner] = batchsettlement.VoucherSignerServer
		})
		hookTerms(scheme, BatchTerms{
			FeePayer: feePayerKey.PublicKey().String(), ReceiverAuthorizer: receiverAuthorizerAddr,
			TokenProgram: svm.TokenProgramAddress, VoucherSigner: batchsettlement.VoucherSignerServer, WithdrawDelay: 900,
		})
		hookChannelID(scheme, channelID)
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		expiresAt := time.Now().Unix() + 600
		proof, err := batchsettlement.SignBatchAuthorization(ctx, payer, channelID, operator.Address().String(), "request-1", 1_000, expiresAt)
		require.NoError(t, err)
		deposit := map[string]any{
			"type":          batchsettlement.PayloadTypeDeposit,
			"authorization": asMap(t, proof),
			"channelConfig": asMap(t, serverConfig),
			"deposit":       map[string]any{"amount": "10000", "transaction": "setup"},
		}
		verify := func(amount string) *x402.VerifyResponse {
			t.Helper()
			req := serverReq
			req.Amount = amount
			result, err := scheme.Verify(ctx, types.PaymentPayload{X402Version: 2, Accepted: req, Payload: deposit}, req, nil)
			require.NoError(t, err)
			return result
		}
		settle := func(amount string) *x402.SettleResponse {
			t.Helper()
			req := serverReq
			req.Amount = amount
			result, err := scheme.Settle(ctx, types.PaymentPayload{X402Version: 2, Accepted: req, Payload: deposit}, req, nil)
			require.NoError(t, err)
			return result
		}
		v1000 := verify("1000")
		require.False(t, v1000.IsValid)
		require.NotEqual(t, batchsettlement.ErrVoucherSignature, v1000.InvalidReason)
		v500 := verify("500")
		require.False(t, v500.IsValid)
		require.Equal(t, batchsettlement.ErrVoucherSignature, v500.InvalidReason)

		higher, err := batchsettlement.SignBatchAuthorization(ctx, payer, channelID, operator.Address().String(), "request-1", 2_000, expiresAt)
		require.NoError(t, err)
		higherDeposit := map[string]any{
			"type": batchsettlement.PayloadTypeDeposit, "authorization": asMap(t, higher),
			"channelConfig": asMap(t, serverConfig), "deposit": map[string]any{"amount": "10000", "transaction": "setup"},
		}
		result, err := scheme.Verify(ctx, types.PaymentPayload{X402Version: 2, Accepted: serverReq, Payload: higherDeposit}, serverReq, nil)
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, batchsettlement.ErrVoucherSignature, result.InvalidReason)

		s500 := settle("500")
		require.False(t, s500.Success)
		require.NotEqual(t, batchsettlement.ErrVoucherSignature, s500.ErrorReason)
		s1000 := settle("1000")
		require.False(t, s1000.Success)
		require.NotEqual(t, batchsettlement.ErrVoucherSignature, s1000.ErrorReason)
		s1001 := settle("1001")
		require.False(t, s1001.Success)
		require.Equal(t, batchsettlement.ErrVoucherSignature, s1001.ErrorReason)

		hookTerms(scheme, BatchTerms{
			FeePayer: feePayerKey.PublicKey().String(), ReceiverAuthorizer: receiverAuthorizerAddr,
			TokenProgram: svm.TokenProgramAddress, VoucherSigner: batchsettlement.VoucherSignerClient, WithdrawDelay: 900,
		})
		hookChannelID(scheme, actualChannelID)
		clientSettle, err := scheme.Settle(ctx, payment(actualDeposit, requirements()), requirements(func(r *types.PaymentRequirements) {
			r.Amount = "500"
		}), nil)
		require.NoError(t, err)
		require.False(t, clientSettle.Success)
		require.Equal(t, batchsettlement.ErrCumulativeAmountMismatch, clientSettle.ErrorReason)
	})

	t.Run("redeems a client-signed channel when the worker requirements are server-signed", func(t *testing.T) {
		operatorKey := mustKey(t)
		scheme := newScheme(t, newSigner(t), nil)
		serverReq := requirements(func(r *types.PaymentRequirements) {
			r.Extra[batchsettlement.ExtraOperator] = operatorKey.PublicKey().String()
			r.Extra[batchsettlement.ExtraVoucherSigner] = batchsettlement.VoucherSignerServer
		})
		terms, err := scheme.resolveTerms(ctx, channelConfig, serverReq, VoucherModePayload)
		require.NoError(t, err)
		require.Equal(t, batchsettlement.VoucherSignerClient, terms.VoucherSigner)
		_, err = scheme.resolveTerms(ctx, channelConfig, serverReq, VoucherModeRequirements)
		require.ErrorContains(t, err, batchsettlement.ErrChannelState)

		voucher := batchsettlement.BatchVoucher{ChannelID: channelID, ExpiresAt: 0, MaxClaimableAmount: "1", Signature: "x"}
		for _, payload := range []any{
			batchsettlement.BatchClaimPayload{Type: batchsettlement.PayloadTypeClaim, Claims: []batchsettlement.BatchVoucherClaim{{
				ChannelConfig: channelConfig, ChannelID: channelID, Voucher: voucher,
			}}},
			batchsettlement.BatchSettlePayload{Type: batchsettlement.PayloadTypeSettle, Channels: []batchsettlement.BatchSettleChannel{{
				ChannelConfig: channelConfig, ChannelID: channelID,
			}}},
			batchsettlement.BatchSealPayload{Type: batchsettlement.PayloadTypeSeal, ChannelConfig: channelConfig, ChannelID: channelID, Voucher: voucher},
		} {
			result, err := scheme.Settle(ctx, payment(payload, serverReq), serverReq, nil)
			require.NoError(t, err)
			require.False(t, result.Success)
			require.NotEqual(t, batchsettlement.ErrChannelState, result.ErrorReason)
		}
	})

	t.Run("validates a real version-1 open deposit", func(t *testing.T) {
		builtV1, err := batchclient.BuildDepositPayload(ctx, batchclient.BuildDepositArgs{
			Payer:              payer,
			Receiver:           receiver,
			ReceiverAuthorizer: receiverAuthorizerAddr,
			Mint:               mint,
			FeePayer:           feePayerKey.PublicKey().String(),
			TokenProgram:       solana.TokenProgramID.String(),
			Blockhash:          solana.MustHashFromBase58(svm.USDCMainnetAddress),
			OpenSlot:           123,
			DepositAmount:      10_000,
			FirstCharge:        1_000,
			WithdrawDelay:      900,
			TransactionVersion: solana.MessageVersionV1,
		})
		require.NoError(t, err)
		openTx, err := svm.DecodeTransaction(builtV1.Payload.Deposit.Transaction)
		require.NoError(t, err)
		require.Equal(t, solana.MessageVersionV1, openTx.Message.GetVersion())

		scheme := newScheme(t, newSigner(t), &Config{ChannelStorage: paymentchannels.NewInMemoryPaymentChannelStorage()})
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		req := requirements()
		result, err := scheme.Verify(ctx, payment(builtV1.Payload, req), req, nil)
		require.NoError(t, err)
		require.True(t, result.IsValid, "reason=%s message=%s", result.InvalidReason, result.InvalidMessage)
		require.Equal(t, builtV1.ChannelID, result.Extra["channelId"])
	})

	t.Run("judges an open's slot against the cluster slot without extra.recentSlot", func(t *testing.T) {
		req := requirements()
		for _, tc := range []struct {
			slot  uint64
			valid bool
		}{{123, true}, {123 + 1_500, true}, {122, false}, {123 + 1_501, false}} {
			signer := &slotSigner{lifecycleSigner: newSigner(t), slot: tc.slot}
			scheme := newScheme(t, signer, nil)
			scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
			result, err := scheme.Verify(ctx, payment(actualDeposit, req), req, nil)
			require.NoError(t, err)
			require.Equal(t, tc.valid, result.IsValid, "cluster slot %d", tc.slot)
			if !tc.valid {
				require.Equal(t, batchsettlement.ErrSetupTransaction, result.InvalidReason)
			}
		}
	})

	t.Run("advertises and enforces its configured accepted versions", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), &Config{TransactionVersions: []int{1}})
		require.Equal(t, []int{1}, scheme.getExtra(ctx, x402.Network(network))[svm.ExtraTransactionVersions])
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		req := requirements()
		result, err := scheme.Verify(ctx, payment(actualDeposit, req), req, nil)
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, svm.ErrUnsupportedTransactionVersion, result.InvalidReason)
		require.Panics(t, func() { newScheme(t, newSigner(t), &Config{TransactionVersions: []int{2}}) })
	})

	for _, tc := range []struct {
		label   string
		data    func() []byte
		message string
	}{
		{"frozen", func() []byte {
			return tokenAccountBytes(solana.MustPublicKeyFromBase58(mint), payer.Address(), 1_000_000, 2)
		}, "is frozen"},
		{"unfunded", func() []byte {
			return tokenAccountBytes(solana.MustPublicKeyFromBase58(mint), payer.Address(), 1, 1)
		}, "holds 1, less than the 10000 deposit"},
		{"for another wallet", func() []byte {
			return tokenAccountBytes(solana.MustPublicKeyFromBase58(mint), feePayerKey.PublicKey(), 1_000_000, 1)
		}, "is owned by"},
		{"for another mint", func() []byte {
			return tokenAccountBytes(solana.MustPublicKeyFromBase58(receiver), payer.Address(), 1_000_000, 1)
		}, "holds mint"},
		{"uninitialized", func() []byte { return nil }, "is not an initialized token account"},
	} {
		label, data, message := tc.label, tc.data, tc.message
		t.Run("refuses a payer settlement ATA "+label, func(t *testing.T) {
			signer := newSigner(t)
			payerATA, err := paymentchannels.FindATA(payer.Address(), solana.MustPublicKeyFromBase58(mint), solana.TokenProgramID)
			require.NoError(t, err)
			signer.accountFn = func(account solana.PublicKey) *rpc.GetAccountInfoResult {
				if account.Equals(payerATA) {
					return &rpc.GetAccountInfoResult{Value: &rpc.Account{Owner: solana.TokenProgramID, Data: rpc.DataBytesOrJSONFromBytes(data())}}
				}
				return &rpc.GetAccountInfoResult{Value: healthyTokenAccount(account, signer.ataMint, solana.TokenProgramID, signer.ataOwners...)}
			}
			scheme := newScheme(t, signer, nil)
			err = assertAccounts(ctx, scheme, 10_000)
			require.ErrorContains(t, err, batchsettlement.ErrSettlementSimulation)
			require.ErrorContains(t, err, message)
		})
	}

	t.Run("validates real open, voucher, and refund transactions", func(t *testing.T) {
		storage := paymentchannels.NewInMemoryPaymentChannelStorage()
		scheme := newScheme(t, newSigner(t), &Config{ChannelStorage: storage})
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		req := requirements()
		result, err := scheme.Verify(ctx, payment(actualDeposit, req), req, nil)
		require.NoError(t, err)
		require.True(t, result.IsValid)
		require.Equal(t, actualChannelID, result.Extra["channelId"])

		recordReceiverBinding(t, storage, network, actualChannelID, receiverAuthorizerAddr)
		voucherPayment := batchsettlement.BatchVoucherPayload{
			Type: batchsettlement.PayloadTypeVoucher, ChannelConfig: actualDeposit.ChannelConfig, Voucher: *actualDeposit.Voucher,
		}
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) {
				c.AuthorizedSigner = payer.Address()
				c.OpenSlot = 123
				c.Salt = mustParseU64(t, actualDeposit.ChannelConfig.Salt)
			}), nil
		}
		verified, err := scheme.Verify(ctx, payment(voucherPayment, req), req, nil)
		require.NoError(t, err)
		require.True(t, verified.IsValid)

		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) {
				c.AuthorizedSigner = payer.Address()
				c.Deposit = 999
				c.OpenSlot = 123
				c.Salt = mustParseU64(t, actualDeposit.ChannelConfig.Salt)
			}), nil
		}
		result, err = scheme.Verify(ctx, payment(voucherPayment, req), req, nil)
		require.NoError(t, err)
		require.False(t, result.IsValid)
		require.Equal(t, batchsettlement.ErrCumulativeExceedsDeposit, result.InvalidReason)

		refund, err := batchclient.BuildRefundPayload(ctx, batchclient.BuildRefundArgs{
			ChannelConfig: actualDeposit.ChannelConfig,
			ChannelID:     actualChannelID,
			FeePayer:      feePayerKey.PublicKey().String(),
			Payer:         payer,
			Voucher:       actualDeposit.Voucher,
		})
		require.NoError(t, err)
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) {
				c.AuthorizedSigner = payer.Address()
				c.OpenSlot = 123
				c.Salt = mustParseU64(t, actualDeposit.ChannelConfig.Salt)
			}), nil
		}
		verifyRefund := func(payload batchsettlement.BatchRefundPayload) *x402.VerifyResponse {
			t.Helper()
			result, err := scheme.Verify(ctx, payment(payload, req), req, nil)
			require.NoError(t, err)
			return result
		}
		require.True(t, verifyRefund(refund).IsValid)

		require.NoError(t, storage.Delete(ctx, network, actualChannelID))
		unbound := verifyRefund(refund)
		require.False(t, unbound.IsValid)
		require.Equal(t, batchsettlement.ErrReceiverBindingUnavailable, unbound.InvalidReason)

		blockhash := solana.MustHashFromBase58(svm.USDCMainnetAddress)
		fallback, err := batchclient.BuildRefundPayload(ctx, batchclient.BuildRefundArgs{
			ChannelConfig: actualDeposit.ChannelConfig,
			ChannelID:     actualChannelID,
			FeePayer:      feePayerKey.PublicKey().String(),
			Payer:         payer,
			Voucher:       actualDeposit.Voucher,
			Blockhash:     &blockhash,
		})
		require.NoError(t, err)
		require.True(t, verifyRefund(fallback).IsValid)
	})

	t.Run("routes facilitator settlement variants and converts thrown errors", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		req := requirements()
		voucherStub := batchsettlement.BatchVoucher{ChannelID: channelID, ExpiresAt: 0, MaxClaimableAmount: "1", Signature: "x"}

		scheme.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{
				ChannelID: channelID, Deposit: 1, ExpectedDeposit: 10_000, IsTopUp: false, Existing: channel(),
				Payload: batchsettlement.BatchDepositPayload{
					Type: batchsettlement.PayloadTypeDeposit, ChannelConfig: channelConfig,
					Deposit: batchsettlement.BatchDeposit{Amount: "1", Transaction: "x"}, Voucher: &voucherStub,
				},
				Terms: defaultTerms,
			}, nil
		}
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(), nil
		}
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(), nil
		}
		scheme.hooks.reconcileBroadcast = func(context.Context, string, string, string, string) (durableResult, error) {
			return durableResult{OK: true, Signature: fixedSigStr}, nil
		}
		require.NoError(t, scheme.pendingStore.Set(ctx, depositKey(req.Network, channelID), fixedSigStr))
		depositResult, err := scheme.Settle(ctx, payment(batchsettlement.BatchDepositPayload{
			Type: batchsettlement.PayloadTypeDeposit, ChannelConfig: channelConfig,
			Deposit: batchsettlement.BatchDeposit{Amount: "1", Transaction: "x"}, Voucher: &voucherStub,
		}, req), req, nil)
		require.NoError(t, err)
		require.True(t, depositResult.Success, "reason=%s message=%s", depositResult.ErrorReason, depositResult.ErrorMessage)

		voucherResult, err := scheme.Settle(ctx, payment(batchsettlement.BatchVoucherPayload{
			Type: batchsettlement.PayloadTypeVoucher, ChannelConfig: channelConfig, Voucher: voucherStub,
		}, req), req, nil)
		require.NoError(t, err)
		require.False(t, voucherResult.Success)
		require.Equal(t, batchsettlement.ErrPayloadType, voucherResult.ErrorReason)

		scheme.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{}, errors.New("rpc down")
		}
		failed, err := scheme.Settle(ctx, payment(batchsettlement.BatchDepositPayload{
			Type: batchsettlement.PayloadTypeDeposit, ChannelConfig: channelConfig,
			Deposit: batchsettlement.BatchDeposit{Amount: "1", Transaction: "x"}, Voucher: &voucherStub,
		}, req), req, nil)
		require.Nil(t, failed)
		require.EqualError(t, err, "rpc down")

		scheme.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{}, &svm.TransactionOnchainFailureError{Message: "tx failed onchain"}
		}
		failed, err = scheme.Settle(ctx, payment(batchsettlement.BatchDepositPayload{
			Type: batchsettlement.PayloadTypeDeposit, ChannelConfig: channelConfig,
			Deposit: batchsettlement.BatchDeposit{Amount: "1", Transaction: "x"}, Voucher: &voucherStub,
		}, req), req, nil)
		require.NoError(t, err)
		require.False(t, failed.Success)
		require.Equal(t, "transaction_failed", failed.ErrorReason)

		scheme.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{}, errors.New(batchsettlement.ErrVoucherSignature)
		}
		failed, err = scheme.Settle(ctx, payment(batchsettlement.BatchDepositPayload{
			Type: batchsettlement.PayloadTypeDeposit, ChannelConfig: channelConfig,
			Deposit: batchsettlement.BatchDeposit{Amount: "1", Transaction: "x"}, Voucher: &voucherStub,
		}, req), req, nil)
		require.NoError(t, err)
		require.False(t, failed.Success)
		require.Equal(t, batchsettlement.ErrVoucherSignature, failed.ErrorReason)
		require.Equal(t, batchsettlement.ErrVoucherSignature, failed.ErrorMessage)

		scheme.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{}, errors.New("duplicate_settlement: channel busy")
		}
		failed, err = scheme.Settle(ctx, payment(batchsettlement.BatchDepositPayload{
			Type: batchsettlement.PayloadTypeDeposit, ChannelConfig: channelConfig,
			Deposit: batchsettlement.BatchDeposit{Amount: "1", Transaction: "x"}, Voucher: &voucherStub,
		}, req), req, nil)
		require.NoError(t, err)
		require.False(t, failed.Success)
		require.Equal(t, ChannelBusy, failed.ErrorReason)

		failed, err = scheme.Settle(ctx, types.PaymentPayload{
			X402Version: 2, Accepted: req, Payload: map[string]any{"type": "bad"},
		}, req, nil)
		require.NoError(t, err)
		require.False(t, failed.Success)
		require.Equal(t, batchsettlement.ErrPayloadType, failed.ErrorReason)

		// Claim and settle success paths covered in dedicated subtests below.
		hookTerms(scheme, defaultTerms)
		hookChannelID(scheme, channelID)
		signed, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 1_000, 0)
		require.NoError(t, err)
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return channel(), nil }
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) {
				c.Settlement = generated.SettlementWatermarks{Settled: 1_000}
			}), nil
		}
		scheme.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
			return durableResult{OK: true, Signature: "claim"}, nil
		}
		skipWait(scheme)
		claimResult, err := scheme.Settle(ctx, payment(batchsettlement.BatchClaimPayload{
			Type: batchsettlement.PayloadTypeClaim,
			Claims: []batchsettlement.BatchVoucherClaim{{
				ChannelConfig: channelConfig, ChannelID: channelID,
				Voucher: batchsettlement.BatchVoucher{
					ChannelID: channelID, ExpiresAt: 0, MaxClaimableAmount: "1000", Signature: signed.Signature,
				},
			}},
		}, req), req, nil)
		require.NoError(t, err)
		require.True(t, claimResult.Success)
		require.Equal(t, "claim", claimResult.Transaction)
	})

	t.Run("settles top-ups, idempotent opens, vouchers, and refunds", func(t *testing.T) {
		facilitatorSigner := newSigner(t)
		storage := paymentchannels.NewInMemoryPaymentChannelStorage()
		scheme := newScheme(t, facilitatorSigner, &Config{ChannelStorage: storage})
		voucher, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 1_000, 0)
		require.NoError(t, err)
		deposit := batchsettlement.ParsedBatchPayload{
			Type: batchsettlement.PayloadTypeDeposit, ChannelConfig: channelConfig,
			Deposit: &batchsettlement.BatchDeposit{Amount: "1000", Transaction: "setup"}, Voucher: &voucher,
		}
		// Build a minimal signed wire for simulation of top-ups.
		tx, err := solana.NewTransaction(
			[]solana.Instruction{solana.NewInstruction(solana.MustPublicKeyFromBase58(svm.MemoProgramAddress), nil, []byte("setup"))},
			solana.MustHashFromBase58("11111111111111111111111111111111"),
			solana.TransactionPayer(feePayerKey.PublicKey()),
		)
		require.NoError(t, err)
		_, err = tx.Sign(func(key solana.PublicKey) *solana.PrivateKey {
			if key.Equals(feePayerKey.PublicKey()) {
				return &feePayerKey
			}
			return nil
		})
		require.NoError(t, err)
		setupWire, err := svm.EncodeTransaction(tx)
		require.NoError(t, err)
		deposit.Deposit.Transaction = setupWire

		scheme.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{
				ChannelID: channelID, Deposit: 1_000, ExpectedDeposit: 11_000, IsTopUp: true,
				Payload: batchsettlement.BatchDepositPayload{
					Type: deposit.Type, ChannelConfig: channelConfig, Deposit: *deposit.Deposit, Voucher: &voucher,
				},
				Terms: defaultTerms,
			}, nil
		}
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		scheme.hooks.broadcastDurably = func(context.Context, string, string, string, func(func(string, string) error) (string, error)) (durableResult, error) {
			return durableResult{OK: true, Signature: fixedSigStr}, nil
		}
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) { c.Deposit = 11_000 }), nil
		}
		req := requirements()
		topUp, err := scheme.settleDeposit(ctx, deposit, req, nil)
		require.NoError(t, err)
		require.True(t, topUp.Success)
		require.Equal(t, "1000", topUp.Amount)
		require.Equal(t, fixedSigStr, topUp.Transaction)

		scheme.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{
				ChannelID: channelID, Deposit: 1_000, ExpectedDeposit: 10_000, IsTopUp: false, Existing: channel(),
				Payload: batchsettlement.BatchDepositPayload{
					Type: deposit.Type, ChannelConfig: channelConfig, Deposit: *deposit.Deposit, Voucher: &voucher,
				},
				Terms: defaultTerms,
			}, nil
		}
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return channel(), nil }
		scheme.hooks.reconcileBroadcast = func(context.Context, string, string, string, string) (durableResult, error) {
			return durableResult{OK: true, Signature: fixedSigStr}, nil
		}
		openKey := depositKey(network, channelID)
		_, err = scheme.settleDeposit(ctx, deposit, req, nil)
		require.ErrorContains(t, err, ChannelBusy, "an open replay without a pending signature is a duplicate")
		require.NoError(t, scheme.pendingStore.Set(ctx, openKey, fixedSigStr))
		replayed, err := scheme.settleDeposit(ctx, deposit, req, nil)
		require.NoError(t, err)
		require.True(t, replayed.Success)
		require.Equal(t, fixedSigStr, replayed.Transaction)
		_, stillPending, err := scheme.pendingStore.Get(ctx, openKey)
		require.NoError(t, err)
		require.False(t, stillPending)
		_, err = scheme.settleDeposit(ctx, deposit, req, nil)
		require.ErrorContains(t, err, ChannelBusy, "the pending signature answers one retry")

		voucherSettle, err := scheme.Settle(ctx, payment(batchsettlement.BatchVoucherPayload{
			Type: batchsettlement.PayloadTypeVoucher, ChannelConfig: channelConfig, Voucher: voucher,
		}, req), req, nil)
		require.NoError(t, err)
		require.False(t, voucherSettle.Success)
		require.Equal(t, batchsettlement.ErrPayloadType, voucherSettle.ErrorReason)

		refund := batchsettlement.BatchRefundPayload{Type: batchsettlement.PayloadTypeRefund, ChannelConfig: channelConfig, Voucher: &voucher}
		hookChannelID(scheme, channelID)
		recordReceiverBinding(t, storage, network, channelID, receiverAuthorizerAddr)
		scheme.hooks.sealDependencies = func() SealDependencies {
			deps := scheme.defaultSealDependencies()
			deps.PrepareRefund = func(context.Context, batchsettlement.BatchRefundPayload, types.PaymentRequirements, RefundLimits, any) (PreparedRefund, error) {
				return PreparedRefund{ChannelID: channelID, Terms: defaultTerms}, nil
			}
			deps.FetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
				return channel(func(c *generated.Channel) {
					c.ClosureStartedAt = 20
					c.Status = uint8(generated.ChannelStatus_Closing)
				}), nil
			}
			return deps
		}
		closing, err := scheme.settleRefund(ctx, refund, req, nil)
		require.ErrorContains(t, err, batchsettlement.ErrReceiverBindingUnavailable, "an unauthenticated refund does not learn that the channel is closing")
		require.Nil(t, closing)

		require.NoError(t, storage.Delete(ctx, network, channelID))
		blockhash := solana.MustHashFromBase58(svm.USDCMainnetAddress)
		fallback, err := batchclient.BuildRefundPayload(ctx, batchclient.BuildRefundArgs{
			Blockhash: &blockhash, ChannelConfig: channelConfig, ChannelID: channelID,
			FeePayer: feePayerKey.PublicKey().String(), Payer: payer, Voucher: &voucher,
		})
		require.NoError(t, err)
		scheme.hooks.sealDependencies = func() SealDependencies {
			deps := scheme.defaultSealDependencies()
			deps.PrepareRefund = func(context.Context, batchsettlement.BatchRefundPayload, types.PaymentRequirements, RefundLimits, any) (PreparedRefund, error) {
				return PreparedRefund{ChannelID: channelID, RequestClose: fallback.Transaction, Terms: defaultTerms}, nil
			}
			return deps
		}
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return channel(), nil }
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return channel(), nil }
		scheme.hooks.broadcastDurably = func(context.Context, string, string, string, func(func(string, string) error) (string, error)) (durableResult, error) {
			return durableResult{OK: true, Signature: fixedSigStr}, nil
		}
		skipWait(scheme)
		// beforeSend uses fetchChannel; postcondition uses fetchChannelUntil -> readChannel
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(), nil
		}
		// Re-set readChannel for until after fetchChannel open check: need open first then closing
		var fetchN int
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			fetchN++
			if fetchN == 1 {
				return channel(), nil
			}
			return channel(func(c *generated.Channel) {
				c.ClosureStartedAt = 20
				c.Status = uint8(generated.ChannelStatus_Closing)
			}), nil
		}
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) {
				c.ClosureStartedAt = 20
				c.Status = uint8(generated.ChannelStatus_Closing)
			}), nil
		}
		fallbackSettle, err := scheme.settleRefund(ctx, fallback, req, nil)
		require.NoError(t, err)
		require.True(t, fallbackSettle.Success)
		require.Equal(t, fixedSigStr, fallbackSettle.Transaction)
		fbState, ok := fallbackSettle.Extra["channelState"].(batchsettlement.BatchChannelState)
		require.True(t, ok)
		require.Equal(t, int64(20), fbState.WithdrawRequestedAt)

		scheme.hooks.sealDependencies = func() SealDependencies {
			deps := scheme.defaultSealDependencies()
			deps.PrepareRefund = func(context.Context, batchsettlement.BatchRefundPayload, types.PaymentRequirements, RefundLimits, any) (PreparedRefund, error) {
				return PreparedRefund{}, fmt.Errorf("%s", batchsettlement.ErrReceiverBindingUnavailable)
			}
			return deps
		}
		_, err = scheme.settleRefund(ctx, refund, req, nil)
		require.ErrorContains(t, err, batchsettlement.ErrReceiverBindingUnavailable)
	})

	t.Run("holds no reservation after a top-up fails before broadcast", func(t *testing.T) {
		voucher, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 1_000, 0)
		require.NoError(t, err)
		req := requirements()
		simSigner := newSigner(t)
		simSigner.simulateFn = func(context.Context, *solana.Transaction, string) error {
			return errors.New("bad simulation")
		}
		simulation := newScheme(t, simSigner, nil)
		tx, err := solana.NewTransaction(
			[]solana.Instruction{solana.NewInstruction(solana.MustPublicKeyFromBase58(svm.MemoProgramAddress), nil, []byte("open-a"))},
			solana.MustHashFromBase58("11111111111111111111111111111111"),
			solana.TransactionPayer(feePayerKey.PublicKey()),
		)
		require.NoError(t, err)
		_, err = tx.Sign(func(key solana.PublicKey) *solana.PrivateKey {
			if key.Equals(feePayerKey.PublicKey()) {
				return &feePayerKey
			}
			return nil
		})
		require.NoError(t, err)
		openWire, err := svm.EncodeTransaction(tx)
		require.NoError(t, err)
		topUpPayload := batchsettlement.ParsedBatchPayload{
			Type: batchsettlement.PayloadTypeDeposit, ChannelConfig: channelConfig,
			Deposit: &batchsettlement.BatchDeposit{Amount: "1000", Transaction: openWire}, Voucher: &voucher,
		}
		simulation.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
			return ValidatedDeposit{
				ChannelID: channelID, Deposit: 1_000, ExpectedDeposit: 11_000, IsTopUp: true,
				Payload: batchsettlement.BatchDepositPayload{
					Type: topUpPayload.Type, ChannelConfig: channelConfig, Deposit: *topUpPayload.Deposit, Voucher: &voucher,
				},
				Terms: defaultTerms,
			}, nil
		}
		simulation.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		_, err = simulation.settleDeposit(ctx, topUpPayload, req, nil)
		require.ErrorContains(t, err, batchsettlement.ErrSettlementSimulation)
		_, openHash, err := decodeWithMessageHash(openWire)
		require.NoError(t, err)
		topKey := "batch:topup:" + network + ":" + openHash
		requireNotReserved := func(scheme *BatchSvmScheme) {
			t.Helper()
			holder, reserved, err := scheme.duplicateStore.Reserve(ctx, topKey, "probe", ReservationTTL)
			require.NoError(t, err)
			require.True(t, reserved, "held by %q", holder)
		}
		requireNotReserved(simulation)

		classifiedSigner := newSigner(t)
		classifiedSigner.simulateFn = func(context.Context, *solana.Transaction, string) error {
			return errors.New(batchsettlement.ErrSettlementSimulation + ": missing treasury ATA")
		}
		classified := newScheme(t, classifiedSigner, nil)
		classified.hooks.validateDeposit = simulation.hooks.validateDeposit
		classified.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		_, err = classified.settleDeposit(ctx, topUpPayload, req, nil)
		require.ErrorContains(t, err, batchsettlement.ErrSettlementSimulation+": missing treasury ATA")

		indexStorage := newActivityRecordingStorage()
		indexStorage.activityErr = errors.New("storage unavailable")
		indexing := newScheme(t, newSigner(t), &Config{ChannelStorage: indexStorage})
		indexing.hooks.validateDeposit = simulation.hooks.validateDeposit
		indexing.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		_, err = indexing.settleDeposit(ctx, topUpPayload, req, nil)
		require.ErrorContains(t, err, "storage unavailable")
		requireNotReserved(indexing)
	})

	t.Run("reconciles a pending top-up before simulating it", func(t *testing.T) {
		voucher, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 1_000, 0)
		require.NoError(t, err)
		req := requirements()
		tx, err := solana.NewTransaction(
			[]solana.Instruction{solana.NewInstruction(solana.MustPublicKeyFromBase58(svm.MemoProgramAddress), nil, []byte("top-up"))},
			solana.MustHashFromBase58("11111111111111111111111111111111"),
			solana.TransactionPayer(feePayerKey.PublicKey()),
		)
		require.NoError(t, err)
		_, err = tx.Sign(func(key solana.PublicKey) *solana.PrivateKey {
			if key.Equals(feePayerKey.PublicKey()) {
				return &feePayerKey
			}
			return nil
		})
		require.NoError(t, err)
		topUpWire, err := svm.EncodeTransaction(tx)
		require.NoError(t, err)
		_, hash, err := decodeWithMessageHash(topUpWire)
		require.NoError(t, err)
		topUpPayload := batchsettlement.ParsedBatchPayload{
			Type: batchsettlement.PayloadTypeDeposit, ChannelConfig: channelConfig,
			Deposit: &batchsettlement.BatchDeposit{Amount: "1000", Transaction: topUpWire}, Voucher: &voucher,
		}
		scheme := func(signer *lifecycleSigner) *BatchSvmScheme {
			s := newScheme(t, signer, nil)
			s.hooks.validateDeposit = func(context.Context, batchsettlement.ParsedBatchPayload, types.PaymentRequirements, ProofAmountBound) (ValidatedDeposit, error) {
				return ValidatedDeposit{
					ChannelID: channelID, Deposit: 1_000, ExpectedDeposit: 11_000, IsTopUp: true,
					Payload: batchsettlement.BatchDepositPayload{
						Type: topUpPayload.Type, ChannelConfig: channelConfig, Deposit: *topUpPayload.Deposit, Voucher: &voucher,
					},
					Terms: defaultTerms,
				}, nil
			}
			s.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
			s.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
				return channel(func(c *generated.Channel) { c.Deposit = 11_000 }), nil
			}
			return s
		}
		topKey := topUpKey(network, hash)

		pendingSigner := newSigner(t)
		pendingSigner.simulateFn = func(context.Context, *solana.Transaction, string) error {
			return errors.New("AlreadyProcessed")
		}
		pending := scheme(pendingSigner)
		require.NoError(t, pending.pendingStore.Set(ctx, topKey, fixedSigStr))
		response, err := pending.settleDeposit(ctx, topUpPayload, req, nil)
		require.NoError(t, err)
		require.True(t, response.Success)
		require.Equal(t, fixedSigStr, response.Transaction)
		require.Zero(t, pendingSigner.simulateN, "a recorded top-up is not simulated again")
		require.Empty(t, pendingSigner.sentTransactions())
		_, kept, err := pending.pendingStore.Get(ctx, topKey)
		require.NoError(t, err)
		require.False(t, kept, "the record is cleared once the top-up is confirmed")

		freshSigner := newSigner(t)
		fresh := scheme(freshSigner)
		response, err = fresh.settleDeposit(ctx, topUpPayload, req, nil)
		require.NoError(t, err)
		require.True(t, response.Success)
		require.Equal(t, 1, freshSigner.simulateN, "a top-up with no record is simulated once before it is sent")
		require.Len(t, freshSigner.sentTransactions(), 1)
	})

	t.Run("prepares and confirms a voucher claim batch", func(t *testing.T) {
		storage := newActivityRecordingStorage()
		scheme := newScheme(t, newSigner(t), &Config{ChannelStorage: storage})
		hookTerms(scheme, defaultTerms)
		hookChannelID(scheme, channelID)
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return channel(), nil }
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) {
				c.Settlement = generated.SettlementWatermarks{Settled: 1_000}
			}), nil
		}
		var submitted int
		scheme.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
			submitted++
			return durableResult{OK: true, Signature: fixedSigStr}, nil
		}
		skipWait(scheme)
		signed, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 1_000, 0)
		require.NoError(t, err)
		payload := batchsettlement.BatchClaimPayload{
			Type: batchsettlement.PayloadTypeClaim,
			Claims: []batchsettlement.BatchVoucherClaim{{
				ChannelConfig: channelConfig, ChannelID: channelID,
				Voucher: batchsettlement.BatchVoucher{
					ChannelID: channelID, ExpiresAt: 0, MaxClaimableAmount: "1000", Signature: signed.Signature,
				},
			}},
		}
		result, err := scheme.settleClaims(ctx, payload, requirements())
		require.NoError(t, err)
		require.True(t, result.Success)
		require.Equal(t, fixedSigStr, result.Transaction)
		accepts, ok := result.Extra["accepts"].([]any)
		require.True(t, ok)
		require.Len(t, accepts, 1)
		require.Equal(t, int32(1), storage.activityCalls.Load())
		require.Equal(t, 1, submitted)
	})

	t.Run("rejects invalid claim batches at each lifecycle boundary", func(t *testing.T) {
		signed, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 1_000, 0)
		require.NoError(t, err)
		claim := func(overrides ...func(*batchsettlement.BatchVoucher)) batchsettlement.BatchClaimPayload {
			v := batchsettlement.BatchVoucher{
				ChannelID: channelID, ExpiresAt: 0, MaxClaimableAmount: "1000", Signature: signed.Signature,
			}
			for _, o := range overrides {
				o(&v)
			}
			return batchsettlement.BatchClaimPayload{
				Type: batchsettlement.PayloadTypeClaim,
				Claims: []batchsettlement.BatchVoucherClaim{{
					ChannelConfig: channelConfig, ChannelID: channelID, Voucher: v,
				}},
			}
		}
		configured := func(t *testing.T) *BatchSvmScheme {
			t.Helper()
			scheme := newScheme(t, newSigner(t), nil)
			hookTerms(scheme, defaultTerms)
			hookChannelID(scheme, channelID)
			scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) { return channel(), nil }
			scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
				return channel(func(c *generated.Channel) {
					c.Settlement = generated.SettlementWatermarks{Settled: 1_000}
				}), nil
			}
			scheme.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
				return durableResult{OK: true, Signature: fixedSigStr}, nil
			}
			skipWait(scheme)
			return scheme
		}
		settle := func(scheme *BatchSvmScheme, payload batchsettlement.BatchClaimPayload) (*x402.SettleResponse, error) {
			return scheme.settleClaims(ctx, payload, requirements())
		}

		mismatch := configured(t)
		hookChannelID(mismatch, payer.Address().String())
		_, err = settle(mismatch, claim())
		require.ErrorContains(t, err, batchsettlement.ErrChannelIDMismatch)

		exceeding := configured(t)
		overDeposit, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 10_001, 0)
		require.NoError(t, err)
		_, err = settle(exceeding, claim(func(voucher *batchsettlement.BatchVoucher) {
			voucher.MaxClaimableAmount = "10001"
			voucher.Signature = overDeposit.Signature
		}))
		require.ErrorContains(t, err, batchsettlement.ErrCumulativeAmountMismatch)

		applied := configured(t)
		zero, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 0, 0)
		require.NoError(t, err)
		result, err := settle(applied, claim(func(voucher *batchsettlement.BatchVoucher) {
			voucher.MaxClaimableAmount = "0"
			voucher.Signature = zero.Signature
		}))
		require.NoError(t, err)
		require.False(t, result.Success)
		require.Equal(t, batchsettlement.ErrCumulativeAmountMismatch, result.ErrorReason)
		require.Contains(t, result.Extra, batchsettlement.ExtraChannelStates)
		signature := configured(t)
		_, err = settle(signature, claim(func(v *batchsettlement.BatchVoucher) { v.MaxClaimableAmount = "1001" }))
		require.ErrorContains(t, err, batchsettlement.ErrVoucherSignature)

		rejected := configured(t)
		rejected.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
			return durableResult{Response: &x402.SettleResponse{ErrorReason: string(x402.ErrSettlementPending), Success: false}}, nil
		}
		result, err = settle(rejected, claim())
		require.NoError(t, err)
		require.False(t, result.Success)
		require.Equal(t, string(x402.ErrSettlementPending), result.ErrorReason)

		unconfirmed := configured(t)
		unconfirmed.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(), nil // settled watermark never reaches 1000
		}
		result, err = settle(unconfirmed, claim())
		require.NoError(t, err)
		require.False(t, result.Success)
		require.Equal(t, string(x402.ErrSettlementPending), result.ErrorReason)
		require.Equal(t, fixedSigStr, result.Transaction)

		split := configured(t)
		var resolveN int
		split.hooks.resolveTerms = func(context.Context, batchsettlement.BatchChannelConfig, types.PaymentRequirements, VoucherModeBinding) (BatchTerms, error) {
			resolveN++
			if resolveN == 1 {
				return defaultTerms, nil
			}
			t2 := defaultTerms
			t2.FeePayer = payer.Address().String()
			return t2, nil
		}
		two := claim()
		two.Claims = append(two.Claims, two.Claims[0])
		_, err = settle(split, two)
		require.ErrorContains(t, err, batchsettlement.ErrFeePayerMismatch)
	})

	t.Run("prepares and confirms a distribution batch", func(t *testing.T) {
		inner := newScriptedSigner(t, 1)
		inner.keys[0] = feePayerKey
		signer := &capabilitySigner{
			scriptedSigner: inner,
			confirmed: func(context.Context, solana.Signature, string) (*svm.FacilitatorConfirmedTransaction, error) {
				return lifecyclePayoutEvidence(t, channelID, receiver, mint, "200", "1000"), nil
			},
		}
		storage := newActivityRecordingStorage()
		scheme := newScheme(t, signer, &Config{ChannelStorage: storage})
		hookTerms(scheme, defaultTerms)
		hookChannelID(scheme, channelID)
		scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) {
				c.Settlement = generated.SettlementWatermarks{PayoutWatermark: 200, Settled: 1_000}
			}), nil
		}
		scheme.hooks.distributeInstruction = func(context.Context, string, *generated.Channel, BatchTerms, types.PaymentRequirements) (solana.Instruction, error) {
			return solana.NewInstruction(solana.MustPublicKeyFromBase58(svm.USDCMainnetAddress), nil, []byte{7}), nil
		}
		scheme.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
			return durableResult{OK: true, Signature: fixedSigStr}, nil
		}
		skipWait(scheme)
		payload := batchsettlement.BatchSettlePayload{
			Type: batchsettlement.PayloadTypeSettle,
			Channels: []batchsettlement.BatchSettleChannel{{
				ChannelConfig: channelConfig, ChannelID: channelID,
			}},
		}
		result, err := scheme.settleDistributions(ctx, payload, requirements())
		require.NoError(t, err)
		require.True(t, result.Success)
		require.Equal(t, "800", result.Amount)
		require.Equal(t, fixedSigStr, result.Transaction)
		require.Len(t, storage.activityRecords, 1)
		require.Equal(t, channelID, storage.activityRecords[0].ChannelID)
		require.Equal(t, int64(0), storage.activityRecords[0].ExpiresAt)
		require.Equal(t, network, storage.activityRecords[0].Network)
		require.Equal(t, receiver, storage.activityRecords[0].PayTo)
		require.Equal(t, svm.TokenProgramAddress, storage.activityRecords[0].TokenProgram)

		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) {
			return channel(func(c *generated.Channel) {
				c.Settlement = generated.SettlementWatermarks{PayoutWatermark: 200, Settled: 1_000}
			}), nil
		}
		result, err = scheme.settleDistributions(ctx, payload, requirements())
		require.NoError(t, err)
		require.True(t, result.Success)
		require.Equal(t, "800", result.Amount)
		require.Equal(t, fixedSigStr, result.Transaction)
		require.Equal(t, int32(2), storage.activityCalls.Load())
	})

	t.Run("rejects invalid distribution batches at each lifecycle boundary", func(t *testing.T) {
		payload := batchsettlement.BatchSettlePayload{
			Type: batchsettlement.PayloadTypeSettle,
			Channels: []batchsettlement.BatchSettleChannel{{
				ChannelConfig: channelConfig, ChannelID: channelID,
			}},
		}
		configured := func(t *testing.T) *BatchSvmScheme {
			t.Helper()
			inner := newScriptedSigner(t, 1)
			inner.keys[0] = feePayerKey
			signer := &capabilitySigner{
				scriptedSigner: inner,
				confirmed: func(context.Context, solana.Signature, string) (*svm.FacilitatorConfirmedTransaction, error) {
					return lifecyclePayoutEvidence(t, channelID, receiver, mint, "200", "1000"), nil
				},
			}
			scheme := newScheme(t, signer, nil)
			hookTerms(scheme, defaultTerms)
			hookChannelID(scheme, channelID)
			scheme.hooks.fetchChannel = func(context.Context, string, string) (*generated.Channel, error) {
				return channel(func(c *generated.Channel) {
					c.Settlement = generated.SettlementWatermarks{PayoutWatermark: 0, Settled: 1_000}
				}), nil
			}
			scheme.hooks.distributeInstruction = func(context.Context, string, *generated.Channel, BatchTerms, types.PaymentRequirements) (solana.Instruction, error) {
				return solana.NewInstruction(solana.MustPublicKeyFromBase58(receiver), nil, []byte{7}), nil
			}
			scheme.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
				return durableResult{OK: true, Signature: fixedSigStr}, nil
			}
			skipWait(scheme)
			return scheme
		}
		settle := func(scheme *BatchSvmScheme, value batchsettlement.BatchSettlePayload) (*x402.SettleResponse, error) {
			return scheme.settleDistributions(ctx, value, requirements())
		}
		mismatch := configured(t)
		hookChannelID(mismatch, payer.Address().String())
		_, err := settle(mismatch, payload)
		require.ErrorContains(t, err, batchsettlement.ErrChannelIDMismatch)

		rejected := configured(t)
		rejected.hooks.submitRedemption = func(context.Context, string, string, []solana.Instruction, string, string) (durableResult, error) {
			return durableResult{Response: &x402.SettleResponse{Success: false, ErrorReason: string(x402.ErrSettlementPending)}}, nil
		}
		result, err := settle(rejected, payload)
		require.NoError(t, err)
		require.False(t, result.Success)

		unconfirmed := configured(t)
		// Go attributes payout from confirmed transaction metadata, not channel watermark polling.
		result, err = settle(unconfirmed, payload)
		require.NoError(t, err)
		require.True(t, result.Success)
		require.Equal(t, "800", result.Amount)
		require.Equal(t, fixedSigStr, result.Transaction)

		split := configured(t)
		_, err = settle(split, batchsettlement.BatchSettlePayload{
			Type:     batchsettlement.PayloadTypeSettle,
			Channels: append(append([]batchsettlement.BatchSettleChannel{}, payload.Channels...), payload.Channels...),
		})
		require.ErrorContains(t, err, batchsettlement.ErrPayloadType)
	})

	t.Run("rejects empty and oversized redemption batches", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		_, err := scheme.settleClaims(ctx, batchsettlement.BatchClaimPayload{Claims: nil, Type: batchsettlement.PayloadTypeClaim}, requirements())
		require.ErrorContains(t, err, batchsettlement.ErrPayloadType)

		oversized := func(scheme *BatchSvmScheme, claims, settles int) (error, error) {
			claimList := make([]batchsettlement.BatchVoucherClaim, claims)
			for i := range claimList {
				claimList[i] = batchsettlement.BatchVoucherClaim{ChannelConfig: channelConfig, ChannelID: channelID}
			}
			_, claimErr := scheme.settleClaims(ctx, batchsettlement.BatchClaimPayload{Type: batchsettlement.PayloadTypeClaim, Claims: claimList}, requirements())
			channels := make([]batchsettlement.BatchSettleChannel, settles)
			for i := range channels {
				channels[i] = batchsettlement.BatchSettleChannel{ChannelConfig: channelConfig, ChannelID: channelID}
			}
			_, settleErr := scheme.settleDistributions(ctx, batchsettlement.BatchSettlePayload{
				Type: batchsettlement.PayloadTypeSettle, Channels: channels,
			}, requirements())
			return claimErr, settleErr
		}
		// Version 1 (default): the advertised capacity is 18 claims and 13 channels.
		claimErr, settleErr := oversized(scheme, batchsettlement.V1MaxClaimChannels+1, batchsettlement.V1MaxSettleChannels+1)
		require.ErrorContains(t, claimErr, batchsettlement.ErrPayloadType)
		require.ErrorContains(t, claimErr, "maxClaimChannels")
		require.ErrorContains(t, settleErr, "invalid channel batch")

		// Version 0: four of each, so five is over capacity.
		v0 := newScheme(t, newSigner(t), &Config{FacilitatorTransactionVersion: intPtr(paymentchannels.FacilitatorTransactionVersion0)})
		claimErr, settleErr = oversized(v0, MaxChannelsPerSettleTx+1, MaxChannelsPerSettleTx+1)
		require.ErrorContains(t, claimErr, "maxClaimChannels")
		require.ErrorContains(t, settleErr, "invalid channel batch")
	})

	t.Run("persists, reconciles, and forgets durable broadcast signatures", func(t *testing.T) {
		facilitatorSigner := &confirmingSigner{scriptedSigner: newSigner(t).scriptedSigner, slot: 1}
		scheme := newScheme(t, facilitatorSigner, nil)
		first, err := scheme.broadcastDurably(ctx, "key", network, payer.Address().String(), func(onBroadcast func(string, string) error) (string, error) {
			require.NoError(t, onBroadcast(fixedSigStr, "signed-wire"))
			return fixedSigStr, nil
		})
		require.NoError(t, err)
		require.True(t, first.OK)
		require.Equal(t, fixedSigStr, first.Signature)

		pendingStore := &scriptedPendingStore{
			get: func(context.Context, string) (string, bool, error) {
				return fixedSigStr, true, nil
			},
		}
		recoveringSigner := &confirmingSigner{scriptedSigner: newSigner(t).scriptedSigner, slot: 1}
		recovering := newScheme(t, recoveringSigner, &Config{
			PendingSettlementStore: pendingStore,
		})
		result, err := recovering.broadcastDurably(ctx, "key", network, payer.Address().String(), func(func(string, string) error) (string, error) {
			t.Fatal("should not broadcast")
			return "", nil
		})
		require.NoError(t, err)
		require.True(t, result.OK)
		require.Equal(t, fixedSigStr, result.Signature)
		calls := recoveringSigner.confirmCalls()
		require.NotEmpty(t, calls)
		require.NotNil(t, calls[0].opts)
		require.True(t, calls[0].opts.SearchTransactionHistory)
		require.Equal(t, 1, pendingStore.deletes, "the pending record is cleared once the reconcile finds the transaction landed")
	})

	t.Run("distinguishes pre-broadcast, pending, and onchain-terminal failures", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		_, err := scheme.broadcastDurably(ctx, "ordinary", network, payer.Address().String(), func(func(string, string) error) (string, error) {
			return "", errors.New("send failed")
		})
		require.ErrorContains(t, err, "send failed")

		pending, err := scheme.broadcastDurably(ctx, "pending", network, payer.Address().String(), func(func(string, string) error) (string, error) {
			return "", &paymentchannels.ChannelBroadcastConfirmationError{Signature: fixedSigStr, Err: errors.New("timeout")}
		})
		require.NoError(t, err)
		require.False(t, pending.OK)
		require.Equal(t, string(x402.ErrSettlementPending), pending.Response.ErrorReason)
		require.Equal(t, fixedSigStr, pending.Response.Transaction)

		onchain := &paymentchannels.ChannelBroadcastConfirmationError{Signature: fixedSigStr, Err: &svm.TransactionOnchainFailureError{Message: "reverted"}}
		_, found := PendingSignatureOf(onchain)
		require.False(t, found, "a transaction that failed onchain has no outcome left to wait for")
		_, err = scheme.broadcastDurably(ctx, "onchain", network, payer.Address().String(), func(func(string, string) error) (string, error) {
			return "", onchain
		})
		require.Equal(t, "transaction_failed", ClassifyError(err))
		_, recorded, getErr := scheme.pendingStore.Get(ctx, "onchain")
		require.NoError(t, getErr)
		require.False(t, recorded, "no pending record is kept for a broadcast that failed onchain")

		terminalStore := &scriptedPendingStore{
			get: func(context.Context, string) (string, bool, error) {
				return fixedSigStr, true, nil
			},
		}
		terminalInner := newSigner(t)
		terminalSigner := &confirmingSigner{scriptedSigner: terminalInner.scriptedSigner, slot: 1}
		terminalSigner.confirmErr = &svm.TransactionOnchainFailureError{Message: "failed"}
		// confirmingSigner.ConfirmTransactionWithOptions ignores confirmErr — wrap
		terminal := newScheme(t, &failConfirmSigner{
			scriptedSigner: terminalInner.scriptedSigner,
			err:            &svm.TransactionOnchainFailureError{Message: "failed"},
		}, &Config{
			PendingSettlementStore: terminalStore,
		})
		terminalResult, err := terminal.broadcastDurably(ctx, "terminal", network, payer.Address().String(), func(func(string, string) error) (string, error) {
			t.Fatal("should not broadcast")
			return "", nil
		})
		require.NoError(t, err)
		require.False(t, terminalResult.OK)
		require.Equal(t, "transaction_failed", terminalResult.Response.ErrorReason)
		require.Equal(t, fixedSigStr, terminalResult.Response.Transaction)
		require.NotZero(t, terminalStore.deletes)

		retryStore := &scriptedPendingStore{
			get: func(context.Context, string) (string, bool, error) {
				return fixedSigStr, true, nil
			},
			deleteErr: errors.New("delete failed"),
		}
		retry := newScheme(t, &failConfirmSigner{
			scriptedSigner: newSigner(t).scriptedSigner,
			err:            errors.New("timeout"),
		}, &Config{
			PendingSettlementStore: retryStore,
		})
		retryResult, err := retry.broadcastDurably(ctx, "retry", network, payer.Address().String(), func(func(string, string) error) (string, error) {
			t.Fatal("should not broadcast")
			return "", nil
		})
		require.NoError(t, err)
		require.False(t, retryResult.OK)
		require.Equal(t, string(x402.ErrSettlementPending), retryResult.Response.ErrorReason)
	})

	t.Run("rejects invalid expiry, fee payer, deposit, and distribution arithmetic", func(t *testing.T) {
		scheme := newScheme(t, newSigner(t), nil)
		scheme.hooks.readChannel = func(context.Context, string, string) (*generated.Channel, error) { return nil, nil }
		hookChannelID(scheme, channelID)
		hookTerms(scheme, defaultTerms)
		badVoucher, err := batchclient.SignBatchVoucher(ctx, payer, channelID, 1_000, 1)
		require.NoError(t, err)
		_, err = scheme.validateDeposit(ctx, batchsettlement.ParsedBatchPayload{
			Type:          batchsettlement.PayloadTypeDeposit,
			ChannelConfig: channelConfig,
			Deposit:       &batchsettlement.BatchDeposit{Amount: "10000", Transaction: "setup"},
			Voucher:       &badVoucher,
		}, requirements(), ProofAmountExact)
		require.ErrorContains(t, err, batchsettlement.ErrVoucherExpiry)
		require.ErrorContains(t, scheme.resolveFeePayer(ctx, payer.Address().String()), batchsettlement.ErrFeePayerMismatch)
		require.ErrorContains(t, scheme.assertDepositChannel(
			channel(func(c *generated.Channel) { c.Deposit = 1 }),
			ValidatedDeposit{
				ExpectedDeposit: 2,
				Payload:         batchsettlement.BatchDepositPayload{ChannelConfig: channelConfig},
				Terms:           defaultTerms,
			},
			requirements(),
		), "confirmed deposit mismatch")
		_, err = CalculateDistributionAmount([]struct{ PayoutWatermark, Settled uint64 }{{PayoutWatermark: 2, Settled: 1}})
		require.ErrorContains(t, err, "payout watermark exceeds")
	})
}

// gatedAccountSigner holds each settlement ATA read until `want` of them are in
// flight, so the reads only finish if they were issued concurrently.
type gatedAccountSigner struct {
	*lifecycleSigner
	want     int32
	arrived  atomic.Int32
	released atomic.Bool
	all      chan struct{}
	once     sync.Once
}

func (s *gatedAccountSigner) GetAccountInfo(ctx context.Context, account solana.PublicKey, network string, opts *rpc.GetAccountInfoOpts) (*rpc.GetAccountInfoResult, error) {
	if healthyTokenAccount(account, s.ataMint, s.owner, s.ataOwners...) != nil {
		if s.arrived.Add(1) == s.want {
			s.released.Store(true)
			s.once.Do(func() { close(s.all) })
		}
		select {
		case <-s.all:
		case <-time.After(2 * time.Second):
			return nil, errors.New("settlement ATA reads were not concurrent")
		}
	}
	return s.lifecycleSigner.GetAccountInfo(ctx, account, network, opts)
}

// stuckAccountSigner never answers settlement ATA reads until released.
type stuckAccountSigner struct {
	*lifecycleSigner
	honorsContext bool
	release       chan struct{}
	started       atomic.Int32
}

func (s *stuckAccountSigner) GetAccountInfo(ctx context.Context, account solana.PublicKey, network string, opts *rpc.GetAccountInfoOpts) (*rpc.GetAccountInfoResult, error) {
	if healthyTokenAccount(account, s.ataMint, s.owner, s.ataOwners...) == nil {
		return s.lifecycleSigner.GetAccountInfo(ctx, account, network, opts)
	}
	s.started.Add(1)
	if s.honorsContext {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-s.release:
		}
	} else {
		<-s.release
	}
	return nil, errors.New("released")
}

type lifecycleSigner struct {
	*scriptedSigner
	owner solana.PublicKey
	exist bool
	// ataMint and ataOwners name the settlement ATAs served as healthy,
	// funded token accounts.
	ataMint    solana.PublicKey
	ataOwners  []solana.PublicKey
	accountFn  func(solana.PublicKey) *rpc.GetAccountInfoResult
	simulateFn func(context.Context, *solana.Transaction, string) error
	simulateN  int
}

func (s *lifecycleSigner) GetAccountInfo(ctx context.Context, account solana.PublicKey, network string, opts *rpc.GetAccountInfoOpts) (*rpc.GetAccountInfoResult, error) {
	s.scriptedSigner.GetAccountInfo(ctx, account, network, opts)
	if s.accountFn != nil {
		return s.accountFn(account), nil
	}
	if !s.exist {
		return &rpc.GetAccountInfoResult{}, nil
	}
	if ata := healthyTokenAccount(account, s.ataMint, s.owner, s.ataOwners...); ata != nil {
		return &rpc.GetAccountInfoResult{Value: ata}, nil
	}
	return &rpc.GetAccountInfoResult{Value: &rpc.Account{Owner: s.owner}}, nil
}

func (s *lifecycleSigner) SimulateTransaction(ctx context.Context, tx *solana.Transaction, network string, opts *svm.FacilitatorSimulateTransactionOptions) error {
	s.simulateN++
	if s.simulateFn != nil {
		return s.simulateFn(ctx, tx, network)
	}
	return s.scriptedSigner.SimulateTransaction(ctx, tx, network, opts)
}

// withoutConfirmedReads hides every method of its signer beyond the payment-channel set.
type withoutConfirmedReads struct {
	paymentchannels.PaymentChannelFacilitatorSigner
}

type addressesOnlySigner struct {
	addrs []solana.PublicKey
}

func (s addressesOnlySigner) GetAddresses(context.Context, string) []solana.PublicKey { return s.addrs }
func (s addressesOnlySigner) SignTransaction(context.Context, *solana.Transaction, solana.PublicKey, string) error {
	return errors.New("unimplemented")
}
func (s addressesOnlySigner) SimulateTransaction(context.Context, *solana.Transaction, string, *svm.FacilitatorSimulateTransactionOptions) error {
	return errors.New("unimplemented")
}
func (s addressesOnlySigner) SendTransaction(context.Context, *solana.Transaction, string) (solana.Signature, error) {
	return solana.Signature{}, errors.New("unimplemented")
}
func (s addressesOnlySigner) ConfirmTransaction(context.Context, solana.Signature, string) error {
	return errors.New("unimplemented")
}

// noAccountSigner implements FacilitatorSvmSigner without GetAccountInfo.
type noAccountSigner struct{ inner *scriptedSigner }

func (s noAccountSigner) GetAddresses(ctx context.Context, network string) []solana.PublicKey {
	return s.inner.GetAddresses(ctx, network)
}
func (s noAccountSigner) SignTransaction(ctx context.Context, tx *solana.Transaction, feePayer solana.PublicKey, network string) error {
	return s.inner.SignTransaction(ctx, tx, feePayer, network)
}
func (s noAccountSigner) SimulateTransaction(ctx context.Context, tx *solana.Transaction, network string, opts *svm.FacilitatorSimulateTransactionOptions) error {
	return s.inner.SimulateTransaction(ctx, tx, network, opts)
}
func (s noAccountSigner) SendTransaction(ctx context.Context, tx *solana.Transaction, network string) (solana.Signature, error) {
	return s.inner.SendTransaction(ctx, tx, network)
}
func (s noAccountSigner) ConfirmTransaction(ctx context.Context, signature solana.Signature, network string) error {
	return s.inner.ConfirmTransaction(ctx, signature, network)
}

type failConfirmSigner struct {
	*scriptedSigner
	err error
}

func (s *failConfirmSigner) ConfirmTransactionWithOptions(
	_ context.Context, _ solana.Signature, _ string, _ *svm.FacilitatorConfirmOptions,
) (*svm.FacilitatorConfirmationStatus, error) {
	return nil, s.err
}

type scriptedPendingStore struct {
	mu        sync.Mutex
	get       func(context.Context, string) (string, bool, error)
	set       func(context.Context, string, string) error
	deleteErr error
	deletes   int
}

func (s *scriptedPendingStore) Get(ctx context.Context, key string) (string, bool, error) {
	if s.get != nil {
		return s.get(ctx, key)
	}
	return "", false, nil
}

func (s *scriptedPendingStore) Set(ctx context.Context, key, value string) error {
	if s.set != nil {
		return s.set(ctx, key, value)
	}
	return nil
}

func (s *scriptedPendingStore) Delete(context.Context, string) error {
	s.mu.Lock()
	s.deletes++
	s.mu.Unlock()
	return s.deleteErr
}

func lifecyclePayoutEvidence(t *testing.T, channelID, payTo, mintAddr, before, after string) *svm.FacilitatorConfirmedTransaction {
	t.Helper()
	tokenProgram := solana.MustPublicKeyFromBase58(svm.TokenProgramAddress)
	mintKey := solana.MustPublicKeyFromBase58(mintAddr)
	recipient, err := paymentchannels.FindATA(solana.MustPublicKeyFromBase58(payTo), mintKey, tokenProgram)
	require.NoError(t, err)
	escrow, err := paymentchannels.FindATA(solana.MustPublicKeyFromBase58(channelID), mintKey, tokenProgram)
	require.NoError(t, err)
	token := func(index int, owner, amount string) svm.FacilitatorTokenBalance {
		return svm.FacilitatorTokenBalance{
			AccountIndex: index, Mint: mintAddr, Owner: owner,
			UITokenAmount: svm.FacilitatorTokenAmount{Amount: amount},
		}
	}
	return &svm.FacilitatorConfirmedTransaction{
		Slot:        100,
		AccountKeys: []string{recipient.String(), escrow.String()},
		Meta: &svm.FacilitatorConfirmedMeta{
			PreTokenBalances:  []svm.FacilitatorTokenBalance{token(0, payTo, before), token(1, channelID, "9800")},
			PostTokenBalances: []svm.FacilitatorTokenBalance{token(0, payTo, after), token(1, channelID, "9000")},
		},
	}
}

func mustParseU64(t *testing.T, value string) uint64 {
	t.Helper()
	parsed, err := paymentchannels.ParseU64(value, "value")
	require.NoError(t, err)
	return parsed
}

// slotSigner reports a fixed cluster slot.
type slotSigner struct {
	*lifecycleSigner
	slot uint64
}

func (s *slotSigner) GetSlot(context.Context, string, rpc.CommitmentType) (uint64, error) {
	return s.slot, nil
}

func TestDecodeAsIntegralWithdrawDelayFromPaymentPayload(t *testing.T) {
	body := []byte(`{"x402Version":2,"accepted":{"scheme":"batch-settlement","network":"solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1","amount":"1","asset":"mint","payTo":"receiver","maxTimeoutSeconds":60},"payload":{"type":"refund","channelConfig":{"payer":"p","payerAuthorizer":"p","receiver":"r","receiverAuthorizer":"a","token":"t","withdrawDelay":60.0,"salt":"0","openSlot":1},"voucher":{"channelId":"c","maxClaimableAmount":"1","expiresAt":1,"signature":"s"}}}`)
	payload, err := types.ToPaymentPayload(body)
	require.NoError(t, err)
	config, ok := payload.Payload["channelConfig"].(map[string]any)
	require.True(t, ok)
	delay, ok := config["withdrawDelay"].(json.Number)
	require.True(t, ok)
	require.Equal(t, "60.0", delay.String())

	decoded, err := decodeAs[batchsettlement.BatchRefundPayload](payload.Payload)
	require.NoError(t, err)
	require.Equal(t, 60, decoded.ChannelConfig.WithdrawDelay)

	parsed, err := batchsettlement.ParseBatchPayload(payload.Payload)
	require.NoError(t, err)
	require.Equal(t, 60, parsed.ChannelConfig.WithdrawDelay)

	config["withdrawDelay"] = json.Number("1.25")
	_, err = decodeAs[batchsettlement.BatchRefundPayload](payload.Payload)
	require.Error(t, err)
	_, err = batchsettlement.ParseBatchPayload(payload.Payload)
	require.Error(t, err)
}
