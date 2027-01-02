package unit_test

import (
	"context"
	"errors"
	"testing"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/test/mocks/cash"
	"github.com/x402-foundation/x402/go/v2/types"
)

func TestLocalFacilitatorClientVerifiesAndSettles(t *testing.T) {
	ctx := context.Background()
	facilitator := x402.Newx402Facilitator().
		Register([]x402.Network{"x402:cash"}, cash.NewSchemeNetworkFacilitator()).
		RegisterExtension(x402.NewFacilitatorExtension("test-extension"))

	server := x402.Newx402ResourceServer(x402.WithFacilitatorClient(x402.NewLocalFacilitatorClient(facilitator))).
		Register("x402:cash", cash.NewSchemeNetworkServer())
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Initialize: %v", err)
	}
	if !server.HasFacilitatorSupport("x402:cash", "cash") {
		t.Fatal("expected facilitator support for cash")
	}

	supported, err := x402.NewLocalFacilitatorClient(facilitator).GetSupported(ctx)
	if err != nil {
		t.Fatalf("GetSupported: %v", err)
	}
	foundKind := false
	for _, kind := range supported.Kinds {
		if kind.X402Version == 2 && kind.Scheme == "cash" && kind.Network == "x402:cash" {
			foundKind = true
			break
		}
	}
	if !foundKind {
		t.Fatalf("supported kinds = %#v, want cash", supported.Kinds)
	}
	foundExtension := false
	for _, extension := range supported.Extensions {
		if extension == "test-extension" {
			foundExtension = true
			break
		}
	}
	if !foundExtension {
		t.Fatalf("supported extensions = %#v, want test-extension", supported.Extensions)
	}

	client := x402.Newx402Client()
	client.DisableSpendControls()
	client.Register("x402:cash", cash.NewSchemeNetworkClient("John"))

	accepts := []types.PaymentRequirements{
		cash.BuildPaymentRequirements("Company Co.", "USD", "1"),
	}
	resource := &types.ResourceInfo{URL: "https://company.co"}
	paymentRequired := server.CreatePaymentRequiredResponse(accepts, resource, "", nil)
	payload, err := client.CreatePaymentPayload(ctx, accepts[0], resource, paymentRequired.Extensions)
	if err != nil {
		t.Fatalf("CreatePaymentPayload: %v", err)
	}
	accepted := server.FindMatchingRequirements(accepts, payload)
	if accepted == nil {
		t.Fatal("no matching requirements")
	}

	settleHookCalls := 0
	facilitator.OnAfterSettle(func(x402.FacilitatorSettleResultContext) error {
		settleHookCalls++
		return nil
	})

	verifyResponse, err := server.VerifyPayment(ctx, payload, *accepted)
	if err != nil {
		t.Fatalf("VerifyPayment: %v", err)
	}
	if !verifyResponse.IsValid || verifyResponse.Payer != "~John" {
		t.Fatalf("verify = %+v, want valid payer ~John", verifyResponse)
	}

	settleResponse, err := server.SettlePayment(ctx, payload, *accepted, nil)
	if err != nil {
		t.Fatalf("SettlePayment: %v", err)
	}
	if !settleResponse.Success || settleResponse.Transaction != "John transferred 1 USD to Company Co." {
		t.Fatalf("settle = %+v", settleResponse)
	}
	if settleResponse.Network != "x402:cash" {
		t.Fatalf("settle network = %s, want x402:cash", settleResponse.Network)
	}
	if settleHookCalls != 1 {
		t.Fatalf("settleHookCalls = %d, want 1", settleHookCalls)
	}
}

func TestLocalFacilitatorClientSurfacesFacilitatorErrors(t *testing.T) {
	ctx := context.Background()
	facilitator := x402.Newx402Facilitator().
		Register([]x402.Network{"x402:cash"}, cash.NewSchemeNetworkFacilitator())

	server := x402.Newx402ResourceServer(x402.WithFacilitatorClient(x402.NewLocalFacilitatorClient(facilitator))).
		Register("x402:cash", cash.NewSchemeNetworkServer())
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	client := x402.Newx402Client()
	client.DisableSpendControls()
	client.Register("x402:cash", cash.NewSchemeNetworkClient("John"))

	accepts := []types.PaymentRequirements{
		cash.BuildPaymentRequirements("Company Co.", "USD", "1"),
	}
	resource := &types.ResourceInfo{URL: "https://company.co"}
	payload, err := client.CreatePaymentPayload(ctx, accepts[0], resource, nil)
	if err != nil {
		t.Fatalf("CreatePaymentPayload: %v", err)
	}
	accepted := server.FindMatchingRequirements(accepts, payload)
	if accepted == nil {
		t.Fatal("no matching requirements")
	}

	facilitator.OnBeforeVerify(func(x402.FacilitatorVerifyContext) (*x402.FacilitatorBeforeHookResult, error) {
		return nil, errors.New("facilitator unavailable")
	})

	_, err = server.VerifyPayment(ctx, payload, *accepted)
	if err == nil || err.Error() != "facilitator unavailable" {
		t.Fatalf("VerifyPayment error = %v, want facilitator unavailable", err)
	}
}
