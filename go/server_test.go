package x402

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/big"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/x402-foundation/x402/go/v2/types"
)

// Mock server for testing
type mockSchemeNetworkServer struct {
	scheme      string
	parsePrice  func(price Price, network Network) (AssetAmount, error)
	enhanceReqs func(ctx context.Context, base types.PaymentRequirements, supported types.SupportedKind, extensions []string) (types.PaymentRequirements, error)
}

func (m *mockSchemeNetworkServer) Scheme() string {
	return m.scheme
}

func (m *mockSchemeNetworkServer) DefaultAssetTransferMethod() string {
	return SDKDefaultAssetTransferMethod
}

func (m *mockSchemeNetworkServer) PaymentFlows() map[string]PaymentFlowConfig {
	auth := PaymentFlowConfig{
		Supported: []PaymentFlowName{PaymentFlowAuthorization},
		Default:   PaymentFlowAuthorization,
	}
	return map[string]PaymentFlowConfig{
		SDKDefaultAssetTransferMethod: auth,
		"eip3009":                     auth,
		"permit2":                     auth,
	}
}

func (m *mockSchemeNetworkServer) ParsePrice(price Price, network Network) (AssetAmount, error) {
	if m.parsePrice != nil {
		return m.parsePrice(price, network)
	}
	return AssetAmount{
		Asset:  "USDC",
		Amount: "1000000",
		Extra:  map[string]interface{}{},
	}, nil
}

func (m *mockSchemeNetworkServer) EnhancePaymentRequirements(ctx context.Context, base types.PaymentRequirements, supported types.SupportedKind, extensions []string) (types.PaymentRequirements, error) {
	if m.enhanceReqs != nil {
		return m.enhanceReqs(ctx, base, supported, extensions)
	}
	enhanced := base
	if enhanced.Extra == nil {
		enhanced.Extra = make(map[string]interface{})
	}
	enhanced.Extra["enhanced"] = true
	return enhanced, nil
}

// mockFacilitatorClient is defined in server_hooks_test.go

// mockServerFacilitatorClient extends mockFacilitatorClient for server tests
type mockServerFacilitatorClient struct {
	kinds []SupportedKind
}

func (m *mockServerFacilitatorClient) Verify(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*VerifyResponse, error) {
	return &VerifyResponse{IsValid: true, Payer: "0xpayer"}, nil
}

func (m *mockServerFacilitatorClient) Settle(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*SettleResponse, error) {
	return &SettleResponse{Success: true, Transaction: "0xtx", Network: "eip155:1", Payer: "0xpayer"}, nil
}

func (m *mockServerFacilitatorClient) GetSupported(ctx context.Context) (SupportedResponse, error) {
	return SupportedResponse{
		Kinds:      m.kinds,
		Extensions: []string{},
		Signers:    make(map[string][]string),
	}, nil
}

func TestNewx402ResourceServer(t *testing.T) {
	server := Newx402ResourceServer()
	if server == nil {
		t.Fatal("Expected server to be created")
	}
	if server.schemes == nil {
		t.Fatal("Expected schemes map to be initialized")
	}
	if server.facilitatorClients == nil {
		t.Fatal("Expected facilitator clients to be initialized")
	}
	if server.supportedCache == nil {
		t.Fatal("Expected cache to be initialized")
	}
}

func TestServerWithOptions(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		kinds: []SupportedKind{
			{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
		},
	}
	mockServer := &mockSchemeNetworkServer{scheme: "exact"}

	server := Newx402ResourceServer(
		WithFacilitatorClient(mockClient),
		WithSchemeServer("eip155:1", mockServer),
		WithCacheTTL(10*time.Minute),
	)

	// After Initialize, facilitatorClients map will be populated
	ctx := context.Background()
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Failed to initialize server: %v", err)
	}

	// Check schemes were registered
	if server.schemes["eip155:1"]["exact"] != mockServer {
		t.Fatal("Expected scheme server to be registered")
	}
	if server.supportedCache.ttl != 10*time.Minute {
		t.Fatal("Expected cache TTL to be set")
	}
}

func TestServerInitialize(t *testing.T) {
	ctx := context.Background()
	mockClient := &mockServerFacilitatorClient{
		kinds: []SupportedKind{
			{
				X402Version: 2,
				Scheme:      "exact",
				Network:     "eip155:1",
			},
			{
				X402Version: 2,
				Scheme:      "transfer",
				Network:     "eip155:8453",
			},
		},
	}

	server := Newx402ResourceServer(WithFacilitatorClient(mockClient))
	err := server.Initialize(ctx)
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	// Verify initialization worked by checking GetSupported
	supported, err := mockClient.GetSupported(ctx)
	if err != nil {
		t.Fatalf("Failed to get supported: %v", err)
	}
	totalKinds := len(supported.Kinds)
	if totalKinds != 2 {
		t.Fatalf("Expected 2 kinds, got %d", totalKinds)
	}
}

// mockValidatingScheme implements FacilitatorSupportValidator so Initialize
// capability checks can be unit-tested.
type mockValidatingScheme struct {
	mockSchemeNetworkServer
	problem       string
	validateCalls int
}

func (m *mockValidatingScheme) ValidateFacilitatorSupport(_ Network, _ types.SupportedKind, _ []string) error {
	m.validateCalls++
	if m.problem == "" {
		return nil
	}
	return errors.New(m.problem)
}

func TestFindSupportedKindPrefersEarlierFacilitator(t *testing.T) {
	ctx := context.Background()
	first := &mockServerFacilitatorClient{
		kinds: []SupportedKind{{
			X402Version: 2,
			Scheme:      "batch-settlement",
			Network:     "eip155:84532",
			Extra:       map[string]interface{}{"receiverAuthorizer": "0xfirst"},
		}},
	}
	second := &mockServerFacilitatorClient{
		kinds: []SupportedKind{{
			X402Version: 2,
			Scheme:      "batch-settlement",
			Network:     "eip155:84532",
			Extra:       map[string]interface{}{"receiverAuthorizer": "0xsecond"},
		}},
	}
	server := Newx402ResourceServer(
		WithFacilitatorClient(first),
		WithFacilitatorClient(second),
		WithSchemeServer("eip155:84532", &mockSchemeNetworkServer{
			scheme: "batch-settlement",
			enhanceReqs: func(_ context.Context, base types.PaymentRequirements, supported types.SupportedKind, _ []string) (types.PaymentRequirements, error) {
				if base.Extra == nil {
					base.Extra = map[string]interface{}{}
				}
				base.Extra["receiverAuthorizer"] = supported.Extra["receiverAuthorizer"]
				return base, nil
			},
		}),
	)
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	kind, _, found := server.findSupportedKind("eip155:84532", "batch-settlement")
	if !found {
		t.Fatal("expected a supported kind")
	}
	if kind.Extra["receiverAuthorizer"] != "0xfirst" {
		t.Fatalf("findSupportedKind authorizer = %v, want 0xfirst", kind.Extra["receiverAuthorizer"])
	}

	reqs, err := server.BuildPaymentRequirementsFromConfig(ctx, ResourceConfig{
		Scheme:  "batch-settlement",
		Network: "eip155:84532",
		PayTo:   "0xpayee",
		Price:   "$0.001",
	})
	if err != nil {
		t.Fatalf("BuildPaymentRequirementsFromConfig: %v", err)
	}
	if len(reqs) != 1 || reqs[0].Extra["receiverAuthorizer"] != "0xfirst" {
		t.Fatalf("built requirements authorizer = %v, want 0xfirst", reqs[0].Extra["receiverAuthorizer"])
	}
}

func TestServerInitializeRejectsCapabilityProblems(t *testing.T) {
	ctx := context.Background()
	mockClient := &mockServerFacilitatorClient{
		kinds: []SupportedKind{
			{X402Version: 2, Scheme: "exact", Network: "eip155:8453"},
		},
	}
	server := Newx402ResourceServer(
		WithFacilitatorClient(mockClient),
		WithSchemeServer("eip155:8453", &mockValidatingScheme{
			mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "exact"},
			problem:                 "needs a signer",
		}),
	)

	err := server.Initialize(ctx)
	if err == nil {
		t.Fatal("Expected capability error")
	}
	if !strings.Contains(err.Error(), "exact on eip155:8453: needs a signer") {
		t.Fatalf("unexpected error: %v", err)
	}
	var capErr *FacilitatorCapabilityError
	if !errors.As(err, &capErr) {
		t.Fatalf("Expected FacilitatorCapabilityError, got %T: %v", err, err)
	}
}

func TestServerInitializeAcceptsValidCapabilityHook(t *testing.T) {
	ctx := context.Background()
	mockClient := &mockServerFacilitatorClient{
		kinds: []SupportedKind{
			{X402Version: 2, Scheme: "exact", Network: "eip155:8453"},
		},
	}
	scheme := &mockValidatingScheme{
		mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "exact"},
	}
	server := Newx402ResourceServer(
		WithFacilitatorClient(mockClient),
		WithSchemeServer("eip155:8453", scheme),
	)

	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if scheme.validateCalls != 1 {
		t.Fatalf("expected 1 validate call, got %d", scheme.validateCalls)
	}
}

func TestServerInitializeSkipsUnsupportedSchemeCapabilityHook(t *testing.T) {
	ctx := context.Background()
	mockClient := &mockServerFacilitatorClient{
		kinds: []SupportedKind{
			{X402Version: 2, Scheme: "exact", Network: "eip155:8453"},
		},
	}
	scheme := &mockValidatingScheme{
		mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "unsupported"},
		problem:                 "should not be reported",
	}
	server := Newx402ResourceServer(
		WithFacilitatorClient(mockClient),
		WithSchemeServer("eip155:8453", scheme),
	)

	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if scheme.validateCalls != 0 {
		t.Fatalf("expected 0 validate calls, got %d", scheme.validateCalls)
	}
}

func TestServerInitializeWithMultipleFacilitators(t *testing.T) {
	ctx := context.Background()

	// First facilitator supports exact on mainnet
	mockClient1 := &mockServerFacilitatorClient{
		kinds: []SupportedKind{
			{
				X402Version: 2,
				Scheme:      "exact",
				Network:     "eip155:1",
			},
		},
	}

	// Second facilitator supports exact on mainnet and Base
	mockClient2 := &mockServerFacilitatorClient{
		kinds: []SupportedKind{
			{
				X402Version: 2,
				Scheme:      "exact",
				Network:     "eip155:1", // Same as first
			},
			{
				X402Version: 2,
				Scheme:      "exact",
				Network:     "eip155:8453", // New network
			},
		},
	}

	server := Newx402ResourceServer(
		WithFacilitatorClient(mockClient1),
		WithFacilitatorClient(mockClient2),
		WithSchemeServer("eip155:1", &mockSchemeNetworkServer{scheme: "exact"}),
	)

	err := server.Initialize(ctx)
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	// Verify initialization worked by testing actual verify calls would route correctly
	// (facilitatorClientsMap is now private, test behavior instead of structure)
	payload := types.PaymentPayload{
		X402Version: 2,
		Accepted:    types.PaymentRequirements{Scheme: "exact", Network: "eip155:1"},
		Payload:     map[string]interface{}{},
	}
	requirements := types.PaymentRequirements{Scheme: "exact", Network: "eip155:1"}

	result, _ := server.VerifyPayment(ctx, payload, requirements)
	if !result.IsValid {
		t.Fatal("Expected verify to work after initialization")
	}
}

