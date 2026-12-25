package server

import (
	"context"
	"math"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/types"
)

const network = x402.Network(canton.CantonMainnetCAIP2)

var (
	dso          = "DSO::1220" + strings.Repeat("aa", 32)
	facilitator  = "facilitator::1220" + strings.Repeat("ff", 32)
	merchant     = "merchant::1220" + strings.Repeat("bb", 32)
	synchronizer = "global-domain::1220test"
)

func ccInstrument() map[string]interface{} {
	return map[string]interface{}{"admin": dso, "id": "Amulet"}
}

func baseRequirements() types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:            canton.SchemeExact,
		Network:           string(network),
		Amount:            "100000000",
		Asset:             canton.CantonCoinSymbol,
		PayTo:             merchant,
		MaxTimeoutSeconds: 60,
		Extra:             map[string]interface{}{"instrumentId": ccInstrument()},
	}
}

func supportedKind() types.SupportedKind {
	return types.SupportedKind{
		X402Version: 2,
		Scheme:      canton.SchemeExact,
		Network:     string(network),
		Extra:       map[string]interface{}{"feePayer": facilitator, "synchronizerId": synchronizer},
	}
}

func enhance(t *testing.T, requirements types.PaymentRequirements, kind types.SupportedKind) types.PaymentRequirements {
	t.Helper()
	out, err := NewExactCantonScheme().EnhancePaymentRequirements(context.Background(), requirements, kind, nil)
	require.NoError(t, err)
	return out
}

func TestSchemeDeclaresTransferFactoryFlows(t *testing.T) {
	s := NewExactCantonScheme()

	assert.Equal(t, "exact", s.Scheme())
	assert.Equal(t, "transfer-factory", s.DefaultAssetTransferMethod())
	assert.Equal(t, map[string]x402.PaymentFlowConfig{
		"transfer-factory": {
			Supported: []x402.PaymentFlowName{x402.PaymentFlowAuthorization, x402.PaymentFlowUpfront},
			Default:   x402.PaymentFlowAuthorization,
		},
	}, s.PaymentFlows())
	assert.Equal(t, []string{"feePayer", "synchronizerId"}, s.DynamicExtraFields())
}

func TestDeclarationsAreFreshPerCall(t *testing.T) {
	s := NewExactCantonScheme()
	s.DynamicExtraFields()[0] = "changed"
	delete(s.PaymentFlows(), canton.TransferMethod)
	assert.Equal(t, "feePayer", s.DynamicExtraFields()[0])
	assert.Contains(t, s.PaymentFlows(), canton.TransferMethod)
}

func TestPaymentFlowResolvesThroughCore(t *testing.T) {
	s := NewExactCantonScheme()
	for flow, want := range map[string]x402.PaymentFlowName{
		"":              x402.PaymentFlowAuthorization,
		"authorization": x402.PaymentFlowAuthorization,
		"upfront":       x402.PaymentFlowUpfront,
	} {
		requirements := baseRequirements()
		if flow != "" {
			requirements.Extra["paymentFlow"] = flow
		}
		method, got, err := x402.ResolvePaymentFlow(s, requirements)
		require.NoError(t, err, flow)
		assert.Equal(t, "transfer-factory", method, flow)
		assert.Equal(t, want, got, flow)
	}

	requirements := baseRequirements()
	requirements.Extra["paymentFlow"] = "escrow"
	_, _, err := x402.ResolvePaymentFlow(s, requirements)
	assert.Error(t, err)
}

func TestGetAssetDecimals(t *testing.T) {
	s := NewExactCantonScheme()
	for _, n := range []x402.Network{canton.CantonMainnetCAIP2, canton.CantonTestnetCAIP2, canton.CantonDevnetCAIP2} {
		for _, asset := range []string{"CC", "canton-coin", "Amulet", dso + "::Amulet"} {
			decimals, ok := s.GetAssetDecimals(asset, n)
			assert.True(t, ok, "%s on %s", asset, n)
			assert.Equal(t, 10, decimals, "%s on %s", asset, n)
		}
	}
	for _, c := range []struct {
		asset   string
		network x402.Network
	}{
		{"SOMETHING", network},
		{"cc", network},
		{dso + "::USDCx", network},
		{"CC", "canton:*"},
		{"CC", "eip155:1"},
	} {
		_, ok := s.GetAssetDecimals(c.asset, c.network)
		assert.False(t, ok, "%s on %s", c.asset, c.network)
	}
}

