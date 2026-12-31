package svm

import (
	"encoding/base64"
	"math"
	"strings"
	"testing"

	solana "github.com/gagliardetto/solana-go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestGetStablecoinAddress(t *testing.T) {
	tests := []struct {
		name    string
		symbol  string
		network string
		want    string
	}{
		{name: "USDC on mainnet", symbol: "USDC", network: SolanaMainnetCAIP2, want: USDCMainnetAddress},
		{name: "USDC on devnet", symbol: "USDC", network: SolanaDevnetCAIP2, want: USDCDevnetAddress},
		{name: "PYUSD on devnet", symbol: "PYUSD", network: SolanaDevnetCAIP2, want: PYUSDDevnetAddress},
		{name: "lowercase symbols resolve", symbol: "usdg", network: SolanaTestnetCAIP2, want: USDGTestnetAddress},
		{name: "V1 network names resolve", symbol: "USDC", network: SolanaDevnetV1, want: USDCDevnetAddress},
		{
			name:    "a mainnet-only stablecoin falls back to mainnet",
			symbol:  "USDT",
			network: SolanaDevnetCAIP2,
			want:    USDTMainnetAddress,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			address, err := GetStablecoinAddress(test.symbol, test.network)

			require.NoError(t, err)
			assert.Equal(t, test.want, address)
		})
	}
}

func TestGetStablecoinAddressRejectsUnknownInputs(t *testing.T) {
	_, err := GetStablecoinAddress("WIF", SolanaDevnetCAIP2)
	require.ErrorContains(t, err, "unsupported stablecoin: WIF")

	_, err = GetStablecoinAddress("USDC", "ethereum")
	require.Error(t, err, "a non-SVM network has no stablecoin mints")
}

func TestGetStablecoinSymbol(t *testing.T) {
	symbol, ok := GetStablecoinSymbol("PYUSD")
	assert.True(t, ok)
	assert.Equal(t, "PYUSD", symbol)

	symbol, ok = GetStablecoinSymbol(CASHMainnetAddress)
	assert.True(t, ok, "known mints resolve back to their symbol")
	assert.Equal(t, "CASH", symbol)

	_, ok = GetStablecoinSymbol("So11111111111111111111111111111111111111112")
	assert.False(t, ok, "unregistered mints have no symbol")
}

// The token program is sealed into the channel at open, so a Token-2022 mint
// advertised as SPL Token fails onchain.
func TestGetStablecoinTokenProgram(t *testing.T) {
	tests := []struct {
		name     string
		currency string
		want     string
	}{
		{name: "USDC symbol", currency: "USDC", want: TokenProgramAddress},
		{name: "USDC mint", currency: USDCDevnetAddress, want: TokenProgramAddress},
		{name: "USDT is SPL Token", currency: "USDT", want: TokenProgramAddress},
		{name: "USDG symbol", currency: "USDG", want: Token2022ProgramAddress},
		{name: "PYUSD mint", currency: PYUSDDevnetAddress, want: Token2022ProgramAddress},
		{name: "CASH mint", currency: CASHMainnetAddress, want: Token2022ProgramAddress},
		{name: "unregistered mints default to SPL Token", currency: "notamint", want: TokenProgramAddress},
		{name: "SOL is not a stablecoin", currency: "SOL", want: TokenProgramAddress},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			assert.Equal(t, test.want, GetStablecoinTokenProgram(test.currency, SolanaDevnetCAIP2))
		})
	}
}

// A symbol added to one registry map but not the other must still resolve to a
// real program: callers parse this return value, and an empty string is not an
// address. TestStablecoinRegistryIsInternallyConsistent keeps the maps in step;
// this pins the behavior if one ever drifts.
func TestGetStablecoinTokenProgramFallsBackOnAnIncompleteRegistry(t *testing.T) {
	StablecoinMints["TESTUSD"] = map[string]string{networkKeyMainnet: USDCMainnetAddress}
	t.Cleanup(func() { delete(StablecoinMints, "TESTUSD") })

	assert.Equal(t, TokenProgramAddress, GetStablecoinTokenProgram("TESTUSD", SolanaDevnetCAIP2))
}

// Every registry mint shares one precision; GetAssetDecimals depends on it.
func TestStablecoinRegistryIsInternallyConsistent(t *testing.T) {
	for symbol, mints := range StablecoinMints {
		assert.Contains(t, mints, networkKeyMainnet, "%s needs a mainnet mint to fall back to", symbol)
		assert.Contains(t, StablecoinTokenPrograms, symbol, "%s needs a token program", symbol)

		for _, mint := range mints {
			assert.True(t, ValidateSolanaAddress(mint), "%s mint %s must be a valid address", symbol, mint)
		}
	}

	for symbol, program := range StablecoinTokenPrograms {
		assert.Contains(t, StablecoinMints, symbol, "%s has a token program but no mint", symbol)
		assert.Contains(t,
			[]string{TokenProgramAddress, Token2022ProgramAddress}, program,
			"%s must use a supported token program", symbol,
		)
	}
}

