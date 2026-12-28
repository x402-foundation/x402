package x402

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/x402-foundation/x402/go/v2/types"
)

func v1RequestBytes(t *testing.T, scheme, network string) ([]byte, []byte) {
	t.Helper()
	payloadBytes, err := json.Marshal(types.PaymentPayloadV1{
		X402Version: 1,
		Scheme:      scheme,
		Network:     network,
		Payload:     map[string]interface{}{"signature": "0xsig"},
	})
	if err != nil {
		t.Fatal(err)
	}
	requirementsBytes, err := json.Marshal(types.PaymentRequirementsV1{
		Scheme:            scheme,
		Network:           network,
		MaxAmountRequired: "1000",
		Resource:          "https://example.com/resource",
		PayTo:             "0xrecipient",
		MaxTimeoutSeconds: 60,
		Asset:             "0xasset",
	})
	if err != nil {
		t.Fatal(err)
	}
	return payloadBytes, requirementsBytes
}

// v2ShouldNotRun is a V2 mechanism for the same scheme that fails the test if a V1 request reaches it.
func v2ShouldNotRun(t *testing.T) *mockSchemeNetworkFacilitator {
	return &mockSchemeNetworkFacilitator{
		scheme: "exact",
		verifyFunc: func(context.Context, types.PaymentPayload, types.PaymentRequirements) (*VerifyResponse, error) {
			t.Error("V1 verify was routed to the V2 mechanism")
			return nil, errors.New("unexpected V2 verify")
		},
		settleFunc: func(context.Context, types.PaymentPayload, types.PaymentRequirements) (*SettleResponse, error) {
			t.Error("V1 settle was routed to the V2 mechanism")
			return nil, errors.New("unexpected V2 settle")
		},
	}
}

func TestFacilitatorVerify_RoutesV1ToV1Mechanism(t *testing.T) {
	facilitator := Newx402Facilitator()
	facilitator.RegisterV1([]Network{"base-sepolia"}, &mockSchemeNetworkFacilitatorV1{scheme: "exact"})
	facilitator.Register([]Network{"base-sepolia"}, v2ShouldNotRun(t))

	var hookVersion int
	facilitator.OnBeforeVerify(func(ctx FacilitatorVerifyContext) (*FacilitatorBeforeHookResult, error) {
		hookVersion = ctx.Payload.GetVersion()
		return nil, nil
	})

	payloadBytes, requirementsBytes := v1RequestBytes(t, "exact", "base-sepolia")
	response, err := facilitator.Verify(context.Background(), payloadBytes, requirementsBytes)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !response.IsValid || response.Payer != "0xmockpayer" {
		t.Fatalf("unexpected response: %+v", response)
	}
	if hookVersion != 1 {
		t.Fatalf("beforeVerify hook saw version %d, want 1", hookVersion)
	}
}

func TestFacilitatorSettle_RoutesV1ToV1Mechanism(t *testing.T) {
	facilitator := Newx402Facilitator()
	facilitator.RegisterV1([]Network{"base-sepolia"}, &mockSchemeNetworkFacilitatorV1{scheme: "exact"})
	facilitator.Register([]Network{"base-sepolia"}, v2ShouldNotRun(t))

	payloadBytes, requirementsBytes := v1RequestBytes(t, "exact", "base-sepolia")
	response, err := facilitator.Settle(context.Background(), payloadBytes, requirementsBytes)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !response.Success || response.Transaction != "0xmocktx" || response.Network != "base-sepolia" {
		t.Fatalf("unexpected response: %+v", response)
	}
}

