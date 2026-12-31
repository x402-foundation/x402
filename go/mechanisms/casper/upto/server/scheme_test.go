package server

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/types"
)

const (
	testAsset       = "aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788"
	testPayTo       = "00aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788"
	testFacilitator = "00ABCDEFabcdef0011223344556677889900aabbccddeeff001122334455667788"
	testNetwork     = casper.CasperTestnetCAIP2
)

func validRequirements() types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:  casper.SchemeUpto,
		Network: testNetwork,
		Asset:   testAsset,
		Amount:  "1000000",
		PayTo:   testPayTo,
	}
}

func facilitatorKind(addr interface{}) types.SupportedKind {
	return types.SupportedKind{Extra: map[string]interface{}{"facilitatorAddress": addr}}
}

func TestSchemeIdentity(t *testing.T) {
	var _ x402.SchemeNetworkServer = NewUptoCasperScheme()
	s := NewUptoCasperScheme()
	assert.Equal(t, casper.SchemeUpto, s.Scheme())
	assert.Equal(t, x402.SDKDefaultAssetTransferMethod, s.DefaultAssetTransferMethod())
	flows := s.PaymentFlows()
	require.Contains(t, flows, x402.SDKDefaultAssetTransferMethod)
	assert.Equal(t, []x402.PaymentFlowName{x402.PaymentFlowAuthorization}, flows[x402.SDKDefaultAssetTransferMethod].Supported)
}

func TestGetAssetDecimals(t *testing.T) {
	s := NewUptoCasperScheme()
	d, ok := s.GetAssetDecimals(casper.CSPRUSDTestnetAsset, testNetwork)
	assert.True(t, ok)
	assert.Equal(t, 6, d)
	_, ok = s.GetAssetDecimals(testAsset, testNetwork)
	assert.False(t, ok)
}

func TestParsePrice_DefaultAssetHasNoDomainExtra(t *testing.T) {
	s := NewUptoCasperScheme()
	res, err := s.ParsePrice("$0.10", testNetwork)
	require.NoError(t, err)
	assert.Equal(t, casper.CSPRUSDTestnetAsset, res.Asset)
	assert.Equal(t, "100000", res.Amount)
	assert.NotContains(t, res.Extra, "name")
	assert.NotContains(t, res.Extra, "version")
}

func TestParsePrice_ExplicitAssetAmount(t *testing.T) {
	s := NewUptoCasperScheme()
	res, err := s.ParsePrice(x402.AssetAmount{Amount: "5", Asset: testAsset}, testNetwork)
	require.NoError(t, err)
	assert.Equal(t, "5", res.Amount)

	_, err = s.ParsePrice(x402.AssetAmount{Amount: "5", Asset: "bad"}, testNetwork)
	require.ErrorContains(t, err, ErrInvalidAsset)
}

func TestParsePrice_CustomParserWins(t *testing.T) {
	s := NewUptoCasperScheme()
	s.RegisterMoneyParser(func(_ string, _ x402.Network) (*x402.AssetAmount, error) {
		return &x402.AssetAmount{Amount: "9999", Asset: testAsset}, nil
	})
	res, err := s.ParsePrice(1.0, testNetwork)
	require.NoError(t, err)
	assert.Equal(t, "9999", res.Amount)
	assert.Equal(t, testAsset, res.Asset)
}

func TestParsePrice_CustomParserNilFallsToDefault(t *testing.T) {
	s := NewUptoCasperScheme().RegisterMoneyParser(func(_ string, _ x402.Network) (*x402.AssetAmount, error) {
		return nil, nil
	})
	res, err := s.ParsePrice("1", testNetwork)
	require.NoError(t, err)
	assert.Equal(t, casper.CSPRUSDTestnetAsset, res.Asset)
	assert.Equal(t, "1000000", res.Amount)
}

func TestParsePrice_MainnetNotDeployedStillPrices(t *testing.T) {
	s := NewUptoCasperScheme()
	_, err := s.ParsePrice(x402.AssetAmount{Amount: "5", Asset: testAsset}, casper.CasperMainnetCAIP2)
	require.NoError(t, err)
}