func TestIsAcceptedTransactionVersion(t *testing.T) {
	assert.True(t, IsAcceptedTransactionVersion(solana.MessageVersionLegacy), "legacy stays accepted for backward compatibility")
	assert.True(t, IsAcceptedTransactionVersion(solana.MessageVersionV0))
	assert.True(t, IsAcceptedTransactionVersion(solana.MessageVersionV1))
	// Anything the verifiers do not model is rejected, whatever its number.
	assert.False(t, IsAcceptedTransactionVersion(solana.MessageVersion(3)))
	assert.False(t, IsAcceptedTransactionVersion(solana.MessageVersion(-1)))
	assert.False(t, IsAcceptedTransactionVersion(solana.MessageVersion(127)))
}

func TestAdvertisedTransactionVersionsAreAccepted(t *testing.T) {
	require.NotEmpty(t, AdvertisedTransactionVersions)
	for _, version := range AdvertisedTransactionVersions {
		decoded, err := messageVersionForWire(version)
		require.NoError(t, err)
		assert.NotEqual(t, solana.MessageVersionLegacy, decoded, "legacy is accepted but never advertised")
		assert.True(t, IsAcceptedTransactionVersion(decoded), "advertised %d", version)
	}
	assert.True(t, IsAcceptedTransactionVersion(solana.MessageVersionLegacy))
}

func TestResolveTransactionVersion(t *testing.T) {
	v0, v1 := solana.MessageVersionV0, solana.MessageVersionV1
	tests := []struct {
		name    string
		extra   map[string]interface{}
		want    solana.MessageVersion
		wantErr bool
	}{
		{name: "nil extra selects v0", extra: nil, want: v0},
		{name: "absent field selects v0", extra: map[string]interface{}{"feePayer": "x"}, want: v0},
		{name: "malformed field is unsupported", extra: map[string]interface{}{ExtraTransactionVersions: "0"}, wantErr: true},
		{name: "JSON-decoded [0] selects v0", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{float64(0)}}, want: v0},
		{name: "JSON-decoded [\"legacy\",0] fails closed", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{"legacy", float64(0)}}, wantErr: true},
		{name: "JSON-decoded [\"1\",0] fails closed", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{"1", float64(0)}}, wantErr: true},
		{name: "JSON-decoded [null,0] fails closed", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{nil, float64(0)}}, wantErr: true},
		{name: "JSON-decoded [0.5,0] fails closed", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{0.5, float64(0)}}, wantErr: true},
		{name: "in-process []int{2,0} fails closed", extra: map[string]interface{}{ExtraTransactionVersions: []int{2, 0}}, wantErr: true},
		{name: "JSON-decoded [1,0] selects v1", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{float64(1), float64(0)}}, want: v1},
		{name: "unknown version 2 fails closed", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{float64(2), float64(1), float64(0)}}, wantErr: true},
		{name: "in-process []int{0} selects v0", extra: map[string]interface{}{ExtraTransactionVersions: []int{0}}, want: v0},
		{name: "in-process []interface{}{0} selects v0", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{0}}, want: v0},
		{name: "advertised value selects v1", extra: map[string]interface{}{ExtraTransactionVersions: AdvertisedTransactionVersions}, want: v1},
		{name: "[\"legacy\"] alone is unsupported: clients never build legacy", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{"legacy"}}, wantErr: true},
		{name: "[1] alone selects v1", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{float64(1)}}, want: v1},
		{name: "[] is unsupported", extra: map[string]interface{}{ExtraTransactionVersions: []interface{}{}}, wantErr: true},
		{name: "in-process []int{1} selects v1", extra: map[string]interface{}{ExtraTransactionVersions: []int{1}}, want: v1},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			version, err := ResolveTransactionVersion(test.extra)
			if test.wantErr {
				require.Error(t, err)
				assert.True(t, strings.HasPrefix(err.Error(), ErrUnsupportedTransactionVersion), err.Error())
				return
			}
			require.NoError(t, err)
			assert.Equal(t, test.want, version)
		})
	}
}

func TestResolveTransactionVersionForNarrowsClientSet(t *testing.T) {
	both := map[string]interface{}{ExtraTransactionVersions: []interface{}{float64(0), float64(1)}}

	version, err := ResolveTransactionVersionFor(both, []int{0})
	require.NoError(t, err)
	assert.Equal(t, solana.MessageVersionV0, version, "a v0-only signer builds v0 even when v1 is advertised")

	version, err = ResolveTransactionVersionFor(both, nil)
	require.NoError(t, err)
	assert.Equal(t, solana.MessageVersionV1, version, "nil keeps the default set")

	_, err = ResolveTransactionVersionFor(map[string]interface{}{ExtraTransactionVersions: []int{1}}, []int{0})
	require.Error(t, err)
	assert.True(t, strings.HasPrefix(err.Error(), ErrUnsupportedTransactionVersion), err.Error())

	_, err = ResolveTransactionVersionFor(both, []int{0, 2})
	require.Error(t, err, "client sets other than 0/1 are rejected")
	assert.True(t, strings.HasPrefix(err.Error(), ErrUnsupportedTransactionVersion), err.Error())
}

