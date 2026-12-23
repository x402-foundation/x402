package svm

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"math/big"
	"regexp"
	"strconv"
	"strings"

	bin "github.com/gagliardetto/binary"
	solana "github.com/gagliardetto/solana-go"
	"github.com/gagliardetto/solana-go/programs/token"
	"github.com/gagliardetto/solana-go/rpc"

	"github.com/x402-foundation/x402/go/v2/types"
)

var (
	// Solana address regex (base58, 32-44 characters)
	solanaAddressRegex = regexp.MustCompile(`^[1-9A-HJ-NP-Za-km-z]{32,44}$`)
)

// NormalizeNetwork converts V1 network names to CAIP-2 format
func NormalizeNetwork(network string) (string, error) {
	if strings.Contains(network, ":") {
		switch network {
		case SolanaMainnetCAIP2, SolanaDevnetCAIP2, SolanaTestnetCAIP2:
			return network, nil
		default:
			return "", fmt.Errorf("unsupported Solana network: %s", network)
		}
	}

	caip2Network, ok := V1ToV2NetworkMap[network]
	if !ok {
		return "", fmt.Errorf("unsupported Solana network: %s", network)
	}

	return caip2Network, nil
}

// GetNetworkConfig returns transport endpoints for a supported Solana network.
func GetNetworkConfig(network string) (*NetworkConfig, error) {
	caip2Network, err := NormalizeNetwork(network)
	if err != nil {
		return nil, err
	}

	config, ok := NetworkConfigs[caip2Network]
	if !ok {
		return nil, fmt.Errorf("no configuration for network: %s", network)
	}
	return &config, nil
}

// GetAssetInfo returns information about an asset on a network
func GetAssetInfo(network string, assetSymbolOrAddress string) (*AssetInfo, error) {
	if found := FindDefaultAsset(assetSymbolOrAddress, network); found != nil {
		return defaultAssetToAssetInfo(found), nil
	}

	// Check if it's a valid Solana address (mint address)
	if ValidateSolanaAddress(assetSymbolOrAddress) {
		// Unknown token - return basic info with default decimals
		return &AssetInfo{
			Address:  assetSymbolOrAddress,
			Symbol:   "UNKNOWN",
			Decimals: 9, // Solana default decimals
		}, nil
	}

	info, err := GetDefaultAsset(network, "")
	if err != nil {
		return nil, err
	}
	return defaultAssetToAssetInfo(info), nil
}

// stablecoinNetworkKey maps a network identifier to its mint lookup key.
func stablecoinNetworkKey(network string) (string, error) {
	caip2Network, err := NormalizeNetwork(network)
	if err != nil {
		return "", err
	}

	switch caip2Network {
	case SolanaMainnetCAIP2:
		return networkKeyMainnet, nil
	case SolanaDevnetCAIP2:
		return networkKeyDevnet, nil
	case SolanaTestnetCAIP2:
		return networkKeyTestnet, nil
	default:
		return "", fmt.Errorf("unsupported network: %s", network)
	}
}

// GetStablecoinAddress returns the mint for a supported stablecoin on a network.
// Stablecoins without a devnet/testnet mint fall back to their mainnet mint.
func GetStablecoinAddress(symbol string, network string) (string, error) {
	key, err := stablecoinNetworkKey(network)
	if err != nil {
		return "", err
	}

	mints, ok := StablecoinMints[strings.ToUpper(symbol)]
	if !ok {
		return "", fmt.Errorf("unsupported stablecoin: %s", symbol)
	}
	if address, ok := mints[key]; ok {
		return address, nil
	}
	if address, ok := mints[networkKeyMainnet]; ok {
		return address, nil
	}
	return "", fmt.Errorf("no %s address configured for network: %s", symbol, network)
}

// ResolveStablecoinMint resolves a stablecoin symbol to a mint address. SOL
// returns false, and unrecognized values are returned unchanged.
func ResolveStablecoinMint(currency string, network string) (string, bool) {
	normalized := strings.ToUpper(currency)
	if normalized == "SOL" {
		return "", false
	}
	if _, ok := StablecoinMints[normalized]; ok {
		address, err := GetStablecoinAddress(normalized, network)
		if err != nil {
			return currency, true
		}
		return address, true
	}
	return currency, true
}