func TestParsePriceAcceptsAssetAmount(t *testing.T) {
	s := NewExactCantonScheme()
	empty := map[string]interface{}{}
	extra := map[string]interface{}{"instrumentId": ccInstrument()}

	for name, c := range map[string]struct {
		price x402.Price
		want  x402.AssetAmount
	}{
		"value":            {x402.AssetAmount{Amount: "100000000", Asset: "CC"}, x402.AssetAmount{Amount: "100000000", Asset: "CC", Extra: empty}},
		"value with extra": {x402.AssetAmount{Amount: "1", Asset: "CC", Extra: extra}, x402.AssetAmount{Amount: "1", Asset: "CC", Extra: extra}},
		"pointer":          {&x402.AssetAmount{Amount: "5", Asset: "USDCx", Extra: extra}, x402.AssetAmount{Amount: "5", Asset: "USDCx", Extra: extra}},
		"map":              {map[string]interface{}{"amount": "100000000", "asset": "CC"}, x402.AssetAmount{Amount: "100000000", Asset: "CC", Extra: empty}},
		"map with extra":   {map[string]interface{}{"amount": "1", "asset": "CC", "extra": extra}, x402.AssetAmount{Amount: "1", Asset: "CC", Extra: extra}},
		"amount unchecked": {x402.AssetAmount{Amount: "0.5", Asset: "CC"}, x402.AssetAmount{Amount: "0.5", Asset: "CC", Extra: empty}},
	} {
		t.Run(name, func(t *testing.T) {
			got, err := s.ParsePrice(c.price, network)
			require.NoError(t, err)
			assert.Equal(t, c.want, got)
		})
	}
}

func TestParsePriceRefusesMoney(t *testing.T) {
	s := NewExactCantonScheme()
	for _, price := range []x402.Price{
		"$0.10", "0.10", "", 0.1, 10, nil, true,
		(*x402.AssetAmount)(nil),
		[]interface{}{map[string]interface{}{"amount": "1", "asset": "CC"}},
		map[string]interface{}{"asset": "CC"},
		struct{ Amount, Asset string }{"1", "CC"},
	} {
		_, err := s.ParsePrice(price, network)
		require.Error(t, err, "%#v", price)
		assert.Contains(t, err.Error(), "explicit AssetAmount")
		assert.Equal(t, `the Canton exact scheme requires an explicit AssetAmount price `+
			`({ amount: "<atomic units>", asset: "CC" | "<registry symbol>" }); `+
			`dollar-string pricing has no Canton Coin peg`, err.Error())
	}
}

func TestParsePriceRequiresAsset(t *testing.T) {
	s := NewExactCantonScheme()
	for _, price := range []x402.Price{
		x402.AssetAmount{Amount: "1"},
		&x402.AssetAmount{Amount: "1"},
		map[string]interface{}{"amount": "1"},
		map[string]interface{}{"amount": "1", "asset": ""},
		map[string]interface{}{"amount": "1", "asset": nil},
		map[string]interface{}{"amount": "1", "asset": false},
		map[string]interface{}{"amount": "1", "asset": 0.0},
		map[string]interface{}{"amount": nil},
	} {
		_, err := s.ParsePrice(price, canton.CantonDevnetCAIP2)
		assert.EqualError(t, err, "asset must be specified for an AssetAmount on network canton:devnet", "%#v", price)
	}
}

func TestParsePriceRefusesValuesAssetAmountCannotHold(t *testing.T) {
	s := NewExactCantonScheme()
	for _, price := range []map[string]interface{}{
		{"amount": 100.0, "asset": "CC"},
		{"amount": nil, "asset": "CC"},
		{"amount": "1", "asset": 5.0},
		{"amount": "1", "asset": true},
	} {
		_, err := s.ParsePrice(price, network)
		assert.EqualError(t, err, "AssetAmount amount and asset must be strings on network canton:mainnet", "%#v", price)
	}
	for _, extra := range []interface{}{"x", []interface{}{}, false, map[string]string{"memo": "m"}} {
		_, err := s.ParsePrice(map[string]interface{}{"amount": "1", "asset": "CC", "extra": extra}, network)
		assert.EqualError(t, err, "AssetAmount extra must be an object on network canton:mainnet", "%#v", extra)
	}
}

