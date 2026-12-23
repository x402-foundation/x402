package facilitator

import (
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/make-software/casper-go-sdk/v2/rpc"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper/internal/chainstate"
)

const (
	stateRoot       = "1111111111111111111111111111111111111111111111111111111111111111"
	permit2Contract = "2222222222222222222222222222222222222222222222222222222222222222"
	tokenContract   = "3333333333333333333333333333333333333333333333333333333333333333"
	stateAsset      = "aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788"
	stateSeed       = "uref-7777777777777777777777777777777777777777777777777777777777777777-007"
	nonceSeed       = "uref-4444444444444444444444444444444444444444444444444444444444444444-007"
	allowanceSeed   = "uref-5555555555555555555555555555555555555555555555555555555555555555-007"
	balanceSeed     = "uref-6666666666666666666666666666666666666666666666666666666666666666-007"
)

var stateContracts = casper.UptoContracts{
	Permit2Package: "d1549567f9fda00fd55ea3679a6014cd4c1e1fab20088b96189fb51ca1b99e30",
	ProxyPackage:   "d81c118c879d7977eccd505b2bdb5cad793170302ec13493dbbe81a92bd97e2d",
}

type stateFixture struct {
	url             string
	mu              sync.Mutex
	block           json.RawMessage
	permit2Package  json.RawMessage
	permit2Contract json.RawMessage
	tokenPackage    json.RawMessage
	tokenContract   json.RawMessage
	nonce           json.RawMessage
	paused          json.RawMessage
	allowance       json.RawMessage
	balance         json.RawMessage
	errors          map[string]*rpc.RpcError
	calls           []string
	keys            map[string]string
}

func packageJSON(contractHash string) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"ContractPackage":{"versions":[{"contract_hash":"%s","contract_version":1,"protocol_version_major":2}],"disabled_versions":[]}}`, contractHash))
}

func contractJSON(packageHash string, namedKeys map[string]string) json.RawMessage {
	entries := make([]string, 0, len(namedKeys))
	for name, k := range namedKeys {
		entries = append(entries, fmt.Sprintf(`{"name":"%s","key":"%s"}`, name, k))
	}
	return json.RawMessage(fmt.Sprintf(`{"Contract":{"contract_package_hash":"contract-package-%s","entry_points":[],"named_keys":[%s]}}`, packageHash, strings.Join(entries, ",")))
}

func stateBlock(timestamp time.Time) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"api_version":"2.0.0","block":{"hash":"%s","header":{"state_root_hash":"%s","timestamp":"%s","protocol_version":"2.0.0"},"body":{}}}`, stateRoot, stateRoot, timestamp.UTC().Format(time.RFC3339Nano)))
}

func missingItem() *rpc.RpcError {
	return &rpc.RpcError{Code: -32003, Message: "Query failed", Data: json.RawMessage(`"value was not found in the global state"`)}
}