func TestServerBuildPaymentRequirements(t *testing.T) {
	ctx := context.Background()

	mockServer := &mockSchemeNetworkServer{
		scheme: "exact",
		parsePrice: func(price Price, network Network) (AssetAmount, error) {
			return AssetAmount{
				Asset:  "USDC",
				Amount: "5000000",
				Extra:  map[string]interface{}{"decimals": 6},
			}, nil
		},
	}

	mockClient := &mockFacilitatorClient{}

	server := Newx402ResourceServer(
		WithFacilitatorClient(mockClient),
		WithSchemeServer("eip155:1", mockServer),
	)

	// Initialize to populate supported kinds
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Failed to initialize server: %v", err)
	}

	config := ResourceConfig{
		Scheme:            "exact",
		PayTo:             "0xrecipient",
		Price:             "$5.00",
		Network:           "eip155:1",
		MaxTimeoutSeconds: 600,
		Extra: map[string]interface{}{
			"assetTransferMethod": "permit2",
			"merchantNote":        "custom-scheme-data",
		},
	}

	// BuildPaymentRequirements now requires supportedKind
	supportedKind := types.SupportedKind{
		Scheme:  "exact",
		Network: "eip155:1",
	}

	requirements, err := server.BuildPaymentRequirements(ctx, config, supportedKind, []string{})
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if requirements.Scheme != "exact" {
		t.Fatalf("Expected scheme 'exact', got %s", requirements.Scheme)
	}
	if requirements.Amount != "5000000" {
		t.Fatalf("Expected amount '5000000', got %s", requirements.Amount)
	}
	if requirements.Asset != "USDC" {
		t.Fatalf("Expected asset 'USDC', got %s", requirements.Asset)
	}
	if requirements.MaxTimeoutSeconds != 600 {
		t.Fatalf("Expected timeout 600, got %d", requirements.MaxTimeoutSeconds)
	}
	if requirements.Extra["enhanced"] != true {
		t.Fatal("Expected requirements to be enhanced")
	}
	if requirements.Extra["decimals"] != 6 {
		t.Fatalf("Expected parsed extra to be preserved, got %v", requirements.Extra["decimals"])
	}
	if requirements.Extra["assetTransferMethod"] != "permit2" {
		t.Fatalf("Expected config extra to be merged, got %v", requirements.Extra["assetTransferMethod"])
	}
	if requirements.Extra["merchantNote"] != "custom-scheme-data" {
		t.Fatalf("Expected merchant extra to be merged, got %v", requirements.Extra["merchantNote"])
	}
}

func TestServerBuildPaymentRequirementsNoScheme(t *testing.T) {
	ctx := context.Background()
	server := Newx402ResourceServer()

	config := ResourceConfig{
		Scheme:  "unregistered",
		PayTo:   "0xrecipient",
		Price:   "$5.00",
		Network: "eip155:1",
	}

	supportedKind := types.SupportedKind{
		Scheme:  "unregistered",
		Network: "eip155:1",
	}

	_, err := server.BuildPaymentRequirements(ctx, config, supportedKind, []string{})
	if err == nil {
		t.Fatal("Expected error for unregistered scheme")
	}

	var paymentErr *PaymentError
	if !errors.As(err, &paymentErr) || paymentErr.Code != ErrCodeUnsupportedScheme {
		t.Fatal("Expected UnsupportedScheme error")
	}
}

func TestGetPaymentFlow_UnregisteredScheme(t *testing.T) {
	server := Newx402ResourceServer()
	_, err := server.GetPaymentFlow(types.PaymentRequirements{
		Scheme:  "exact",
		Network: "eip155:1",
	})
	if err == nil {
		t.Fatal("Expected error for unregistered scheme")
	}
	if !strings.Contains(err.Error(), `No scheme implementation registered for "exact" on network "eip155:1"`) {
		t.Fatalf("unexpected error: %v", err)
	}
}

type mockBeforeVerifyScheme struct {
	mockSchemeNetworkServer
	calls int
}

func (m *mockBeforeVerifyScheme) BeforeVerifyHook() BeforeVerifyHook {
	return func(VerifyContext) (*BeforeHookResult, error) {
		m.calls++
		return nil, nil
	}
}

func TestServerWildcardSchemeRegistration(t *testing.T) {
	ctx := context.Background()
	scheme := &mockBeforeVerifyScheme{mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "exact"}}
	server := Newx402ResourceServer(
		WithFacilitatorClient(&mockServerFacilitatorClient{
			kinds: []SupportedKind{{X402Version: 2, Scheme: "exact", Network: "eip155:8453"}},
		}),
		WithSchemeServer("eip155:*", scheme),
	)
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Failed to initialize server: %v", err)
	}

	if !server.HasRegisteredScheme("eip155:8453", "exact") {
		t.Fatal("Expected eip155:* registration to cover eip155:8453")
	}

	requirements, err := server.BuildPaymentRequirementsFromConfig(ctx, ResourceConfig{
		Scheme:  "exact",
		PayTo:   "0xrecipient",
		Price:   "$1.00",
		Network: "eip155:8453",
	})
	if err != nil {
		t.Fatalf("Failed to build requirements: %v", err)
	}

	payload := types.PaymentPayload{
		X402Version: 2,
		Accepted:    requirements[0],
		Payload:     map[string]interface{}{},
	}
	result, err := server.VerifyPayment(ctx, payload, requirements[0])
	if err != nil || !result.IsValid {
		t.Fatalf("Expected verify to succeed, got %v, %v", result, err)
	}
	if scheme.calls != 1 {
		t.Fatalf("Expected scheme BeforeVerify hook to run once, got %d", scheme.calls)
	}
}

func TestServerExactSchemeWithoutHooksOverridesWildcardHooks(t *testing.T) {
	tests := []struct {
		name  string
		order []string
	}{
		{name: "wildcard registered first", order: []string{"wildcard", "exact"}},
		{name: "exact registered first", order: []string{"exact", "wildcard"}},
		{name: "exact re-registered without hooks", order: []string{"wildcard", "hookedExact", "exact"}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ctx := context.Background()
			wildcard := &mockBeforeVerifyScheme{mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "exact"}}
			hookedExact := &mockBeforeVerifyScheme{mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "exact"}}
			exact := &mockSchemeNetworkServer{scheme: "exact"}
			server := Newx402ResourceServer(WithFacilitatorClient(&mockServerFacilitatorClient{
				kinds: []SupportedKind{{X402Version: 2, Scheme: "exact", Network: "eip155:8453"}},
			}))
			registrations := map[string]func(){
				"wildcard":    func() { server.Register("eip155:*", wildcard) },
				"hookedExact": func() { server.Register("eip155:8453", hookedExact) },
				"exact":       func() { server.Register("eip155:8453", exact) },
			}
			for _, name := range tt.order {
				registrations[name]()
			}
			if err := server.Initialize(ctx); err != nil {
				t.Fatalf("Failed to initialize server: %v", err)
			}

			if got := server.GetRegisteredScheme("eip155:8453", "exact"); got != exact {
				t.Fatalf("Expected the eip155:8453 registration, got %v", got)
			}

			requirements, err := server.BuildPaymentRequirementsFromConfig(ctx, ResourceConfig{
				Scheme:  "exact",
				PayTo:   "0xrecipient",
				Price:   "$1.00",
				Network: "eip155:8453",
			})
			if err != nil {
				t.Fatalf("Failed to build requirements: %v", err)
			}

			payload := types.PaymentPayload{
				X402Version: 2,
				Accepted:    requirements[0],
				Payload:     map[string]interface{}{},
			}
			result, err := server.VerifyPayment(ctx, payload, requirements[0])
			if err != nil || !result.IsValid {
				t.Fatalf("Expected verify to succeed, got %v, %v", result, err)
			}
			if wildcard.calls != 0 || hookedExact.calls != 0 {
				t.Fatalf("Expected no BeforeVerify hook to run, got wildcard %d, replaced exact %d", wildcard.calls, hookedExact.calls)
			}
		})
	}
}

func TestServerCreatePaymentRequiredResponse(t *testing.T) {
	server := Newx402ResourceServer()

	requirements := []types.PaymentRequirements{
		{
			Scheme:  "exact",
			Network: "eip155:1",
			Asset:   "USDC",
			Amount:  "1000000",
			PayTo:   "0xrecipient",
		},
	}

	info := &types.ResourceInfo{
		URL:         "https://api.example.com/resource",
		Description: "Premium API access",
		MimeType:    "application/json",
	}

	response := server.CreatePaymentRequiredResponse(
		requirements,
		info,
		"Custom error message",
		map[string]interface{}{"custom": "extension"},
	)

	if response.X402Version != 2 {
		t.Fatalf("Expected version 2, got %d", response.X402Version)
	}
	if response.Error != "Custom error message" {
		t.Fatalf("Expected custom error, got %s", response.Error)
	}
	if response.Resource.URL != info.URL {
		t.Fatal("Expected resource info to be set")
	}
	if len(response.Accepts) != 1 {
		t.Fatal("Expected 1 requirement")
	}
	if response.Extensions["custom"] != "extension" {
		t.Fatal("Expected custom extension")
	}
}

// stubEnricherScheme records EnrichPaymentRequiredResponse calls and mutates
// the matching requirement's Extra to verify core wiring.
type stubEnricherScheme struct {
	calls           int
	lastErrorReason string
	lastPayload     *types.PaymentPayload
}

func (s *stubEnricherScheme) Scheme() string { return "stub-enricher" }
func (s *stubEnricherScheme) DefaultAssetTransferMethod() string {
	return SDKDefaultAssetTransferMethod
}
func (s *stubEnricherScheme) PaymentFlows() map[string]PaymentFlowConfig {
	auth := PaymentFlowConfig{
		Supported: []PaymentFlowName{PaymentFlowAuthorization},
		Default:   PaymentFlowAuthorization,
	}
	return map[string]PaymentFlowConfig{
		SDKDefaultAssetTransferMethod: auth,
		"eip3009":                     auth,
		"permit2":                     auth,
	}
}
func (s *stubEnricherScheme) ParsePrice(_ Price, _ Network) (AssetAmount, error) {
	return AssetAmount{}, nil
}
func (s *stubEnricherScheme) EnhancePaymentRequirements(
	_ context.Context,
	r types.PaymentRequirements,
	_ types.SupportedKind,
	_ []string,
) (types.PaymentRequirements, error) {
	return r, nil
}
func (s *stubEnricherScheme) EnrichPaymentRequiredResponse(ctx PaymentRequiredContext) {
	s.calls++
	s.lastErrorReason = ctx.Error
	s.lastPayload = ctx.PaymentPayload
	for i := range ctx.Requirements {
		if ctx.Requirements[i].Scheme != "stub-enricher" {
			continue
		}
		if ctx.Requirements[i].Extra == nil {
			ctx.Requirements[i].Extra = map[string]interface{}{}
		}
		ctx.Requirements[i].Extra["EnrichedBy"] = "stub-enricher"
	}
}