// GetStablecoinSymbol returns the supported stablecoin symbol for a symbol or a
// known mint address.
func GetStablecoinSymbol(currency string) (string, bool) {
	normalized := strings.ToUpper(currency)
	if _, ok := StablecoinMints[normalized]; ok {
		return normalized, true
	}

	for symbol, mints := range StablecoinMints {
		for _, mint := range mints {
			if mint == currency {
				return symbol, true
			}
		}
	}
	return "", false
}

// GetStablecoinTokenProgram returns the token program owning a supported
// stablecoin's mint. Unrecognized values default to SPL Token, whose mints
// cannot be told apart from unknown ones without an RPC round-trip.
func GetStablecoinTokenProgram(currency string, network string) string {
	resolved, ok := ResolveStablecoinMint(currency, network)
	if !ok {
		resolved = currency
	}
	symbol, ok := GetStablecoinSymbol(resolved)
	if !ok {
		return TokenProgramAddress
	}
	if program, ok := StablecoinTokenPrograms[symbol]; ok {
		return program
	}
	return TokenProgramAddress
}

// ValidateSolanaAddress checks if a string is a valid Solana address
func ValidateSolanaAddress(address string) bool {
	if !solanaAddressRegex.MatchString(address) {
		return false
	}

	// Try to parse as PublicKey
	_, err := solana.PublicKeyFromBase58(address)
	return err == nil
}

// maxDecimals bounds the decimals ParseAmount accepts; SPL mint decimals is a u8.
const maxDecimals = 255

// ParseAmount converts a decimal string amount to token smallest units
func ParseAmount(amount string, decimals int) (uint64, error) {
	if decimals < 0 || decimals > maxDecimals {
		return 0, fmt.Errorf("invalid decimals: %d", decimals)
	}

	// Remove any whitespace
	amount = strings.TrimSpace(amount)

	// Parse the decimal amount
	parts := strings.Split(amount, ".")
	if len(parts) > 2 {
		return 0, fmt.Errorf("invalid amount format: %s", amount)
	}

	// Parse integer part
	intPart, err := strconv.ParseUint(parts[0], 10, 64)
	if err != nil {
		return 0, fmt.Errorf("invalid integer part: %s", parts[0])
	}

	// Handle decimal part (digits past the token decimals are truncated)
	decPart := new(big.Int)
	if len(parts) == 2 && parts[1] != "" {
		// Validate every fractional digit before any of them is truncated
		decStr := parts[1]
		if strings.Trim(decStr, "0123456789") != "" {
			return 0, fmt.Errorf("invalid decimal part: %s", parts[1])
		}

		// Pad or truncate decimal part to match token decimals
		if len(decStr) > decimals {
			decStr = decStr[:decimals]
		} else {
			decStr += strings.Repeat("0", decimals-len(decStr))
		}

		if decStr != "" {
			decPart.SetString(decStr, 10)
		}
	}

	// Calculate total in smallest unit with exact integer arithmetic; a
	// float64 scale such as math.Pow10(20) is already out of uint64 range.
	multiplier := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil)
	result := new(big.Int).Mul(new(big.Int).SetUint64(intPart), multiplier)
	result.Add(result, decPart)
	if !result.IsUint64() {
		return 0, fmt.Errorf("amount overflows uint64: %s", amount)
	}

	return result.Uint64(), nil
}

// FormatAmount converts an amount in smallest units to a decimal string
func FormatAmount(amount uint64, decimals int) string {
	if amount == 0 {
		return "0"
	}

	// Place the decimal point in the digit string instead of dividing by
	// 10^decimals, which does not fit uint64 past 19 decimals.
	digits := strconv.FormatUint(amount, 10)
	if decimals <= 0 {
		return digits
	}
	if len(digits) <= decimals {
		digits = strings.Repeat("0", decimals-len(digits)+1) + digits
	}
	intStr := digits[:len(digits)-decimals]

	// Remove trailing zeros
	decStr := strings.TrimRight(digits[len(digits)-decimals:], "0")

	if decStr == "" {
		return intStr
	}

	return intStr + "." + decStr
}

