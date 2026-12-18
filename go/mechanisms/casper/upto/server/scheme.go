package server

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper/internal/serverutil"
	"github.com/x402-foundation/x402/go/v2/types"
)

// facilitatorAddressRegex matches a 33-byte account address ("00" tag).
var facilitatorAddressRegex = regexp.MustCompile(`^00[0-9a-fA-F]{64}$`)

var serverErrors = serverutil.Errors{
	NoDefaultAsset:        ErrNoDefaultAsset,
	InvalidAsset:          ErrInvalidAsset,
	InvalidPayTo:          ErrInvalidPayTo,
	FailedToParseAmount:   ErrFailedToParseAmount,
	FailedToConvertAmount: ErrFailedToConvertAmount,
	AmountMustBeString:    ErrAmountMustBeString,
}

type UptoCasperScheme struct {
	moneyParsers []x402.MoneyParser
}

func NewUptoCasperScheme() *UptoCasperScheme {
	return &UptoCasperScheme{}
}

// Scheme returns the scheme identifier
func (s *UptoCasperScheme) Scheme() string {
	return casper.SchemeUpto
}

// DefaultAssetTransferMethod returns the SDK ATM sentinel (no on-wire ATM).
func (s *UptoCasperScheme) DefaultAssetTransferMethod() string {
	return x402.SDKDefaultAssetTransferMethod
}

// GetAssetDecimals implements AssetDecimalsProvider. Returns the decimal precision for a
// known default asset. ok is false when the asset is unrecognized.
func (s *UptoCasperScheme) GetAssetDecimals(asset string, network x402.Network) (int, bool) {
	found := casper.FindDefaultAsset(asset, string(network))
	if found == nil {
		return 0, false
	}
	return found.Decimals, true
}

// PaymentFlows returns ATM-keyed payment flow support for upto Casper.
func (s *UptoCasperScheme) PaymentFlows() map[string]x402.PaymentFlowConfig {
	return map[string]x402.PaymentFlowConfig{
		x402.SDKDefaultAssetTransferMethod: {
			Supported: []x402.PaymentFlowName{x402.PaymentFlowAuthorization},
			Default:   x402.PaymentFlowAuthorization,
		},
	}
}

// RegisterMoneyParser registers a custom money parser in the parser chain.
// Multiple parsers can be registered - they will be tried in registration order.
// Each parser receives a decimal string (e.g., "1.50" for $1.50).
// If a parser returns nil, the next parser in the chain will be tried.
// The default parser is always the final fallback.
//
// Args:
//
//	parser: Custom function to convert amount to AssetAmount (or nil to skip)
//
// Returns:
//
//	The server instance for chaining
//
// Example:
//
//	casperServer.RegisterMoneyParser(func(amount string, network x402.Network) (*x402.AssetAmount, error) {
//	    tokenAmount, err := x402.ConvertToTokenAmount(amount, 9)
//	    if err != nil {
//	        return nil, err
//	    }
//	    return &x402.AssetAmount{
//	        Amount: tokenAmount,
//	        Asset:  "aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788",
//	        Extra:  map[string]interface{}{"foo": "bar"},
//	    }, nil
//	})
func (s *UptoCasperScheme) RegisterMoneyParser(parser x402.MoneyParser) *UptoCasperScheme {
	s.moneyParsers = append(s.moneyParsers, parser)
	return s
}

// ParsePrice parses a price and converts it to an asset amount (V2). Pricing is
// network-asset logic, so it does not require an upto deployment.
func (s *UptoCasperScheme) ParsePrice(price x402.Price, network x402.Network) (x402.AssetAmount, error) {
	return serverutil.ParsePrice(price, network, s.moneyParsers, serverErrors, func(*casper.CasperDefaultAsset) map[string]interface{} {
		// The signed domain is Permit2's, so there is no token name/version.
		return map[string]interface{}{}
	})
}

// EnhancePaymentRequirements adds scheme-specific enhancements to V2 payment requirements
func (s *UptoCasperScheme) EnhancePaymentRequirements(
	_ context.Context,
	requirements types.PaymentRequirements,
	supportedKind types.SupportedKind,
	extensionKeys []string,
) (types.PaymentRequirements, error) {
	if _, err := casper.GetUptoContracts(string(requirements.Network)); err != nil {
		return requirements, fmt.Errorf("%s: %w", ErrUptoNotDeployed, err)
	}

	requirements, err := serverutil.NormalizeRequirements(requirements, serverErrors)
	if err != nil {
		return requirements, err
	}

	facilitator, ok := supportedKind.Extra["facilitatorAddress"].(string)
	if !ok || !facilitatorAddressRegex.MatchString(facilitator) {
		return requirements, errors.New(ErrMissingFacilitatorAddress)
	}

	for _, key := range extensionKeys {
		if value, ok := supportedKind.Extra[key]; ok {
			requirements.Extra[key] = value
		}
	}
	// Set last so an extension key cannot overwrite the validated, normalized value.
	requirements.Extra["facilitatorAddress"] = strings.ToLower(facilitator)

	return requirements, nil
}
