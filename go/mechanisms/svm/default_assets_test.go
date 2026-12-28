package svm

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestToAtomicAmount(t *testing.T) {
	const unregisteredMint = USDCMainnetAddress // not a devnet default asset
	tests := []struct {
		name    string
		asset   string
		amount  string
		want    string
		wantErr string
	}{
		{name: "dotted", asset: USDCDevnetAddress, amount: "0.01", want: "10000"},
		{name: "dotted with whitespace", asset: USDCDevnetAddress, amount: " 0.01 ", want: "10000"},
		{name: "dotted zero", asset: USDCDevnetAddress, amount: "0.0", want: "0"},
		{name: "smallest unit", asset: USDCDevnetAddress, amount: "0.000001", want: "1"},
		{name: "below the smallest unit", asset: USDCDevnetAddress, amount: "0.0000001", wantErr: "below the smallest unit"},
		{name: "largest uint64", asset: USDCDevnetAddress, amount: "18446744073709.551615", want: "18446744073709551615"},
		{name: "uint64 overflow", asset: USDCDevnetAddress, amount: "18446744073709.551616", wantErr: "invalid amount 18446744073709.551616"},
		{name: "negative", asset: USDCDevnetAddress, amount: "-0.01", wantErr: "invalid amount -0.01"},
		{name: "dotted for an unregistered mint", asset: unregisteredMint, amount: "0.01", wantErr: "not a registered asset"},
		{name: "atomic for an unregistered mint", asset: unregisteredMint, amount: "10000", want: "10000"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := ToAtomicAmount(test.amount, test.asset, SolanaDevnetCAIP2)

			if test.wantErr != "" {
				require.ErrorContains(t, err, test.wantErr)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, test.want, got)
		})
	}
}
