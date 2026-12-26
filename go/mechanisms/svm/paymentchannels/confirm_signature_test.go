package paymentchannels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	solana "github.com/gagliardetto/solana-go"
	"github.com/gagliardetto/solana-go/rpc"
	"github.com/stretchr/testify/require"

	svm "github.com/x402-foundation/x402/go/v2/mechanisms/svm"
)

// signatureStatusServer answers getSignatureStatuses with one status per poll and repeats the last one.
func signatureStatusServer(t *testing.T, polls *int, statuses ...map[string]any) *rpc.Client {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ID any `json:"id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		status := statuses[min(*polls, len(statuses)-1)]
		*polls++
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      body.ID,
			"result":  map[string]any{"context": map[string]any{"slot": 1}, "value": []any{status}},
		})
	}))
	t.Cleanup(server.Close)
	return rpc.New(server.URL)
}

func TestConfirmSignatureOnchainFailure(t *testing.T) {
	execErr := map[string]any{"InstructionError": []any{0, map[string]any{"Custom": 1}}}
	failedAtProcessed := map[string]any{"slot": 7, "confirmationStatus": "processed", "err": execErr}
	failedAtConfirmed := map[string]any{"slot": 7, "confirmationStatus": "confirmed", "err": execErr}
	failedAtFinalized := map[string]any{"slot": 7, "confirmationStatus": "finalized", "err": execErr}
	confirmed := map[string]any{"slot": 8, "confirmationStatus": "confirmed", "err": nil}
	signature := solana.Signature{9}

	t.Run("a failure at processed that is dropped does not end the wait", func(t *testing.T) {
		polls := 0
		client := signatureStatusServer(t, &polls, failedAtProcessed, confirmed)
		require.NoError(t, ConfirmSignature(context.Background(), client, signature, 5*time.Second, false))
		require.Equal(t, 2, polls)
	})

	t.Run("a failure at processed is reported once it is confirmed", func(t *testing.T) {
		polls := 0
		client := signatureStatusServer(t, &polls, failedAtProcessed, failedAtConfirmed)
		var failure *svm.TransactionOnchainFailureError
		require.ErrorAs(t, ConfirmSignature(context.Background(), client, signature, 5*time.Second, false), &failure)
		require.Equal(t, 2, polls)
	})

	t.Run("a failure that never passes processed is a timeout, not a terminal failure", func(t *testing.T) {
		polls := 0
		client := signatureStatusServer(t, &polls, failedAtProcessed)
		err := ConfirmSignature(context.Background(), client, signature, 0, false)
		var timeout *SettlementConfirmationTimeoutError
		require.ErrorAs(t, err, &timeout)
		require.Equal(t, signature.String(), timeout.Signature)
	})

	for _, status := range []map[string]any{failedAtConfirmed, failedAtFinalized} {
		t.Run("a failure at "+status["confirmationStatus"].(string)+" is terminal on the first poll", func(t *testing.T) {
			polls := 0
			client := signatureStatusServer(t, &polls, status)
			var failure *svm.TransactionOnchainFailureError
			require.ErrorAs(t, ConfirmSignature(context.Background(), client, signature, 5*time.Second, false), &failure)
			require.Contains(t, failure.Message, signature.String())
			require.Equal(t, 1, polls)
		})
	}
}
