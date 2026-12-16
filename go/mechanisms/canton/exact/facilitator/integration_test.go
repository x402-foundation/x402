package facilitator

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/server"
	"github.com/x402-foundation/x402/go/v2/types"
)

// flow is the server's enhanced requirements and the payer's signed inline
// payload for the Canton Coin fixture, as JSON a facilitator receives.
type flow struct {
	requirements types.PaymentRequirements
	payload      types.PaymentPayload
	reqJSON      []byte
	payloadJSON  []byte
}

func buildFlow(t *testing.T, raw []byte) flow {
	t.Helper()
	supported := types.SupportedKind{
		X402Version: 2,
		Scheme:      canton.SchemeExact,
		Network:     network,
		Extra:       map[string]interface{}{"feePayer": fac, "synchronizerId": syncID},
	}
	base := types.PaymentRequirements{
		Scheme:            canton.SchemeExact,
		Network:           network,
		Amount:            "100000000",
		Asset:             "CC",
		PayTo:             cantex,
		MaxTimeoutSeconds: 60,
		Extra: map[string]interface{}{
			"instrumentId":         map[string]interface{}{"admin": dso, "id": "Amulet"},
			"executeBeforeSeconds": 120,
		},
	}
	req, err := server.NewExactCantonScheme().EnhancePaymentRequirements(context.Background(), base, supported, nil)
	require.NoError(t, err)
	require.Equal(t, fac, req.Extra["feePayer"])
	require.Equal(t, syncID, req.Extra["synchronizerId"])
	require.Equal(t, canton.TransferMethod, req.Extra["assetTransferMethod"])

	// What the client signs: the hash recomputed from these bytes, signed by the payer.
	inline, err := canton.EncodeInlinePaymentPayload(raw, canton.SignedPrepared{
		PreparedTxHashHex:    strings.Repeat("ab", 32),
		SignatureB64:         base64.StdEncoding.EncodeToString([]byte(strings.Repeat("\x03", 64))),
		HashingSchemeVersion: canton.HashingSchemeVersionV2,
	})
	require.NoError(t, err)
	payload := types.PaymentPayload{X402Version: 2, Accepted: req, Payload: inline.ToMap()}

	reqJSON, err := json.Marshal(req)
	require.NoError(t, err)
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)
	return flow{requirements: req, payload: payload, reqJSON: reqJSON, payloadJSON: payloadJSON}
}

func TestIntegrationCantonCoin(t *testing.T) {
	raw := readFixture(t, fxCC)
	now := preparedAt(t, raw)
	f := buildFlow(t, raw)
	ctx := context.Background()

	t.Run("the facilitator verifies and settles what the client built", func(t *testing.T) {
		signer := newStub()
		signer.verify = func(canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
			return canton.VerifySignatureResult{Verified: true, PreparedTxHashHex: strings.Repeat("cd", 32)}, nil
		}
		scheme := newScheme(signer, Config{SynchronizerID: syncID}, at(now))
		facilitator := x402.Newx402Facilitator().Register([]x402.Network{network}, scheme)

		verify, err := facilitator.Verify(ctx, f.payloadJSON, f.reqJSON)
		require.NoError(t, err)
		require.True(t, verify.IsValid)
		require.Equal(t, ccSender, verify.Payer)

		settled, err := facilitator.Settle(ctx, f.payloadJSON, f.reqJSON)
		require.NoError(t, err)
		require.True(t, settled.Success)
		require.Equal(t, "1220-settled", settled.Transaction)
		require.Equal(t, x402.Network(network), settled.Network)
		require.Equal(t, []string{"x402-settle-" + strings.Repeat("cd", 32)}, signer.executed)
	})

	// An execute that may have committed but whose outcome was not read is not
	// a rejection: answering execute_failed would invite the payer to pay
	// again, so settle answers settlement_pending and reconciles on retry.
	t.Run("an unknown execute outcome is settlement_pending", func(t *testing.T) {
		signer := newStub()
		signer.execute = unknownOutcome(0, false)
		facilitator := x402.Newx402Facilitator().Register([]x402.Network{network}, newScheme(signer, Config{SynchronizerID: syncID}, at(now)))
		_, err := facilitator.Settle(ctx, f.payloadJSON, f.reqJSON)
		var se *x402.SettleError
		require.True(t, errors.As(err, &se))
		require.Equal(t, x402.ErrSettlementPending, se.ErrorReason)
		require.Equal(t, strings.Repeat("ab", 32), se.Transaction)
	})

	t.Run("a definite execute rejection is the retryable execute failure", func(t *testing.T) {
		signer := newStub()
		signer.execute = refusedWith(errors.New("SUBMISSION_FAILED: rejected"))
		facilitator := x402.Newx402Facilitator().Register([]x402.Network{network}, newScheme(signer, Config{SynchronizerID: syncID}, at(now)))
		_, err := facilitator.Settle(ctx, f.payloadJSON, f.reqJSON)
		var se *x402.SettleError
		require.True(t, errors.As(err, &se))
		require.Equal(t, canton.ErrExecuteFailed, se.ErrorReason)
		require.Empty(t, se.Transaction)
	})
}

func TestIntegrationRegistration(t *testing.T) {
	t.Run("advertises the exact registered network in /supported", func(t *testing.T) {
		scheme := NewExactCantonScheme(newStub(), Config{Networks: []x402.Network{network}, SynchronizerID: syncID})
		supported := x402.Newx402Facilitator().Register([]x402.Network{network}, scheme).GetSupported()
		require.Len(t, supported.Kinds, 1)
		require.Equal(t, network, supported.Kinds[0].Network)
		require.Equal(t, map[string]interface{}{"feePayer": fac, "synchronizerId": syncID}, supported.Kinds[0].Extra)
		require.Equal(t, []string{fac}, supported.Signers["canton:*"])
	})

	t.Run("rejects requirements on a network the scheme does not serve", func(t *testing.T) {
		raw := readFixture(t, fxCC)
		f := buildFlow(t, raw)
		scheme := newScheme(newStub(), Config{Networks: []x402.Network{canton.CantonDevnetCAIP2}, SynchronizerID: syncID}, at(preparedAt(t, raw)))
		reason, _ := verifyReason(t, scheme, f.payload, f.requirements)
		require.Equal(t, canton.ErrInvalidNetwork, reason)
	})
}