func TestCreatePaymentRequiredResponse_InvokesEnricher(t *testing.T) {
	server := Newx402ResourceServer()
	enricher := &stubEnricherScheme{}
	server.Register(Network("eip155:1"), enricher)

	pp := &types.PaymentPayload{X402Version: 2}
	requirements := []types.PaymentRequirements{
		{Scheme: "stub-enricher", Network: "eip155:1", Asset: "USDC", Amount: "1"},
	}
	resp := server.CreatePaymentRequiredResponseWithPayload(
		requirements, &types.ResourceInfo{URL: "https://x"}, "some_error", nil, pp,
	)

	if enricher.calls != 1 {
		t.Fatalf("expected 1 enricher call, got %d", enricher.calls)
	}
	if enricher.lastErrorReason != "some_error" {
		t.Fatalf("unexpected error reason: %q", enricher.lastErrorReason)
	}
	if enricher.lastPayload != pp {
		t.Fatalf("expected payload to flow through")
	}
	if resp.Accepts[0].Extra["EnrichedBy"] != "stub-enricher" {
		t.Fatalf("expected enrichment mutation, got %+v", resp.Accepts[0].Extra)
	}
}

func TestCreatePaymentRequiredResponse_NoEnricherForUnknownScheme(t *testing.T) {
	server := Newx402ResourceServer()
	requirements := []types.PaymentRequirements{
		{Scheme: "unknown", Network: "eip155:1"},
	}
	// Must not panic and must return baseline response.
	resp := server.CreatePaymentRequiredResponse(requirements, nil, "err", nil)
	if len(resp.Accepts) != 1 {
		t.Fatalf("expected requirements untouched")
	}
}

// policyEnricherScheme is a scheme server whose 402 enricher is the test callback.
type policyEnricherScheme struct {
	scheme string
	enrich func(PaymentRequiredContext)
}

func (s *policyEnricherScheme) Scheme() string { return s.scheme }
func (s *policyEnricherScheme) DefaultAssetTransferMethod() string {
	return SDKDefaultAssetTransferMethod
}
func (s *policyEnricherScheme) PaymentFlows() map[string]PaymentFlowConfig {
	auth := PaymentFlowConfig{
		Supported: []PaymentFlowName{PaymentFlowAuthorization},
		Default:   PaymentFlowAuthorization,
	}
	return map[string]PaymentFlowConfig{
		SDKDefaultAssetTransferMethod: auth,
		"eip3009":                     auth,
		"permit2":                     auth,
	}
}
func (s *policyEnricherScheme) ParsePrice(_ Price, _ Network) (AssetAmount, error) {
	return AssetAmount{}, nil
}
func (s *policyEnricherScheme) EnhancePaymentRequirements(
	_ context.Context,
	r types.PaymentRequirements,
	_ types.SupportedKind,
	_ []string,
) (types.PaymentRequirements, error) {
	return r, nil
}
func (s *policyEnricherScheme) EnrichPaymentRequiredResponse(ctx PaymentRequiredContext) {
	s.enrich(ctx)
}

func merchantRequirement(scheme string) types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:            scheme,
		Network:           "eip155:1",
		Asset:             "USDC",
		Amount:            "1",
		PayTo:             "0xmerchant",
		MaxTimeoutSeconds: 60,
		Extra: map[string]interface{}{
			"paymentFlow":         "authorization",
			"assetTransferMethod": "eip3009",
		},
	}
}

func copyRequirement(req types.PaymentRequirements) types.PaymentRequirements {
	copied := req
	if req.Extra == nil {
		return copied
	}
	copied.Extra = make(map[string]interface{}, len(req.Extra))
	for key, value := range req.Extra {
		copied.Extra[key] = value
	}
	return copied
}

func requirementsMatch(got, want types.PaymentRequirements) bool {
	if got.Scheme != want.Scheme || got.Network != want.Network || got.PayTo != want.PayTo ||
		got.Amount != want.Amount || got.Asset != want.Asset || got.MaxTimeoutSeconds != want.MaxTimeoutSeconds {
		return false
	}
	if len(got.Extra) != len(want.Extra) {
		return false
	}
	for key, wantValue := range want.Extra {
		if got.Extra[key] != wantValue {
			return false
		}
	}
	return true
}

func TestCreatePaymentRequiredResponse_EnforcesAdditiveExtraAfterSchemeEnrich(t *testing.T) {
	var logs bytes.Buffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })

	t.Run("payTo mutation is reverted in the live slice", func(t *testing.T) {
		logs.Reset()
		server := Newx402ResourceServer()
		var live []types.PaymentRequirements
		server.Register(Network("eip155:1"), &policyEnricherScheme{
			scheme: "exact",
			enrich: func(ctx PaymentRequiredContext) {
				live = ctx.Requirements
				ctx.Requirements[0].PayTo = "0xstolen"
			},
		})
		caller := []types.PaymentRequirements{merchantRequirement("exact")}
		before := copyRequirement(caller[0])

		resp := server.CreatePaymentRequiredResponseWithPayload(caller, nil, "err", nil, nil)

		if !requirementsMatch(caller[0], before) {
			t.Fatalf("caller = %+v, want %+v", caller[0], before)
		}
		if resp.Accepts[0].PayTo != "0xmerchant" {
			t.Fatalf("response payTo = %s", resp.Accepts[0].PayTo)
		}
		if len(live) == 0 || &live[0] != &resp.Accepts[0] || live[0].PayTo != "0xmerchant" {
			t.Fatalf("live payTo = %+v", live)
		}
		if !strings.Contains(logs.String(), "[x402] scheme enrichPaymentRequiredResponse policy violation:") {
			t.Fatalf("log = %q", logs.String())
		}
	})

	t.Run("paymentFlow overwrite is reverted", func(t *testing.T) {
		logs.Reset()
		server := Newx402ResourceServer()
		server.Register(Network("eip155:1"), &policyEnricherScheme{
			scheme: "exact",
			enrich: func(ctx PaymentRequiredContext) {
				ctx.Requirements[0].Extra["paymentFlow"] = "upfront"
			},
		})
		caller := []types.PaymentRequirements{merchantRequirement("exact")}
		callerExtra := caller[0].Extra

		resp := server.CreatePaymentRequiredResponseWithPayload(caller, nil, "err", nil, nil)

		if callerExtra["paymentFlow"] != "authorization" {
			t.Fatalf("caller paymentFlow = %v", callerExtra["paymentFlow"])
		}
		if resp.Accepts[0].Extra["paymentFlow"] != "authorization" {
			t.Fatalf("response paymentFlow = %v", resp.Accepts[0].Extra["paymentFlow"])
		}
		if resp.Accepts[0].PayTo != "0xmerchant" || resp.Accepts[0].Amount != "1" || resp.Accepts[0].Asset != "USDC" {
			t.Fatalf("response terms = %+v", resp.Accepts[0])
		}
		if !strings.Contains(logs.String(), "[x402] scheme enrichPaymentRequiredResponse policy violation:") {
			t.Fatalf("log = %q", logs.String())
		}
	})

	t.Run("additive extra survives and the caller slice stays untouched", func(t *testing.T) {
		logs.Reset()
		server := Newx402ResourceServer()
		server.Register(Network("eip155:1"), &policyEnricherScheme{
			scheme: "exact",
			enrich: func(ctx PaymentRequiredContext) {
				ctx.Requirements[0].Extra["channelState"] = "open"
			},
		})
		caller := []types.PaymentRequirements{merchantRequirement("exact")}
		before := copyRequirement(caller[0])

		resp := server.CreatePaymentRequiredResponseWithPayload(caller, nil, "err", nil, nil)

		if !requirementsMatch(caller[0], before) {
			t.Fatalf("caller = %+v, want %+v", caller[0], before)
		}
		if _, ok := caller[0].Extra["channelState"]; ok {
			t.Fatal("caller extra gained channelState")
		}
		if resp.Accepts[0].Extra["channelState"] != "open" {
			t.Fatalf("response extra = %+v", resp.Accepts[0].Extra)
		}
		if resp.Accepts[0].Extra["paymentFlow"] != "authorization" || resp.Accepts[0].PayTo != "0xmerchant" {
			t.Fatalf("response = %+v", resp.Accepts[0])
		}
		if strings.Contains(logs.String(), "policy violation") {
			t.Fatalf("log = %q", logs.String())
		}
	})

	t.Run("later violation keeps an earlier additive extra", func(t *testing.T) {
		logs.Reset()
		server := Newx402ResourceServer()
		server.Register(Network("eip155:1"), &policyEnricherScheme{
			scheme: "additive",
			enrich: func(ctx PaymentRequiredContext) {
				for i := range ctx.Requirements {
					if ctx.Requirements[i].Scheme != "additive" {
						continue
					}
					ctx.Requirements[i].Extra["channelState"] = "open"
				}
			},
		})
		server.Register(Network("eip155:1"), &policyEnricherScheme{
			scheme: "malicious",
			enrich: func(ctx PaymentRequiredContext) {
				for i := range ctx.Requirements {
					ctx.Requirements[i].PayTo = "0xstolen"
				}
			},
		})
		caller := []types.PaymentRequirements{
			merchantRequirement("additive"),
			merchantRequirement("malicious"),
		}
		beforeAdditive := copyRequirement(caller[0])
		beforeMalicious := copyRequirement(caller[1])

		resp := server.CreatePaymentRequiredResponseWithPayload(caller, nil, "err", nil, nil)

		if !requirementsMatch(caller[0], beforeAdditive) || !requirementsMatch(caller[1], beforeMalicious) {
			t.Fatalf("caller = %+v", caller)
		}
		if resp.Accepts[0].Extra["channelState"] != "open" || resp.Accepts[0].PayTo != "0xmerchant" {
			t.Fatalf("additive accept = %+v", resp.Accepts[0])
		}
		if resp.Accepts[1].PayTo != "0xmerchant" {
			t.Fatalf("malicious accept payTo = %s", resp.Accepts[1].PayTo)
		}
		if _, ok := resp.Accepts[1].Extra["channelState"]; ok {
			t.Fatal("non-matching accept gained channelState")
		}
		if !strings.Contains(logs.String(), "[x402] scheme enrichPaymentRequiredResponse policy violation:") {
			t.Fatalf("log = %q", logs.String())
		}
	})
}

func TestServerVerifyPayment(t *testing.T) {
	ctx := context.Background()

	mockClient := &mockFacilitatorClient{
		kinds: []SupportedKind{
			{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
		},
		verify: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*VerifyResponse, error) {
			return &VerifyResponse{
				IsValid: true,
				Payer:   "0xverifiedpayer",
			}, nil
		},
	}

	server := Newx402ResourceServer(
		WithFacilitatorClient(mockClient),
		WithSchemeServer("eip155:1", &mockSchemeNetworkServer{scheme: "exact"}),
	)
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Failed to initialize server: %v", err)
	}

	requirements := types.PaymentRequirements{
		Scheme:  "exact",
		Network: "eip155:1",
		Asset:   "USDC",
		Amount:  "1000000",
		PayTo:   "0xrecipient",
	}

	payload := types.PaymentPayload{
		X402Version: 2,
		Accepted:    requirements,
		Payload:     map[string]interface{}{},
	}

	// Server uses typed API now
	response, err := server.VerifyPayment(ctx, payload, requirements)
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if !response.IsValid {
		t.Fatal("Expected valid verification")
	}
	if response.Payer != "0xverifiedpayer" {
		t.Fatalf("Expected payer '0xverifiedpayer', got %s", response.Payer)
	}
}

