package server

import (
	"context"
	"errors"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper/internal/serverutil"
	"github.com/x402-foundation/x402/go/v2/types"
)

var serverErrors = serverutil.Errors{
	NoDefaultAsset:        ErrNoDefaultAsset,
	InvalidAsset:          ErrInvalidAsset,
	InvalidPayTo:          ErrInvalidPayTo,
	FailedToParseAmount:   ErrFailedToParseAmount,
	FailedToConvertAmount: ErrFailedToConvertAmount,
	AmountMustBeString:    ErrAmountMustBeString,
}

type ExactCasperScheme struct {
	moneyParsers []x402.MoneyParser
}

func NewExactCasperScheme() *ExactCasperScheme {
	return &ExactCasperScheme{}
}

// Scheme returns the scheme identifier
func (s *ExactCasperScheme) Scheme() string {
	return casper.SchemeExact
}

// DefaultAssetTransferMethod returns the SDK ATM sentinel (no on-wire ATM).
func (s *ExactCasperScheme) DefaultAssetTransferMethod() string {
	return x402.SDKDefaultAssetTransferMethod
}

// GetAssetDecimals implements AssetDecimalsProvider. Returns the decimal precision for a
// known default asset. ok is false when the asset is unrecognized.
func (s *ExactCasperScheme) GetAssetDecimals(asset string, network x402.Network) (int, bool) {
	found := casper.FindDefaultAsset(asset, string(network))
	if found == nil {
		return 0, false
	}
	return found.Decimals, true
}

// PaymentFlows returns ATM-keyed payment flow support for exact Casper.
func (s *ExactCasperScheme) PaymentFlows() map[string]x402.PaymentFlowConfig {
	return map[string]x402.PaymentFlowConfig{
		x402.SDKDefaultAssetTransferMethod: {
			Supported: []x402.PaymentFlowName{x402.PaymentFlowAuthorization},
			Default:   x402.PaymentFlowAuthorization,
		},
	}
}

// RegisterMoneyParser appends a parser tried before the default money conversion.
// A nil result skips to the next parser.
func (s *ExactCasperScheme) RegisterMoneyParser(parser x402.MoneyParser) *ExactCasperScheme {
	s.moneyParsers = append(s.moneyParsers, parser)
	return s
}

// ParsePrice converts a price to atomic units. Explicit amounts must be positive U256 integers.
// Money values try custom parsers, then the default asset, and reject fractional atomic units.
func (s *ExactCasperScheme) ParsePrice(price x402.Price, network x402.Network) (x402.AssetAmount, error) {
	return serverutil.ParsePrice(price, network, s.moneyParsers, serverErrors, func(asset *casper.CasperDefaultAsset) map[string]interface{} {
		return map[string]interface{}{"name": asset.Name, "version": asset.Version}
	})
}

// EnhancePaymentRequirements adds scheme-specific enhancements to V2 payment requirements
func (s *ExactCasperScheme) EnhancePaymentRequirements(
	_ context.Context,
	requirements types.PaymentRequirements,
	supportedKind types.SupportedKind,
	extensionKeys []string,
) (types.PaymentRequirements, error) {
	networkStr := string(requirements.Network)

	requirements, err := serverutil.NormalizeRequirements(requirements, serverErrors)
	if err != nil {
		return requirements, err
	}

	// Registered assets supply their CEP-3009 EIP-712 domain when it is not given
	if defaultAsset := casper.FindDefaultAsset(requirements.Asset, networkStr); defaultAsset != nil {
		if name, ok := requirements.Extra["name"].(string); !ok || name == "" {
			requirements.Extra["name"] = defaultAsset.Name
		}
		if version, ok := requirements.Extra["version"].(string); !ok || version == "" {
			requirements.Extra["version"] = defaultAsset.Version
		}
	}

	if name, ok := requirements.Extra["name"].(string); !ok || name == "" {
		return requirements, errors.New(ErrMissingTokenName)
	}
	if version, ok := requirements.Extra["version"].(string); !ok || version == "" {
		return requirements, errors.New(ErrMissingTokenVersion)
	}

	if supportedKind.Extra != nil {
		for _, key := range extensionKeys {
			if value, ok := supportedKind.Extra[key]; ok {
				requirements.Extra[key] = value
			}
		}
	}

	return requirements, nil
}
