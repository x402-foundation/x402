package paymentchannels

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	solana "github.com/gagliardetto/solana-go"
	"github.com/gagliardetto/solana-go/rpc"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/svm"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels/generated"
)

func TestDistributionHashMatchesProgramPreimage(t *testing.T) {
	recipient := solana.MustPublicKeyFromBase58("11111111111111111111111111111112")

	hash, err := GetChannelDistributionHash([]Split{{Recipient: recipient.String(), BPS: BasisPointsDenominator}})
	require.NoError(t, err)

	// sha256(u32le(1) || recipient || u16le(10000))
	preimage := append(u32LE(1), recipient.Bytes()...)
	preimage = append(preimage, u16LE(BasisPointsDenominator)...)
	assert.Equal(t, sha256.Sum256(preimage), hash)
}

// TestDistributionHashMatchesTheCrossLanguageGolden pins the same two-recipient
// vector the TypeScript SDK asserts, so a preimage that drifts from the program
// (or from the other SDK) fails here rather than onchain at distribute.
func TestDistributionHashMatchesTheCrossLanguageGolden(t *testing.T) {
	recipientOne := solana.PublicKeyFromBytes(bytes.Repeat([]byte{1}, 32))
	recipientTwo := solana.PublicKeyFromBytes(bytes.Repeat([]byte{2}, 32))

	hash, err := GetChannelDistributionHash([]Split{
		{Recipient: recipientOne.String(), BPS: 7_500},
		{Recipient: recipientTwo.String(), BPS: 2_500},
	})
	require.NoError(t, err)

	assert.Equal(t, [32]byte{
		0x54, 0xc8, 0x97, 0x55, 0x87, 0x75, 0x0e, 0x88, 0x21, 0xe9, 0x3f, 0x5d, 0x4a, 0xf6, 0x07,
		0xd2, 0x0d, 0x55, 0xa5, 0x8b, 0xa1, 0xb9, 0xa4, 0xb4, 0x9f, 0x72, 0xa5, 0x42, 0xed, 0x87,
		0x4a, 0x3f,
	}, hash)
}

func TestFetchAndVerifyOpenChannelDoesNotRetryInvalidState(t *testing.T) {
	channelID := testKeypair(t).PublicKey()
	payer := testKeypair(t).PublicKey()
	data := make([]byte, ChannelAccountSize)
	data[0] = uint8(generated.AccountDiscriminator_Channel)
	data[3] = byte(generated.ChannelStatus_Sealed)
	copy(data[ChannelPayerOffset:ChannelPayerOffset+32], payer.Bytes())

	rpcClient := &staticChannelRPC{data: data}
	_, err := FetchAndVerifyOpenChannel(t.Context(), rpcClient, channelID, ExpectedOpenChannel{
		Payer: payer.String(),
	}, ChannelReadPolicy{})
	require.ErrorContains(t, err, "is not open")
	assert.Equal(t, 1, rpcClient.calls)
}

func TestChannelExistsReportsPresence(t *testing.T) {
	channelID := testKeypair(t).PublicKey()
	missing := &staticChannelRPC{}
	exists, err := ChannelExists(t.Context(), missing, channelID)
	require.NoError(t, err)
	assert.False(t, exists)

	present := &staticChannelRPC{data: []byte{1}}
	exists, err = ChannelExists(t.Context(), present, channelID)
	require.NoError(t, err)
	assert.True(t, exists)
}

func TestReclaimComputeUnitLimitStaysWithinTheTransactionCeiling(t *testing.T) {
	assert.Equal(t, uint32(30_000), ReclaimComputeUnitLimit(1))
	assert.Equal(t, uint32(65_000), ReclaimComputeUnitLimit(8))
	assert.Equal(t, maxTransactionComputeUnits, ReclaimComputeUnitLimit(1_000_000))
}

func TestBroadcastOpenReportsTheSignatureBeforeConfirmation(t *testing.T) {
	feePayer := testKeypair(t).PublicKey()
	signer := &recordingChannelSigner{sent: solana.Signature{9}}
	var events []string
	wire := unsignedMemoTransaction(t, feePayer)

	got, err := BroadcastOpen(t.Context(), signer, feePayer, svm.SolanaDevnetCAIP2, wire, ChannelBroadcastHooks{
		OnBroadcast: func(signature string) error {
			events = append(events, "broadcast:"+signature)
			return nil
		},
	})
	require.NoError(t, err)
	assert.Equal(t, signer.sent.String(), got)
	assert.Equal(t, []string{"broadcast:" + signer.sent.String()}, events)
	assert.Equal(t, 1, signer.confirms)
}