// MessageHash returns a stable, immutable cache key for a transaction by hashing its
// message bytes. The fee-payer signature (slot 0) is mutable — the facilitator
// overwrites it before broadcast — so keying on the full wire bytes would let an
// attacker bypass deduplication by randomizing those bytes. The message is what
// every signer commits to, so its hash uniquely and immutably identifies a payment.
func MessageHash(tx *solana.Transaction) (string, error) {
	msgBytes, err := tx.Message.MarshalBinary()
	if err != nil {
		return "", fmt.Errorf("failed to serialize transaction message: %w", err)
	}
	hash := sha256.Sum256(msgBytes)
	return base64.StdEncoding.EncodeToString(hash[:]), nil
}

// DecodeTransaction decodes a base64 encoded Solana transaction
func DecodeTransaction(base64Tx string) (*solana.Transaction, error) {
	// Decode base64
	txBytes, err := base64.StdEncoding.DecodeString(base64Tx)
	if err != nil {
		return nil, fmt.Errorf("failed to decode base64 transaction: %w", err)
	}

	// Deserialize transaction
	tx, err := solana.TransactionFromDecoder(bin.NewBinDecoder(txBytes))
	if err != nil {
		return nil, fmt.Errorf("failed to deserialize transaction: %w", err)
	}

	return tx, nil
}

// ErrUnsupportedTransactionVersion is the verify/settle reason returned when a
// client-supplied transaction uses a message version the SVM schemes do not
// accept. Every scheme shares this code so operators see one reason across
// exact, upto and payment-channels regardless of which verifier rejected it.
const ErrUnsupportedTransactionVersion = "unsupported_transaction_version"

// ExtraTransactionVersions is the PaymentRequirements.Extra key (copied by the
// server from the facilitator's /supported extra) that lists the transaction
// message versions the facilitator accepts, as the integers 0 and/or 1 (never
// Wallet Standard's "legacy").
const ExtraTransactionVersions = "transactionVersions"

// AdvertisedTransactionVersions is the value facilitators publish as
// extra.transactionVersions in /supported: version 0 and version 1
// (SIMD-0385). Legacy messages are still accepted for backward compatibility
// (see IsAcceptedTransactionVersion) but are deprecated and never offered to
// clients.
var AdvertisedTransactionVersions = []int{0, 1}

// ClientSupportedTransactionVersions lists message versions this client can
// construct. Negotiation selects the highest value shared with the
// facilitator's advertised set. A client whose signer cannot sign version 1
// narrows this per scheme with ClientConfig.TransactionVersions.
var ClientSupportedTransactionVersions = []int{0, 1}

// IsAcceptedTransactionVersion reports whether a decoded message version is one
// the SVM verifiers know how to police. This is an allowlist of legacy, v0 and
// v1, not a comparison against a maximum: every acceptance check derives its
// sponsorship policy from version-specific structure (compute budget arrives as
// ComputeBudget instructions on legacy and v0, but as an inline message config
// on transaction v1), so an unmodelled version must be rejected before any
// instruction-scanning check can pass vacuously.
func IsAcceptedTransactionVersion(version solana.MessageVersion) bool {
	return version == solana.MessageVersionLegacy ||
		version == solana.MessageVersionV0 ||
		version == solana.MessageVersionV1
}

// ResolveTransactionVersion picks the message version a client must build from
// requirements.Extra["transactionVersions"]. It selects the highest version
// shared by the facilitator advertisement and ClientSupportedTransactionVersions.
// An absent field means the facilitator predates advertisement and accepts v0.
func ResolveTransactionVersion(extra map[string]interface{}) (solana.MessageVersion, error) {
	return ResolveTransactionVersionFor(extra, nil)
}