// odraBoolJSON is an Odra state value: List<U8> holding the field's bytes.
func odraBoolJSON(elements string) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"CLValue":{"cl_type":{"List":"U8"},"bytes":"%02x000000%s"}}`, len(elements)/2, elements))
}

func newStateFixture(t *testing.T) *stateFixture {
	t.Helper()
	f := &stateFixture{
		block:           stateBlock(time.Unix(1_800_000_000, 500_000_000)),
		permit2Package:  packageJSON(permit2Contract),
		permit2Contract: contractJSON(stateContracts.Permit2Package, map[string]string{"used_nonces": nonceSeed, "state": stateSeed}),
		tokenPackage:    packageJSON(tokenContract),
		tokenContract:   contractJSON(stateAsset, map[string]string{"allowances": allowanceSeed, "balances": balanceSeed}),
		nonce:           json.RawMessage(`{"CLValue":{"cl_type":"Bool","bytes":"00","parsed":false}}`),
		paused:          odraBoolJSON("00"),
		allowance:       json.RawMessage(`{"CLValue":{"cl_type":"U256","bytes":"0340420f","parsed":"1000000"}}`),
		balance:         json.RawMessage(`{"CLValue":{"cl_type":"U256","bytes":"0380841e","parsed":"2000000"}}`),
		errors:          make(map[string]*rpc.RpcError),
		keys:            make(map[string]string),
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				StateIdentifier struct {
					StateRootHash string `json:"StateRootHash"`
				} `json:"state_identifier"`
				StateRootHash        string `json:"state_root_hash"`
				Key                  string `json:"key"`
				DictionaryIdentifier struct {
					URef struct {
						SeedUref          string `json:"seed_uref"`
						DictionaryItemKey string `json:"dictionary_item_key"`
					} `json:"URef"`
				} `json:"dictionary_identifier"`
			} `json:"params"`
		}
		if !assert.NoError(t, json.NewDecoder(r.Body).Decode(&request)) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		var result json.RawMessage
		stage := request.Method
		switch request.Method {
		case "chain_get_block":
			stage, result = "block", f.block
		case "query_global_state":
			assert.Equal(t, stateRoot, request.Params.StateIdentifier.StateRootHash)
			switch request.Params.Key {
			case "hash-" + stateContracts.Permit2Package:
				stage, result = "permit2Package", f.permit2Package
			case "hash-" + permit2Contract:
				stage, result = "permit2Contract", f.permit2Contract
			case "hash-" + stateAsset:
				stage, result = "tokenPackage", f.tokenPackage
			case "hash-" + tokenContract:
				stage, result = "tokenContract", f.tokenContract
			default:
				t.Errorf("unexpected key %s", request.Params.Key)
			}
		case "state_get_dictionary_item":
			assert.Equal(t, stateRoot, request.Params.StateRootHash)
			identifier := request.Params.DictionaryIdentifier.URef
			switch identifier.SeedUref {
			case nonceSeed:
				stage, result = "nonce", f.nonce
			case stateSeed:
				stage, result = "paused", f.paused
			case allowanceSeed:
				stage, result = "allowance", f.allowance
			case balanceSeed:
				stage, result = "balance", f.balance
			default:
				t.Errorf("unexpected dictionary seed %s", identifier.SeedUref)
			}
			f.keys[stage] = identifier.DictionaryItemKey
		default:
			t.Errorf("unexpected RPC method %s", request.Method)
		}
		f.calls = append(f.calls, stage)
		w.Header().Set("Content-Type", "application/json")
		if err := f.errors[stage]; err != nil {
			assert.NoError(t, json.NewEncoder(w).Encode(struct {
				JSONRPC string          `json:"jsonrpc"`
				ID      json.RawMessage `json:"id"`
				Error   *rpc.RpcError   `json:"error"`
			}{"2.0", request.ID, err}))
			return
		}
		if stage != "block" {
			result = json.RawMessage(`{"stored_value":` + string(result) + `}`)
		}
		assert.NoError(t, json.NewEncoder(w).Encode(struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Result  json.RawMessage `json:"result"`
		}{"2.0", request.ID, result}))
	}))
	t.Cleanup(server.Close)
	f.url = server.URL
	return f
}

var (
	stateOwner = func() [33]byte {
		var o [33]byte
		for i := 1; i < 33; i++ {
			o[i] = 0x77
		}
		return o
	}()
	stateNonce, _ = new(big.Int).SetString("55565645865130469434335311732180976303031322827051106972185107245794792940727", 10)
)

func readFixture(t *testing.T, f *stateFixture) (chainView, error) {
	t.Helper()
	return readChainView(context.Background(), f.url, stateContracts, stateAsset, stateOwner, stateNonce)
}

func TestReadChainView_ReadsOneSnapshot(t *testing.T) {
	f := newStateFixture(t)
	view, err := readFixture(t, f)
	require.NoError(t, err)

	assert.Equal(t, uint64(1_800_000_000), view.ChainTime)
	assert.False(t, view.NonceUsed)
	assert.False(t, view.Paused)
	assert.Equal(t, "1000000", view.Allowance.String())
	assert.Equal(t, "2000000", view.Balance.String())

	f.mu.Lock()
	defer f.mu.Unlock()
	assert.Equal(t, []string{"block", "permit2Package", "permit2Contract", "nonce", "paused", "tokenPackage", "tokenContract", "allowance", "balance"}, f.calls)

	var spender [33]byte
	spender[0] = 0x01
	permit2, err := casper.DecodeContractPackageHash(stateContracts.Permit2Package)
	require.NoError(t, err)
	copy(spender[1:], permit2[:])
	assert.Equal(t, chainstate.Permit2NonceKey(stateOwner, stateNonce), f.keys["nonce"])
	assert.Equal(t, chainstate.Permit2PausedKey, f.keys["paused"])
	assert.Equal(t, chainstate.CEP18AllowanceKey(stateOwner, spender), f.keys["allowance"])
	assert.Equal(t, chainstate.CEP18BalanceKey(stateOwner), f.keys["balance"])
}

func TestReadChainView_Values(t *testing.T) {
	for _, test := range []struct {
		name   string
		change func(*stateFixture)
		check  func(*testing.T, chainView)
	}{
		{"missing used_nonces item is unused", func(f *stateFixture) { f.errors["nonce"] = missingItem() },
			func(t *testing.T, v chainView) { assert.False(t, v.NonceUsed) }},
		{"used nonce", func(f *stateFixture) {
			f.nonce = json.RawMessage(`{"CLValue":{"cl_type":"Bool","bytes":"01","parsed":true}}`)
		}, func(t *testing.T, v chainView) { assert.True(t, v.NonceUsed) }},
		{"missing is_paused item is unpaused", func(f *stateFixture) { f.errors["paused"] = missingItem() },
			func(t *testing.T, v chainView) { assert.False(t, v.Paused) }},
		{"paused", func(f *stateFixture) { f.paused = odraBoolJSON("01") },
			func(t *testing.T, v chainView) { assert.True(t, v.Paused) }},
		{"missing allowance is zero", func(f *stateFixture) { f.errors["allowance"] = missingItem() },
			func(t *testing.T, v chainView) { assert.Equal(t, 0, v.Allowance.Sign()) }},
		{"missing balance is zero", func(f *stateFixture) { f.errors["balance"] = missingItem() },
			func(t *testing.T, v chainView) { assert.Equal(t, 0, v.Balance.Sign()) }},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newStateFixture(t)
			test.change(f)
			view, err := readFixture(t, f)
			require.NoError(t, err)
			test.check(t, view)
		})
	}
}

func TestReadChainView_Errors(t *testing.T) {
	tests := []struct {
		name     string
		change   func(*stateFixture)
		contains string
	}{
		{"wrong nonce type", func(f *stateFixture) {
			f.nonce = json.RawMessage(`{"CLValue":{"cl_type":"U8","bytes":"01"}}`)
		}, "used_nonces"},
		{"is_paused stored as Bool", func(f *stateFixture) {
			f.paused = json.RawMessage(`{"CLValue":{"cl_type":"Bool","bytes":"01"}}`)
		}, "is_paused"},
		{"is_paused empty", func(f *stateFixture) { f.paused = odraBoolJSON("") }, "is_paused"},
		{"is_paused two bytes", func(f *stateFixture) { f.paused = odraBoolJSON("0100") }, "is_paused"},
		{"is_paused not a bool", func(f *stateFixture) { f.paused = odraBoolJSON("02") }, "is_paused"},
		{"permit2 lacks state", func(f *stateFixture) {
			f.permit2Contract = contractJSON(stateContracts.Permit2Package, map[string]string{"used_nonces": nonceSeed})
		}, "permit2"},
		{"is_paused read fails", func(f *stateFixture) {
			f.errors["paused"] = &rpc.RpcError{Code: -32013, Message: "No such state root"}
		}, "is_paused"},
		{"wrong allowance type", func(f *stateFixture) {
			f.allowance = json.RawMessage(`{"CLValue":{"cl_type":"U64","bytes":"40420f0000000000"}}`)
		}, "allowances"},
		{"wrong balance type", func(f *stateFixture) {
			f.balance = json.RawMessage(`{"CLValue":{"cl_type":"Bool","bytes":"01"}}`)
		}, "balances"},
		{"permit2 lacks used_nonces", func(f *stateFixture) {
			f.permit2Contract = contractJSON(stateContracts.Permit2Package, map[string]string{"other": nonceSeed})
		}, "permit2"},
		{"token lacks allowances", func(f *stateFixture) {
			f.tokenContract = contractJSON(stateAsset, map[string]string{"balances": balanceSeed})
		}, "allowances"},
		{"token lacks balances", func(f *stateFixture) {
			f.tokenContract = contractJSON(stateAsset, map[string]string{"allowances": allowanceSeed})
		}, "balances"},
		{"permit2 not a package", func(f *stateFixture) {
			f.permit2Package = json.RawMessage(`{"CLValue":{"cl_type":"Bool","bytes":"00"}}`)
		}, "permit2"},
		{"token not a package", func(f *stateFixture) {
			f.tokenPackage = json.RawMessage(`{"CLValue":{"cl_type":"Bool","bytes":"00"}}`)
		}, "token"},
		{"nonce read fails", func(f *stateFixture) {
			f.errors["nonce"] = &rpc.RpcError{Code: -32013, Message: "No such state root"}
		}, "used_nonces"},
	}
	for _, stage := range []string{"block", "permit2Package", "permit2Contract", "tokenPackage", "tokenContract", "allowance", "balance"} {
		tests = append(tests, struct {
			name     string
			change   func(*stateFixture)
			contains string
		}{stage + " RPC fails", func(f *stateFixture) {
			f.errors[stage] = &rpc.RpcError{Code: -32603, Message: "Internal error"}
		}, ""})
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			f := newStateFixture(t)
			test.change(f)
			_, err := readFixture(t, f)
			require.Error(t, err)
			assert.Contains(t, err.Error(), test.contains)
		})
	}
}

func TestReadChainView_Permit2ErrorsNamePermit2(t *testing.T) {
	f := newStateFixture(t)
	f.errors["permit2Package"] = &rpc.RpcError{Code: -32603, Message: "Internal error"}
	_, err := readFixture(t, f)
	require.Error(t, err)
	assert.True(t, strings.HasPrefix(err.Error(), "permit2: "), err.Error())
}