func TestBroadcastOpenCarriesAnUnconfirmedSignature(t *testing.T) {
	feePayer := testKeypair(t).PublicKey()
	signer := &recordingChannelSigner{sent: solana.Signature{9}, confirmErr: errors.New("timeout")}
	_, err := BroadcastOpen(t.Context(), signer, feePayer, svm.SolanaDevnetCAIP2, unsignedMemoTransaction(t, feePayer), ChannelBroadcastHooks{})
	var confirmErr *ChannelBroadcastConfirmationError
	require.ErrorAs(t, err, &confirmErr)
	assert.Equal(t, signer.sent.String(), confirmErr.Signature)
}

func TestSubmitChannelTransactionSimulatesThenConfirms(t *testing.T) {
	feePayer := testKeypair(t).PublicKey()
	signer := &recordingChannelSigner{sent: solana.Signature{4}}
	var broadcast string
	got, err := SubmitChannelTransactionWithSigner(
		t.Context(), signer, signer, feePayer, svm.SolanaDevnetCAIP2,
		[]solana.Instruction{memoInstruction("settle")},
		SubmitSettleOptions{OnBroadcast: func(signature string) error {
			broadcast = signature
			return nil
		}},
	)
	require.NoError(t, err)
	assert.Equal(t, signer.sent.String(), got)
	assert.Equal(t, 1, signer.simulations)
	assert.Equal(t, signer.sent.String(), broadcast)
	assert.Equal(t, 1, signer.confirms)
}

func TestSubmitChannelTransactionDoesNotBroadcastWhenPreparationFails(t *testing.T) {
	feePayer := testKeypair(t).PublicKey()
	signer := &recordingChannelSigner{}
	_, err := SubmitChannelTransactionWithSigner(
		t.Context(), signer, signer, feePayer, svm.SolanaDevnetCAIP2,
		[]solana.Instruction{memoInstruction("settle")},
		SubmitSettleOptions{OnPrepared: func(string, string) error {
			return errors.New("storage unavailable")
		}},
	)
	require.ErrorContains(t, err, "storage unavailable")
	assert.Equal(t, 0, signer.sends)
}

func TestSubmitChannelTransactionWrapsSimulationFailure(t *testing.T) {
	feePayer := testKeypair(t).PublicKey()
	signer := &recordingChannelSigner{simErr: errors.New("bad simulation")}
	_, err := SubmitChannelTransactionWithSigner(
		t.Context(), signer, signer, feePayer, svm.SolanaDevnetCAIP2,
		[]solana.Instruction{memoInstruction("settle")},
		SubmitSettleOptions{},
	)
	var simErr *ChannelSimulationError
	require.ErrorAs(t, err, &simErr)
	assert.Equal(t, 0, signer.sends)
}

func TestSubmitChannelTransactionBuildsTheConfiguredFacilitatorVersion(t *testing.T) {
	tests := []struct {
		name    string
		version int
		want    solana.MessageVersion
	}{
		{"zero value is v0", 0, solana.MessageVersionV0},
		{"explicit v0", FacilitatorTransactionVersion0, solana.MessageVersionV0},
		{"explicit v1", FacilitatorTransactionVersion1, solana.MessageVersionV1},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			feePayer := testKeypair(t).PublicKey()
			signer := &recordingChannelSigner{sent: solana.Signature{4}}
			_, err := SubmitChannelTransactionWithSigner(
				t.Context(), signer, signer, feePayer, svm.SolanaDevnetCAIP2,
				[]solana.Instruction{memoInstruction("settle")},
				SubmitSettleOptions{FacilitatorTransactionVersion: test.version},
			)
			require.NoError(t, err)
			require.Len(t, signer.sentTxs, 1)
			assert.Equal(t, test.want, signer.sentTxs[0].Message.GetVersion())
		})
	}
}

