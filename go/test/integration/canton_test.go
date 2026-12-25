// Package integration_test contains integration tests for the x402 Go SDK.
// This file tests the Canton mechanism end to end: an x402Client prepares and
// signs an inline transfer-factory transfer, an x402ResourceServer asks for it,
// and an x402Facilitator verifies and settles it over a real Canton participant
// and SV Scan. It covers the authorization and upfront flows and makes a REAL
// onchain settlement, so it runs only when the CANTON_* env is set.
package integration_test

import (
	"context"
	"os"
	"testing"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	cantonclient "github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/client"
	cantonfacilitator "github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/facilitator"
	cantonserver "github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/server"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
	cantonsigners "github.com/x402-foundation/x402/go/v2/signers/canton"
	"github.com/x402-foundation/x402/go/v2/types"
)

// cantonEnv holds the live-participant configuration the test reads from env.
type cantonEnv struct {
	participantURL   string
	token            string
	userID           string
	synchronizerID   string
	scanURL          string
	clientParty      string
	clientKey        string
	facilitatorParty string
	payTo            string
	instrumentAdmin  string
	network          string
}

// localCantonFacilitatorClient routes the resource server's verify, settle and
// supported lookups straight to an in-process facilitator.
type localCantonFacilitatorClient struct {
	facilitator *x402.X402Facilitator
}

func (l *localCantonFacilitatorClient) Verify(ctx context.Context, payloadBytes, requirementsBytes []byte) (*x402.VerifyResponse, error) {
	return l.facilitator.Verify(ctx, payloadBytes, requirementsBytes)
}

func (l *localCantonFacilitatorClient) Settle(ctx context.Context, payloadBytes, requirementsBytes []byte) (*x402.SettleResponse, error) {
	return l.facilitator.Settle(ctx, payloadBytes, requirementsBytes)
}

func (l *localCantonFacilitatorClient) GetSupported(_ context.Context) (x402.SupportedResponse, error) {
	return l.facilitator.GetSupported(), nil
}

// TestCantonIntegration runs the full Canton V2 payment flow with real signers.
func TestCantonIntegration(t *testing.T) {
	env := cantonEnv{
		participantURL:   os.Getenv("CANTON_PARTICIPANT_URL"),
		token:            os.Getenv("CANTON_TOKEN"),
		userID:           os.Getenv("CANTON_USER_ID"),
		synchronizerID:   os.Getenv("CANTON_SYNCHRONIZER_ID"),
		scanURL:          os.Getenv("CANTON_SCAN_URL"),
		clientParty:      os.Getenv("CANTON_CLIENT_PARTY"),
		clientKey:        os.Getenv("CANTON_CLIENT_PRIVATE_KEY"),
		facilitatorParty: os.Getenv("CANTON_FACILITATOR_PARTY"),
		payTo:            os.Getenv("CANTON_RESOURCE_SERVER_ADDRESS"),
		instrumentAdmin:  os.Getenv("CANTON_INSTRUMENT_ADMIN"),
		network:          os.Getenv("CANTON_NETWORK"),
	}
	if env.network == "" {
		env.network = canton.CantonMainnetCAIP2
	}

	if env.participantURL == "" || env.token == "" || env.userID == "" || env.synchronizerID == "" ||
		env.scanURL == "" || env.clientParty == "" || env.clientKey == "" || env.facilitatorParty == "" ||
		env.payTo == "" || env.instrumentAdmin == "" {
		t.Skip("Skipping Canton integration test: CANTON_PARTICIPANT_URL, CANTON_TOKEN, CANTON_USER_ID, " +
			"CANTON_SYNCHRONIZER_ID, CANTON_SCAN_URL, CANTON_CLIENT_PARTY, CANTON_CLIENT_PRIVATE_KEY, " +
			"CANTON_FACILITATOR_PARTY, CANTON_RESOURCE_SERVER_ADDRESS, and CANTON_INSTRUMENT_ADMIN must be set")
	}

	t.Run("Authorization Flow - x402Client / x402ResourceServer / x402Facilitator", func(t *testing.T) {
		runCantonFlow(t, env, x402.PaymentFlowAuthorization)
	})
	t.Run("Upfront Flow - x402Client / x402ResourceServer / x402Facilitator", func(t *testing.T) {
		runCantonFlow(t, env, x402.PaymentFlowUpfront)
	})
}

