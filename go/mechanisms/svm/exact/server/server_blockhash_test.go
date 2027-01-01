package server

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm"
	"github.com/x402-foundation/x402/go/v2/types"
)

const testBlockhash = "5Tx8F3jgSHx21CbtjwmdaKPLM5tWmreWAnPrbqHomSJF"

func mockBlockhashRPC(t *testing.T, failure map[string]interface{}) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Method string      `json:"method"`
			ID     interface{} `json:"id"`
		}
		if !assert.NoError(t, json.NewDecoder(r.Body).Decode(&req)) {
			return
		}
		assert.Equal(t, "getLatestBlockhash", req.Method)
		w.Header().Set("Content-Type", "application/json")
		if failure != nil {
			reply := maps.Clone(failure)
			reply["jsonrpc"] = "2.0"
			reply["id"] = req.ID
			assert.NoError(t, json.NewEncoder(w).Encode(reply))
			return
		}

		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"result": map[string]interface{}{
				"context": map[string]interface{}{"slot": 1234},
				"value": map[string]interface{}{
					"blockhash":            testBlockhash,
					"lastValidBlockHeight": 12345678,
				},
			},
		})
	}
}

func TestEnhancePaymentRequirementsRecentBlockhash(t *testing.T) {
	baseRequirements := func() types.PaymentRequirements {
		return types.PaymentRequirements{
			Scheme:            "exact",
			Network:           "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
			Asset:             "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
			Amount:            "100000",
			PayTo:             "GsbwXfJraMomNxBcjK7xK2xQx5MQgQUF2k3wEX2Q9z3w",
			MaxTimeoutSeconds: 300,
			Extra:             map[string]interface{}{"memo": "pi_3abc123def456"},
		}
	}
	supportedKind := types.SupportedKind{
		X402Version: 2,
		Scheme:      "exact",
		Network:     "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
		Extra:       map[string]interface{}{"feePayer": "FeePay3r1111111111111111111111111111111111"},
	}

	t.Run("embeds blockhash fields when RPC is configured", func(t *testing.T) {
		rpcServer := httptest.NewServer(mockBlockhashRPC(t, nil))
		defer rpcServer.Close()

		server := NewExactSvmScheme(&svm.ServerConfig{RPCURL: rpcServer.URL})
		requirements, err := server.EnhancePaymentRequirements(
			context.Background(),
			baseRequirements(),
			supportedKind,
			nil,
		)
		require.NoError(t, err)

		assert.Equal(t, supportedKind.Extra["feePayer"], requirements.Extra["feePayer"])
		assert.Equal(t, "pi_3abc123def456", requirements.Extra["memo"])
		assert.Equal(t, testBlockhash, requirements.Extra["recentBlockhash"])
		assert.Equal(t, "12345678", requirements.Extra["lastValidBlockHeight"])
	})

	t.Run("omits blockhash fields without RPC config", func(t *testing.T) {
		server := NewExactSvmScheme()
		requirements, err := server.EnhancePaymentRequirements(
			context.Background(),
			baseRequirements(),
			supportedKind,
			nil,
		)
		require.NoError(t, err)

		assert.Equal(t, supportedKind.Extra["feePayer"], requirements.Extra["feePayer"])
		assert.NotContains(t, requirements.Extra, "recentBlockhash")
		assert.NotContains(t, requirements.Extra, "lastValidBlockHeight")
	})

	for _, tc := range []struct {
		name     string
		response map[string]interface{}
	}{
		{"RPC error", map[string]interface{}{
			"error": map[string]interface{}{"code": -32000, "message": "blockhash unavailable"},
		}},
		{"null result", map[string]interface{}{"result": nil}},
		{"null value", map[string]interface{}{"result": map[string]interface{}{"value": nil}}},
	} {
		t.Run("drops previous hints on "+tc.name, func(t *testing.T) {
			rpcServer := httptest.NewServer(mockBlockhashRPC(t, tc.response))
			defer rpcServer.Close()

			server := NewExactSvmScheme(&svm.ServerConfig{RPCURL: rpcServer.URL})
			input := baseRequirements()
			input.Extra["recentBlockhash"] = testBlockhash
			input.Extra["lastValidBlockHeight"] = "12345"
			original := maps.Clone(input.Extra)

			got, err := server.EnhancePaymentRequirements(context.Background(), input, supportedKind, nil)
			require.NoError(t, err)
			assert.Equal(t, original, input.Extra)
			assert.Equal(t, map[string]interface{}{
				"memo":     original["memo"],
				"feePayer": supportedKind.Extra["feePayer"],
			}, got.Extra)
		})
	}
}