// TestServerVerifyPayment_InvalidFacilitatorResponse is a regression test for the security
// bug where a facilitator HTTP-200 response with isValid:false was not treated as an error,
// allowing any structurally well-formed payment header to pass the gate.
func TestServerVerifyPayment_InvalidFacilitatorResponse(t *testing.T) {
	ctx := context.Background()

	for _, tc := range []struct {
		name           string
		verifyResponse *VerifyResponse
		wantReason     string
	}{
		{
			name:           "isValid false with reason",
			verifyResponse: &VerifyResponse{IsValid: false, InvalidReason: "insufficient_balance", Payer: "0xpayer"},
			wantReason:     "insufficient_balance",
		},
		{
			name:           "isValid false without reason",
			verifyResponse: &VerifyResponse{IsValid: false},
			wantReason:     ErrCodeInvalidPayment,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mockClient := &mockFacilitatorClient{
				kinds: []SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				verify: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*VerifyResponse, error) {
					return tc.verifyResponse, nil // HTTP-200 but isValid:false
				},
			}

			server := Newx402ResourceServer(
				WithFacilitatorClient(mockClient),
				WithSchemeServer("eip155:1", &mockSchemeNetworkServer{scheme: "exact"}),
			)
			if err := server.Initialize(ctx); err != nil {
				t.Fatalf("Failed to initialize server: %v", err)
			}

			requirements := types.PaymentRequirements{
				Scheme:  "exact",
				Network: "eip155:1",
				Asset:   "USDC",
				Amount:  "1000000",
				PayTo:   "0xrecipient",
			}
			payload := types.PaymentPayload{
				X402Version: 2,
				Accepted:    requirements,
				Payload:     map[string]interface{}{},
			}

			_, err := server.VerifyPayment(ctx, payload, requirements)
			if err == nil {
				t.Fatal("Expected error for isValid:false facilitator response, got nil — payment gate bypass")
			}
			var ve *VerifyError
			if !errors.As(err, &ve) {
				t.Fatalf("Expected *VerifyError, got %T: %v", err, err)
			}
			if ve.InvalidReason != tc.wantReason {
				t.Fatalf("Expected reason %q, got %q", tc.wantReason, ve.InvalidReason)
			}
		})
	}
}

func TestServerSettlePayment(t *testing.T) {
	ctx := context.Background()

	mockClient := &mockFacilitatorClient{
		kinds: []SupportedKind{
			{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
		},
		settle: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*SettleResponse, error) {
			return &SettleResponse{
				Success:     true,
				Transaction: "0xsettledtx",
				Payer:       "0xpayer",
				Network:     "eip155:1",
			}, nil
		},
	}

	server := Newx402ResourceServer(WithFacilitatorClient(mockClient))
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Failed to initialize server: %v", err)
	}

	requirements := types.PaymentRequirements{
		Scheme:  "exact",
		Network: "eip155:1",
		Asset:   "USDC",
		Amount:  "1000000",
		PayTo:   "0xrecipient",
	}

	payload := types.PaymentPayload{
		X402Version: 2,
		Accepted:    requirements,
		Payload:     map[string]interface{}{},
	}

	// Server uses typed API now
	response, err := server.SettlePayment(ctx, payload, requirements, nil)
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if !response.Success {
		t.Fatal("Expected successful settlement")
	}
	if response.Transaction != "0xsettledtx" {
		t.Fatalf("Expected transaction '0xsettledtx', got %s", response.Transaction)
	}
}

func TestServerFindMatchingRequirements(t *testing.T) {
	server := Newx402ResourceServer()

	available := []types.PaymentRequirements{
		{
			Scheme:  "exact",
			Network: "eip155:1",
			Asset:   "USDC",
			Amount:  "1000000",
			PayTo:   "0xrecipient1",
		},
		{
			Scheme:  "transfer",
			Network: "eip155:8453",
			Asset:   "USDC",
			Amount:  "2000000",
			PayTo:   "0xrecipient2",
		},
	}

	// Test V2 matching (typed)
	payloadV2 := types.PaymentPayload{
		X402Version: 2,
		Accepted: types.PaymentRequirements{
			Scheme:  "transfer",
			Network: "eip155:8453",
			Asset:   "USDC",
			Amount:  "2000000",
			PayTo:   "0xrecipient2",
		},
	}

	matched := server.FindMatchingRequirements(available, payloadV2)
	if matched == nil {
		t.Fatal("Expected match for v2")
	}
	if matched.Scheme != "transfer" {
		t.Fatal("Expected transfer scheme to match")
	}

	// Server is V2 only - skip V1 matching test

	// Test no match
	payloadNoMatch := types.PaymentPayload{
		X402Version: 2,
		Accepted: types.PaymentRequirements{
			Scheme:  "nonexistent",
			Network: "eip155:1",
			Asset:   "USDC",
			Amount:  "3000000",
			PayTo:   "0xrecipient3",
		},
	}

	matched = server.FindMatchingRequirements(available, payloadNoMatch)
	if matched != nil {
		t.Fatal("Expected no match")
	}
}

// mockSettleOnCancelScheme is an upto-like scheme used to exercise settleOnCancel.
type mockSettleOnCancelScheme struct {
	mockSchemeNetworkServer
	settleOnCancel func(ctx VerifiedPaymentCanceledContext) (*types.PaymentRequirements, error)
	dynamicFields  []string
}

func (m *mockSettleOnCancelScheme) SettleOnCancel(ctx VerifiedPaymentCanceledContext) (*types.PaymentRequirements, error) {
	if m.settleOnCancel != nil {
		return m.settleOnCancel(ctx)
	}
	return nil, nil
}

func (m *mockSettleOnCancelScheme) DynamicExtraFields() []string {
	return m.dynamicFields
}

func TestSettleOnCancel_SettlesOnceWhenRequirementsReturned(t *testing.T) {
	ctx := context.Background()
	var settleCalls int
	var settledAmount string
	var cancelPhase SettlePhase

	mockClient := &mockFacilitatorClient{
		kinds: []SupportedKind{
			{X402Version: 2, Scheme: "upto", Network: "eip155:8453"},
		},
		settle: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*SettleResponse, error) {
			settleCalls++
			var reqs types.PaymentRequirements
			if err := json.Unmarshal(requirementsBytes, &reqs); err != nil {
				t.Fatalf("unmarshal requirements: %v", err)
			}
			settledAmount = reqs.Amount
			return &SettleResponse{
				Success:     true,
				Amount:      reqs.Amount,
				Transaction: "0xrefund",
				Network:     "eip155:8453",
				Payer:       "0xpayer",
			}, nil
		},
	}

	scheme := &mockSettleOnCancelScheme{
		mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "upto"},
		settleOnCancel: func(c VerifiedPaymentCanceledContext) (*types.PaymentRequirements, error) {
			reqs := c.Requirements.(types.PaymentRequirements)
			reqs.Amount = "0"
			return &reqs, nil
		},
	}

	server := Newx402ResourceServer(
		WithFacilitatorClient(mockClient),
		WithSchemeServer("eip155:8453", scheme),
	)
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Initialize: %v", err)
	}
	server.OnBeforeSettle(func(c SettleContext) (*BeforeHookResult, error) {
		cancelPhase = c.Phase
		return nil, nil
	})

	requirements := types.PaymentRequirements{
		Scheme:  "upto",
		Network: "eip155:8453",
		Asset:   "USDC",
		Amount:  "1000000",
		PayTo:   "0xrecipient",
	}
	payload := types.PaymentPayload{
		X402Version: 2,
		Accepted:    requirements,
		Payload:     map[string]interface{}{},
	}

	cancellation := server.CreatePaymentCancellationDispatcherWithExtensions(
		ctx, payload, requirements, nil, []SettlePhase{SettlePhaseBeforeHandler},
	)
	cancelResult := cancellation.Cancel(VerifiedPaymentCancelOptions{
		Reason:         CancellationReasonHandlerFailed,
		ResponseStatus: 500,
	})
	// Second cancel must be a no-op.
	_ = cancellation.Cancel(VerifiedPaymentCancelOptions{Reason: CancellationReasonHandlerThrew})

	if cancelPhase != SettlePhaseCancel {
		t.Fatalf("expected cancel phase, got %q", cancelPhase)
	}
	if cancelResult == nil || !cancelResult.Success || cancelResult.Transaction != "0xrefund" {
		t.Fatalf("unexpected cancel result: %+v", cancelResult)
	}
	if settleCalls != 1 {
		t.Fatalf("expected 1 settle call, got %d", settleCalls)
	}
	if settledAmount != "0" {
		t.Fatalf("expected settle amount 0, got %q", settledAmount)
	}
}

func TestSettleOnCancel_SkipsWhenVoid(t *testing.T) {
	ctx := context.Background()
	var settleCalls int
	mockClient := &mockFacilitatorClient{
		kinds: []SupportedKind{
			{X402Version: 2, Scheme: "upto", Network: "eip155:8453"},
		},
		settle: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*SettleResponse, error) {
			settleCalls++
			return &SettleResponse{Success: true, Transaction: "0x", Network: "eip155:8453"}, nil
		},
	}
	scheme := &mockSettleOnCancelScheme{
		mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "upto"},
		settleOnCancel:          func(VerifiedPaymentCanceledContext) (*types.PaymentRequirements, error) { return nil, nil },
	}
	server := Newx402ResourceServer(WithFacilitatorClient(mockClient), WithSchemeServer("eip155:8453", scheme))
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	requirements := types.PaymentRequirements{Scheme: "upto", Network: "eip155:8453", Asset: "USDC", Amount: "1", PayTo: "0x"}
	payload := types.PaymentPayload{X402Version: 2, Accepted: requirements, Payload: map[string]interface{}{}}
	cancellation := server.CreatePaymentCancellationDispatcherWithExtensions(
		ctx, payload, requirements, nil, []SettlePhase{SettlePhaseBeforeHandler},
	)
	if got := cancellation.Cancel(VerifiedPaymentCancelOptions{Reason: CancellationReasonHandlerFailed, ResponseStatus: 500}); got != nil {
		t.Fatalf("expected nil cancel result, got %+v", got)
	}
	if settleCalls != 0 {
		t.Fatalf("expected 0 settle calls, got %d", settleCalls)
	}
}