// Unknown version prefixes must be surfaced so verifiers can refuse them
// rather than run v0-shaped checks against a future format.
func TestDecodeTransactionRejectsUnknownMessageVersions(t *testing.T) {
	payer := solana.NewWallet()
	tx, err := solana.NewTransactionBuilder().
		SetRecentBlockHash(solana.Hash(solana.SystemProgramID)).
		SetFeePayer(payer.PublicKey()).
		AddInstruction(solana.NewInstruction(solana.MemoProgramID, solana.AccountMetaSlice{}, []byte("x"))).
		Build()
	require.NoError(t, err)
	tx.Message.SetVersion(solana.MessageVersionV0)
	_, err = tx.Sign(func(key solana.PublicKey) *solana.PrivateKey {
		if key.Equals(payer.PublicKey()) {
			return &payer.PrivateKey
		}
		return nil
	})
	require.NoError(t, err)

	raw, err := tx.MarshalBinary()
	require.NoError(t, err)
	// Wire layout: compact signature count (1 byte here), signatures, message.
	versionOffset := 1 + 64*len(tx.Signatures)
	require.Equal(t, byte(0x80), raw[versionOffset], "v0 prefix expected before tampering")
	raw[versionOffset] = 0x82

	_, err = DecodeTransaction(base64.StdEncoding.EncodeToString(raw))
	require.ErrorContains(t, err, "unsupported message version: 2")
}

func TestParseAmountRejectsUint64Overflow(t *testing.T) {
	amount, err := ParseAmount("18446744073709.551615", 6)
	require.NoError(t, err)
	assert.Equal(t, uint64(18446744073709551615), amount)

	for _, input := range []string{"18446744073710", "18446744073709.551616"} {
		_, err := ParseAmount(input, 6)
		require.ErrorContains(t, err, "overflows uint64", input)
	}

	// 10^20 does not fit uint64; the float64 scale used to wrap it silently.
	_, err = ParseAmount("1", 20)
	require.ErrorContains(t, err, "overflows uint64")

	// Representable amounts with more than 19 decimals still parse.
	amount, err = ParseAmount("0.00000000000000000001", 20)
	require.NoError(t, err)
	assert.Equal(t, uint64(1), amount)

	_, err = ParseAmount("0.99999999999999999999", 20)
	require.ErrorContains(t, err, "overflows uint64")

	amount, err = ParseAmount("0.1", 20)
	require.NoError(t, err)
	assert.Equal(t, uint64(10_000_000_000_000_000_000), amount)

	_, err = ParseAmount("1", -1)
	require.ErrorContains(t, err, "invalid decimals")
}

func TestParseAmountValidatesFullFractionalPart(t *testing.T) {
	cases := []struct {
		input    string
		decimals int
	}{
		{"1.000000abc", 6},
		{"1.12x", 1},
		{"1.5-", 0},
		{"0.1 2", 6},
	}
	for _, tc := range cases {
		_, err := ParseAmount(tc.input, tc.decimals)
		require.ErrorContains(t, err, "invalid decimal part", tc.input)
	}

	// Valid digits past the token decimals are still truncated.
	amount, err := ParseAmount("1.1234567", 6)
	require.NoError(t, err)
	assert.Equal(t, uint64(1_123_456), amount)

	// With zero decimals the whole fraction is truncated.
	amount, err = ParseAmount("1.5", 0)
	require.NoError(t, err)
	assert.Equal(t, uint64(1), amount)
}

func TestParseAmountBoundsDecimals(t *testing.T) {
	amount, err := ParseAmount("0", maxDecimals)
	require.NoError(t, err)
	assert.Equal(t, uint64(0), amount)

	for _, decimals := range []int{maxDecimals + 1, math.MaxInt} {
		_, err := ParseAmount("0.1", decimals)
		require.ErrorContains(t, err, "invalid decimals")
	}
}

func TestFormatAmountExactPastNineteenDecimals(t *testing.T) {
	assert.Equal(t, "0.00000000000000000001", FormatAmount(1, 20))
	assert.Equal(t, "0.1", FormatAmount(10_000_000_000_000_000_000, 20))
	assert.Equal(t, "0.18446744073709551615", FormatAmount(math.MaxUint64, 20))
	assert.Equal(t, "18446744073709.551615", FormatAmount(math.MaxUint64, 6))
	assert.Equal(t, "18446744073709551615", FormatAmount(math.MaxUint64, 0))
	assert.Equal(t, "1.5", FormatAmount(1_500_000, 6))
	assert.Equal(t, "0.000001", FormatAmount(1, 6))
	assert.Equal(t, "0", FormatAmount(0, 20))
}

func TestParseFormatAmountRoundTrip(t *testing.T) {
	amounts := []uint64{1, 7, 10, 1_500_000, 123_456_789, math.MaxUint64}
	for decimals := 0; decimals <= 30; decimals++ {
		for _, amount := range amounts {
			formatted := FormatAmount(amount, decimals)
			parsed, err := ParseAmount(formatted, decimals)
			require.NoError(t, err, "decimals=%d amount=%d", decimals, amount)
			assert.Equal(t, amount, parsed, "decimals=%d formatted=%s", decimals, formatted)
		}
	}
}
