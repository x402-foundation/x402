// Package serverutil holds pricing and requirements logic shared by the Casper
// exact and upto resource-server schemes.
package serverutil

import (
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"strings"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/types"
)

// Errors carries the scheme-specific error codes the helpers return.
type Errors struct {
	NoDefaultAsset        string
	InvalidAsset          string
	InvalidPayTo          string
	FailedToParseAmount   string
	FailedToConvertAmount string
	AmountMustBeString    string
}

func ParsePrice(price x402.Price, network x402.Network, parsers []x402.MoneyParser, errs Errors, defaultExtra func(*casper.CasperDefaultAsset) map[string]interface{}) (x402.AssetAmount, error) {
	if amount, ok := price.(x402.AssetAmount); ok {
		if err := ValidateAssetAmount(errs, amount); err != nil {
			return x402.AssetAmount{}, err
		}
		return amount, nil
	}

	// Handle pre-parsed price object (with amount and asset)
	if priceMap, ok := price.(map[string]interface{}); ok {
		if amountVal, hasAmount := priceMap["amount"]; hasAmount {
			amountStr, ok := amountVal.(string)
			if !ok {
				return x402.AssetAmount{}, errors.New(errs.AmountMustBeString)
			}

			asset := ""
			if assetVal, hasAsset := priceMap["asset"]; hasAsset {
				if assetStr, ok := assetVal.(string); ok {
					asset = assetStr
				}
			}

			extra := make(map[string]interface{})
			if extraVal, hasExtra := priceMap["extra"]; hasExtra {
				if extraMap, ok := extraVal.(map[string]interface{}); ok {
					extra = extraMap
				}
			}

			result := x402.AssetAmount{
				Amount: amountStr,
				Asset:  asset,
				Extra:  extra,
			}
			if err := ValidateAssetAmount(errs, result); err != nil {
				return x402.AssetAmount{}, err
			}
			return result, nil
		}
	}

	// Parse Money to a decimal string
	decimalAmount, symbol, err := x402.ParseMoney(price)
	if err != nil {
		return x402.AssetAmount{}, err
	}

	// Try each custom money parser in order
	for _, parser := range parsers {
		result, err := parser(decimalAmount, network)
		if err != nil {
			// Parser returned an error, skip it
			continue
		}
		if result != nil {
			// Parser handled the conversion
			if err := ValidateAssetAmount(errs, *result); err != nil {
				return x402.AssetAmount{}, err
			}
			return *result, nil
		}
		// Parser returned nil, try next one
	}

	// All custom parsers returned nil, use default conversion
	return defaultMoneyConversion(decimalAmount, network, symbol, errs, defaultExtra)
}

// defaultMoneyConversion converts decimal amount to a default-asset AssetAmount
func defaultMoneyConversion(amount string, network x402.Network, symbol string, errs Errors, defaultExtra func(*casper.CasperDefaultAsset) map[string]interface{}) (x402.AssetAmount, error) {
	assetInfo, err := casper.GetDefaultAsset(string(network), symbol)
	if err != nil {
		return x402.AssetAmount{}, err
	}
	if assetInfo.Decimals < 0 || assetInfo.Decimals > 255 {
		return x402.AssetAmount{}, fmt.Errorf("%s: token decimals must be between 0 and 255", errs.FailedToConvertAmount)
	}
	if _, fraction, _ := strings.Cut(amount, "."); len(strings.TrimRight(fraction, "0")) > assetInfo.Decimals {
		return x402.AssetAmount{}, fmt.Errorf("%s: price requires fractional atomic units", errs.FailedToConvertAmount)
	}

	tokenAmount, err := x402.ConvertToTokenAmount(amount, assetInfo.Decimals)
	if err != nil {
		return x402.AssetAmount{}, fmt.Errorf(errs.FailedToConvertAmount+": %w", err)
	}

	result := x402.AssetAmount{
		Amount: tokenAmount,
		Asset:  assetInfo.Asset,
		Extra:  defaultExtra(assetInfo),
	}
	if err := ValidateAssetAmount(errs, result); err != nil {
		return x402.AssetAmount{}, err
	}
	return result, nil
}

// ValidateAssetAmount checks the asset is a package hash and the amount a positive U256.
func ValidateAssetAmount(errs Errors, amount x402.AssetAmount) error {
	if !casper.IsValidContractPackageHash(amount.Asset) {
		return fmt.Errorf("%s: %s", errs.InvalidAsset, amount.Asset)
	}
	value, ok := new(big.Int).SetString(amount.Amount, 10)
	if !casper.IsValidAmountFormat(amount.Amount) || !ok || value.BitLen() > 256 {
		return fmt.Errorf("%s: amount must be a positive U256 integer in atomic units", errs.FailedToParseAmount)
	}
	return nil
}

// NormalizeRequirements fills the default asset, converts a decimal amount to atomic
// units, and validates asset, amount and payTo. Extra is initialised if nil.
func NormalizeRequirements(requirements types.PaymentRequirements, errs Errors) (types.PaymentRequirements, error) {
	networkStr := string(requirements.Network)

	// No asset specified: use the network's default asset
	if requirements.Asset == "" {
		assetInfo, err := casper.GetAssetInfo(networkStr, "")
		if err != nil {
			return requirements, fmt.Errorf("%s: %w", errs.NoDefaultAsset, err)
		}
		requirements.Asset = assetInfo.Asset
	}

	// Convert a decimal amount to atomic units. Only registered assets have known
	// decimals; custom assets must be priced in atomic units.
	if strings.Contains(requirements.Amount, ".") {
		assetInfo, err := casper.GetAssetInfo(networkStr, requirements.Asset)
		if err != nil {
			return requirements, fmt.Errorf("%s: %w", errs.FailedToParseAmount, err)
		}
		amount, err := casper.ParseAmount(requirements.Amount, assetInfo.Decimals)
		if err != nil {
			return requirements, fmt.Errorf("%s: %w", errs.FailedToParseAmount, err)
		}
		requirements.Amount = strconv.FormatUint(amount, 10)
	}

	if err := ValidateAssetAmount(errs, x402.AssetAmount{Asset: requirements.Asset, Amount: requirements.Amount}); err != nil {
		return requirements, err
	}

	if !casper.IsValidAddress(requirements.PayTo) {
		return requirements, fmt.Errorf("%s: %s", errs.InvalidPayTo, requirements.PayTo)
	}

	if requirements.Extra == nil {
		requirements.Extra = make(map[string]interface{})
	}
	return requirements, nil
}
