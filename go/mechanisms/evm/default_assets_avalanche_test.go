package evm

import "testing"

func TestGetDefaultAsset_Avalanche(t *testing.T) {
	cases := []struct {
		network string
		legacy  string
		asset   string
	}{
		{"eip155:43114", "avalanche", "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E"},
		{"eip155:43113", "avalanche-fuji", "0x5425890298aed601595a70AB815c96711a31Bc65"},
	}
	for _, c := range cases {
		info, err := GetDefaultAsset(c.network, "")
		if err != nil {
			t.Fatalf("%s: %v", c.network, err)
		}
		if info.Asset != c.asset || info.Name != "USD Coin" || info.Version != "2" || info.Decimals != 6 || info.Symbol != "USDC" {
			t.Fatalf("%s: unexpected default asset %+v", c.network, info)
		}
		legacy, err := GetDefaultAsset(c.legacy, "")
		if err != nil || legacy.Asset != c.asset {
			t.Fatalf("%s: legacy name did not resolve to %s (%v, %v)", c.legacy, c.asset, legacy, err)
		}
		if FindDefaultAsset(c.asset, c.network) == nil {
			t.Fatalf("%s: FindDefaultAsset returned nil", c.network)
		}
	}
}