func TestEnhancePaymentRequirementsRejectsUnsupportedNetwork(t *testing.T) {
	server := NewExactSvmScheme()
	requirements := types.PaymentRequirements{
		Scheme:            "exact",
		Network:           "solana:fake",
		Asset:             "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
		Amount:            "100000",
		PayTo:             "GsbwXfJraMomNxBcjK7xK2xQx5MQgQUF2k3wEX2Q9z3w",
		MaxTimeoutSeconds: 300,
	}
	supportedKind := types.SupportedKind{
		X402Version: 2,
		Scheme:      "exact",
		Network:     "solana:fake",
		Extra:       map[string]interface{}{"feePayer": "FeePay3r1111111111111111111111111111111111"},
	}

	_, err := server.EnhancePaymentRequirements(context.Background(), requirements, supportedKind, nil)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unsupported Solana network")
}

func TestFindMatchingRequirements_StaleBlockhash(t *testing.T) {
	network := "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
	scheme := NewExactSvmScheme()
	server := x402.Newx402ResourceServer(x402.WithSchemeServer(x402.Network(network), scheme))

	req := types.PaymentRequirements{
		Scheme:            svm.SchemeExact,
		Network:           network,
		Amount:            "100000",
		Asset:             "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
		PayTo:             "GsbwXfJraMomNxBcjK7xK2xQx5MQgQUF2k3wEX2Q9z3w",
		MaxTimeoutSeconds: 300,
		Extra: map[string]interface{}{
			"feePayer":             "FeePay3r1111111111111111111111111111111111",
			"recentBlockhash":      "freshBlockhash",
			"lastValidBlockHeight": "200",
		},
	}

	t.Run("matches when only dynamic blockhash fields differ", func(t *testing.T) {
		payload := types.PaymentPayload{
			X402Version: 2,
			Accepted: types.PaymentRequirements{
				Scheme:            req.Scheme,
				Network:           req.Network,
				Amount:            req.Amount,
				Asset:             req.Asset,
				PayTo:             req.PayTo,
				MaxTimeoutSeconds: req.MaxTimeoutSeconds,
				Extra: map[string]interface{}{
					"feePayer":             "FeePay3r1111111111111111111111111111111111",
					"recentBlockhash":      "staleBlockhash",
					"lastValidBlockHeight": "100",
				},
			},
		}
		matched := server.FindMatchingRequirements([]types.PaymentRequirements{req}, payload)
		require.NotNil(t, matched, "expected match when only dynamic extras differ")
	})

	t.Run("does not match when a static extra field differs", func(t *testing.T) {
		payload := types.PaymentPayload{
			X402Version: 2,
			Accepted: types.PaymentRequirements{
				Scheme:            req.Scheme,
				Network:           req.Network,
				Amount:            req.Amount,
				Asset:             req.Asset,
				PayTo:             req.PayTo,
				MaxTimeoutSeconds: req.MaxTimeoutSeconds,
				Extra: map[string]interface{}{
					"feePayer":             "OtherPay3r111111111111111111111111111111111",
					"recentBlockhash":      "staleBlockhash",
					"lastValidBlockHeight": "100",
				},
			},
		}
		matched := server.FindMatchingRequirements([]types.PaymentRequirements{req}, payload)
		assert.Nil(t, matched, "expected no match when static extra differs")
	})
}