func TestEnhance_CopiesFacilitatorAddressLowercased(t *testing.T) {
	s := NewUptoCasperScheme()
	res, err := s.EnhancePaymentRequirements(context.Background(), validRequirements(), facilitatorKind(testFacilitator), nil)
	require.NoError(t, err)
	assert.Equal(t, "00abcdefabcdef0011223344556677889900aabbccddeeff001122334455667788", res.Extra["facilitatorAddress"])
	assert.NotContains(t, res.Extra, "name")
	assert.NotContains(t, res.Extra, "version")
	assert.Equal(t, "1000000", res.Amount)
}

func TestEnhance_FacilitatorAddressErrors(t *testing.T) {
	s := NewUptoCasperScheme()
	cases := map[string]types.SupportedKind{
		"nil extra":    {},
		"missing":      {Extra: map[string]interface{}{}},
		"empty":        facilitatorKind(""),
		"non-string":   facilitatorKind(42),
		"01 tagged":    facilitatorKind("01" + testFacilitator[2:]),
		"too short":    facilitatorKind("00aabb"),
		"0x prefix":    facilitatorKind("0x" + testFacilitator),
		"non-hex":      facilitatorKind("00" + "zz" + testFacilitator[4:]),
		"extra suffix": facilitatorKind(testFacilitator + "00"),
	}
	for name, kind := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := s.EnhancePaymentRequirements(context.Background(), validRequirements(), kind, nil)
			require.ErrorContains(t, err, ErrMissingFacilitatorAddress)
		})
	}
}

func TestEnhance_MainnetNotDeployed(t *testing.T) {
	s := NewUptoCasperScheme()
	req := validRequirements()
	req.Network = casper.CasperMainnetCAIP2
	_, err := s.EnhancePaymentRequirements(context.Background(), req, facilitatorKind(testFacilitator), nil)
	require.ErrorContains(t, err, ErrUptoNotDeployed)
}

func TestEnhance_DefaultsAssetAndConvertsDecimal(t *testing.T) {
	s := NewUptoCasperScheme()
	req := validRequirements()
	req.Asset = ""
	req.Amount = "0.5"
	res, err := s.EnhancePaymentRequirements(context.Background(), req, facilitatorKind(testFacilitator), nil)
	require.NoError(t, err)
	assert.Equal(t, casper.CSPRUSDTestnetAsset, res.Asset)
	assert.Equal(t, "500000", res.Amount)
}

func TestEnhance_Validation(t *testing.T) {
	s := NewUptoCasperScheme()
	kind := facilitatorKind(testFacilitator)

	req := validRequirements()
	req.Asset = "bad"
	_, err := s.EnhancePaymentRequirements(context.Background(), req, kind, nil)
	require.ErrorContains(t, err, ErrInvalidAsset)

	req = validRequirements()
	req.PayTo = "bad"
	_, err = s.EnhancePaymentRequirements(context.Background(), req, kind, nil)
	require.ErrorContains(t, err, ErrInvalidPayTo)

	req = validRequirements()
	req.Amount = "0.5"
	_, err = s.EnhancePaymentRequirements(context.Background(), req, kind, nil)
	require.ErrorContains(t, err, ErrFailedToParseAmount)
}

func TestEnhance_ExtensionKeys(t *testing.T) {
	s := NewUptoCasperScheme()
	kind := facilitatorKind(testFacilitator)
	kind.Extra["foo"] = "bar"
	kind.Extra["other"] = "x"
	res, err := s.EnhancePaymentRequirements(context.Background(), validRequirements(), kind, []string{"foo", "missing"})
	require.NoError(t, err)
	assert.Equal(t, "bar", res.Extra["foo"])
	assert.NotContains(t, res.Extra, "other")
	assert.NotContains(t, res.Extra, "missing")
}

func TestEnhance_ExtensionKeyCannotOverwriteFacilitatorAddress(t *testing.T) {
	s := NewUptoCasperScheme()
	res, err := s.EnhancePaymentRequirements(context.Background(), validRequirements(), facilitatorKind(testFacilitator), []string{"facilitatorAddress"})
	require.NoError(t, err)
	assert.Equal(t, "00abcdefabcdef0011223344556677889900aabbccddeeff001122334455667788", res.Extra["facilitatorAddress"])
}
