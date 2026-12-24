package server

import (
	"context"
	"errors"
	"strconv"
	"testing"

	solana "github.com/gagliardetto/solana-go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm"
	"github.com/x402-foundation/x402/go/v2/types"
)

func TestEnhancePaymentRequirementsRefusesUnadvertisedSplits(t *testing.T) {
	feePayer := solana.NewWallet().PublicKey().String()
	requirements := func(extra map[string]interface{}) types.PaymentRequirements {
		base := map[string]interface{}{
			"splits": []interface{}{
				map[string]interface{}{"payTo": solana.NewWallet().PublicKey().String(), "amount": "40000", "memo": "platform fee"},
				map[string]interface{}{"payTo": solana.NewWallet().PublicKey().String(), "amount": "10000"},
			},
		}
		for k, v := range extra {
			base[k] = v
		}
		return types.PaymentRequirements{
			Scheme: svm.SchemeExact, Network: svm.SolanaDevnetCAIP2, Asset: svm.USDCDevnetAddress,
			Amount: "1050000", PayTo: solana.NewWallet().PublicKey().String(), Extra: base,
		}
	}
	kind := func(extra map[string]interface{}) types.SupportedKind {
		base := map[string]interface{}{"feePayer": feePayer}
		for k, v := range extra {
			base[k] = v
		}
		return types.SupportedKind{X402Version: 2, Scheme: svm.SchemeExact, Network: svm.SolanaDevnetCAIP2, Extra: base}
	}
	reasonOf := func(err error) string {
		var se *svm.SplitsError
		require.True(t, errors.As(err, &se), "expected *svm.SplitsError, got %v", err)
		return se.Reason
	}
	server := NewExactSvmScheme()
	ctx := context.Background()

	_, err := server.EnhancePaymentRequirements(ctx, requirements(nil), kind(nil), nil)
	require.Error(t, err)
	assert.Equal(t, svm.ErrSplitCountExceeded, reasonOf(err))

	_, err = server.EnhancePaymentRequirements(ctx, requirements(nil), kind(map[string]interface{}{"maxSplits": "2"}), nil)
	require.Error(t, err)
	assert.Equal(t, svm.ErrSplitCountExceeded, reasonOf(err), "a non-integer maxSplits reads as 0")

	_, err = server.EnhancePaymentRequirements(ctx, requirements(map[string]interface{}{"ataCreationRequired": true}),
		kind(map[string]interface{}{"maxSplits": float64(2)}), nil)
	require.Error(t, err)
	assert.Equal(t, svm.ErrSplitAtaCreationNotAuthorized, reasonOf(err))

	_, err = server.EnhancePaymentRequirements(ctx, requirements(map[string]interface{}{
		"splits": []interface{}{map[string]interface{}{"payTo": "bad", "amount": "1"}},
	}), kind(map[string]interface{}{"maxSplits": 8}), nil)
	require.Error(t, err)
	assert.Equal(t, svm.ErrSplitsInvalid, reasonOf(err))

	enhanced, err := server.EnhancePaymentRequirements(ctx, requirements(nil), kind(map[string]interface{}{"maxSplits": 2}), nil)
	require.NoError(t, err)
	assert.Equal(t, feePayer, enhanced.Extra["feePayer"])

	enhanced, err = server.EnhancePaymentRequirements(ctx, requirements(map[string]interface{}{"ataCreationRequired": true}),
		kind(map[string]interface{}{"maxSplits": 2, "ataCreationSponsored": true}), nil)
	require.NoError(t, err)
	assert.Equal(t, true, enhanced.Extra["ataCreationRequired"])

	// Single-payee requirements are unaffected by a facilitator without split support.
	_, err = server.EnhancePaymentRequirements(ctx, requirements(map[string]interface{}{"splits": []interface{}{}}), kind(nil), nil)
	require.NoError(t, err)
}