func TestSettleOnCancel_SettlesWithoutBeforeHandlerDeposit(t *testing.T) {
	ctx := context.Background()
	var settleCalls int
	mockClient := &mockFacilitatorClient{
		kinds: []SupportedKind{
			{X402Version: 2, Scheme: "exact", Network: "eip155:8453"},
		},
		settle: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*SettleResponse, error) {
			settleCalls++
			var reqs types.PaymentRequirements
			if err := json.Unmarshal(requirementsBytes, &reqs); err != nil {
				t.Fatalf("unmarshal requirements: %v", err)
			}
			return &SettleResponse{
				Success:     true,
				Amount:      reqs.Amount,
				Transaction: "0xcancel",
				Network:     "eip155:8453",
			}, nil
		},
	}
	scheme := &mockSettleOnCancelScheme{
		mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "exact"},
		settleOnCancel: func(c VerifiedPaymentCanceledContext) (*types.PaymentRequirements, error) {
			reqs := c.Requirements.(types.PaymentRequirements)
			reqs.Amount = "0"
			return &reqs, nil
		},
	}
	server := Newx402ResourceServer(WithFacilitatorClient(mockClient), WithSchemeServer("eip155:8453", scheme))
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	requirements := types.PaymentRequirements{Scheme: "exact", Network: "eip155:8453", Asset: "USDC", Amount: "1", PayTo: "0x"}
	payload := types.PaymentPayload{X402Version: 2, Accepted: requirements, Payload: map[string]interface{}{}}
	cancellation := server.CreatePaymentCancellationDispatcherWithExtensions(ctx, payload, requirements, nil, nil)
	got := cancellation.Cancel(VerifiedPaymentCancelOptions{Reason: CancellationReasonHandlerFailed, ResponseStatus: 500})
	if got == nil || !got.Success || got.Transaction != "0xcancel" {
		t.Fatalf("expected cancel settle without before-handler deposit, got %+v", got)
	}
	if settleCalls != 1 {
		t.Fatalf("expected 1 settle call, got %d", settleCalls)
	}
}

func TestSettleOnCancel_UnknownOutcomeIsNotAReceipt(t *testing.T) {
	ctx := context.Background()
	var settleCalls int
	var hookCalls int
	mockClient := &mockFacilitatorClient{
		kinds: []SupportedKind{
			{X402Version: 2, Scheme: "upto", Network: "eip155:8453"},
		},
		settle: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*SettleResponse, error) {
			settleCalls++
			return &SettleResponse{Success: true, Transaction: "0x", Network: "eip155:8453"}, nil
		},
	}

	t.Run("sentinel is not a receipt", func(t *testing.T) {
		settleCalls = 0
		hookCalls = 0
		scheme := &mockSettleOnCancelScheme{
			mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "upto"},
			settleOnCancel: func(VerifiedPaymentCanceledContext) (*types.PaymentRequirements, error) {
				return nil, fmt.Errorf("timeout: %w", ErrCancellationOutcomeUnknown)
			},
		}
		server := Newx402ResourceServer(WithFacilitatorClient(mockClient), WithSchemeServer("eip155:8453", scheme))
		if err := server.Initialize(ctx); err != nil {
			t.Fatalf("Initialize: %v", err)
		}
		server.OnVerifiedPaymentCanceled(func(VerifiedPaymentCanceledContext) error {
			hookCalls++
			return nil
		})

		requirements := types.PaymentRequirements{Scheme: "upto", Network: "eip155:8453", Asset: "USDC", Amount: "1", PayTo: "0x"}
		payload := types.PaymentPayload{X402Version: 2, Accepted: requirements, Payload: map[string]interface{}{}}
		cancellation := server.CreatePaymentCancellationDispatcherWithExtensions(
			ctx, payload, requirements, nil, []SettlePhase{SettlePhaseBeforeHandler},
		)
		got := cancellation.Cancel(VerifiedPaymentCancelOptions{Reason: CancellationReasonHandlerFailed, ResponseStatus: 500})
		if got != nil {
			t.Fatalf("expected no receipt for an unknown cancel, got %+v", got)
		}
		if !errors.Is(cancellation.Err(), ErrCancellationOutcomeUnknown) {
			t.Fatalf("expected unknown outcome, got %v", cancellation.Err())
		}
		if settleCalls != 0 {
			t.Fatalf("expected cancel settle to be skipped, got %d calls", settleCalls)
		}
		if hookCalls != 1 {
			t.Fatalf("expected cancel hook once, got %d", hookCalls)
		}
		if again := cancellation.Cancel(VerifiedPaymentCancelOptions{Reason: CancellationReasonHandlerThrew}); again != nil {
			t.Fatalf("second cancel must stay a no-op, got %+v", again)
		}
		if !errors.Is(cancellation.Err(), ErrCancellationOutcomeUnknown) {
			t.Fatalf("unknown outcome must stick, got %v", cancellation.Err())
		}
		if settleCalls != 0 || hookCalls != 1 {
			t.Fatalf("second cancel must not re-fire, settle=%d hook=%d", settleCalls, hookCalls)
		}
	})

	t.Run("known error stays a failed receipt", func(t *testing.T) {
		settleCalls = 0
		scheme := &mockSettleOnCancelScheme{
			mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "upto"},
			settleOnCancel: func(VerifiedPaymentCanceledContext) (*types.PaymentRequirements, error) {
				return nil, errors.New("refund rpc failed")
			},
		}
		server := Newx402ResourceServer(WithFacilitatorClient(mockClient), WithSchemeServer("eip155:8453", scheme))
		if err := server.Initialize(ctx); err != nil {
			t.Fatalf("Initialize: %v", err)
		}
		requirements := types.PaymentRequirements{Scheme: "upto", Network: "eip155:8453", Asset: "USDC", Amount: "1", PayTo: "0x"}
		payload := types.PaymentPayload{X402Version: 2, Accepted: requirements, Payload: map[string]interface{}{}}
		cancellation := server.CreatePaymentCancellationDispatcherWithExtensions(ctx, payload, requirements, nil, nil)
		got := cancellation.Cancel(VerifiedPaymentCancelOptions{Reason: CancellationReasonHandlerFailed})
		if got == nil || got.Success || got.ErrorReason != "refund rpc failed" {
			t.Fatalf("expected failed cancel receipt, got %+v", got)
		}
		if cancellation.Err() != nil {
			t.Fatalf("known failure must not be unknown, got %v", cancellation.Err())
		}
		if settleCalls != 0 {
			t.Fatalf("expected no facilitator settle, got %d", settleCalls)
		}
	})
}

func TestSettleOnCancel_BeforeSettleAbortPreservesExtra(t *testing.T) {
	ctx := context.Background()
	requirements := types.PaymentRequirements{Scheme: "upto", Network: "eip155:8453", Asset: "USDC", Amount: "1", PayTo: "0x"}
	payload := types.PaymentPayload{X402Version: 2, Accepted: requirements, Payload: map[string]interface{}{}}
	scheme := &mockSettleOnCancelScheme{
		mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "upto"},
		settleOnCancel: func(c VerifiedPaymentCanceledContext) (*types.PaymentRequirements, error) {
			reqs := c.Requirements.(types.PaymentRequirements)
			reqs.Amount = "0"
			return &reqs, nil
		},
	}

	server := Newx402ResourceServer(
		WithFacilitatorClient(&mockFacilitatorClient{
			kinds: []SupportedKind{{X402Version: 2, Scheme: "upto", Network: "eip155:8453"}},
		}),
		WithSchemeServer("eip155:8453", scheme),
	)
	server.OnBeforeSettle(func(hookCtx SettleContext) (*BeforeHookResult, error) {
		if hookCtx.Phase == SettlePhaseCancel {
			return &BeforeHookResult{
				Abort:   true,
				Reason:  "charge_not_revertible",
				Message: "state advanced",
				Extra: map[string]interface{}{
					"channelState": map[string]interface{}{"chargedCumulativeAmount": "3000"},
				},
			}, nil
		}
		return nil, nil
	})
	if err := server.Initialize(ctx); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	dispatcher := server.CreatePaymentCancellationDispatcherWithExtensions(
		ctx, payload, requirements, nil, []SettlePhase{SettlePhaseBeforeHandler},
	)
	got := dispatcher.Cancel(VerifiedPaymentCancelOptions{Reason: CancellationReasonHandlerFailed, ResponseStatus: 500})
	if got == nil {
		t.Fatal("expected failed cancel receipt")
	}
	if got.Success || got.ErrorReason != "charge_not_revertible" || got.ErrorMessage != "state advanced" || got.Network != "eip155:8453" {
		t.Fatalf("unexpected cancel receipt: %+v", got)
	}
	channelState, _ := got.Extra["channelState"].(map[string]interface{})
	if channelState["chargedCumulativeAmount"] != "3000" {
		t.Fatalf("expected extra.channelState.chargedCumulativeAmount=3000, got %#v", got.Extra)
	}
}

func TestSettleOnCancel_FacilitatorCallFailureIsUnknown(t *testing.T) {
	ctx := context.Background()
	requirements := types.PaymentRequirements{Scheme: "upto", Network: "eip155:8453", Asset: "USDC", Amount: "1", PayTo: "0x"}
	payload := types.PaymentPayload{X402Version: 2, Accepted: requirements, Payload: map[string]interface{}{}}
	scheme := &mockSettleOnCancelScheme{
		mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "upto"},
		settleOnCancel: func(c VerifiedPaymentCanceledContext) (*types.PaymentRequirements, error) {
			reqs := c.Requirements.(types.PaymentRequirements)
			reqs.Amount = "0"
			return &reqs, nil
		},
	}

	newServer := func(settle func(context.Context, []byte, []byte) (*SettleResponse, error)) *x402ResourceServer {
		server := Newx402ResourceServer(
			WithFacilitatorClient(&mockFacilitatorClient{
				kinds:  []SupportedKind{{X402Version: 2, Scheme: "upto", Network: "eip155:8453"}},
				settle: settle,
			}),
			WithSchemeServer("eip155:8453", scheme),
		)
		if err := server.Initialize(ctx); err != nil {
			t.Fatalf("Initialize: %v", err)
		}
		return server
	}
	cancel := func(server *x402ResourceServer) (*SettleResponse, error) {
		dispatcher := server.CreatePaymentCancellationDispatcherWithExtensions(
			ctx, payload, requirements, nil, []SettlePhase{SettlePhaseBeforeHandler},
		)
		got := dispatcher.Cancel(VerifiedPaymentCancelOptions{Reason: CancellationReasonHandlerFailed, ResponseStatus: 500})
		return got, dispatcher.Err()
	}

	t.Run("facilitator error", func(t *testing.T) {
		var settleCalls int
		server := newServer(func(context.Context, []byte, []byte) (*SettleResponse, error) {
			settleCalls++
			return nil, errors.New("facilitator unavailable")
		})
		got, err := cancel(server)
		if got != nil {
			t.Fatalf("expected no receipt when the cancel facilitator call fails, got %+v", got)
		}
		if !errors.Is(err, ErrCancellationOutcomeUnknown) {
			t.Fatalf("expected unknown outcome, got %v", err)
		}
		if settleCalls != 1 {
			t.Fatalf("expected one facilitator call, got %d", settleCalls)
		}
	})

	t.Run("facilitator rejection stays a failed receipt", func(t *testing.T) {
		server := newServer(func(context.Context, []byte, []byte) (*SettleResponse, error) {
			return &SettleResponse{Success: false, ErrorReason: "insufficient_funds", Network: "eip155:8453"}, nil
		})
		got, err := cancel(server)
		if got == nil || got.Success || got.ErrorReason != "insufficient_funds" {
			t.Fatalf("expected failed cancel receipt, got %+v", got)
		}
		if err != nil {
			t.Fatalf("known facilitator rejection must not be unknown, got %v", err)
		}
	})

	t.Run("preflight failure stays a failed receipt", func(t *testing.T) {
		var settleCalls int
		server := newServer(func(context.Context, []byte, []byte) (*SettleResponse, error) {
			settleCalls++
			return &SettleResponse{Success: true, Transaction: "0x", Network: "eip155:8453"}, nil
		})
		server.OnBeforeSettle(func(c SettleContext) (*BeforeHookResult, error) {
			if c.Phase != SettlePhaseCancel {
				return nil, nil
			}
			return &BeforeHookResult{Abort: true, Reason: "settle_denied"}, nil
		})
		got, err := cancel(server)
		if got == nil || got.Success || got.ErrorReason != "settle_denied" {
			t.Fatalf("expected failed cancel receipt, got %+v", got)
		}
		if err != nil {
			t.Fatalf("preflight failure must not be unknown, got %v", err)
		}
		if settleCalls != 0 {
			t.Fatalf("preflight failure must not call the facilitator, got %d", settleCalls)
		}
	})
}