// ResolveTransactionVersionFor is ResolveTransactionVersion with the client's
// supported set narrowed to supported (for a signer that cannot sign every
// version). A nil or empty supported set means ClientSupportedTransactionVersions.
func ResolveTransactionVersionFor(extra map[string]interface{}, supported []int) (solana.MessageVersion, error) {
	if len(supported) == 0 {
		supported = ClientSupportedTransactionVersions
	}
	for _, version := range supported {
		if version != 0 && version != 1 {
			return 0, fmt.Errorf("%s: client transactionVersions entries must be 0 or 1, got %d", ErrUnsupportedTransactionVersion, version)
		}
	}
	selected, err := selectTransactionVersion(extra, supported)
	if err != nil {
		return 0, err
	}
	return messageVersionForWire(selected)
}

// messageVersionForWire maps a wire version number to solana-go's
// MessageVersion. The two do not line up (MessageVersionLegacy is 0,
// MessageVersionV0 is 1 and MessageVersionV1 is 2), and SetVersion panics on a
// value solana-go does not model, so every buildable version is mapped
// explicitly.
func messageVersionForWire(version int) (solana.MessageVersion, error) {
	switch version {
	case 0:
		return solana.MessageVersionV0, nil
	case 1:
		return solana.MessageVersionV1, nil
	default:
		return 0, fmt.Errorf("%s: this client cannot build transaction version %d", ErrUnsupportedTransactionVersion, version)
	}
}

// WireTransactionVersion maps solana-go's MessageVersion back to the wire
// version number used in errors and logs (-1 for legacy).
func WireTransactionVersion(version solana.MessageVersion) int {
	return int(version) - 1
}

// selectTransactionVersion returns the highest wire version shared by the
// advertisement in extra and the client's supported set.
func selectTransactionVersion(extra map[string]interface{}, supported []int) (int, error) {
	raw := interface{}([]int{0})
	if extra != nil {
		if value, ok := extra[ExtraTransactionVersions]; ok {
			raw = value
		}
	}
	// The field holds only the integers 0 and 1. Any other entry, including
	// Wallet Standard's "legacy" or a stringified version, invalidates the
	// whole field rather than being skipped.
	var entries []interface{}
	switch typed := raw.(type) {
	case []interface{}:
		entries = typed
	// Typed slices appear when the requirements were built in-process
	// rather than decoded from JSON.
	case []int:
		for _, v := range typed {
			entries = append(entries, v)
		}
	case []float64:
		for _, v := range typed {
			entries = append(entries, v)
		}
	default:
		return 0, fmt.Errorf("%s: transactionVersions must be an array, got %T", ErrUnsupportedTransactionVersion, raw)
	}
	advertised := make([]int, 0, len(entries))
	for _, entry := range entries {
		version, ok := transactionVersionEntry(entry)
		if !ok {
			return 0, fmt.Errorf("%s: transactionVersions entries must be the integers 0 or 1, got %v (%T)", ErrUnsupportedTransactionVersion, entry, entry)
		}
		advertised = append(advertised, version)
	}
	selected := -1
	for _, version := range supported {
		for _, offered := range advertised {
			if version == offered && version > selected {
				selected = version
			}
		}
	}
	if selected >= 0 {
		return selected, nil
	}
	return 0, fmt.Errorf("%s: facilitator accepts none of the transaction versions this client can build: %v", ErrUnsupportedTransactionVersion, raw)
}

// transactionVersionEntry reports whether entry is the integer 0 or 1. JSON
// decoding yields float64, so an integral float64 is accepted.
func transactionVersionEntry(entry interface{}) (int, bool) {
	switch v := entry.(type) {
	case float64:
		if v == 0 || v == 1 {
			return int(v), true
		}
	case int:
		if v == 0 || v == 1 {
			return v, true
		}
	case int64:
		if v == 0 || v == 1 {
			return int(v), true
		}
	}
	return 0, false
}

