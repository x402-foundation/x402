// Package chainstate holds Casper RPC helpers shared by the exact and upto
// facilitators. It returns plain Go errors and knows nothing about x402 error
// codes.
package chainstate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/make-software/casper-go-sdk/v2/casper"
	"github.com/make-software/casper-go-sdk/v2/rpc"
	caspertypes "github.com/make-software/casper-go-sdk/v2/types"
	"github.com/make-software/casper-go-sdk/v2/types/clvalue"
	"github.com/make-software/casper-go-sdk/v2/types/clvalue/cltype"
	"github.com/make-software/casper-go-sdk/v2/types/key"
)

var (
	// ErrNotContractPackage means the queried hash is not a contract package.
	ErrNotContractPackage = errors.New("not a contract package")
	// ErrNoActiveVersion means the package has no enabled version usable at the block's protocol major.
	ErrNoActiveVersion = errors.New("package has no enabled version for the current or an earlier protocol")
	// ErrContractMissing means the active version's hash does not resolve to a contract.
	ErrContractMissing = errors.New("active version is not a contract")
	// ErrInvalidBlock means the latest block lacks a valid state root, timestamp, or protocol version.
	ErrInvalidBlock = errors.New("latest block is missing valid state, timestamp, or protocol version")
)

// Block is the validated chain head used as a single consistent snapshot.
type Block struct {
	StateRoot     string
	ChainTime     uint64 // floor(ms/1000)
	ProtocolMajor uint16
}

// LatestBlock reads the chain head and validates its state root, timestamp,
// and protocol version.
func LatestBlock(ctx context.Context, client casper.RPCClient) (Block, error) {
	res, err := client.GetLatestBlock(ctx)
	if err != nil {
		return Block{}, fmt.Errorf("read latest block: %w", err)
	}
	chainTime := time.Time(res.Block.Timestamp)
	major, err := strconv.ParseUint(strings.Split(res.Block.ProtocolVersion, ".")[0], 10, 16)
	if err != nil || major == 0 || chainTime.IsZero() || res.Block.StateRootHash == (key.Hash{}) {
		return Block{}, ErrInvalidBlock
	}
	return Block{
		StateRoot:     res.Block.StateRootHash.String(),
		ChainTime:     uint64(chainTime.Unix()),
		ProtocolMajor: uint16(major),
	}, nil
}

// ActiveContract resolves a contract package hash to its active contract at
// the block's state root. Missing-package and missing-version conditions are
// reported with ErrNotContractPackage, ErrNoActiveVersion, and ErrContractMissing.
func ActiveContract(ctx context.Context, client casper.RPCClient, b Block, packageHash string) (*caspertypes.Contract, error) {
	stateRoot := b.StateRoot
	packageResult, err := client.QueryGlobalStateByStateHash(ctx, &stateRoot, "hash-"+packageHash, []string{})
	if err != nil {
		return nil, fmt.Errorf("read token package: %w", err)
	}
	contractPackage := packageResult.StoredValue.ContractPackage
	if contractPackage == nil {
		return nil, ErrNotContractPackage
	}
	version, ok := ActiveContractVersion(contractPackage, b.ProtocolMajor)
	if !ok {
		return nil, ErrNoActiveVersion
	}
	contractResult, err := client.QueryGlobalStateByStateHash(ctx, &stateRoot, "hash-"+version.Hash.String(), []string{})
	if err != nil {
		return nil, fmt.Errorf("read active token contract: %w", err)
	}
	if contractResult.StoredValue.Contract == nil {
		return nil, ErrContractMissing
	}
	return contractResult.StoredValue.Contract, nil
}

// ActiveContractVersion picks the highest enabled version whose protocol major
// does not exceed protocolMajor.
func ActiveContractVersion(contractPackage *caspertypes.ContractPackage, protocolMajor uint16) (caspertypes.ContractVersion, bool) {
	var latest caspertypes.ContractVersion
	found := false
	for _, version := range contractPackage.Versions {
		if version.ProtocolVersionMajor > protocolMajor || version.Version == 0 || version.Hash.Hash == (key.Hash{}) {
			continue
		}
		disabled := false
		for _, disabledVersion := range contractPackage.DisabledVersions {
			if disabledVersion == (caspertypes.ContractVersionKey{int(version.ProtocolVersionMajor), int(version.Version)}) {
				disabled = true
				break
			}
		}
		if disabled {
			continue
		}
		if !found || version.ProtocolVersionMajor > latest.ProtocolVersionMajor ||
			(version.ProtocolVersionMajor == latest.ProtocolVersionMajor && version.Version > latest.Version) {
			latest, found = version, true
		}
	}
	return latest, found
}

// DictionaryURef returns the URef of a named-key dictionary on the contract.
func DictionaryURef(contract *caspertypes.Contract, name string) (string, error) {
	named, err := contract.NamedKeys.Find(name)
	if err != nil || named.URef == nil {
		return "", fmt.Errorf("contract is missing the %s dictionary URef", name)
	}
	return named.URef.String(), nil
}

// DictionaryItemMissing recognizes the explicit missing-value response, never a
// missing dictionary seed, unavailable state root, timeout, or malformed
// response. The URef has already been resolved from the active contract at this
// state root.
func DictionaryItemMissing(err error) bool {
	var rpcErr *rpc.RpcError
	if !errors.As(err, &rpcErr) || rpcErr.Code != -32003 {
		return false
	}
	var detail string
	if json.Unmarshal(rpcErr.Data, &detail) != nil {
		return false
	}
	return detail == "value was not found in the global state" || strings.HasPrefix(detail, "ValueNotFound(")
}

// CLValueOf decodes a stored CLValue, requiring the expected type and
// canonical bytes.
func CLValueOf(argument *caspertypes.Argument, expected cltype.CLType) (clvalue.CLValue, error) {
	if argument == nil {
		return clvalue.CLValue{}, errors.New("missing CLValue")
	}
	value, err := argument.Value()
	if err != nil {
		return clvalue.CLValue{}, err
	}
	// Compare serialized types: composite CLTypes such as List are pointers.
	if !bytes.Equal(value.GetType().Bytes(), expected.Bytes()) {
		return clvalue.CLValue{}, errors.New("unexpected CLValue type")
	}
	raw, err := argument.Raw()
	if err != nil || !bytes.Equal(raw.Bytes, value.Bytes()) {
		return clvalue.CLValue{}, errors.New("noncanonical CLValue bytes")
	}
	return value, nil
}

// CLListU8 builds a List<U8> CLValue from raw bytes.
func CLListU8(b []byte) clvalue.CLValue {
	elements := make([]clvalue.CLValue, 0, len(b))
	for _, v := range b {
		ui8 := clvalue.UInt8(v)
		elements = append(elements, clvalue.CLValue{Type: cltype.UInt8, UI8: &ui8})
	}
	clType := cltype.NewList(cltype.UInt8)
	return clvalue.CLValue{
		Type: clType,
		List: &clvalue.List{Type: clType, Elements: elements},
	}
}