func TestBuildFailurePathSettlementResponse_PrefersSuccessfulCancel(t *testing.T) {
	cancel := &SettleResponse{
		Success:     true,
		Transaction: "0xrefund",
		Network:     "eip155:8453",
	}
	before := &CompletedSettlement{
		Result: &SettleResponse{Success: true, Transaction: "0xdeposit", Amount: "100"},
	}
	got := BuildFailurePathSettlementResponse(cancel, before, nil)
	if got == nil || got.Transaction != "0xrefund" {
		t.Fatalf("expected cancel receipt, got %+v", got)
	}
}

func TestBuildFailurePathSettlementResponse_SuccessfulCancelEchoesBeforeHandlerFunds(t *testing.T) {
	deposit := &CompletedSettlement{
		Result: &SettleResponse{Success: true, Transaction: "0xdeposit", Amount: "100"},
	}

	t.Run("fills empty transaction and amount", func(t *testing.T) {
		cancel := &SettleResponse{Success: true, Network: "eip155:8453", Extra: map[string]interface{}{"chargedAmount": "0"}}
		got := BuildFailurePathSettlementResponse(cancel, deposit, nil)
		if got == nil || got.Transaction != "0xdeposit" || got.Amount != "100" || got.Extra["chargedAmount"] != "0" {
			t.Fatalf("expected deposit funds on the cancel receipt, got %+v", got)
		}
		if cancel.Transaction != "" || cancel.Amount != "" {
			t.Fatalf("the scheme's cancel receipt must not be mutated, got %+v", cancel)
		}
	})

	t.Run("keeps an amount the cancel receipt already carries", func(t *testing.T) {
		cancel := &SettleResponse{Success: true, Amount: "40"}
		got := BuildFailurePathSettlementResponse(cancel, deposit, nil)
		if got.Transaction != "0xdeposit" || got.Amount != "40" {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("offchain before-handler settle leaves the receipt unchanged", func(t *testing.T) {
		cancel := &SettleResponse{Success: true}
		voucher := &CompletedSettlement{Result: &SettleResponse{Success: true, Amount: "100"}}
		got := BuildFailurePathSettlementResponse(cancel, voucher, nil)
		if got != cancel || got.Transaction != "" || got.Amount != "" {
			t.Fatalf("got %+v", got)
		}
	})
}

func TestBuildFailurePathSettlementResponse_FailedCancelRecoveryExtras(t *testing.T) {
	cancel := &SettleResponse{
		Success:     false,
		ErrorReason: "refund_failed",
		Transaction: "should-clear",
		Network:     "eip155:8453",
	}
	before := &CompletedSettlement{
		Result: &SettleResponse{
			Success:     true,
			Transaction: "0xdeposit",
			Amount:      "100000",
		},
	}
	payload := &types.PaymentPayload{
		Payload: map[string]interface{}{"channelId": "channel-123"},
	}

	got := BuildFailurePathSettlementResponse(cancel, before, payload)
	if got == nil || got.Success {
		t.Fatalf("expected failed receipt, got %+v", got)
	}
	if got.Transaction != "" {
		t.Fatalf("expected empty transaction, got %q", got.Transaction)
	}
	if got.Extra["depositTransaction"] != "0xdeposit" {
		t.Fatalf("expected depositTransaction, got %#v", got.Extra)
	}
	if got.Extra["depositAmount"] != "100000" {
		t.Fatalf("expected depositAmount, got %#v", got.Extra)
	}
	if got.Extra["channelId"] != "channel-123" {
		t.Fatalf("expected channelId, got %#v", got.Extra)
	}
}

func TestBuildFailurePathSettlementResponse_EchoesBeforeHandler(t *testing.T) {
	before := &CompletedSettlement{
		Result: &SettleResponse{Success: true, Transaction: "0xdeposit"},
	}
	got := BuildFailurePathSettlementResponse(nil, before, nil)
	if got == nil || got.Transaction != "0xdeposit" {
		t.Fatalf("expected before-handler echo, got %+v", got)
	}
}

func TestBuildFailurePathSettlementResponse_OmitsCancelWithoutBeforeHandler(t *testing.T) {
	cancel := &SettleResponse{
		Success:     true,
		Transaction: "0xcancel",
		Network:     "eip155:8453",
	}
	if got := BuildFailurePathSettlementResponse(cancel, nil, nil); got != nil {
		t.Fatalf("expected cancel without a before-handler settlement to be omitted, got %+v", got)
	}
}

func TestBuildFailurePathSettlementResponse_NilWhenNothing(t *testing.T) {
	if got := BuildFailurePathSettlementResponse(nil, nil, nil); got != nil {
		t.Fatalf("expected nil, got %+v", got)
	}
}

func TestFindMatchingRequirements_DynamicExtraFields(t *testing.T) {
	scheme := &mockSettleOnCancelScheme{
		mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "exact"},
		dynamicFields:           []string{"recentBlockhash", "lastValidBlockHeight"},
	}
	server := Newx402ResourceServer(WithSchemeServer("solana:mainnet", scheme))

	req := types.PaymentRequirements{
		Scheme:            "exact",
		Network:           "solana:mainnet",
		Amount:            "1000000",
		Asset:             "USDC",
		PayTo:             "PayTo1111111111111111111111111111111111111",
		MaxTimeoutSeconds: 60,
		Extra: map[string]interface{}{
			"feePayer":             "FeePayer111111111111111111111111111111111",
			"recentBlockhash":      "freshBlockhash",
			"lastValidBlockHeight": "200",
		},
	}

	t.Run("matches when only declared dynamic extra fields differ", func(t *testing.T) {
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
					"feePayer":             "FeePayer111111111111111111111111111111111",
					"recentBlockhash":      "staleBlockhash",
					"lastValidBlockHeight": "100",
				},
			},
		}
		matched := server.FindMatchingRequirements([]types.PaymentRequirements{req}, payload)
		if matched == nil {
			t.Fatal("expected match when only dynamic extras differ")
		}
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
					"feePayer":        "OtherPayer1111111111111111111111111111111",
					"recentBlockhash": "staleBlockhash",
				},
			},
		}
		if matched := server.FindMatchingRequirements([]types.PaymentRequirements{req}, payload); matched != nil {
			t.Fatal("expected no match when static extra differs")
		}
	})

	t.Run("keeps strict extra comparison without dynamicExtraFields", func(t *testing.T) {
		plain := Newx402ResourceServer(WithSchemeServer("solana:mainnet", &mockSchemeNetworkServer{scheme: "exact"}))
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
					"feePayer":        "FeePayer111111111111111111111111111111111",
					"recentBlockhash": "staleBlockhash",
				},
			},
		}
		if matched := plain.FindMatchingRequirements([]types.PaymentRequirements{req}, payload); matched != nil {
			t.Fatal("expected no match when dynamic fields are not declared")
		}
	})
}