// runCantonFlow drives one client -> server -> facilitator payment for the
// given flow and asserts the payer prepares, the server verifies, and the
// facilitator settles onchain.
func runCantonFlow(t *testing.T, env cantonEnv, flow x402.PaymentFlowName) {
	ctx := context.Background()

	ledgerConfig := ledger.Config{
		ParticipantURL: env.participantURL,
		Token:          env.token,
		UserID:         env.userID,
		SynchronizerID: env.synchronizerID,
	}

	clientSigner, err := cantonsigners.NewClientSigner(cantonsigners.ClientSignerConfig{
		Ledger:        ledgerConfig,
		Scan:          ledger.ScanConfig{ScanURL: env.scanURL, Token: os.Getenv("CANTON_SCAN_TOKEN")},
		Party:         env.clientParty,
		PrivateKeyPEM: env.clientKey,
	})
	if err != nil {
		t.Fatalf("Failed to create Canton client signer: %v", err)
	}

	facilitatorSigner := cantonsigners.NewFacilitatorSigner(cantonsigners.FacilitatorSignerConfig{
		Ledger:             ledgerConfig,
		FacilitatorParties: []string{env.facilitatorParty},
	})

	facilitator := x402.Newx402Facilitator()
	facilitator.Register(
		[]x402.Network{x402.Network(env.network)},
		cantonfacilitator.NewExactCantonScheme(facilitatorSigner, cantonfacilitator.Config{
			SynchronizerID: env.synchronizerID,
			Networks:       []x402.Network{x402.Network(env.network)},
		}),
	)
	facilitatorClient := &localCantonFacilitatorClient{facilitator: facilitator}

	server := x402.Newx402ResourceServer(x402.WithFacilitatorClient(facilitatorClient))
	server.Register(x402.Network(env.network), cantonserver.NewExactCantonScheme())
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Failed to initialize server: %v", err)
	}

	extra := map[string]interface{}{
		"assetTransferMethod":  "transfer-factory",
		"feePayer":             env.facilitatorParty,
		"synchronizerId":       env.synchronizerID,
		"instrumentId":         map[string]interface{}{"admin": env.instrumentAdmin, "id": "Amulet"},
		"executeBeforeSeconds": 120,
	}
	if flow != x402.PaymentFlowAuthorization {
		extra["paymentFlow"] = string(flow)
	}
	accepts := []types.PaymentRequirements{{
		Scheme:            canton.SchemeExact,
		Network:           env.network,
		Asset:             canton.CantonCoinSymbol,
		Amount:            "100000000", // 0.01 CC
		PayTo:             env.payTo,
		MaxTimeoutSeconds: 60,
		Extra:             extra,
	}}
	resource := &types.ResourceInfo{
		URL:         "https://api.example.com/premium",
		Description: "Premium API Access",
		MimeType:    "application/json",
	}
	paymentRequired := server.CreatePaymentRequiredResponse(accepts, resource, "", nil)
	if paymentRequired.X402Version != 2 {
		t.Errorf("Expected X402Version 2, got %d", paymentRequired.X402Version)
	}
	if len(paymentRequired.Accepts) == 0 {
		t.Fatal("Expected at least one payment requirement")
	}
	if paymentRequired.Accepts[0].Extra["feePayer"] == nil {
		t.Fatal("Expected feePayer in payment requirements extra")
	}

	client := x402.Newx402Client()
	client.Register(x402.Network(canton.CAIPFamily), cantonclient.NewExactCantonScheme(clientSigner, nil))

	selected, err := client.SelectPaymentRequirements(paymentRequired.Accepts)
	if err != nil {
		t.Fatalf("Failed to select payment requirements: %v", err)
	}

	paymentPayload, err := client.CreatePaymentPayload(ctx, selected, paymentRequired.Resource, paymentRequired.Extensions)
	if err != nil {
		t.Fatalf("Failed to create payment payload: %v", err)
	}
	if paymentPayload.X402Version != 2 {
		t.Errorf("Expected payload X402Version 2, got %d", paymentPayload.X402Version)
	}
	if paymentPayload.Accepted.Scheme != canton.SchemeExact {
		t.Errorf("Expected scheme %s, got %s", canton.SchemeExact, paymentPayload.Accepted.Scheme)
	}

	accepted := server.FindMatchingRequirements(accepts, paymentPayload)
	if accepted == nil {
		t.Fatal("No matching payment requirements found")
	}

	verifyResponse, err := server.VerifyPayment(ctx, paymentPayload, *accepted)
	if err != nil {
		t.Fatalf("Failed to verify payment: %v", err)
	}
	if !verifyResponse.IsValid {
		t.Fatalf("Payment verification failed: %s", verifyResponse.InvalidReason)
	}
	// The upfront flow does not verify before the handler, so only the
	// authorization flow reports the payer here.
	if flow == x402.PaymentFlowAuthorization && verifyResponse.Payer != env.clientParty {
		t.Errorf("Expected payer %s, got %s", env.clientParty, verifyResponse.Payer)
	}

	settleResponse, err := server.SettlePayment(ctx, paymentPayload, *accepted, nil)
	if err != nil {
		t.Fatalf("Failed to settle payment: %v", err)
	}
	if !settleResponse.Success {
		t.Fatalf("Payment settlement failed: %s", settleResponse.ErrorReason)
	}
	if settleResponse.Payer != env.clientParty {
		t.Errorf("Expected settle payer %s, got %s", env.clientParty, settleResponse.Payer)
	}
	if settleResponse.Transaction == "" {
		t.Error("Expected an update id in the settlement response")
	}
	t.Logf("settled %s on %s", settleResponse.Transaction, settleResponse.Network)
	if string(settleResponse.Network) != env.network {
		t.Errorf("Expected network %s, got %s", env.network, settleResponse.Network)
	}
}