func TestEnhanceMergesFacilitatorFields(t *testing.T) {
	out := enhance(t, baseRequirements(), supportedKind())
	assert.Equal(t, facilitator, out.Extra["feePayer"])
	assert.Equal(t, synchronizer, out.Extra["synchronizerId"])
	assert.Equal(t, "transfer-factory", out.Extra["assetTransferMethod"])
	assert.Equal(t, ccInstrument(), out.Extra["instrumentId"])

	want := baseRequirements()
	want.Extra = out.Extra
	assert.Equal(t, want, out)
}

func TestEnhanceFeePayerComesFromSupportedKind(t *testing.T) {
	requirements := baseRequirements()
	requirements.Extra["feePayer"] = "attacker::1220"
	assert.Equal(t, facilitator, enhance(t, requirements, supportedKind()).Extra["feePayer"])

	kind := supportedKind()
	delete(kind.Extra, "feePayer")
	assert.Equal(t, "attacker::1220", enhance(t, requirements, kind).Extra["feePayer"])

	kind.Extra = map[string]interface{}{"feePayer": nil}
	out := enhance(t, baseRequirements(), kind)
	assert.Contains(t, out.Extra, "feePayer")
	assert.Nil(t, out.Extra["feePayer"])
}

func TestEnhanceKeepsMerchantSynchronizerID(t *testing.T) {
	for _, pinned := range []interface{}{"pinned::1220", "", nil} {
		requirements := baseRequirements()
		requirements.Extra["synchronizerId"] = pinned
		out := enhance(t, requirements, supportedKind())
		assert.Contains(t, out.Extra, "synchronizerId")
		assert.Equal(t, pinned, out.Extra["synchronizerId"])
	}
}

func TestEnhanceWithoutKindExtra(t *testing.T) {
	kind := supportedKind()
	kind.Extra = nil
	out := enhance(t, baseRequirements(), kind)
	assert.NotContains(t, out.Extra, "feePayer")
	assert.NotContains(t, out.Extra, "synchronizerId")
}

func TestEnhanceWithoutRequirementsExtra(t *testing.T) {
	requirements := baseRequirements()
	requirements.Extra = nil
	assert.Equal(t, map[string]interface{}{
		"assetTransferMethod": "transfer-factory",
		"feePayer":            facilitator,
		"synchronizerId":      synchronizer,
	}, enhance(t, requirements, supportedKind()).Extra)
}

func TestEnhanceKeepsMerchantAssetTransferMethod(t *testing.T) {
	requirements := baseRequirements()
	requirements.Extra["assetTransferMethod"] = "something-else"
	assert.Equal(t, "something-else", enhance(t, requirements, supportedKind()).Extra["assetTransferMethod"])
}

func TestEnhanceDoesNotMutateInputs(t *testing.T) {
	requirements := baseRequirements()
	kind := supportedKind()
	out := enhance(t, requirements, kind)
	out.Extra["memo"] = "changed"

	assert.Equal(t, baseRequirements(), requirements)
	assert.Equal(t, supportedKind(), kind)
}

func TestEnhanceRejectsDisagreeingAsset(t *testing.T) {
	requirements := baseRequirements()
	requirements.Asset = "wrong::Amulet"
	out, err := NewExactCantonScheme().EnhancePaymentRequirements(context.Background(), requirements, supportedKind(), nil)
	assert.EqualError(t, err, `payment requirements asset "wrong::Amulet" disagrees with extra.instrumentId ("`+
		dso+`::Amulet"). On Canton the instrumentId is authoritative: make them consistent`)
	assert.Equal(t, types.PaymentRequirements{}, out)
}

func TestAssertAssetInstrumentConsistency(t *testing.T) {
	t.Run("symbolic asset is not checked", func(t *testing.T) {
		requirements := baseRequirements()
		requirements.Extra["instrumentId"] = map[string]interface{}{"admin": "x", "id": "y"}
		assert.NoError(t, AssertAssetInstrumentConsistency(requirements))
	})
	t.Run("structured asset matches", func(t *testing.T) {
		requirements := baseRequirements()
		requirements.Asset = dso + "::Amulet"
		assert.NoError(t, AssertAssetInstrumentConsistency(requirements))
	})
	t.Run("structured asset disagrees", func(t *testing.T) {
		requirements := baseRequirements()
		requirements.Asset = "wrong::Amulet"
		err := AssertAssetInstrumentConsistency(requirements)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "disagrees")
	})
	t.Run("no instrumentId", func(t *testing.T) {
		requirements := baseRequirements()
		requirements.Asset = "wrong::Amulet"
		requirements.Extra = nil
		assert.NoError(t, AssertAssetInstrumentConsistency(requirements))
	})
}