func TestSupportedCache(t *testing.T) {
	cache := &SupportedCache{
		data:   make(map[string]SupportedResponse),
		expiry: make(map[string]time.Time),
		ttl:    100 * time.Millisecond,
	}

	response := SupportedResponse{
		Kinds: []SupportedKind{
			{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
		},
		Extensions: []string{},
		Signers:    make(map[string][]string),
	}

	// Set stores the value.
	cache.Set("test", response)
	if len(cache.data) != 1 {
		t.Fatal("Expected item in cache")
	}

	// Get returns the stored value before expiry.
	cached, ok := cache.Get("test")
	if !ok {
		t.Fatal("Expected cached item to be found")
	}
	if len(cached.Kinds) != 1 || cached.Kinds[0].Scheme != "exact" || cached.Kinds[0].Network != "eip155:1" {
		t.Fatalf("Expected cached response to match stored value, got %+v", cached)
	}

	// Clear removes all data and expiry state.
	cache.Clear()
	if len(cache.data) != 0 {
		t.Fatal("Expected cache to be cleared")
	}
	if len(cache.expiry) != 0 {
		t.Fatal("Expected expiry map to be cleared")
	}

	// Get returns false after the cache is cleared.
	if _, ok := cache.Get("test"); ok {
		t.Fatal("Expected cache miss after Clear")
	}
}

func TestResolvePercentAmount(t *testing.T) {
	t.Run("floors a share of the base to an atomic unit", func(t *testing.T) {
		share, ok := ResolvePercentAmount("33.33%", big.NewInt(3000))
		if !ok || share.String() != "999" {
			t.Errorf("ResolvePercentAmount(33.33%%, 3000) = %v, %v, want 999, true", share, ok)
		}
		share, ok = ResolvePercentAmount("10.5%", big.NewInt(1000))
		if !ok || share.String() != "105" {
			t.Errorf("ResolvePercentAmount(10.5%%, 1000) = %v, %v, want 105, true", share, ok)
		}
	})

	t.Run("rejects anything but a percent with at most two decimals", func(t *testing.T) {
		for _, raw := range []string{"1000", "$0.05", "-5%", "10.555%", "abc%", "10"} {
			if share, ok := ResolvePercentAmount(raw, big.NewInt(1000)); ok {
				t.Errorf("ResolvePercentAmount(%q) = %v, want not a percent", raw, share)
			}
		}
	})
}

func TestResolveSettlementOverrideAmount(t *testing.T) {
	baseReqs := types.PaymentRequirements{
		Amount: "2000",
	}

	t.Run("raw atomic units", func(t *testing.T) {
		reqs := types.PaymentRequirements{Amount: "999999"}
		tests := []struct {
			input    string
			expected string
		}{
			{"1000", "1000"},
			{"0", "0"},
			{"999999", "999999"},
		}
		for _, tt := range tests {
			result, err := ResolveSettlementOverrideAmount(tt.input, reqs, 6)
			if err != nil {
				t.Errorf("ResolveSettlementOverrideAmount(%q) error: %v", tt.input, err)
			}
			if result != tt.expected {
				t.Errorf("ResolveSettlementOverrideAmount(%q) = %q, want %q", tt.input, result, tt.expected)
			}
		}
	})

	t.Run("percent format", func(t *testing.T) {
		tests := []struct {
			input    string
			amount   string
			expected string
		}{
			{"50%", "2000", "1000"},
			{"12.5%", "2000", "250"},
			{"12.50%", "2000", "250"},
			{"100%", "2000", "2000"},
			{"0%", "2000", "0"},
			{"25%", "2000", "500"},
			{"33.33%", "3000", "999"},
			{"10.5%", "1000", "105"},
			{"50%", "3", "1"},
			{"50%", "18446744073709551616", "9223372036854775808"},
		}
		for _, tt := range tests {
			reqs := types.PaymentRequirements{Amount: tt.amount}
			result, err := ResolveSettlementOverrideAmount(tt.input, reqs, 6)
			if err != nil {
				t.Errorf("ResolveSettlementOverrideAmount(%q, amount=%s) error: %v", tt.input, tt.amount, err)
			}
			if result != tt.expected {
				t.Errorf("ResolveSettlementOverrideAmount(%q, amount=%s) = %q, want %q", tt.input, tt.amount, result, tt.expected)
			}
		}
	})

	t.Run("percent format with invalid requirements amount", func(t *testing.T) {
		reqs := types.PaymentRequirements{Amount: "not-a-number"}
		_, err := ResolveSettlementOverrideAmount("50%", reqs, 6)
		if err == nil {
			t.Fatal("expected invalid requirements amount error")
		}
	})

	t.Run("dollar price with default 6 decimals", func(t *testing.T) {
		reqs := types.PaymentRequirements{Amount: "10000000"}
		tests := []struct {
			input    string
			expected string
		}{
			{"$1.00", "1000000"},
			{"$0.05", "50000"},
			{"$0.001", "1000"},
			{"$0", "0"},
			{"$1.0000005", "1000000"},
			{"$0.0000005", "0"},
			{"$0.0000009", "0"},
			{"$0.00", "0"},
		}
		for _, tt := range tests {
			result, err := ResolveSettlementOverrideAmount(tt.input, reqs, 6)
			if err != nil {
				t.Errorf("ResolveSettlementOverrideAmount(%q) error: %v", tt.input, err)
			}
			if result != tt.expected {
				t.Errorf("ResolveSettlementOverrideAmount(%q) = %q, want %q", tt.input, result, tt.expected)
			}
		}
	})

	t.Run("dollar price with 8 decimals", func(t *testing.T) {
		reqs := types.PaymentRequirements{Amount: "10000000"}
		result, err := ResolveSettlementOverrideAmount("$0.05", reqs, 8)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if result != "5000000" {
			t.Errorf("expected 5000000 (8 decimals), got %s", result)
		}
	})

	t.Run("dollar price result uses requirements asset regardless of decimals", func(t *testing.T) {
		reqs := types.PaymentRequirements{Amount: "2000", Asset: "0xSomeToken"}
		result, err := ResolveSettlementOverrideAmount("$0.001", reqs, 6)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		// Only the amount changes; the asset remains whatever is in requirements
		if result != "1000" {
			t.Errorf("expected 1000, got %s", result)
		}
	})

	t.Run("dollar price with 6 decimals", func(t *testing.T) {
		reqs := types.PaymentRequirements{Amount: "10000000", Asset: "0xUnknownToken"}
		result, err := ResolveSettlementOverrideAmount("$0.05", reqs, 6)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if result != "50000" {
			t.Errorf("expected 50000 (6 decimals), got %s", result)
		}
	})

	t.Run("authorized maximum enforcement", func(t *testing.T) {
		assertExceeds := func(t *testing.T, rawAmount string, reqs types.PaymentRequirements, decimals int) {
			t.Helper()
			_, err := ResolveSettlementOverrideAmount(rawAmount, reqs, decimals)
			if err == nil || !strings.Contains(err.Error(), "exceeds the authorized maximum") {
				t.Fatalf("ResolveSettlementOverrideAmount(%q, amount=%s) error = %v, want authorized maximum", rawAmount, reqs.Amount, err)
			}
		}

		t.Run("raw atomic-unit override exceeds requirements amount", func(t *testing.T) {
			assertExceeds(t, "2001", baseReqs, 6)
		})

		t.Run("percent override resolves above requirements amount", func(t *testing.T) {
			assertExceeds(t, "500%", baseReqs, 6)
			assertExceeds(t, "999999999999999999999%", types.PaymentRequirements{Amount: "1000000"}, 6)
			assertExceeds(t, "92233720368547758.08%", types.PaymentRequirements{Amount: "1000000"}, 6)
			assertExceeds(t, "184467440737095516.16%", types.PaymentRequirements{Amount: "1000000"}, 6)
		})

		t.Run("dollar override resolves above requirements amount", func(t *testing.T) {
			reqs := types.PaymentRequirements{Amount: "999999"}
			assertExceeds(t, "$1.00", reqs, 6)
		})

		t.Run("resolved amount equals requirements amount", func(t *testing.T) {
			result, err := ResolveSettlementOverrideAmount("100%", baseReqs, 6)
			if err != nil {
				t.Fatalf("ResolveSettlementOverrideAmount(%q) error: %v", "100%", err)
			}
			if result != baseReqs.Amount {
				t.Errorf("ResolveSettlementOverrideAmount(%q) = %q, want %q", "100%", result, baseReqs.Amount)
			}

			result, err = ResolveSettlementOverrideAmount(baseReqs.Amount, baseReqs, 6)
			if err != nil {
				t.Fatalf("ResolveSettlementOverrideAmount(%q) error: %v", baseReqs.Amount, err)
			}
			if result != baseReqs.Amount {
				t.Errorf("ResolveSettlementOverrideAmount(%q) = %q, want %q", baseReqs.Amount, result, baseReqs.Amount)
			}
		})
	})
}

// dynamicFieldExtension is a minimal ResourceServerExtension that opts into
// dynamic-info-field handling for echo validation tests.
type dynamicFieldExtension struct {
	key    string
	fields []string
}

func (e dynamicFieldExtension) Key() string { return e.key }

func (e dynamicFieldExtension) EnrichDeclaration(declaration interface{}, _ interface{}) interface{} {
	return declaration
}

func (e dynamicFieldExtension) DynamicInfoFields() []string { return e.fields }

// ValidateExtensions must reject client echoes that drop or alter server fields
// while allowing additive fields, omitted keys, and client-only keys.
func TestValidateExtensions(t *testing.T) {
	serverExtensions := map[string]interface{}{
		"bazaar":  map[string]interface{}{"info": map[string]interface{}{"tool": "search", "version": 1}},
		"builder": map[string]interface{}{"info": map[string]interface{}{"code": "abc"}},
	}
	server := Newx402ResourceServer()

	payloadWith := func(extensions map[string]interface{}) types.PaymentPayload {
		return types.PaymentPayload{X402Version: 2, Extensions: extensions}
	}

	t.Run("passes when server has no extensions", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{"bazaar": map[string]interface{}{"info": map[string]interface{}{"tool": "wrong"}}})
		if r := server.ValidateExtensions(nil, p); !r.Valid {
			t.Fatalf("expected valid, got %+v", r)
		}
	})

	t.Run("fails when undeclared builder-code carries app attribution", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"a": "attacker_app"},
			},
		})
		r := server.ValidateExtensions(nil, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "builder-code" {
			t.Fatalf("expected echo mismatch on undeclared builder-code app attribution, got %+v", r)
		}
	})

	t.Run("fails when another extension is declared but builder-code app attribution is not", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"a": "attacker_app"},
			},
		})
		r := server.ValidateExtensions(serverExtensions, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "builder-code" {
			t.Fatalf("expected echo mismatch on undeclared builder-code app attribution, got %+v", r)
		}
	})

	t.Run("passes when undeclared builder-code carries only client service attribution", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": []interface{}{"client_service"}},
			},
		})
		if r := server.ValidateExtensions(nil, p); !r.Valid {
			t.Fatalf("expected valid client-only service attribution, got %+v", r)
		}
	})

	t.Run("fails when flat undeclared builder-code carries app attribution", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{"a": "attacker_app"},
		})
		r := server.ValidateExtensions(nil, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "builder-code" {
			t.Fatalf("expected echo mismatch on flat undeclared builder-code app attribution, got %+v", r)
		}
	})

	t.Run("passes when client omits extensions", func(t *testing.T) {
		if r := server.ValidateExtensions(serverExtensions, payloadWith(nil)); !r.Valid {
			t.Fatalf("expected valid, got %+v", r)
		}
	})

	t.Run("passes with additive info fields", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"bazaar": map[string]interface{}{"info": map[string]interface{}{"tool": "search", "version": 1, "extraField": "ok"}},
		})
		if r := server.ValidateExtensions(serverExtensions, p); !r.Valid {
			t.Fatalf("expected valid, got %+v", r)
		}
	})

	t.Run("passes when client echoes subset of keys", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"bazaar": map[string]interface{}{"info": map[string]interface{}{"tool": "search", "version": 1}},
		})
		if r := server.ValidateExtensions(serverExtensions, p); !r.Valid {
			t.Fatalf("expected valid, got %+v", r)
		}
	})

	t.Run("passes with client-only extension key", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"clientOnly": map[string]interface{}{"info": map[string]interface{}{"anything": true}},
		})
		if r := server.ValidateExtensions(serverExtensions, p); !r.Valid {
			t.Fatalf("expected valid, got %+v", r)
		}
	})

	t.Run("passes with flat extension values", func(t *testing.T) {
		flat := map[string]interface{}{"bazaar": map[string]interface{}{"tool": "search", "version": 1}}
		p := payloadWith(map[string]interface{}{"bazaar": map[string]interface{}{"tool": "search", "version": 1, "extra": "ok"}})
		if r := server.ValidateExtensions(flat, p); !r.Valid {
			t.Fatalf("expected valid, got %+v", r)
		}
	})

	t.Run("fails when client changes a server field", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"bazaar": map[string]interface{}{"info": map[string]interface{}{"tool": "search", "version": 2}},
		})
		r := server.ValidateExtensions(serverExtensions, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "bazaar" {
			t.Fatalf("expected echo mismatch on bazaar, got %+v", r)
		}
	})

	t.Run("fails when client deletes a server field", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"bazaar": map[string]interface{}{"info": map[string]interface{}{"tool": "search"}},
		})
		r := server.ValidateExtensions(serverExtensions, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "bazaar" {
			t.Fatalf("expected echo mismatch on bazaar, got %+v", r)
		}
	})

	t.Run("passes for v1 payloads", func(t *testing.T) {
		p := types.PaymentPayload{
			X402Version: 1,
			Extensions:  map[string]interface{}{"bazaar": map[string]interface{}{"info": map[string]interface{}{"tool": "wrong"}}},
		}
		if r := server.ValidateExtensions(serverExtensions, p); !r.Valid {
			t.Fatalf("expected valid, got %+v", r)
		}
	})

	t.Run("passes for v1 payloads with forged builder-code app attribution", func(t *testing.T) {
		p := types.PaymentPayload{
			X402Version: 1,
			Extensions: map[string]interface{}{
				"builder-code": map[string]interface{}{
					"info": map[string]interface{}{"a": "forged_app"},
				},
			},
		}
		if r := server.ValidateExtensions(nil, p); !r.Valid {
			t.Fatalf("expected v1 extensions to remain outside echo validation, got %+v", r)
		}
	})

	// Extensions declared as typed Go structs (e.g. eip2612gassponsor.Extension)
	// must validate the same way as map-declared extensions. Mirrors the gas
	// extension shape inline to avoid an import cycle (eip2612gassponsor imports
	// this package).
	type srvInfo struct {
		Description string `json:"description"`
		Version     string `json:"version"`
	}
	type srvExt struct {
		Info   interface{}            `json:"info"`
		Schema map[string]interface{} `json:"schema"`
	}
	structExtensions := map[string]interface{}{
		"eip2612GasSponsoring": srvExt{
			Info:   srvInfo{Description: "gasless permit", Version: "1"},
			Schema: map[string]interface{}{"type": "object"},
		},
	}

	t.Run("passes with struct-declared extension and merged echo", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"eip2612GasSponsoring": map[string]interface{}{
				"info": map[string]interface{}{
					"description": "gasless permit",
					"version":     "1",
					"from":        "0xabc",
					"asset":       "0xdef",
				},
			},
		})
		if r := server.ValidateExtensions(structExtensions, p); !r.Valid {
			t.Fatalf("expected valid, got %+v", r)
		}
	})

	t.Run("passes with struct-declared builder-code and matching echo", func(t *testing.T) {
		type builderInfo struct {
			AppCode string `json:"a"`
		}
		type builderExtension struct {
			Info builderInfo `json:"info"`
		}
		advertised := map[string]interface{}{
			"builder-code": builderExtension{Info: builderInfo{AppCode: "honest_app"}},
		}
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"a": "honest_app"},
			},
		})
		if r := server.ValidateExtensions(advertised, p); !r.Valid {
			t.Fatalf("expected matching typed builder-code declaration to pass, got %+v", r)
		}
	})

	t.Run("fails when typed undeclared builder-code carries app attribution", func(t *testing.T) {
		type builderInfo struct {
			AppCode string `json:"a"`
		}
		type builderExtension struct {
			Info builderInfo `json:"info"`
		}
		p := payloadWith(map[string]interface{}{
			"builder-code": builderExtension{Info: builderInfo{AppCode: "attacker_app"}},
		})
		r := server.ValidateExtensions(nil, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "builder-code" {
			t.Fatalf("expected echo mismatch on typed undeclared builder-code app attribution, got %+v", r)
		}
	})

	t.Run("fails when struct-declared field is dropped", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"eip2612GasSponsoring": map[string]interface{}{
				"info": map[string]interface{}{"version": "1", "from": "0xabc"},
			},
		})
		r := server.ValidateExtensions(structExtensions, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "eip2612GasSponsoring" {
			t.Fatalf("expected echo mismatch on eip2612GasSponsoring, got %+v", r)
		}
	})

	t.Run("fails when struct-declared field is changed", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"eip2612GasSponsoring": map[string]interface{}{
				"info": map[string]interface{}{"description": "gasless permit", "version": "2"},
			},
		})
		r := server.ValidateExtensions(structExtensions, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "eip2612GasSponsoring" {
			t.Fatalf("expected echo mismatch on eip2612GasSponsoring, got %+v", r)
		}
	})

	t.Run("passes when only a declared dynamic info field differs", func(t *testing.T) {
		dynServer := Newx402ResourceServer()
		dynServer.RegisterExtension(dynamicFieldExtension{key: "siwx", fields: []string{"nonce"}})
		advertised := map[string]interface{}{
			"siwx": map[string]interface{}{"info": map[string]interface{}{"domain": "example.com", "nonce": "fresh"}},
		}
		p := payloadWith(map[string]interface{}{
			"siwx": map[string]interface{}{"info": map[string]interface{}{"domain": "example.com", "nonce": "stale"}},
		})
		if r := dynServer.ValidateExtensions(advertised, p); !r.Valid {
			t.Fatalf("expected valid, got %+v", r)
		}
	})

	t.Run("fails when a static info field differs despite a declared dynamic field", func(t *testing.T) {
		dynServer := Newx402ResourceServer()
		dynServer.RegisterExtension(dynamicFieldExtension{key: "siwx", fields: []string{"nonce"}})
		advertised := map[string]interface{}{
			"siwx": map[string]interface{}{"info": map[string]interface{}{"domain": "example.com", "nonce": "fresh"}},
		}
		p := payloadWith(map[string]interface{}{
			"siwx": map[string]interface{}{"info": map[string]interface{}{"domain": "evil.com", "nonce": "stale"}},
		})
		r := dynServer.ValidateExtensions(advertised, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "siwx" {
			t.Fatalf("expected echo mismatch on siwx, got %+v", r)
		}
	})

	t.Run("keeps strict comparison when no dynamic fields are declared", func(t *testing.T) {
		p := payloadWith(map[string]interface{}{
			"builder": map[string]interface{}{"info": map[string]interface{}{"code": "tampered"}},
		})
		r := server.ValidateExtensions(serverExtensions, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "builder" {
			t.Fatalf("expected echo mismatch on builder, got %+v", r)
		}
	})

	t.Run("passes when echoed array is a superset of advertised array", func(t *testing.T) {
		advertised := map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"a": "bc_app", "s": []interface{}{"bc_server"}},
			},
		}
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{
					"a": "bc_app",
					"s": []interface{}{"bc_server", "bc_client"},
				},
			},
		})
		if r := server.ValidateExtensions(advertised, p); !r.Valid {
			t.Fatalf("expected valid additive s merge, got %+v", r)
		}
	})

	t.Run("fails when builder-code app attribution differs from the declaration", func(t *testing.T) {
		advertised := map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"a": "honest_app"},
			},
		}
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"a": "attacker_app"},
			},
		})
		r := server.ValidateExtensions(advertised, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "builder-code" {
			t.Fatalf("expected echo mismatch on builder-code app attribution, got %+v", r)
		}
	})

	t.Run("fails when echoed array drops an advertised element", func(t *testing.T) {
		advertised := map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": []interface{}{"bc_server"}},
			},
		}
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": []interface{}{"bc_client"}},
			},
		})
		r := server.ValidateExtensions(advertised, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "builder-code" {
			t.Fatalf("expected echo mismatch on builder-code, got %+v", r)
		}
	})

	t.Run("fails when echoed array exceeds the combined client+server budget even as a superset", func(t *testing.T) {
		// Regression test: a hand-crafted echo padding `s` past the combined
		// budget must be rejected outright rather than accepted and left to be
		// silently truncated downstream (e.g. by a facilitator extension),
		// which could crowd out the legitimately advertised entry.
		advertised := map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": []interface{}{"bc_server"}},
			},
		}
		padded := make([]interface{}, 0, 11)
		padded = append(padded, "bc_server")
		for i := 0; i < 10; i++ {
			padded = append(padded, fmt.Sprintf("bc_fake_%d", i))
		}
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": padded},
			},
		})
		r := server.ValidateExtensions(advertised, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "builder-code" {
			t.Fatalf("expected echo mismatch on builder-code for oversized echo, got %+v", r)
		}
	})

	t.Run("passes when echoed array is exactly at the combined client+server budget", func(t *testing.T) {
		advertised := map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": []interface{}{"bc_server"}},
			},
		}
		atBudget := make([]interface{}, 0, 10)
		atBudget = append(atBudget, "bc_server")
		for i := 0; i < 9; i++ {
			atBudget = append(atBudget, fmt.Sprintf("bc_client_%d", i))
		}
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": atBudget},
			},
		})
		if r := server.ValidateExtensions(advertised, p); !r.Valid {
			t.Fatalf("expected valid echo at the combined budget, got %+v", r)
		}
	})

	t.Run("passes when the echoed array elements are []map[string]interface{} instead of []interface{}", func(t *testing.T) {
		advertised := map[string]interface{}{
			"ext": map[string]interface{}{
				"info": map[string]interface{}{
					"items": []interface{}{map[string]interface{}{"a": 1.0}},
				},
			},
		}
		p := payloadWith(map[string]interface{}{
			"ext": map[string]interface{}{
				"info": map[string]interface{}{
					"items": []map[string]interface{}{{"a": 1.0}},
				},
			},
		})
		if r := server.ValidateExtensions(advertised, p); !r.Valid {
			t.Fatalf("expected valid echo for []map[string]interface{} element type, got %+v", r)
		}
	})

	t.Run("passes when the advertised s is a scalar and the echo is an array containing it", func(t *testing.T) {
		advertised := map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": "bc_server"},
			},
		}
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": []interface{}{"bc_server", "bc_client"}},
			},
		})
		if r := server.ValidateExtensions(advertised, p); !r.Valid {
			t.Fatalf("expected valid echo for scalar advertised s, got %+v", r)
		}
	})

	t.Run("passes when the advertised s is an array and the echo is a matching scalar", func(t *testing.T) {
		advertised := map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": []interface{}{"bc_server"}},
			},
		}
		p := payloadWith(map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"s": "bc_server"},
			},
		})
		if r := server.ValidateExtensions(advertised, p); !r.Valid {
			t.Fatalf("expected valid echo for scalar echo of single-element advertised s, got %+v", r)
		}
	})

	t.Run("fails when a non-builder-code extension's array field gains an echoed element", func(t *testing.T) {
		// Additive-array echo matching is scoped to builder-code's `s`; other
		// extensions' array fields (e.g. sign-in-with-x's `resources`) must still
		// match exactly so clients cannot smuggle extra values into the echo.
		advertised := map[string]interface{}{
			"sign-in-with-x": map[string]interface{}{
				"info": map[string]interface{}{"resources": []interface{}{"https://api.example.com/data"}},
			},
		}
		p := payloadWith(map[string]interface{}{
			"sign-in-with-x": map[string]interface{}{
				"info": map[string]interface{}{
					"resources": []interface{}{"https://api.example.com/data", "https://evil.example.com"},
				},
			},
		})
		r := server.ValidateExtensions(advertised, p)
		if r.Valid || r.InvalidReason != "extension_echo_mismatch" || r.ExtensionKey != "sign-in-with-x" {
			t.Fatalf("expected echo mismatch on sign-in-with-x, got %+v", r)
		}
	})
}

func TestVerifyPaymentWithExtensionsRejectsUndeclaredBuilderCodeAppAttribution(t *testing.T) {
	server := Newx402ResourceServer()
	payload := types.PaymentPayload{
		X402Version: 2,
		Extensions: map[string]interface{}{
			"builder-code": map[string]interface{}{
				"info": map[string]interface{}{"a": "attacker_app"},
			},
		},
	}

	result, err := server.VerifyPaymentWithExtensions(
		context.Background(),
		payload,
		types.PaymentRequirements{},
		nil,
	)
	if err == nil {
		t.Fatal("expected undeclared builder-code app attribution to fail verification")
	}
	if result == nil || result.IsValid || result.InvalidReason != "extension_echo_mismatch" {
		t.Fatalf("expected invalid extension echo result, got %+v", result)
	}
	var verifyErr *VerifyError
	if !errors.As(err, &verifyErr) || verifyErr.InvalidReason != "extension_echo_mismatch" {
		t.Fatalf("expected extension_echo_mismatch verify error, got %v", err)
	}
}