func TestFacilitator_V1NoMatchingMechanism(t *testing.T) {
	withV1 := func() *x402Facilitator {
		f := Newx402Facilitator()
		f.RegisterV1([]Network{"base-sepolia"}, &mockSchemeNetworkFacilitatorV1{scheme: "exact"})
		return f
	}
	v2Only := func() *x402Facilitator {
		f := Newx402Facilitator()
		f.Register([]Network{"base-sepolia"}, &mockSchemeNetworkFacilitator{scheme: "exact"})
		return f
	}

	tests := []struct {
		name           string
		facilitator    func() *x402Facilitator
		scheme         string
		network        string
		wantRegistered string
	}{
		{name: "scheme mismatch", facilitator: withV1, scheme: "upto", network: "base-sepolia", wantRegistered: "registered: exact@base-sepolia"},
		{name: "network mismatch", facilitator: withV1, scheme: "exact", network: "base", wantRegistered: "registered: exact@base-sepolia"},
		{name: "V2 registration does not serve V1", facilitator: v2Only, scheme: "exact", network: "base-sepolia", wantRegistered: "registered: (none)"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			payloadBytes, requirementsBytes := v1RequestBytes(t, tt.scheme, tt.network)

			_, err := tt.facilitator().Verify(context.Background(), payloadBytes, requirementsBytes)
			var verifyErr *VerifyError
			if !errors.As(err, &verifyErr) || verifyErr.InvalidReason != ErrNoFacilitatorForNetwork {
				t.Fatalf("verify: want %s VerifyError, got %v", ErrNoFacilitatorForNetwork, err)
			}
			if !strings.Contains(verifyErr.InvalidMessage, tt.wantRegistered) {
				t.Errorf("verify message %q does not contain %q", verifyErr.InvalidMessage, tt.wantRegistered)
			}

			_, err = tt.facilitator().Settle(context.Background(), payloadBytes, requirementsBytes)
			var settleErr *SettleError
			if !errors.As(err, &settleErr) || settleErr.ErrorReason != ErrNoFacilitatorForNetwork {
				t.Fatalf("settle: want %s SettleError, got %v", ErrNoFacilitatorForNetwork, err)
			}
			if settleErr.Network != Network(tt.network) {
				t.Errorf("settle network = %q, want %q", settleErr.Network, tt.network)
			}
			if !strings.Contains(settleErr.ErrorMessage, tt.wantRegistered) {
				t.Errorf("settle message %q does not contain %q", settleErr.ErrorMessage, tt.wantRegistered)
			}
		})
	}
}

func TestFacilitator_RejectsMalformedV1AndUnknownVersions(t *testing.T) {
	validPayload, validRequirements := v1RequestBytes(t, "exact", "base-sepolia")

	tests := []struct {
		name         string
		payload      []byte
		requirements []byte
		wantVerify   string
		wantSettle   string
	}{
		{
			name:         "malformed V1 payload",
			payload:      []byte(`{"x402Version":1,"scheme":7}`),
			requirements: validRequirements,
			wantVerify:   ErrInvalidV1Payload,
			wantSettle:   ErrInvalidV1Payload,
		},
		{
			name:         "malformed V1 requirements",
			payload:      validPayload,
			requirements: []byte(`{"scheme":7}`),
			wantVerify:   ErrInvalidV1Requirements,
			wantSettle:   ErrInvalidV1Requirements,
		},
		{
			name:         "missing version",
			payload:      []byte(`{"scheme":"exact"}`),
			requirements: validRequirements,
			wantVerify:   ErrInvalidVersion,
			wantSettle:   ErrInvalidVersion,
		},
		{
			name:         "unsupported version",
			payload:      []byte(`{"x402Version":3}`),
			requirements: validRequirements,
			wantVerify:   ErrInvalidVersion,
			wantSettle:   "unsupported_version_3",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			facilitator := Newx402Facilitator()
			facilitator.RegisterV1([]Network{"base-sepolia"}, &mockSchemeNetworkFacilitatorV1{scheme: "exact"})

			_, err := facilitator.Verify(context.Background(), tt.payload, tt.requirements)
			var verifyErr *VerifyError
			if !errors.As(err, &verifyErr) || verifyErr.InvalidReason != tt.wantVerify {
				t.Errorf("verify: want reason %q, got %v", tt.wantVerify, err)
			}

			_, err = facilitator.Settle(context.Background(), tt.payload, tt.requirements)
			var settleErr *SettleError
			if !errors.As(err, &settleErr) || settleErr.ErrorReason != tt.wantSettle {
				t.Errorf("settle: want reason %q, got %v", tt.wantSettle, err)
			}
		})
	}
}
