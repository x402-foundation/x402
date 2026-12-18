// Package server is the resource-server (merchant) side of the Canton exact
// scheme.
package server

import (
	"context"
	"errors"
	"fmt"
	"strings"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/types"
)

// errPriceNotAssetAmount refuses money prices: Canton Coin has no dollar peg.
const errPriceNotAssetAmount = `the Canton exact scheme requires an explicit AssetAmount price ` +
	`({ amount: "<atomic units>", asset: "CC" | "<registry symbol>" }); ` +
	`dollar-string pricing has no Canton Coin peg`

// ExactCantonScheme is the server side of the Canton exact scheme. It declares
// the payment flows, merges the facilitator's feePayer and synchronizerId into
// the 402 extra and checks that asset agrees with extra.instrumentId.
type ExactCantonScheme struct{}

// NewExactCantonScheme returns the server scheme. It takes no options.
func NewExactCantonScheme() *ExactCantonScheme {
	return &ExactCantonScheme{}
}

var (
	_ x402.SchemeNetworkServer        = (*ExactCantonScheme)(nil)
	_ x402.AssetDecimalsProvider      = (*ExactCantonScheme)(nil)
	_ x402.DynamicExtraFieldsProvider = (*ExactCantonScheme)(nil)
)

// Scheme returns the scheme identifier.
func (s *ExactCantonScheme) Scheme() string {
	return canton.SchemeExact
}

// DefaultAssetTransferMethod returns the on-wire method, transfer-factory.
func (s *ExactCantonScheme) DefaultAssetTransferMethod() string {
	return canton.TransferMethod
}

// PaymentFlows declares authorization (the default) and upfront: settle
// verifies the payload in full, so it can run before the handler.
func (s *ExactCantonScheme) PaymentFlows() map[string]x402.PaymentFlowConfig {
	return map[string]x402.PaymentFlowConfig{
		canton.TransferMethod: {
			Supported: []x402.PaymentFlowName{x402.PaymentFlowAuthorization, x402.PaymentFlowUpfront},
			Default:   x402.PaymentFlowAuthorization,
		},
	}
}

// DynamicExtraFields lists the extra keys taken from the facilitator's
// supported kind, so they are left out of the requirements-vs-accepted match.
func (s *ExactCantonScheme) DynamicExtraFields() []string {
	return []string{"feePayer", "synchronizerId"}
}

// GetAssetDecimals reports Canton Coin's 10 decimals. ok is false for any
// other asset or a network that is not Canton.
func (s *ExactCantonScheme) GetAssetDecimals(asset string, network x402.Network) (int, bool) {
	if !canton.IsCantonNetwork(string(network)) {
		return 0, false
	}
	if asset == canton.CantonCoinSymbol || asset == canton.CantonCoinAlias {
		return canton.CantonCoinDecimals, true
	}
	return 0, false
}

// ParsePrice accepts only an explicit AssetAmount: an x402.AssetAmount or a
// map with an "amount" key. The amount is passed through unvalidated and a
// missing extra becomes empty. Money strings and numbers are refused.
func (s *ExactCantonScheme) ParsePrice(price x402.Price, network x402.Network) (x402.AssetAmount, error) {
	switch p := price.(type) {
	case x402.AssetAmount:
		return explicitAssetAmount(p, network)
	case *x402.AssetAmount:
		if p != nil {
			return explicitAssetAmount(*p, network)
		}
	case map[string]interface{}:
		if amount, ok := p["amount"]; ok {
			return assetAmountFromMap(amount, p, network)
		}
	}
	return x402.AssetAmount{}, errors.New(errPriceNotAssetAmount)
}

func explicitAssetAmount(price x402.AssetAmount, network x402.Network) (x402.AssetAmount, error) {
	if price.Asset == "" {
		return x402.AssetAmount{}, assetRequired(network)
	}
	if price.Extra == nil {
		price.Extra = map[string]interface{}{}
	}
	return price, nil
}

func assetAmountFromMap(amount interface{}, price map[string]interface{}, network x402.Network) (x402.AssetAmount, error) {
	if !truthy(price["asset"]) {
		return x402.AssetAmount{}, assetRequired(network)
	}
	amountStr, amountOK := amount.(string)
	asset, assetOK := price["asset"].(string)
	if !amountOK || !assetOK {
		return x402.AssetAmount{}, fmt.Errorf("AssetAmount amount and asset must be strings on network %s", network)
	}
	var extra map[string]interface{}
	switch e := price["extra"].(type) {
	case nil:
	case map[string]interface{}:
		extra = e
	default:
		return x402.AssetAmount{}, fmt.Errorf("AssetAmount extra must be an object on network %s", network)
	}
	return explicitAssetAmount(x402.AssetAmount{Amount: amountStr, Asset: asset, Extra: extra}, network)
}

func assetRequired(network x402.Network) error {
	return fmt.Errorf("asset must be specified for an AssetAmount on network %s", network)
}

// EnhancePaymentRequirements defaults extra.assetTransferMethod, sets feePayer
// from the supported kind (overwriting the merchant's), sets synchronizerId
// from it only when extra has none, and checks AssertAssetInstrumentConsistency.
func (s *ExactCantonScheme) EnhancePaymentRequirements(
	_ context.Context,
	requirements types.PaymentRequirements,
	supportedKind types.SupportedKind,
	_ []string,
) (types.PaymentRequirements, error) {
	extra := make(map[string]interface{}, len(requirements.Extra)+3)
	extra["assetTransferMethod"] = canton.TransferMethod
	for key, value := range requirements.Extra {
		extra[key] = value
	}
	if feePayer, ok := supportedKind.Extra["feePayer"]; ok {
		extra["feePayer"] = feePayer
	}
	if _, ok := extra["synchronizerId"]; !ok {
		if synchronizerID, ok := supportedKind.Extra["synchronizerId"]; ok {
			extra["synchronizerId"] = synchronizerID
		}
	}
	requirements.Extra = extra
	if err := AssertAssetInstrumentConsistency(requirements); err != nil {
		return types.PaymentRequirements{}, err
	}
	return requirements, nil
}

// AssertAssetInstrumentConsistency checks that an asset of the form
// "<admin>::<id>" equals extra.instrumentId. The facilitator settles the
// instrumentId and ignores asset, so a disagreement would charge the wrong
// instrument. A symbolic asset such as "CC" is not checked. instrumentId is
// read as its JSON form; admin and id print as JavaScript's String() does.
func AssertAssetInstrumentConsistency(requirements types.PaymentRequirements) error {
	if !strings.Contains(requirements.Asset, "::") {
		return nil
	}
	instrument, err := toJSONValue(requirements.Extra["instrumentId"])
	if err != nil {
		return fmt.Errorf("extra.instrumentId is not JSON: %w", err)
	}
	if !truthy(instrument) {
		return nil
	}
	expected := jsProperty(instrument, "admin") + "::" + jsProperty(instrument, "id")
	if requirements.Asset != expected {
		return fmt.Errorf(`payment requirements asset "%s" disagrees with extra.instrumentId ("%s"). `+
			`On Canton the instrumentId is authoritative: make them consistent`, requirements.Asset, expected)
	}
	return nil
}