// GetTokenPayerFromTransaction extracts the token payer (owner) address from a transaction
// This looks for the TransferChecked instruction and returns the owner/authority address
func GetTokenPayerFromTransaction(tx *solana.Transaction) (string, error) {
	if tx == nil || tx.Message.Instructions == nil {
		return "", fmt.Errorf("invalid transaction: nil transaction or instructions")
	}

	// Iterate through instructions to find TransferChecked
	for _, inst := range tx.Message.Instructions {
		programID, err := tx.Message.Program(inst.ProgramIDIndex)
		if err != nil {
			continue
		}

		// Check if this is a token program instruction
		if programID == solana.TokenProgramID || programID == solana.Token2022ProgramID {
			// Decode the instruction
			accounts, err := inst.ResolveInstructionAccounts(&tx.Message)
			if err != nil {
				continue
			}

			decoded, err := token.DecodeInstruction(accounts, inst.Data)
			if err != nil {
				continue
			}

			// Check if it's a TransferChecked instruction
			if _, ok := decoded.Impl.(*token.TransferChecked); ok {
				// The owner/authority is the 4th account (index 3)
				if len(accounts) >= 4 {
					return accounts[3].PublicKey.String(), nil
				}
			}
		}
	}

	return "", fmt.Errorf("no TransferChecked instruction found in transaction")
}

// ResolveBlockhash prefers extra.recentBlockhash. A missing or malformed hint
// is fetched from rpc at finalized commitment.
func ResolveBlockhash(ctx context.Context, rpcClient *rpc.Client, requirements types.PaymentRequirements) (solana.Hash, error) {
	if hint, ok := requirements.Extra["recentBlockhash"].(string); ok && hint != "" {
		if blockhash, err := solana.HashFromBase58(hint); err == nil {
			return blockhash, nil
		}
	}
	latest, err := rpcClient.GetLatestBlockhash(ctx, rpc.CommitmentFinalized)
	if err != nil {
		return solana.Hash{}, fmt.Errorf("failed to get latest blockhash: %w", err)
	}
	return latest.Value.Blockhash, nil
}

// ResolveOpenSlot prefers extra.recentSlot. A missing or malformed hint is
// fetched from rpc at finalized commitment.
func ResolveOpenSlot(ctx context.Context, rpcClient *rpc.Client, requirements types.PaymentRequirements) (uint64, error) {
	if slot, ok := parseHintUint64(requirements.Extra["recentSlot"]); ok {
		return slot, nil
	}
	slot, err := rpcClient.GetSlot(ctx, rpc.CommitmentFinalized)
	if err != nil {
		return 0, fmt.Errorf("failed to get slot: %w", err)
	}
	return slot, nil
}

func parseHintUint64(value any) (uint64, bool) {
	switch typed := value.(type) {
	case float64:
		if typed < 0 || typed != float64(uint64(typed)) {
			return 0, false
		}
		return uint64(typed), true
	case int:
		if typed < 0 {
			return 0, false
		}
		return uint64(typed), true
	case int64:
		if typed < 0 {
			return 0, false
		}
		return uint64(typed), true
	case uint64:
		return typed, true
	case string:
		parsed, err := strconv.ParseUint(typed, 10, 64)
		if err != nil {
			return 0, false
		}
		return parsed, true
	default:
		return 0, false
	}
}

// CreateRPCClient dials rpcURL, or the network's default endpoint when rpcURL is empty.
func CreateRPCClient(network, rpcURL string) (*rpc.Client, error) {
	if rpcURL != "" {
		return rpc.New(rpcURL), nil
	}
	config, err := GetNetworkConfig(network)
	if err != nil {
		return nil, err
	}
	return rpc.New(config.RPCURL), nil
}

// EncodeTransaction encodes a Solana transaction to base64
func EncodeTransaction(tx *solana.Transaction) (string, error) {
	// Serialize transaction
	txBytes, err := tx.MarshalBinary()
	if err != nil {
		return "", fmt.Errorf("failed to serialize transaction: %w", err)
	}

	// Encode to base64
	return base64.StdEncoding.EncodeToString(txBytes), nil
}