func TestSubmitChannelTransactionRejectsAnUnsupportedFacilitatorVersion(t *testing.T) {
	feePayer := testKeypair(t).PublicKey()
	signer := &recordingChannelSigner{}
	_, err := SubmitChannelTransactionWithSigner(
		t.Context(), signer, signer, feePayer, svm.SolanaDevnetCAIP2,
		[]solana.Instruction{memoInstruction("settle")},
		SubmitSettleOptions{FacilitatorTransactionVersion: 2},
	)
	require.ErrorContains(t, err, "unsupported facilitator transaction version 2")
	assert.Equal(t, 0, signer.sends)
}

type staticChannelRPC struct {
	data  []byte
	calls int
}

func (s *staticChannelRPC) GetAccountInfo(
	context.Context, solana.PublicKey, *rpc.GetAccountInfoOpts,
) (*rpc.GetAccountInfoResult, error) {
	s.calls++
	if s.data == nil {
		return nil, rpc.ErrNotFound
	}
	return &rpc.GetAccountInfoResult{Value: &rpc.Account{Data: rpc.DataBytesOrJSONFromBytes(s.data)}}, nil
}

type recordingChannelSigner struct {
	sent        solana.Signature
	sentTxs     []*solana.Transaction
	simErr      error
	confirmErr  error
	simulations int
	sends       int
	confirms    int
}

func (s *recordingChannelSigner) GetAddresses(context.Context, string) []solana.PublicKey {
	return nil
}

func (s *recordingChannelSigner) SignTransaction(context.Context, *solana.Transaction, solana.PublicKey, string) error {
	return nil
}

func (s *recordingChannelSigner) SimulateTransaction(context.Context, *solana.Transaction, string, *svm.FacilitatorSimulateTransactionOptions) error {
	s.simulations++
	return s.simErr
}

func (s *recordingChannelSigner) SendTransaction(_ context.Context, tx *solana.Transaction, _ string) (solana.Signature, error) {
	s.sends++
	s.sentTxs = append(s.sentTxs, tx)
	return s.sent, nil
}

func (s *recordingChannelSigner) ConfirmTransaction(context.Context, solana.Signature, string) error {
	s.confirms++
	return s.confirmErr
}

func (s *recordingChannelSigner) GetLatestBlockhash(context.Context, string) (solana.Hash, uint64, error) {
	return solana.Hash{1}, 1, nil
}

func unsignedMemoTransaction(t *testing.T, feePayer solana.PublicKey) string {
	t.Helper()
	tx, err := solana.NewTransactionBuilder().
		SetRecentBlockHash(solana.Hash{1}).
		SetFeePayer(feePayer).
		AddInstruction(memoInstruction("open")).
		Build()
	require.NoError(t, err)
	tx.Message.SetVersion(solana.MessageVersionV0)
	tx.Signatures = make([]solana.Signature, tx.Message.Header.NumRequiredSignatures)
	return encodeTransaction(t, tx)
}

func TestAssertComputeUnitPriceWithinCap(t *testing.T) {
	u := func(v uint64) *uint64 { return &v }
	tests := []struct {
		name    string
		price   *uint64
		cap     *uint64
		wantErr bool
	}{
		{name: "unset price under the default", cap: u(svm.DefaultComputeUnitPriceMicrolamports)},
		{name: "unset price with no cap"},
		{name: "unset price is checked as the default", cap: u(0), wantErr: true},
		{name: "price at the cap", price: u(2_000), cap: u(2_000)},
		{name: "price above the cap", price: u(2_001), cap: u(2_000), wantErr: true},
		{name: "zero price under any cap", price: u(0), cap: u(0)},
		{name: "price at the spec ceiling with no cap", price: u(MaxComputeUnitPriceMicroLamports)},
		{name: "price above the spec ceiling with no cap", price: u(MaxComputeUnitPriceMicroLamports + 1), wantErr: true},
		{name: "a cap above the spec ceiling is clamped", price: u(MaxComputeUnitPriceMicroLamports + 1), cap: u(MaxComputeUnitPriceMicroLamports * 2), wantErr: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := AssertComputeUnitPriceWithinCap(test.price, test.cap)
			if test.wantErr {
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
		})
	}
}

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
