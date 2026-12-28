package server

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm"
	"github.com/x402-foundation/x402/go/v2/types"
)

func TestPaymentFlowsDeclareAuthorizationAndUpfront(t *testing.T) {
	scheme := NewExactSvmScheme()
	flows := scheme.PaymentFlows()

	require.Contains(t, flows, x402.SDKDefaultAssetTransferMethod)
	assert.Equal(t, x402.SDKDefaultAssetTransferMethod, scheme.DefaultAssetTransferMethod())
	assert.Equal(t, []x402.PaymentFlowName{x402.PaymentFlowAuthorization, x402.PaymentFlowUpfront}, flows[x402.SDKDefaultAssetTransferMethod].Supported)
	assert.Equal(t, x402.PaymentFlowAuthorization, flows[x402.SDKDefaultAssetTransferMethod].Default)
}

func TestEnhancePaymentRequirementsAmount(t *testing.T) {
	const unregisteredMint = svm.USDCMainnetAddress // not a devnet default asset
	tests := []struct {
		name       string
		asset      string
		amount     string
		wantAmount string
		wantErr    string
	}{
		{name: "dotted amount for a default asset", asset: svm.USDCDevnetAddress, amount: "0.01", wantAmount: "10000"},
		{name: "dotted amount without an asset", amount: "0.01", wantAmount: "10000"},
		{name: "smallest unit", asset: svm.USDCDevnetAddress, amount: "0.000001", wantAmount: "1"},
		{name: "below the smallest unit", asset: svm.USDCDevnetAddress, amount: "0.0000001", wantErr: "below the smallest unit"},
		{name: "dotted amount for an unregistered mint", asset: unregisteredMint, amount: "0.01", wantErr: "not a registered asset"},
		{name: "atomic amount for an unregistered mint", asset: unregisteredMint, amount: "10000", wantAmount: "10000"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			enhanced, err := NewExactSvmScheme().EnhancePaymentRequirements(
				context.Background(),
				types.PaymentRequirements{Scheme: svm.SchemeExact, Network: svm.SolanaDevnetCAIP2, Asset: test.asset, Amount: test.amount},
				types.SupportedKind{Scheme: svm.SchemeExact, Network: svm.SolanaDevnetCAIP2},
				nil,
			)

			if test.wantErr != "" {
				require.ErrorContains(t, err, test.wantErr)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, test.wantAmount, enhanced.Amount)
		})
	}
}
