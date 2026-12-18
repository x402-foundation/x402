package facilitator

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"math/big"
	"net/http"
	"strconv"

	"github.com/make-software/casper-go-sdk/v2/casper"
	caspertypes "github.com/make-software/casper-go-sdk/v2/types"
	"github.com/make-software/casper-go-sdk/v2/types/clvalue/cltype"
	"github.com/make-software/casper-go-sdk/v2/types/key"
	"golang.org/x/crypto/blake2b"

	x402 "github.com/x402-foundation/x402/go/v2"
	casperMechanism "github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper/internal/chainstate"
	x402types "github.com/x402-foundation/x402/go/v2/types"
)

// validateTargetedPreflight reads one block's state so contract, balance, nonce,
// and authorization time checks cannot accidentally use different snapshots.
func (f *ExactCasperScheme) validateTargetedPreflight(
	ctx context.Context,
	p *casperMechanism.ExactCasperPayload,
	requirements x402types.PaymentRequirements,
	networkCfg casperMechanism.NetworkConfig,
) error {
	fail := func(reason, message string) error {
		return x402.NewVerifyError(reason, p.Authorization.From, message)
	}
	client := casper.NewRPCClient(casper.NewRPCHandler(networkCfg.RPCURL, http.DefaultClient))
	block, err := chainstate.LatestBlock(ctx, client)
	if err != nil {
		return fail(ErrPreflightFailed, err.Error())
	}
	// Verify has already parsed these values, but the chain time must also obey
	// CEP-3009's strict bounds; the facilitator's wall clock is not authoritative.
	validAfter, _ := strconv.ParseUint(p.Authorization.ValidAfter, 10, 64)
	validBefore, _ := strconv.ParseUint(p.Authorization.ValidBefore, 10, 64)
	chainNow := block.ChainTime
	if chainNow <= validAfter {
		return fail(ErrNotYetValid, "authorization is not yet valid at current chain time")
	}
	if chainNow >= validBefore {
		return fail(ErrExpired, "authorization has expired at current chain time")
	}

	stateRoot := block.StateRoot
	contract, err := chainstate.ActiveContract(ctx, client, block, requirements.Asset)
	switch {
	case errors.Is(err, chainstate.ErrNotContractPackage):
		return fail(ErrUnsupportedAsset, "asset is not a contract package")
	case errors.Is(err, chainstate.ErrNoActiveVersion):
		return fail(ErrUnsupportedAsset, "token package has no enabled version for the current or an earlier protocol")
	case errors.Is(err, chainstate.ErrContractMissing):
		return fail(ErrUnsupportedAsset, "active token contract does not support transfer_with_authorization")
	case err != nil:
		return fail(ErrPreflightFailed, err.Error())
	}
	if !supportsAuthorization(contract) {
		return fail(ErrUnsupportedAsset, "active token contract does not support transfer_with_authorization")
	}
	balancesURef, err := chainstate.DictionaryURef(contract, "balances")
	if err != nil {
		return fail(ErrUnsupportedAsset, "token contract is missing the balances dictionary URef")
	}
	usedNoncesURef, err := chainstate.DictionaryURef(contract, "used_nonces")
	if err != nil {
		return fail(ErrUnsupportedAsset, "token contract is missing the used_nonces dictionary URef")
	}
	payerKey, err := hex.DecodeString(p.Authorization.From)
	if err != nil || len(payerKey) != 33 || payerKey[0] != key.TypeIDAccount {
		return fail(ErrInvalidPayer, "payer must be a serialized account Key")
	}
	// CEP-18 balance keys are base64(serialized Key), including its variant tag.
	balanceResult, err := client.GetDictionaryItem(ctx, &stateRoot, balancesURef, base64.StdEncoding.EncodeToString(payerKey))
	if err != nil {
		if chainstate.DictionaryItemMissing(err) {
			return fail(ErrInsufficientBalance, "payer has no token balance")
		}
		return fail(ErrPreflightFailed, "read payer balance: "+err.Error())
	}
	balance, err := chainstate.CLValueOf(balanceResult.StoredValue.CLValue, cltype.UInt256)
	if err != nil || balance.UI256 == nil || balance.UI256.Value().BitLen() > 256 {
		return fail(ErrPreflightFailed, "balance dictionary did not return a valid U256")
	}
	amount, ok := new(big.Int).SetString(p.Authorization.Value, 10)
	if !ok || balance.UI256.Value().Cmp(amount) < 0 {
		return fail(ErrInsufficientBalance, "payer token balance is less than the authorized amount")
	}
	nonce, err := hex.DecodeString(p.Authorization.Nonce)
	if err != nil || len(nonce) != 32 {
		return fail(ErrInvalidSignature, "nonce must contain 32 bytes")
	}
	// CEP-3009: hex(blake2b256(Key::to_bytes() || Bytes::to_bytes())).
	// Casper Bytes includes a little-endian u32 length before the nonce bytes.
	nonceInput := make([]byte, 0, len(payerKey)+4+len(nonce))
	nonceInput = append(nonceInput, payerKey...)
	nonceInput = binary.LittleEndian.AppendUint32(nonceInput, uint32(len(nonce)))
	nonceInput = append(nonceInput, nonce...)
	nonceHash := blake2b.Sum256(nonceInput)
	nonceResult, err := client.GetDictionaryItem(ctx, &stateRoot, usedNoncesURef, hex.EncodeToString(nonceHash[:]))
	if err != nil {
		if chainstate.DictionaryItemMissing(err) {
			return nil // CEP-3009 defines a missing entry as an unused nonce.
		}
		return fail(ErrPreflightFailed, "read authorization nonce: "+err.Error())
	}
	used, err := chainstate.CLValueOf(nonceResult.StoredValue.CLValue, cltype.Bool)
	if err != nil || used.Bool == nil {
		return fail(ErrPreflightFailed, "used_nonces dictionary did not return a valid Bool")
	}
	if used.Bool.Value() {
		return fail(ErrAuthorizationUsed, "authorization nonce has been consumed or canceled")
	}
	return nil
}

func supportsAuthorization(contract *caspertypes.Contract) bool {
	for _, entryPoint := range contract.EntryPoints {
		if entryPoint.Name == "transfer_with_authorization" || entryPoint.EntryPoint.Name == "transfer_with_authorization" {
			return true
		}
	}
	return false
}