func TestEnhancePaymentRequirementsResolvesSplitAmounts(t *testing.T) {
	feePayer := solana.NewWallet().PublicKey().String()
	platform := solana.NewWallet().PublicKey().String()
	referrer := solana.NewWallet().PublicKey().String()
	kind := types.SupportedKind{
		X402Version: 2, Scheme: svm.SchemeExact, Network: svm.SolanaDevnetCAIP2,
		Extra: map[string]interface{}{"feePayer": feePayer, "maxSplits": 8},
	}
	ctx := context.Background()

	requirements := func(total string, splits interface{}) types.PaymentRequirements {
		return types.PaymentRequirements{
			Scheme: svm.SchemeExact, Network: svm.SolanaDevnetCAIP2, Asset: svm.USDCDevnetAddress,
			Amount: total, PayTo: solana.NewWallet().PublicKey().String(),
			Extra: map[string]interface{}{"splits": splits},
		}
	}
	configured := func(amounts ...interface{}) []interface{} {
		receivers := []string{platform, referrer}
		splits := make([]interface{}, len(amounts))
		for i, amount := range amounts {
			splits[i] = map[string]interface{}{"payTo": receivers[i], "amount": amount}
		}
		return splits
	}
	resolve := func(server *ExactSvmScheme, total string, amounts ...interface{}) (types.PaymentRequirements, error) {
		return server.EnhancePaymentRequirements(ctx, requirements(total, configured(amounts...)), kind, nil)
	}
	splitAmounts := func(req types.PaymentRequirements) []string {
		var amounts []string
		for _, split := range req.Extra["splits"].([]interface{}) {
			amounts = append(amounts, split.(map[string]interface{})["amount"].(string))
		}
		return amounts
	}
	legAmounts := func(req types.PaymentRequirements) []uint64 {
		legs, err := svm.ParsePaymentLegs(req)
		require.NoError(t, err)
		var amounts []uint64
		for _, leg := range legs {
			amounts = append(amounts, leg.Amount)
		}
		return amounts
	}
	mustResolve := func(server *ExactSvmScheme, total string, amounts ...interface{}) types.PaymentRequirements {
		req, err := resolve(server, total, amounts...)
		require.NoError(t, err)
		return req
	}

	t.Run("resolves $, number and AssetAmount receivers through the money parser", func(t *testing.T) {
		req := mustResolve(NewExactSvmScheme(), "1050000", "$0.04",
			map[string]interface{}{"amount": "10000", "asset": svm.USDCDevnetAddress})
		assert.Equal(t, []string{"40000", "10000"}, splitAmounts(req))
		assert.Equal(t, []string{"40000", "10000"}, splitAmounts(mustResolve(NewExactSvmScheme(), "1050000", 0.04, "0.01")))
	})

	t.Run("keeps base-unit strings as they are", func(t *testing.T) {
		assert.Equal(t, []string{"40000", "10000"}, splitAmounts(mustResolve(NewExactSvmScheme(), "1050000", "40000", "10000")))
	})

	t.Run("runs receivers through registered money parsers", func(t *testing.T) {
		server := NewExactSvmScheme().RegisterMoneyParser(func(amount string, network x402.Network) (*x402.AssetAmount, error) {
			value, err := strconv.Atoi(amount)
			require.NoError(t, err)
			return &x402.AssetAmount{Amount: strconv.Itoa(value * 1000), Asset: svm.USDCDevnetAddress}, nil
		})
		assert.Equal(t, []string{"40000", "10000"}, splitAmounts(mustResolve(server, "1050000", "$40", "$10")))
	})

	t.Run("floors percent shares of the total and leaves the dust to the primary payTo", func(t *testing.T) {
		req := mustResolve(NewExactSvmScheme(), "1000001", "33.33%", "33.33%")
		assert.Equal(t, []string{"333300", "333300"}, splitAmounts(req))
		assert.Equal(t, []uint64{333401, 333300, 333300}, legAmounts(req))
	})

	t.Run("resolves percents with up to two decimals", func(t *testing.T) {
		assert.Equal(t, []string{"105000", "105"}, splitAmounts(mustResolve(NewExactSvmScheme(), "1050000", "10%", "0.01%")))
	})

	t.Run("mixes $, % and base-unit receivers", func(t *testing.T) {
		req := mustResolve(NewExactSvmScheme(), "1050000", "$0.04", "10%")
		assert.Equal(t, []string{"40000", "105000"}, splitAmounts(req))
		assert.Equal(t, []uint64{905000, 40000, 105000}, legAmounts(req))
	})

	t.Run("resolves typed split slices", func(t *testing.T) {
		splits := []map[string]interface{}{{"payTo": platform, "amount": "10%"}}
		req, err := NewExactSvmScheme().EnhancePaymentRequirements(ctx, requirements("1050000", splits), kind, nil)
		require.NoError(t, err)
		assert.Equal(t, []string{"105000"}, splitAmounts(req))
	})

	t.Run("leaves the configured splits untouched", func(t *testing.T) {
		splits := configured("10%", "$0.04")
		_, err := NewExactSvmScheme().EnhancePaymentRequirements(ctx, requirements("1050000", splits), kind, nil)
		require.NoError(t, err)
		assert.Equal(t, configured("10%", "$0.04"), splits)
	})

	t.Run("rejects receivers that do not leave a positive remainder of the total", func(t *testing.T) {
		for _, amounts := range [][]interface{}{{"60%", "50%"}, {"50%", "50%"}, {"$1", "10%"}, {"$2"}} {
			_, err := resolve(NewExactSvmScheme(), "1050000", amounts...)
			var splitsErr *svm.SplitsError
			require.ErrorAs(t, err, &splitsErr, "%v", amounts)
			assert.Equal(t, svm.ErrSplitRemainderNotPositive, splitsErr.Reason, "%v", amounts)
		}
	})

	t.Run("rejects malformed amounts and amounts in another asset", func(t *testing.T) {
		_, err := resolve(NewExactSvmScheme(), "1050000", "10.555%")
		assert.ErrorContains(t, err, "invalid money format")
		_, err = resolve(NewExactSvmScheme(), "1050000", "-10%")
		assert.ErrorContains(t, err, "invalid money format")

		_, err = resolve(NewExactSvmScheme(), "1050000", "0%")
		var splitsErr *svm.SplitsError
		require.ErrorAs(t, err, &splitsErr)
		assert.Equal(t, svm.ErrSplitsInvalid, splitsErr.Reason)

		_, err = resolve(NewExactSvmScheme(), "1050000", map[string]interface{}{"amount": "10000", "asset": "OtherMint"})
		assert.ErrorContains(t, err, "does not match the payment asset")
	})

	t.Run("leaves malformed entries for the split rules to reject", func(t *testing.T) {
		bad := []interface{}{map[string]interface{}{"payTo": platform}, nil, "split"}
		_, err := NewExactSvmScheme().EnhancePaymentRequirements(ctx, requirements("1050000", bad), kind, nil)
		var splitsErr *svm.SplitsError
		require.ErrorAs(t, err, &splitsErr)
		assert.Equal(t, svm.ErrSplitsInvalid, splitsErr.Reason)
	})
}
