// Package canton implements the Canton Network `exact` scheme: the payer signs a
// CIP-56 TransferFactory_Transfer and carries it inline in the payment payload,
// so any facilitator can relay it.
package canton

const (
	// SchemeExact is the scheme identifier.
	SchemeExact = "exact"

	// CAIP-2 network identifiers. Canton names the tier; the Global
	// Synchronizer travels in extra.synchronizerId.
	CantonMainnetCAIP2 = "canton:mainnet"
	CantonTestnetCAIP2 = "canton:testnet"
	CantonDevnetCAIP2  = "canton:devnet"

	// CAIPFamily matches every Canton network.
	CAIPFamily = "canton:*"

	// TransferMethod is the only settlement method: a token-standard
	// TransferFactory_Transfer relayed in one transaction.
	TransferMethod = "transfer-factory"

	// Canton hashing schemes. Only V2 is verified; an absent version means V2.
	HashingSchemeVersionV1      = "HASHING_SCHEME_VERSION_V1"
	HashingSchemeVersionV2      = "HASHING_SCHEME_VERSION_V2"
	DefaultHashingSchemeVersion = HashingSchemeVersionV2

	// Canton Coin asset names and its ledger precision: 1 CC = 1e10 atomic units.
	CantonCoinSymbol       = "CC"
	CantonCoinAlias        = "canton-coin"
	CantonCoinInstrumentID = "Amulet"
	CantonCoinDecimals     = 10

	// Inline payload limits. The two gzip caps are the scheme's recommended values.
	DefaultMaxCompressedBytes   = 8 * 1024
	DefaultMaxDecompressedBytes = 64 * 1024
	MaxSignatureB64Chars        = 256
	MaxPreparedTxHashChars      = 128
)
