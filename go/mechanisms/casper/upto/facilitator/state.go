package facilitator

import (
	"context"
	"fmt"
	"math/big"
	"net/http"

	casperSDK "github.com/make-software/casper-go-sdk/v2/casper"
	"github.com/make-software/casper-go-sdk/v2/types/clvalue"
	"github.com/make-software/casper-go-sdk/v2/types/clvalue/cltype"

	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper/internal/chainstate"
)

// chainView is the chain state Phase 3 checks 5–9 need, read at one state root.
type chainView struct {
	ChainTime uint64
	NonceUsed bool
	Paused    bool
	Allowance *big.Int
	Balance   *big.Int
}

// readChainView reads the latest block once and, at its state root, the
// Permit2 used_nonces entry for (owner, nonce), Permit2's is_paused flag, and
// the token's allowance (owner → Permit2) and balance of owner. Missing
// dictionary items mean an unused nonce, an unpaused Permit2, and a zero
// allowance or balance.
func readChainView(ctx context.Context, rpcURL string, contracts casper.UptoContracts, asset string, owner [33]byte, nonce *big.Int) (chainView, error) {
	client := casperSDK.NewRPCClient(casperSDK.NewRPCHandler(rpcURL, http.DefaultClient))
	block, err := chainstate.LatestBlock(ctx, client)
	if err != nil {
		return chainView{}, err
	}
	view := chainView{ChainTime: block.ChainTime}

	permit2Contract, err := chainstate.ActiveContract(ctx, client, block, contracts.Permit2Package)
	if err != nil {
		return chainView{}, fmt.Errorf("permit2: %w", err)
	}
	usedNonces, err := chainstate.DictionaryURef(permit2Contract, "used_nonces")
	if err != nil {
		return chainView{}, fmt.Errorf("permit2: %w", err)
	}
	used, found, err := readDictionaryItem(ctx, client, block.StateRoot, usedNonces, chainstate.Permit2NonceKey(owner, nonce), cltype.Bool)
	if err != nil {
		return chainView{}, fmt.Errorf("permit2 used_nonces: %w", err)
	}
	if found && used.Bool == nil {
		return chainView{}, fmt.Errorf("permit2 used_nonces: missing Bool value")
	}
	view.NonceUsed = found && used.Bool.Value()

	odraState, err := chainstate.DictionaryURef(permit2Contract, "state")
	if err != nil {
		return chainView{}, fmt.Errorf("permit2: %w", err)
	}
	// Odra stores each state field as List<U8> holding its bytesrepr.
	paused, found, err := readDictionaryItem(ctx, client, block.StateRoot, odraState, chainstate.Permit2PausedKey, cltype.NewList(cltype.UInt8))
	if err != nil {
		return chainView{}, fmt.Errorf("permit2 is_paused: %w", err)
	}
	if found {
		if view.Paused, err = odraBool(paused); err != nil {
			return chainView{}, fmt.Errorf("permit2 is_paused: %w", err)
		}
	}

	tokenContract, err := chainstate.ActiveContract(ctx, client, block, asset)
	if err != nil {
		return chainView{}, fmt.Errorf("token: %w", err)
	}
	allowances, err := chainstate.DictionaryURef(tokenContract, "allowances")
	if err != nil {
		return chainView{}, fmt.Errorf("token: %w", err)
	}
	balances, err := chainstate.DictionaryURef(tokenContract, "balances")
	if err != nil {
		return chainView{}, fmt.Errorf("token: %w", err)
	}

	permit2, err := casper.DecodeContractPackageHash(contracts.Permit2Package)
	if err != nil {
		return chainView{}, fmt.Errorf("permit2 package hash: %w", err)
	}
	// Permit2 pulls the tokens, so the CEP-18 spender is its package as a Key::Hash.
	var spender [33]byte
	spender[0] = 0x01
	copy(spender[1:], permit2[:])

	if view.Allowance, err = readU256(ctx, client, block.StateRoot, allowances, chainstate.CEP18AllowanceKey(owner, spender)); err != nil {
		return chainView{}, fmt.Errorf("token allowances: %w", err)
	}
	if view.Balance, err = readU256(ctx, client, block.StateRoot, balances, chainstate.CEP18BalanceKey(owner)); err != nil {
		return chainView{}, fmt.Errorf("token balances: %w", err)
	}
	return view, nil
}

// odraBool decodes an Odra state value holding a bool: exactly one byte, 0 or 1.
func odraBool(value clvalue.CLValue) (bool, error) {
	if value.List == nil || len(value.List.Elements) != 1 || value.List.Elements[0].UI8 == nil {
		return false, fmt.Errorf("expected one byte")
	}
	switch value.List.Elements[0].UI8.Value() {
	case 0:
		return false, nil
	case 1:
		return true, nil
	default:
		return false, fmt.Errorf("byte is not a bool")
	}
}

// readDictionaryItem reads one dictionary item of the expected type; found is
// false when the node reports the item as absent.
func readDictionaryItem(ctx context.Context, client casperSDK.RPCClient, stateRoot, uref, itemKey string, expected cltype.CLType) (clvalue.CLValue, bool, error) {
	result, err := client.GetDictionaryItem(ctx, &stateRoot, uref, itemKey)
	if err != nil {
		if chainstate.DictionaryItemMissing(err) {
			return clvalue.CLValue{}, false, nil
		}
		return clvalue.CLValue{}, false, err
	}
	value, err := chainstate.CLValueOf(result.StoredValue.CLValue, expected)
	if err != nil {
		return clvalue.CLValue{}, false, err
	}
	return value, true, nil
}

func readU256(ctx context.Context, client casperSDK.RPCClient, stateRoot, uref, itemKey string) (*big.Int, error) {
	value, found, err := readDictionaryItem(ctx, client, stateRoot, uref, itemKey, cltype.UInt256)
	if err != nil {
		return nil, err
	}
	if !found {
		return new(big.Int), nil
	}
	if value.UI256 == nil {
		return nil, fmt.Errorf("missing U256 value")
	}
	return value.UI256.Value(), nil
}