func TestAssertConsistencyReadsTypedInstrumentAsJSON(t *testing.T) {
	typed := canton.InstrumentID{Admin: dso, ID: "Amulet"}
	for name, instrument := range map[string]interface{}{
		"struct":     typed,
		"pointer":    &typed,
		"string map": map[string]string{"admin": dso, "id": "Amulet"},
	} {
		t.Run(name, func(t *testing.T) {
			requirements := baseRequirements()
			requirements.Extra["instrumentId"] = instrument
			requirements.Asset = dso + "::Amulet"
			assert.NoError(t, AssertAssetInstrumentConsistency(requirements))
			requirements.Asset = "wrong::Amulet"
			assert.ErrorContains(t, AssertAssetInstrumentConsistency(requirements), "disagrees")
		})
	}

	requirements := baseRequirements()
	requirements.Extra["instrumentId"] = (*canton.InstrumentID)(nil)
	requirements.Asset = "wrong::Amulet"
	assert.NoError(t, AssertAssetInstrumentConsistency(requirements))
}

func TestAssertConsistencyRejectsNonJSONInstrument(t *testing.T) {
	for _, instrument := range []interface{}{math.NaN(), make(chan int)} {
		requirements := baseRequirements()
		requirements.Extra["instrumentId"] = instrument
		requirements.Asset = dso + "::Amulet"
		assert.ErrorContains(t, AssertAssetInstrumentConsistency(requirements), "extra.instrumentId is not JSON")

		requirements.Asset = "CC"
		assert.NoError(t, AssertAssetInstrumentConsistency(requirements))
	}
}

func TestBuildPaymentRequirementsThroughCore(t *testing.T) {
	server := x402.Newx402ResourceServer(x402.WithSchemeServer(network, NewExactCantonScheme()))
	config := x402.ResourceConfig{
		Scheme:  canton.SchemeExact,
		PayTo:   merchant,
		Price:   x402.AssetAmount{Amount: "100000000", Asset: "CC"},
		Network: network,
		Extra:   map[string]interface{}{"instrumentId": ccInstrument()},
	}

	got, err := server.BuildPaymentRequirements(context.Background(), config, supportedKind(), nil)
	require.NoError(t, err)
	assert.Equal(t, types.PaymentRequirements{
		Scheme:            "exact",
		Network:           "canton:mainnet",
		Asset:             "CC",
		Amount:            "100000000",
		PayTo:             merchant,
		MaxTimeoutSeconds: 300,
		Extra: map[string]interface{}{
			"assetTransferMethod": "transfer-factory",
			"feePayer":            facilitator,
			"synchronizerId":      synchronizer,
			"instrumentId":        ccInstrument(),
		},
	}, got)

	config.Extra["paymentFlow"] = "upfront"
	got, err = server.BuildPaymentRequirements(context.Background(), config, supportedKind(), nil)
	require.NoError(t, err)
	assert.Equal(t, "upfront", got.Extra["paymentFlow"])

	config.Price = "$0.01"
	_, err = server.BuildPaymentRequirements(context.Background(), config, supportedKind(), nil)
	assert.ErrorContains(t, err, "explicit AssetAmount")
}

func TestFindMatchingRequirementsSkipsDynamicFields(t *testing.T) {
	server := x402.Newx402ResourceServer(x402.WithSchemeServer(network, NewExactCantonScheme()))
	required := enhance(t, baseRequirements(), supportedKind())
	accepted := func(change func(extra map[string]interface{})) types.PaymentPayload {
		acceptedRequirements := enhance(t, baseRequirements(), supportedKind())
		change(acceptedRequirements.Extra)
		return types.PaymentPayload{X402Version: 2, Accepted: acceptedRequirements}
	}

	assert.NotNil(t, server.FindMatchingRequirements([]types.PaymentRequirements{required}, accepted(func(extra map[string]interface{}) {
		extra["feePayer"] = "other::1220"
		extra["synchronizerId"] = "other::1220"
	})))
	assert.Nil(t, server.FindMatchingRequirements([]types.PaymentRequirements{required}, accepted(func(extra map[string]interface{}) {
		extra["instrumentId"] = map[string]interface{}{"admin": "other::1220", "id": "Amulet"}
	})))
	assert.Nil(t, server.FindMatchingRequirements([]types.PaymentRequirements{required}, accepted(func(extra map[string]interface{}) {
		delete(extra, "assetTransferMethod")
	})))
}
