package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/types"
)

// mockMCPCaller implements MCPCaller for testing.
type mockMCPCaller struct {
	callToolResult  MCPToolResult
	callToolError   error
	callToolResults []MCPToolResult // For multi-call scenarios
	callToolErrors  []error         // For multi-call scenarios
	callCount       int
	timeouts        []time.Duration // remaining until ctx deadline at each CallTool; 0 if none
	hasDeadline     []bool
}

func (m *mockMCPCaller) CallTool(ctx context.Context, params *mcp.CallToolParams) (*mcp.CallToolResult, error) {
	if d, ok := ctx.Deadline(); ok {
		m.hasDeadline = append(m.hasDeadline, true)
		m.timeouts = append(m.timeouts, time.Until(d))
	} else {
		m.hasDeadline = append(m.hasDeadline, false)
		m.timeouts = append(m.timeouts, 0)
	}
	var mcpResult MCPToolResult
	if len(m.callToolResults) > 0 {
		idx := m.callCount
		m.callCount++
		if idx < len(m.callToolResults) {
			var err error
			if idx < len(m.callToolErrors) {
				err = m.callToolErrors[idx]
			}
			mcpResult = m.callToolResults[idx]
			return mcpToolResultToCallToolResult(mcpResult), err
		}
	}
	mcpResult = m.callToolResult
	return mcpToolResultToCallToolResult(mcpResult), m.callToolError
}

// mcpToolResultToCallToolResult converts MCPToolResult to *mcp.CallToolResult for the mock.
func mcpToolResultToCallToolResult(r MCPToolResult) *mcp.CallToolResult {
	content := make([]mcp.Content, 0, len(r.Content))
	for _, item := range r.Content {
		content = append(content, &mcp.TextContent{Text: item.Text})
	}
	result := &mcp.CallToolResult{
		Content: content,
		IsError: r.IsError,
	}
	if len(r.Meta) > 0 {
		result.Meta = mcp.Meta{}
		for k, v := range r.Meta {
			result.Meta[k] = v
		}
	}
	if r.StructuredContent != nil {
		result.StructuredContent = r.StructuredContent
	}
	return result
}

func TestX402MCPClient_CallTool_FreeTool(t *testing.T) {
	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{
				{Type: "text", Text: "pong"},
			},
			IsError: false,
		},
	}

	paymentClient := x402.Newx402Client()
	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})

	ctx := context.Background()
	result, err := x402Client.CallTool(ctx, "ping", map[string]interface{}{})
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if result.PaymentMade {
		t.Error("Expected no payment for free tool")
	}
	if len(result.Content) == 0 {
		t.Error("Expected content")
	}
}

func TestX402MCPClient_CallTool_ForwardsStructuredContentFromFreeTool(t *testing.T) {
	want := map[string]interface{}{"tempC": 21}
	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content:           []MCPContentItem{{Type: "text", Text: `{"tempC":21}`}},
			StructuredContent: want,
		},
	}

	x402Client := NewX402MCPClient(mockMCPCaller, x402.Newx402Client(), Options{})
	result, err := x402Client.CallTool(context.Background(), "weather", map[string]interface{}{})
	if err != nil {
		t.Fatalf("CallTool: %v", err)
	}
	if !reflect.DeepEqual(result.StructuredContent, want) {
		t.Fatalf("StructuredContent = %#v, want %#v", result.StructuredContent, want)
	}
}

func TestX402MCPClient_CallTool_PaymentRequired(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{
				Scheme:            "exact",
				Network:           "eip155:84532",
				Amount:            "1000",
				Asset:             "USDC",
				PayTo:             "0xrecipient",
				MaxTimeoutSeconds: 300,
			},
		},
	}

	// Create result with payment required
	structuredBytes, _ := json.Marshal(paymentRequired)
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("Failed to unmarshal structured content: %v", err)
	}

	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			IsError:           true,
			StructuredContent: structuredContent,
		},
	}

	paymentClient := x402.Newx402Client()
	// Register a mock scheme client so SelectPaymentRequirements doesn't fail
	mockSchemeClient := &mockSchemeNetworkClient{scheme: "exact"}
	paymentClient.Register("eip155:84532", mockSchemeClient)

	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{
		AutoPayment: BoolPtr(false),
	})

	ctx := context.Background()
	_, err := x402Client.CallTool(ctx, "paid_tool", map[string]interface{}{})
	if err == nil {
		t.Fatal("Expected error for payment required")
	}

	// Check if error is PaymentRequiredError (may be wrapped)
	var paymentErr *PaymentRequiredError
	if !errors.As(err, &paymentErr) {
		t.Fatalf("Expected PaymentRequiredError, got %T: %v", err, err)
	}
	if paymentErr.Code != MCP_PAYMENT_REQUIRED_CODE {
		t.Errorf("Expected code %d, got %d", MCP_PAYMENT_REQUIRED_CODE, paymentErr.Code)
	}
}

// ============================================================================
// Factory Function Tests
// ============================================================================

func TestNewX402MCPClientFromConfig(t *testing.T) {
	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{
				{Type: "text", Text: "pong"},
			},
			IsError: false,
		},
	}

	// Create a mock scheme client that implements SchemeNetworkClient
	mockSchemeClient := &mockSchemeNetworkClient{scheme: "exact"}

	x402Mcp := NewX402MCPClientFromConfig(mockMCPCaller, []SchemeRegistration{
		{Network: "eip155:84532", Client: mockSchemeClient},
	}, Options{
		AutoPayment: BoolPtr(true),
	})

	if x402Mcp == nil {
		t.Fatal("Expected non-nil client")
	}
	if x402Mcp.Client() != mockMCPCaller {
		t.Error("Expected client to wrap mockMCPCaller")
	}
}

// Mock scheme network client for testing
type mockSchemeNetworkClient struct {
	scheme             string
	findDefaultAsset   func(asset string, network x402.Network) *x402.DefaultAsset
	noFindDefaultAsset bool
}

func (m *mockSchemeNetworkClient) Scheme() string {
	return m.scheme
}

func (m *mockSchemeNetworkClient) FindDefaultAsset(asset string, network x402.Network) *x402.DefaultAsset {
	if m.noFindDefaultAsset {
		return nil
	}
	if m.findDefaultAsset != nil {
		return m.findDefaultAsset(asset, network)
	}
	return &x402.DefaultAsset{Asset: asset, Decimals: 6, Symbol: "MOCK"}
}

func (m *mockSchemeNetworkClient) CreatePaymentPayload(ctx context.Context, requirements types.PaymentRequirements, _ x402.PaymentPayloadContext) (types.PaymentPayload, error) {
	return types.PaymentPayload{
		X402Version: 2,
		Accepted:    requirements,
		Payload:     map[string]interface{}{"signature": "0xmock"},
	}, nil
}

// ============================================================================
// Hook Tests
// ============================================================================

func TestX402MCPClient_Hooks(t *testing.T) {
	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{
				{Type: "text", Text: "pong"},
			},
			IsError: false,
		},
	}

	paymentClient := x402.Newx402Client()
	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})

	// Test hook registration returns self for chaining
	result := x402Client.OnPaymentRequired(func(context PaymentRequiredContext) (*PaymentRequiredHookResult, error) {
		return nil, nil
	})

	if result != x402Client {
		t.Error("Expected OnPaymentRequired to return self for chaining")
	}

	result = x402Client.OnBeforePayment(func(context PaymentRequiredContext) error {
		return nil
	})

	if result != x402Client {
		t.Error("Expected OnBeforePayment to return self for chaining")
	}

	result = x402Client.OnAfterPayment(func(context AfterPaymentContext) error {
		return nil
	})

	if result != x402Client {
		t.Error("Expected OnAfterPayment to return self for chaining")
	}
}

// ============================================================================
// Missing Coverage Tests
// ============================================================================

func TestX402MCPClient_PaymentClient(t *testing.T) {
	mockMCPCaller := &mockMCPCaller{}
	paymentClient := x402.Newx402Client()
	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})

	if x402Client.PaymentClient() != paymentClient {
		t.Error("Expected PaymentClient() to return the underlying payment client")
	}
}

func TestX402MCPClient_CallToolWithPayment(t *testing.T) {
	mockSettleResponse := &x402.SettleResponse{
		Success:     true,
		Transaction: "0xtxhash123",
		Network:     "eip155:84532",
	}

	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{
				{Type: "text", Text: "success"},
			},
			IsError: false,
			Meta: map[string]interface{}{
				MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
					"success":     true,
					"transaction": "0xtxhash123",
					"network":     "eip155:84532",
				},
			},
		},
	}

	paymentClient := x402.Newx402Client()
	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})

	payload := types.PaymentPayload{
		X402Version: 2,
		Payload: map[string]interface{}{
			"signature": "0x123",
		},
	}

	ctx := context.Background()
	result, err := x402Client.CallToolWithPayment(ctx, "paid_tool", map[string]interface{}{"arg": "value"}, payload)

	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if result == nil {
		t.Fatal("Expected non-nil result")
	}

	if !result.PaymentMade {
		t.Error("Expected PaymentMade to be true")
	}

	if result.PaymentResponse == nil {
		t.Fatal("Expected PaymentResponse to be set")
	}

	if result.PaymentResponse.Transaction != mockSettleResponse.Transaction {
		t.Errorf("Expected transaction %s, got %s", mockSettleResponse.Transaction, result.PaymentResponse.Transaction)
	}
}

func TestX402MCPClient_CallToolWithPayment_AfterPaymentHook(t *testing.T) {
	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{
				{Type: "text", Text: "success"},
			},
			IsError: false,
			Meta: map[string]interface{}{
				MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
					"success":     true,
					"transaction": "0xtxhash123",
					"network":     "eip155:84532",
				},
			},
		},
	}

	paymentClient := x402.Newx402Client()
	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})

	hookCalled := false
	x402Client.OnAfterPayment(func(context AfterPaymentContext) error {
		hookCalled = true
		if context.ToolName != "paid_tool" {
			t.Errorf("Expected tool name 'paid_tool', got '%s'", context.ToolName)
		}
		if context.SettleResponse == nil {
			t.Error("Expected SettleResponse to be set in hook context")
		}
		return nil
	})

	payload := types.PaymentPayload{
		X402Version: 2,
		Payload: map[string]interface{}{
			"signature": "0x123",
		},
	}

	ctx := context.Background()
	_, err := x402Client.CallToolWithPayment(ctx, "paid_tool", map[string]interface{}{}, payload)

	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if !hookCalled {
		t.Error("Expected after payment hook to be called")
	}
}

func TestX402MCPClient_GetToolPaymentRequirements(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{
				Scheme:  "exact",
				Network: "eip155:84532",
				Amount:  "1000",
				Asset:   "USDC",
				PayTo:   "0xrecipient",
			},
		},
	}

	paymentRequiredBytes, _ := json.Marshal(paymentRequired)

	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{
				{Type: "text", Text: string(paymentRequiredBytes)},
			},
			IsError: true,
			StructuredContent: map[string]interface{}{
				"x402Version": 2,
				"accepts": []interface{}{
					map[string]interface{}{
						"scheme":  "exact",
						"network": "eip155:84532",
						"amount":  "1000",
						"asset":   "USDC",
						"payTo":   "0xrecipient",
					},
				},
			},
		},
	}

	paymentClient := x402.Newx402Client()
	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})

	ctx := context.Background()
	result, err := x402Client.GetToolPaymentRequirements(ctx, "paid_tool", map[string]interface{}{})

	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if result == nil {
		t.Fatal("Expected non-nil PaymentRequired")
	}

	if result.X402Version != paymentRequired.X402Version {
		t.Errorf("Expected x402Version %d, got %d", paymentRequired.X402Version, result.X402Version)
	}

	if len(result.Accepts) != 1 {
		t.Errorf("Expected 1 accept, got %d", len(result.Accepts))
	}
}

// ============================================================================
// Auto-Payment End-to-End Tests
// ============================================================================

func TestX402MCPClient_CallTool_AutoPaymentE2E(t *testing.T) {
	// First call returns 402 payment required, second call returns success
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{
				Scheme:            "exact",
				Network:           "eip155:84532",
				Amount:            "1000",
				Asset:             "USDC",
				PayTo:             "0xrecipient",
				MaxTimeoutSeconds: 300,
			},
		},
	}

	structuredBytes, _ := json.Marshal(paymentRequired)
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("Failed to unmarshal structured content: %v", err)
	}

	mockMCPCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			{
				IsError:           true,
				StructuredContent: structuredContent,
				Content: []MCPContentItem{
					{Type: "text", Text: string(structuredBytes)},
				},
			},
			{
				Content: []MCPContentItem{
					{Type: "text", Text: "success"},
				},
				IsError: false,
				Meta: map[string]interface{}{
					MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
						"success":     true,
						"transaction": "0xtxhash",
						"network":     "eip155:84532",
					},
				},
			},
		},
	}

	paymentClient := x402.Newx402Client()
	mockSchemeClient := &mockSchemeNetworkClient{scheme: "exact"}
	paymentClient.Register("eip155:84532", mockSchemeClient)

	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{
		AutoPayment: BoolPtr(true),
	})

	ctx := context.Background()
	result, err := x402Client.CallTool(ctx, "paid_tool", map[string]interface{}{})
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if !result.PaymentMade {
		t.Error("Expected PaymentMade to be true")
	}
	if result.PaymentResponse == nil {
		t.Error("Expected PaymentResponse to be set")
	}
	if mockMCPCaller.callCount != 2 {
		t.Errorf("Expected 2 calls to CallTool, got %d", mockMCPCaller.callCount)
	}
}

func TestX402MCPClient_CallTool_ForwardsStructuredContentFromPaidTool(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{
				Scheme:            "exact",
				Network:           "eip155:84532",
				Amount:            "1000",
				Asset:             "USDC",
				PayTo:             "0xrecipient",
				MaxTimeoutSeconds: 300,
			},
		},
	}
	want := map[string]interface{}{"tempC": 21}
	mockMCPCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			paymentRequiredMCPToolResult(t, paymentRequired),
			{
				Content:           []MCPContentItem{{Type: "text", Text: `{"tempC":21}`}},
				StructuredContent: want,
				Meta: map[string]interface{}{
					MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
						"success":     true,
						"transaction": "0xtx",
						"network":     "eip155:84532",
					},
				},
			},
		},
	}

	paymentClient := x402.Newx402Client()
	paymentClient.Register("eip155:84532", &mockSchemeNetworkClient{scheme: "exact"})
	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})

	result, err := x402Client.CallTool(context.Background(), "paid_weather", map[string]interface{}{})
	if err != nil {
		t.Fatalf("CallTool: %v", err)
	}
	if result.PaymentResponse == nil || result.PaymentResponse.Transaction != "0xtx" {
		t.Fatalf("PaymentResponse = %#v, want transaction 0xtx", result.PaymentResponse)
	}
	if !reflect.DeepEqual(result.StructuredContent, want) {
		t.Fatalf("StructuredContent = %#v, want %#v", result.StructuredContent, want)
	}
}

func TestX402MCPClient_CallTool_SelectsSupportedNonFirstAccept(t *testing.T) {
	// accepts[0] is on an unsupported network; the supported requirement is second.
	// The client must select via SelectPaymentRequirements rather than accepts[0],
	// otherwise CreatePaymentPayload fails for the unregistered first network.
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{Scheme: "exact", Network: "eip155:1", Amount: "1000", Asset: "USDC", PayTo: "0xrecipient", MaxTimeoutSeconds: 300},
			{Scheme: "exact", Network: "eip155:84532", Amount: "1000", Asset: "USDC", PayTo: "0xrecipient", MaxTimeoutSeconds: 300},
		},
	}

	structuredBytes, _ := json.Marshal(paymentRequired)
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("Failed to unmarshal structured content: %v", err)
	}

	mockMCPCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			{IsError: true, StructuredContent: structuredContent},
			{
				Content: []MCPContentItem{{Type: "text", Text: "success"}},
				IsError: false,
				Meta: map[string]interface{}{
					MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
						"success":     true,
						"transaction": "0xtxhash",
						"network":     "eip155:84532",
					},
				},
			},
		},
	}

	paymentClient := x402.Newx402Client()
	// Only the second accept's network is supported.
	paymentClient.Register("eip155:84532", &mockSchemeNetworkClient{scheme: "exact"})

	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{
		AutoPayment: BoolPtr(true),
	})

	ctx := context.Background()
	result, err := x402Client.CallTool(ctx, "paid_tool", map[string]interface{}{})
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if !result.PaymentMade {
		t.Error("Expected PaymentMade to be true via the supported (second) accept")
	}
	if mockMCPCaller.callCount != 2 {
		t.Errorf("Expected 2 calls to CallTool, got %d", mockMCPCaller.callCount)
	}
}

func TestX402MCPClient_CallTool_HookAbort(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{
				Scheme:  "exact",
				Network: "eip155:84532",
				Amount:  "1000",
				Asset:   "USDC",
				PayTo:   "0xrecipient",
			},
		},
	}

	structuredBytes, _ := json.Marshal(paymentRequired)
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("Failed to unmarshal structured content: %v", err)
	}

	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			IsError:           true,
			StructuredContent: structuredContent,
		},
	}

	paymentClient := x402.Newx402Client()
	mockSchemeClient := &mockSchemeNetworkClient{scheme: "exact"}
	paymentClient.Register("eip155:84532", mockSchemeClient)

	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{
		AutoPayment: BoolPtr(true),
	})

	// Register a hook that aborts
	x402Client.OnPaymentRequired(func(ctx PaymentRequiredContext) (*PaymentRequiredHookResult, error) {
		return &PaymentRequiredHookResult{Abort: true}, nil
	})

	ctx := context.Background()
	_, err := x402Client.CallTool(ctx, "paid_tool", map[string]interface{}{})
	if err == nil {
		t.Fatal("Expected error from hook abort")
	}

	var paymentErr *PaymentRequiredError
	if !errors.As(err, &paymentErr) {
		t.Fatalf("Expected PaymentRequiredError, got %T: %v", err, err)
	}
}

func TestX402MCPClient_CallTool_HookCustomPayment(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{
				Scheme:  "exact",
				Network: "eip155:84532",
				Amount:  "1000",
				Asset:   "USDC",
				PayTo:   "0xrecipient",
			},
		},
	}

	structuredBytes, _ := json.Marshal(paymentRequired)
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("Failed to unmarshal structured content: %v", err)
	}

	mockMCPCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			{
				IsError:           true,
				StructuredContent: structuredContent,
			},
			{
				Content: []MCPContentItem{
					{Type: "text", Text: "success from custom payment"},
				},
				IsError: false,
				Meta: map[string]interface{}{
					MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
						"success":     true,
						"transaction": "0xcustom",
						"network":     "eip155:84532",
					},
				},
			},
		},
	}

	paymentClient := x402.Newx402Client()
	mockSchemeClient := &mockSchemeNetworkClient{scheme: "exact"}
	paymentClient.Register("eip155:84532", mockSchemeClient)

	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{
		AutoPayment: BoolPtr(true),
	})

	// Register a hook that provides custom payment
	customPayload := types.PaymentPayload{
		X402Version: 2,
		Accepted: types.PaymentRequirements{
			Scheme:  "exact",
			Network: "eip155:84532",
			Amount:  "1000",
			Asset:   "USDC",
			PayTo:   "0xrecipient",
		},
		Payload: map[string]interface{}{"signature": "0xcustom_sig"},
	}
	x402Client.OnPaymentRequired(func(ctx PaymentRequiredContext) (*PaymentRequiredHookResult, error) {
		return &PaymentRequiredHookResult{Payment: &customPayload}, nil
	})

	ctx := context.Background()
	result, err := x402Client.CallTool(ctx, "paid_tool", map[string]interface{}{})
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if !result.PaymentMade {
		t.Error("Expected PaymentMade to be true")
	}
}

func TestX402MCPClient_CallTool_OnPaymentRequestedApproved(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{
				Scheme:  "exact",
				Network: "eip155:84532",
				Amount:  "1000",
				Asset:   "USDC",
				PayTo:   "0xrecipient",
			},
		},
	}

	structuredBytes, _ := json.Marshal(paymentRequired)
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("Failed to unmarshal structured content: %v", err)
	}

	mockMCPCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			{
				IsError:           true,
				StructuredContent: structuredContent,
			},
			{
				Content: []MCPContentItem{
					{Type: "text", Text: "success"},
				},
				IsError: false,
			},
		},
	}

	paymentClient := x402.Newx402Client()
	mockSchemeClient := &mockSchemeNetworkClient{scheme: "exact"}
	paymentClient.Register("eip155:84532", mockSchemeClient)

	approvalCalled := false
	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{
		AutoPayment: BoolPtr(true),
		OnPaymentRequested: func(ctx PaymentRequiredContext) (bool, error) {
			approvalCalled = true
			return true, nil // Approve
		},
	})

	ctx := context.Background()
	_, err := x402Client.CallTool(ctx, "paid_tool", map[string]interface{}{})
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if !approvalCalled {
		t.Error("Expected OnPaymentRequested to be called")
	}
}

func TestX402MCPClient_CallTool_OnPaymentRequestedDenied(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{
				Scheme:  "exact",
				Network: "eip155:84532",
				Amount:  "1000",
				Asset:   "USDC",
				PayTo:   "0xrecipient",
			},
		},
	}

	structuredBytes, _ := json.Marshal(paymentRequired)
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("Failed to unmarshal structured content: %v", err)
	}

	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			IsError:           true,
			StructuredContent: structuredContent,
		},
	}

	paymentClient := x402.Newx402Client()
	mockSchemeClient := &mockSchemeNetworkClient{scheme: "exact"}
	paymentClient.Register("eip155:84532", mockSchemeClient)

	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{
		AutoPayment: BoolPtr(true),
		OnPaymentRequested: func(ctx PaymentRequiredContext) (bool, error) {
			return false, nil // Deny
		},
	})

	ctx := context.Background()
	_, err := x402Client.CallTool(ctx, "paid_tool", map[string]interface{}{})
	if err == nil {
		t.Fatal("Expected error when payment denied")
	}

	var paymentErr *PaymentRequiredError
	if !errors.As(err, &paymentErr) {
		t.Fatalf("Expected PaymentRequiredError, got %T: %v", err, err)
	}
}

func TestX402MCPClient_CallTool_BeforePaymentHookCalled(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{
				Scheme:  "exact",
				Network: "eip155:84532",
				Amount:  "1000",
				Asset:   "USDC",
				PayTo:   "0xrecipient",
			},
		},
	}

	structuredBytes, _ := json.Marshal(paymentRequired)
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("Failed to unmarshal structured content: %v", err)
	}

	mockMCPCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			{
				IsError:           true,
				StructuredContent: structuredContent,
			},
			{
				Content: []MCPContentItem{
					{Type: "text", Text: "success"},
				},
				IsError: false,
			},
		},
	}

	paymentClient := x402.Newx402Client()
	mockSchemeClient := &mockSchemeNetworkClient{scheme: "exact"}
	paymentClient.Register("eip155:84532", mockSchemeClient)

	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{
		AutoPayment: BoolPtr(true),
	})

	beforeCalled := false
	x402Client.OnBeforePayment(func(ctx PaymentRequiredContext) error {
		beforeCalled = true
		if ctx.ToolName != "paid_tool" {
			t.Errorf("Expected tool name 'paid_tool', got '%s'", ctx.ToolName)
		}
		return nil
	})

	ctx := context.Background()
	_, err := x402Client.CallTool(ctx, "paid_tool", map[string]interface{}{})
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if !beforeCalled {
		t.Error("Expected BeforePayment hook to be called")
	}
}

func TestX402MCPClient_CallTool_BeforePaymentHookError(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{
				Scheme:  "exact",
				Network: "eip155:84532",
				Amount:  "1000",
				Asset:   "USDC",
				PayTo:   "0xrecipient",
			},
		},
	}

	structuredBytes, _ := json.Marshal(paymentRequired)
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("Failed to unmarshal structured content: %v", err)
	}

	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			IsError:           true,
			StructuredContent: structuredContent,
		},
	}

	paymentClient := x402.Newx402Client()
	mockSchemeClient := &mockSchemeNetworkClient{scheme: "exact"}
	paymentClient.Register("eip155:84532", mockSchemeClient)

	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{
		AutoPayment: BoolPtr(true),
	})

	x402Client.OnBeforePayment(func(ctx PaymentRequiredContext) error {
		return fmt.Errorf("before payment hook failed")
	})

	ctx := context.Background()
	_, err := x402Client.CallTool(ctx, "paid_tool", map[string]interface{}{})
	if err == nil {
		t.Fatal("Expected error from before payment hook")
	}
	if err.Error() != "before payment hook error: before payment hook failed" {
		t.Errorf("Unexpected error message: %v", err)
	}
}

func TestX402MCPClient_CallTool_UnderlyingError(t *testing.T) {
	mockMCPCaller := &mockMCPCaller{
		callToolError: fmt.Errorf("connection refused"),
	}

	paymentClient := x402.Newx402Client()
	x402Client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})

	ctx := context.Background()
	_, err := x402Client.CallTool(ctx, "test_tool", map[string]interface{}{})
	if err == nil {
		t.Fatal("Expected error from underlying client")
	}
	if !errors.Is(err, mockMCPCaller.callToolError) {
		t.Errorf("Expected wrapped connection error, got: %v", err)
	}
}

func mcp402Result(t *testing.T, required any) MCPToolResult {
	t.Helper()
	structuredBytes, err := json.Marshal(required)
	if err != nil {
		t.Fatalf("marshal payment required: %v", err)
	}
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("unmarshal structured content: %v", err)
	}
	return MCPToolResult{
		IsError:           true,
		StructuredContent: structuredContent,
		Content:           []MCPContentItem{{Type: "text", Text: string(structuredBytes)}},
	}
}

func mcpPaidResult() MCPToolResult {
	return MCPToolResult{
		Content: []MCPContentItem{{Type: "text", Text: "ok"}},
		Meta: map[string]interface{}{
			MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{"success": true, "transaction": "0xtx"},
		},
	}
}

func TestX402MCPClientFromConfig_SpendControlsDefaultRejectsOverCap(t *testing.T) {
	mockMCP := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			mcp402Result(t, types.PaymentRequired{
				X402Version: 2,
				Accepts: []types.PaymentRequirements{{
					Scheme: "exact", Network: "eip155:84532",
					Asset: "0xCustomUnknownToken", Amount: "2000000",
					PayTo: "0xrecipient", MaxTimeoutSeconds: 300,
				}},
			}),
		},
	}
	client := NewX402MCPClientFromConfig(mockMCP, []SchemeRegistration{
		{Network: "eip155:84532", Client: &mockSchemeNetworkClient{scheme: "exact", noFindDefaultAsset: true}},
	}, Options{AutoPayment: BoolPtr(true)})

	_, err := client.CallTool(context.Background(), "paid_tool", map[string]interface{}{})
	if err == nil || !strings.Contains(err.Error(), "spendControls") {
		t.Fatalf("expected spendControls rejection, got %v", err)
	}
}

func TestX402MCPClient_WrapExistingClientHonoursSpendControlsWhenUnset(t *testing.T) {
	mockMCP := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			mcp402Result(t, types.PaymentRequired{
				X402Version: 2,
				Accepts: []types.PaymentRequirements{{
					Scheme: "exact", Network: "eip155:84532",
					Asset: "0xCustomUnknownToken", Amount: "1",
					PayTo: "0xrecipient", MaxTimeoutSeconds: 300,
				}},
			}),
		},
	}
	paymentClient := x402.Newx402Client()
	paymentClient.Register("eip155:84532", &mockSchemeNetworkClient{scheme: "exact", noFindDefaultAsset: true})
	paymentClient.SetSpendControls(x402.SpendControls{})
	client := NewX402MCPClient(mockMCP, paymentClient, Options{AutoPayment: BoolPtr(true)})

	_, err := client.CallTool(context.Background(), "paid_tool", map[string]interface{}{})
	if err == nil || !strings.Contains(err.Error(), "spendControls") {
		t.Fatalf("expected wrapped client controls to reject, got %v", err)
	}
}

func TestX402MCPClient_WrapUsesPaymentClientDisableSpendControls(t *testing.T) {
	mockMCP := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			mcp402Result(t, types.PaymentRequired{
				X402Version: 2,
				Accepts: []types.PaymentRequirements{{
					Scheme: "exact", Network: "eip155:84532",
					Asset: "0xCustomUnknownToken", Amount: "2000000",
					PayTo: "0xrecipient", MaxTimeoutSeconds: 300,
				}},
			}),
			mcpPaidResult(),
		},
	}
	paymentClient := x402.Newx402Client()
	paymentClient.Register("eip155:84532", &mockSchemeNetworkClient{scheme: "exact", noFindDefaultAsset: true})
	paymentClient.DisableSpendControls()
	client := NewX402MCPClient(mockMCP, paymentClient, Options{AutoPayment: BoolPtr(true)})

	result, err := client.CallTool(context.Background(), "paid_tool", map[string]interface{}{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !result.PaymentMade {
		t.Fatal("expected payment to be made")
	}
}

func TestX402MCPClient_WrapUsesPaymentClientSpendControls(t *testing.T) {
	mockMCP := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			mcp402Result(t, types.PaymentRequired{
				X402Version: 2,
				Accepts: []types.PaymentRequirements{{
					Scheme: "exact", Network: "eip155:84532",
					Asset: "0xCustomUnknownToken", Amount: "1",
					PayTo: "0xrecipient", MaxTimeoutSeconds: 300,
				}},
			}),
			mcpPaidResult(),
		},
	}
	paymentClient := x402.Newx402Client()
	paymentClient.Register("eip155:84532", &mockSchemeNetworkClient{scheme: "exact", noFindDefaultAsset: true})
	paymentClient.SetSpendControls(x402.SpendControls{AllowAnyAsset: true})
	client := NewX402MCPClient(mockMCP, paymentClient, Options{AutoPayment: BoolPtr(true)})

	result, err := client.CallTool(context.Background(), "paid_tool", map[string]interface{}{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !result.PaymentMade {
		t.Fatal("expected payment to be made")
	}
}

func TestX402MCPClient_V1CallToolRejectsOverCap(t *testing.T) {
	mockMCP := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			mcp402Result(t, types.PaymentRequiredV1{
				X402Version: 1,
				Accepts: []types.PaymentRequirementsV1{{
					Scheme:            "exact",
					Network:           "base",
					Asset:             "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
					MaxAmountRequired: "2000000",
					PayTo:             "0xrecipient",
					MaxTimeoutSeconds: 120,
				}},
			}),
		},
	}
	paymentClient := x402.Newx402Client()
	paymentClient.RegisterV1("base", &mockSchemeNetworkClientV1{scheme: "exact"})
	client := NewX402MCPClient(mockMCP, paymentClient, Options{AutoPayment: BoolPtr(true)})

	_, err := client.CallTool(context.Background(), "paid_tool", map[string]interface{}{})
	if err == nil || !strings.Contains(err.Error(), "maxAmountPerPayment") {
		t.Fatalf("expected v1 cap rejection, got %v", err)
	}
}

type mockSchemeNetworkClientV1 struct {
	scheme string
}

func (m *mockSchemeNetworkClientV1) Scheme() string { return m.scheme }

func (m *mockSchemeNetworkClientV1) FindDefaultAsset(asset string, network x402.Network) *x402.DefaultAsset {
	return &x402.DefaultAsset{Asset: asset, Decimals: 6, Symbol: "USDC"}
}

func (m *mockSchemeNetworkClientV1) CreatePaymentPayload(ctx context.Context, requirements types.PaymentRequirementsV1, _ x402.PaymentPayloadContext) (types.PaymentPayloadV1, error) {
	return types.PaymentPayloadV1{X402Version: 1, Scheme: m.scheme, Network: requirements.Network, Payload: map[string]interface{}{"signature": "0xmock"}}, nil
}

func assertApproxTimeout(t *testing.T, got, want time.Duration) {
	t.Helper()
	delta := got - want
	if delta < 0 {
		delta = -delta
	}
	if delta > 2*time.Second {
		t.Errorf("timeout remaining %v, want ~%v", got, want)
	}
}

func TestX402MCPClient_CallTool_ProbeTimeoutDefault300s(t *testing.T) {
	mockCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{{Type: "text", Text: "pong"}},
		},
	}
	client := NewX402MCPClient(mockCaller, x402.Newx402Client(), Options{})

	if _, err := client.CallTool(context.Background(), "ping", map[string]interface{}{}); err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if len(mockCaller.hasDeadline) != 1 || !mockCaller.hasDeadline[0] {
		t.Fatal("expected probe CallTool ctx to have a deadline")
	}
	assertApproxTimeout(t, mockCaller.timeouts[0], 300*time.Second)
}

func TestX402MCPClient_CallTool_PaidTimeoutFromAcceptMaxTimeoutSeconds(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{{
			Scheme:            "exact",
			Network:           "eip155:84532",
			Amount:            "1000",
			Asset:             "USDC",
			PayTo:             "0xrecipient",
			MaxTimeoutSeconds: 120,
		}},
	}
	structuredBytes, _ := json.Marshal(paymentRequired)
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("Failed to unmarshal structured content: %v", err)
	}

	mockCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			{IsError: true, StructuredContent: structuredContent},
			{
				Content: []MCPContentItem{{Type: "text", Text: "success"}},
				Meta: map[string]interface{}{
					MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
						"success": true, "transaction": "0xtxhash", "network": "eip155:84532",
					},
				},
			},
		},
	}
	paymentClient := x402.Newx402Client()
	paymentClient.Register("eip155:84532", &mockSchemeNetworkClient{scheme: "exact"})
	client := NewX402MCPClient(mockCaller, paymentClient, Options{AutoPayment: BoolPtr(true)})

	if _, err := client.CallTool(context.Background(), "paid_tool", map[string]interface{}{}); err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if len(mockCaller.hasDeadline) != 2 {
		t.Fatalf("expected 2 CallTool ctxs, got %d", len(mockCaller.hasDeadline))
	}
	if !mockCaller.hasDeadline[0] || !mockCaller.hasDeadline[1] {
		t.Fatal("expected probe and paid CallTool ctxs to have deadlines")
	}
	assertApproxTimeout(t, mockCaller.timeouts[0], 300*time.Second)
	assertApproxTimeout(t, mockCaller.timeouts[1], 120*time.Second)
}

func TestX402MCPClient_CallToolWithPayment_TimeoutFromAccept(t *testing.T) {
	mockCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{{Type: "text", Text: "success"}},
		},
	}
	client := NewX402MCPClient(mockCaller, x402.Newx402Client(), Options{})
	payload := types.PaymentPayload{
		X402Version: 2,
		Accepted:    types.PaymentRequirements{MaxTimeoutSeconds: 90},
		Payload:     map[string]interface{}{"signature": "0x123"},
	}

	if _, err := client.CallToolWithPayment(context.Background(), "paid_tool", map[string]interface{}{}, payload); err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if len(mockCaller.hasDeadline) != 1 || !mockCaller.hasDeadline[0] {
		t.Fatal("expected paid CallTool ctx to have a deadline")
	}
	assertApproxTimeout(t, mockCaller.timeouts[0], 90*time.Second)
}

func TestX402MCPClient_CallToolWithPayment_DefaultTimeoutWhenAcceptOmitsMaxTimeoutSeconds(t *testing.T) {
	mockCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{{Type: "text", Text: "success"}},
		},
	}
	client := NewX402MCPClient(mockCaller, x402.Newx402Client(), Options{})
	payload := types.PaymentPayload{
		X402Version: 2,
		Payload:     map[string]interface{}{"signature": "0x123"},
	}

	if _, err := client.CallToolWithPayment(context.Background(), "paid_tool", map[string]interface{}{}, payload); err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if len(mockCaller.hasDeadline) != 1 || !mockCaller.hasDeadline[0] {
		t.Fatal("expected paid CallTool ctx to have a deadline")
	}
	assertApproxTimeout(t, mockCaller.timeouts[0], 300*time.Second)
}

func TestX402MCPClient_CallTool_RespectsCallerDeadline(t *testing.T) {
	mockCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{{Type: "text", Text: "pong"}},
		},
	}
	client := NewX402MCPClient(mockCaller, x402.Newx402Client(), Options{})
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	if _, err := client.CallTool(ctx, "ping", map[string]interface{}{}); err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if len(mockCaller.hasDeadline) != 1 || !mockCaller.hasDeadline[0] {
		t.Fatal("expected CallTool ctx to keep the caller deadline")
	}
	assertApproxTimeout(t, mockCaller.timeouts[0], 15*time.Second)
}

func TestX402MCPClient_CallTool_PaidTimeoutClampsHugeAcceptToDefaultCap(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{{
			Scheme:            "exact",
			Network:           "eip155:84532",
			Amount:            "1000",
			Asset:             "USDC",
			PayTo:             "0xrecipient",
			MaxTimeoutSeconds: 1_000_000,
		}},
	}
	mockCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			mcp402Result(t, paymentRequired),
			mcpPaidResult(),
		},
	}
	paymentClient := x402.Newx402Client()
	paymentClient.Register("eip155:84532", &mockSchemeNetworkClient{scheme: "exact"})
	client := NewX402MCPClient(mockCaller, paymentClient, Options{AutoPayment: BoolPtr(true)})

	if _, err := client.CallTool(context.Background(), "paid_tool", map[string]interface{}{}); err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	assertApproxTimeout(t, mockCaller.timeouts[1], defaultMaxRequestTimeout)
}

func TestX402MCPClient_CallTool_PaidTimeoutHonoursRaisedMaxRequestTimeout(t *testing.T) {
	paymentRequired := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{{
			Scheme:            "exact",
			Network:           "eip155:84532",
			Amount:            "1000",
			Asset:             "USDC",
			PayTo:             "0xrecipient",
			MaxTimeoutSeconds: 900,
		}},
	}
	mockCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			mcp402Result(t, paymentRequired),
			mcpPaidResult(),
		},
	}
	paymentClient := x402.Newx402Client()
	paymentClient.Register("eip155:84532", &mockSchemeNetworkClient{scheme: "exact"})
	client := NewX402MCPClient(mockCaller, paymentClient, Options{
		AutoPayment:       BoolPtr(true),
		MaxRequestTimeout: 15 * time.Minute,
	})

	if _, err := client.CallTool(context.Background(), "paid_tool", map[string]interface{}{}); err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	assertApproxTimeout(t, mockCaller.timeouts[1], 900*time.Second)
}

func TestX402MCPClient_V1PaidCallGetsTimeoutFromAccept(t *testing.T) {
	mockCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			{
				IsError: true,
				StructuredContent: map[string]interface{}{
					"x402Version": float64(1),
					"accepts": []interface{}{
						map[string]interface{}{
							"scheme":            "exact",
							"network":           "base",
							"maxAmountRequired": "10000",
							"payTo":             "0xrecipient",
							"maxTimeoutSeconds": float64(120),
							"asset":             "0xdef",
						},
					},
				},
			},
			mcpPaidResult(),
		},
	}
	paymentClient := x402.Newx402Client()
	paymentClient.RegisterV1("base", &mockSchemeNetworkClientV1{scheme: "exact"})
	client := NewX402MCPClient(mockCaller, paymentClient, Options{AutoPayment: BoolPtr(true)})

	if _, err := client.CallTool(context.Background(), "paid_tool", map[string]interface{}{}); err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if len(mockCaller.timeouts) < 2 {
		t.Fatalf("expected probe and paid calls, got %d", len(mockCaller.timeouts))
	}
	assertApproxTimeout(t, mockCaller.timeouts[0], 300*time.Second)
	assertApproxTimeout(t, mockCaller.timeouts[1], 120*time.Second)
}

// hookSchemeMCPClient implements SchemeNetworkClient and PaymentResponseHandler for MCP hook dispatch tests.
type hookSchemeMCPClient struct {
	scheme           string
	settleCalls      int
	correctiveCalls  int
	signalRecover    bool
	settleErr        error
	createPayloadCnt int
}

func (m *hookSchemeMCPClient) Scheme() string { return m.scheme }

func (m *hookSchemeMCPClient) CreatePaymentPayload(ctx context.Context, requirements types.PaymentRequirements, _ x402.PaymentPayloadContext) (types.PaymentPayload, error) {
	m.createPayloadCnt++
	return types.PaymentPayload{
		X402Version: 2,
		Accepted:    requirements,
		Payload:     map[string]interface{}{"voucher": m.createPayloadCnt},
	}, nil
}

func (m *hookSchemeMCPClient) OnPaymentResponse(ctx context.Context, prCtx x402.PaymentResponseContext) (x402.PaymentResponseResult, error) {
	if prCtx.SettleResponse != nil {
		m.settleCalls++
		if m.settleErr != nil {
			return x402.PaymentResponseResult{}, m.settleErr
		}
		return x402.PaymentResponseResult{}, nil
	}
	if prCtx.PaymentRequired != nil {
		m.correctiveCalls++
		return x402.PaymentResponseResult{Recovered: m.signalRecover}, nil
	}
	return x402.PaymentResponseResult{}, nil
}

func testPaymentRequirements() types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:            "test-scheme",
		Network:           "eip155:1",
		Asset:             "USDC",
		Amount:            "100",
		PayTo:             "0xrecipient",
		MaxTimeoutSeconds: 300,
	}
}

func paymentRequiredMCPToolResult(t *testing.T, pr types.PaymentRequired) MCPToolResult {
	t.Helper()
	structuredBytes, err := json.Marshal(pr)
	if err != nil {
		t.Fatalf("marshal PaymentRequired: %v", err)
	}
	var structuredContent map[string]interface{}
	if err := json.Unmarshal(structuredBytes, &structuredContent); err != nil {
		t.Fatalf("unmarshal structured content: %v", err)
	}
	return MCPToolResult{
		IsError:           true,
		StructuredContent: structuredContent,
		Content:           []MCPContentItem{{Type: "text", Text: string(structuredBytes)}},
	}
}

func TestX402MCPClient_CallToolWithPayment_DispatchesOnPaymentResponseOnSuccess(t *testing.T) {
	scheme := &hookSchemeMCPClient{scheme: "test-scheme"}
	paymentClient := x402.Newx402Client().DisableSpendControls()
	paymentClient.Register("eip155:1", scheme)

	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{{Type: "text", Text: "ok"}},
			Meta: map[string]interface{}{
				MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
					"success":     true,
					"transaction": "0xtx",
					"network":     "eip155:1",
				},
			},
		},
	}
	client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})
	req := testPaymentRequirements()
	payload := types.PaymentPayload{X402Version: 2, Accepted: req, Payload: map[string]interface{}{"deposit": true}}

	_, err := client.CallToolWithPayment(context.Background(), "paid_tool", map[string]interface{}{}, payload)
	if err != nil {
		t.Fatalf("CallToolWithPayment: %v", err)
	}
	if scheme.settleCalls != 1 {
		t.Fatalf("expected OnPaymentResponse(settle) once, got %d", scheme.settleCalls)
	}
	if scheme.correctiveCalls != 0 {
		t.Fatalf("did not expect corrective dispatch, got %d", scheme.correctiveCalls)
	}
}

func TestX402MCPClient_CallToolWithPayment_PassesDeliveredToPaymentResponseHooks(t *testing.T) {
	settleMeta := map[string]interface{}{
		MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
			"success":     true,
			"transaction": "0xtx",
			"network":     "eip155:1",
		},
	}

	for _, tt := range []struct {
		name          string
		result        MCPToolResult
		wantDelivered bool
	}{
		{
			name: "tool succeeds with settle receipt",
			result: MCPToolResult{
				Content: []MCPContentItem{{Type: "text", Text: "ok"}},
				Meta:    settleMeta,
			},
			wantDelivered: true,
		},
		{
			name: "tool fails with an upfront settle receipt",
			result: MCPToolResult{
				IsError: true,
				Content: []MCPContentItem{{Type: "text", Text: "tool failed"}},
				Meta:    settleMeta,
			},
			wantDelivered: false,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			scheme := &hookSchemeMCPClient{scheme: "test-scheme"}
			paymentClient := x402.Newx402Client().DisableSpendControls()
			paymentClient.Register("eip155:1", scheme)
			var delivered []*bool
			paymentClient.OnPaymentResponse(func(_ context.Context, prCtx x402.PaymentResponseContext) (x402.PaymentResponseResult, error) {
				delivered = append(delivered, prCtx.Delivered)
				return x402.PaymentResponseResult{}, nil
			})

			client := NewX402MCPClient(&mockMCPCaller{callToolResult: tt.result}, paymentClient, Options{})
			payload := types.PaymentPayload{X402Version: 2, Accepted: testPaymentRequirements(), Payload: map[string]interface{}{"deposit": true}}

			if _, err := client.CallToolWithPayment(context.Background(), "paid_tool", map[string]interface{}{}, payload); err != nil {
				t.Fatalf("CallToolWithPayment: %v", err)
			}
			if len(delivered) != 1 || delivered[0] == nil {
				t.Fatalf("expected one hook call with Delivered set, got %v", delivered)
			}
			if *delivered[0] != tt.wantDelivered {
				t.Fatalf("Delivered = %v, want %v", *delivered[0], tt.wantDelivered)
			}
		})
	}
}

func TestX402MCPClient_CallToolWithPayment_PropagatesPaymentResponseHookErrors(t *testing.T) {
	hookErr := errors.New("payment response hook failed")
	scheme := &hookSchemeMCPClient{scheme: "test-scheme", settleErr: hookErr}
	paymentClient := x402.Newx402Client().DisableSpendControls()
	paymentClient.Register("eip155:1", scheme)

	mockMCPCaller := &mockMCPCaller{
		callToolResult: MCPToolResult{
			Content: []MCPContentItem{{Type: "text", Text: "ok"}},
			Meta: map[string]interface{}{
				MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
					"success":     true,
					"transaction": "0xtx",
					"network":     "eip155:1",
				},
			},
		},
	}
	client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})
	req := testPaymentRequirements()
	payload := types.PaymentPayload{X402Version: 2, Accepted: req, Payload: map[string]interface{}{"sig": "0x"}}

	_, err := client.CallToolWithPayment(context.Background(), "paid_tool", map[string]interface{}{}, payload)
	if !errors.Is(err, hookErr) {
		t.Fatalf("CallToolWithPayment() error = %v, want %v", err, hookErr)
	}
}

func TestX402MCPClient_CallToolWithPayment_RetriesOnceWhenHookSignalsRecovered(t *testing.T) {
	scheme := &hookSchemeMCPClient{scheme: "test-scheme", signalRecover: true}
	paymentClient := x402.Newx402Client().DisableSpendControls()
	paymentClient.Register("eip155:1", scheme)

	pr := types.PaymentRequired{
		X402Version: 2,
		Accepts:     []types.PaymentRequirements{testPaymentRequirements()},
	}
	mockMCPCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{
			paymentRequiredMCPToolResult(t, pr),
			{
				Content:           []MCPContentItem{{Type: "text", Text: "recovered result"}},
				StructuredContent: map[string]interface{}{"recovered": true},
				Meta: map[string]interface{}{
					MCP_PAYMENT_RESPONSE_META_KEY: map[string]interface{}{
						"success":     true,
						"transaction": "0xtx",
						"network":     "eip155:1",
					},
				},
			},
		},
	}
	client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})
	req := testPaymentRequirements()
	payload := types.PaymentPayload{X402Version: 2, Accepted: req, Payload: map[string]interface{}{"deposit": true}}

	result, err := client.CallToolWithPayment(context.Background(), "paid_tool", map[string]interface{}{}, payload)
	if err != nil {
		t.Fatalf("CallToolWithPayment: %v", err)
	}
	if result.IsError {
		t.Fatal("expected success after recovery retry")
	}
	if result.Content[0].Text != "recovered result" {
		t.Fatalf("content = %q, want recovered result", result.Content[0].Text)
	}
	if !reflect.DeepEqual(result.StructuredContent, map[string]interface{}{"recovered": true}) {
		t.Fatalf("StructuredContent = %#v, want recovered=true", result.StructuredContent)
	}
	if mockMCPCaller.callCount != 2 {
		t.Fatalf("expected 2 paid tool calls, got %d", mockMCPCaller.callCount)
	}
	if scheme.correctiveCalls != 1 {
		t.Fatalf("expected one corrective dispatch, got %d", scheme.correctiveCalls)
	}
	if scheme.settleCalls != 1 {
		t.Fatalf("expected one settle dispatch on recovery retry, got %d", scheme.settleCalls)
	}
	if scheme.createPayloadCnt != 1 {
		t.Fatalf("expected payload rebuilt once on recovery, got %d", scheme.createPayloadCnt)
	}
}

func TestX402MCPClient_CallToolWithPayment_RecoveryTimeout(t *testing.T) {
	for _, tc := range []struct {
		name          string
		acceptSeconds int
		cap           time.Duration
		parentTimeout time.Duration
		want          time.Duration
	}{
		{"default cap", 3600, 0, 0, 10 * time.Minute},
		{"configured cap", 3600, 90 * time.Second, 0, 90 * time.Second},
		{"missing accept timeout", 0, 90 * time.Second, 0, 90 * time.Second},
		{"short accept timeout", 30, 90 * time.Second, 0, 30 * time.Second},
		{"short parent deadline", 3600, 90 * time.Second, 15 * time.Second, 15 * time.Second},
		{"parent deadline overrides cap", 3600, 90 * time.Second, 120 * time.Second, 120 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			scheme := &hookSchemeMCPClient{scheme: "test-scheme", signalRecover: true}
			paymentClient := x402.Newx402Client().DisableSpendControls()
			paymentClient.Register("eip155:1", scheme)

			requirement := testPaymentRequirements()
			requirement.MaxTimeoutSeconds = tc.acceptSeconds
			caller := &mockMCPCaller{callToolResults: []MCPToolResult{
				paymentRequiredMCPToolResult(t, types.PaymentRequired{
					X402Version: 2, Accepts: []types.PaymentRequirements{requirement},
				}),
				{Content: []MCPContentItem{{Type: "text", Text: "recovered"}}},
			}}
			client := NewX402MCPClient(caller, paymentClient, Options{MaxRequestTimeout: tc.cap})
			ctx := context.Background()
			if tc.parentTimeout > 0 {
				var cancel context.CancelFunc
				ctx, cancel = context.WithTimeout(ctx, tc.parentTimeout)
				defer cancel()
			}
			_, err := client.CallToolWithPayment(ctx, "paid_tool", nil, types.PaymentPayload{
				X402Version: 2, Accepted: requirement, Payload: map[string]interface{}{"voucher": 0},
			})
			if err != nil {
				t.Fatal(err)
			}
			if caller.callCount != 2 {
				t.Fatalf("expected 2 paid tool calls, got %d", caller.callCount)
			}
			assertApproxTimeout(t, caller.timeouts[0], tc.want)
			assertApproxTimeout(t, caller.timeouts[1], tc.want)
		})
	}
}

func TestX402MCPClient_CallToolWithPayment_NoRecoveryWhenHookDeclines(t *testing.T) {
	scheme := &hookSchemeMCPClient{scheme: "test-scheme", signalRecover: false}
	paymentClient := x402.Newx402Client().DisableSpendControls()
	paymentClient.Register("eip155:1", scheme)

	pr := types.PaymentRequired{
		X402Version: 2,
		Accepts:     []types.PaymentRequirements{testPaymentRequirements()},
	}
	mockMCPCaller := &mockMCPCaller{
		callToolResults: []MCPToolResult{paymentRequiredMCPToolResult(t, pr)},
	}
	client := NewX402MCPClient(mockMCPCaller, paymentClient, Options{})
	req := testPaymentRequirements()
	payload := types.PaymentPayload{X402Version: 2, Accepted: req, Payload: map[string]interface{}{"deposit": true}}

	result, err := client.CallToolWithPayment(context.Background(), "paid_tool", map[string]interface{}{}, payload)
	if err != nil {
		t.Fatalf("CallToolWithPayment: %v", err)
	}
	if !result.IsError {
		t.Fatal("expected corrective IsError result when recovery declined")
	}
	if mockMCPCaller.callCount != 1 {
		t.Fatalf("expected 1 paid tool call, got %d", mockMCPCaller.callCount)
	}
	if scheme.correctiveCalls != 1 {
		t.Fatalf("expected one corrective dispatch, got %d", scheme.correctiveCalls)
	}
	if scheme.settleCalls != 0 {
		t.Fatalf("expected no settle dispatch, got %d", scheme.settleCalls)
	}
}

// paymentRecordingCaller records the payment payload of every paid call.
type paymentRecordingCaller struct {
	mockMCPCaller
	payments []types.PaymentPayload
}

func (c *paymentRecordingCaller) CallTool(ctx context.Context, params *mcp.CallToolParams) (*mcp.CallToolResult, error) {
	if payment, ok := params.Meta[PaymentMetaKey].(types.PaymentPayload); ok {
		c.payments = append(c.payments, payment)
	}
	return c.mockMCPCaller.CallTool(ctx, params)
}

func TestCallPaidTool_DispatchesPaymentResponse(t *testing.T) {
	approved := testPaymentRequirements()
	repriced := testPaymentRequirements()
	repriced.Amount = "900"
	repriced.PayTo = "0xother"
	offer := func(name string, requirements types.PaymentRequirements) MCPToolResult {
		return paymentRequiredMCPToolResult(t, types.PaymentRequired{
			X402Version: 2,
			Resource:    &types.ResourceInfo{URL: "mcp://tool/" + name},
			Accepts:     []types.PaymentRequirements{requirements},
			Extensions:  map[string]interface{}{"offer": name},
		})
	}
	challenge, corrective := offer("approved", approved), offer("corrective", repriced)
	settled := MCPToolResult{
		Content: []MCPContentItem{{Type: "text", Text: "ok"}},
		Meta: map[string]interface{}{
			PaymentResponseMetaKey: x402.SettleResponse{Success: true, Transaction: "0xtx", Network: "eip155:1"},
		},
	}
	settledWith402 := corrective
	settledWith402.Meta = settled.Meta
	hookErr := errors.New("payment response hook failed")

	for _, tt := range []struct {
		name           string
		userRecovers   bool
		failRetrySign  bool
		scheme         hookSchemeMCPClient
		results        []MCPToolResult
		wantPayments   int
		wantSettle     int
		wantCorrective int
		wantIsError    bool
		wantErr        error
	}{
		{
			name: "settled", results: []MCPToolResult{challenge, settled},
			wantPayments: 1, wantSettle: 1,
		},
		{
			name: "recovered", scheme: hookSchemeMCPClient{signalRecover: true},
			results:      []MCPToolResult{challenge, corrective, settled},
			wantPayments: 2, wantSettle: 1, wantCorrective: 1,
		},
		{
			name: "retries once", scheme: hookSchemeMCPClient{signalRecover: true},
			results:      []MCPToolResult{challenge, corrective, corrective},
			wantPayments: 2, wantCorrective: 2, wantIsError: true,
		},
		{
			name: "recovery declined", results: []MCPToolResult{challenge, corrective},
			wantPayments: 1, wantCorrective: 1, wantIsError: true,
		},
		{
			name: "retry payment fails", scheme: hookSchemeMCPClient{signalRecover: true}, failRetrySign: true,
			results:      []MCPToolResult{challenge, corrective},
			wantPayments: 1, wantCorrective: 1, wantIsError: true,
		},
		{
			name: "no second payment after settle", userRecovers: true,
			results:      []MCPToolResult{challenge, settledWith402},
			wantPayments: 1, wantSettle: 1, wantIsError: true,
		},
		{
			name: "hook error", scheme: hookSchemeMCPClient{settleErr: hookErr},
			results:      []MCPToolResult{challenge, settled},
			wantPayments: 1, wantSettle: 1, wantErr: hookErr,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			scheme := tt.scheme
			scheme.scheme = approved.Scheme
			paymentClient := x402.Newx402Client().DisableSpendControls().Register("eip155:1", &scheme)
			creations := 0
			paymentClient.OnBeforePaymentCreation(func(x402.PaymentCreationContext) (*x402.BeforePaymentCreationHookResult, error) {
				creations++
				return &x402.BeforePaymentCreationHookResult{Abort: tt.failRetrySign && creations > 1, Reason: "declined"}, nil
			})
			var delivered []bool
			paymentClient.OnPaymentResponse(func(_ context.Context, prCtx x402.PaymentResponseContext) (x402.PaymentResponseResult, error) {
				delivered = append(delivered, *prCtx.Delivered)
				return x402.PaymentResponseResult{Recovered: tt.userRecovers}, nil
			})
			caller := &paymentRecordingCaller{mockMCPCaller: mockMCPCaller{callToolResults: tt.results}}

			result, err := CallPaidTool(context.Background(), caller, paymentClient, "paid_tool", nil)
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("CallPaidTool() error = %v, want %v", err, tt.wantErr)
			}
			if tt.wantErr == nil && (result.IsError != tt.wantIsError || !result.PaymentMade) {
				t.Fatalf("IsError = %v, PaymentMade = %v, want %v, true", result.IsError, result.PaymentMade, tt.wantIsError)
			}
			if scheme.settleCalls != tt.wantSettle || scheme.correctiveCalls != tt.wantCorrective {
				t.Fatalf("settle/corrective dispatches = %d/%d, want %d/%d",
					scheme.settleCalls, scheme.correctiveCalls, tt.wantSettle, tt.wantCorrective)
			}
			if len(caller.payments) != tt.wantPayments {
				t.Fatalf("paid calls = %d, want %d", len(caller.payments), tt.wantPayments)
			}
			// The retry must keep the first 402's terms, not the corrective ones.
			for _, payment := range caller.payments {
				if !reflect.DeepEqual(payment.Accepted, approved) || payment.Resource.URL != "mcp://tool/approved" || payment.Extensions["offer"] != "approved" {
					t.Fatalf("payment = %+v, want the terms of the first 402", payment)
				}
			}
			if tt.wantErr == nil && (len(delivered) == 0 || delivered[len(delivered)-1] == tt.wantIsError) {
				t.Fatalf("Delivered = %v, want the last to be %v", delivered, !tt.wantIsError)
			}
		})
	}
}

func TestCallPaidTool_RetrySignsTheAcceptItSent(t *testing.T) {
	expensive, fallback := testPaymentRequirements(), testPaymentRequirements()
	fallback.Amount = "50"
	challenge := paymentRequiredMCPToolResult(t, types.PaymentRequired{
		X402Version: 2, Accepts: []types.PaymentRequirements{expensive, fallback},
	})
	scheme := &hookSchemeMCPClient{scheme: expensive.Scheme, signalRecover: true}
	paymentClient := x402.Newx402Client().DisableSpendControls().Register("eip155:1", scheme)
	creations := 0
	paymentClient.OnAfterPaymentCreation(func(x402.PaymentCreatedContext) error {
		creations++
		if creations == 1 {
			return errors.New("first creation fails")
		}
		return nil
	})
	paymentClient.OnPaymentCreationFailure(func(x402.PaymentCreationFailureContext) (*x402.PaymentCreationFailureHookResult, error) {
		return &x402.PaymentCreationFailureHookResult{
			Recovered: true, Payload: types.PaymentPayload{X402Version: 2, Accepted: fallback},
		}, nil
	})
	caller := &paymentRecordingCaller{mockMCPCaller: mockMCPCaller{callToolResult: challenge}}

	if _, err := CallPaidTool(context.Background(), caller, paymentClient, "paid_tool", nil); err != nil {
		t.Fatalf("CallPaidTool: %v", err)
	}
	if len(caller.payments) != 2 {
		t.Fatalf("paid calls = %d, want 2", len(caller.payments))
	}
	for i, payment := range caller.payments {
		if payment.Accepted.Amount != fallback.Amount {
			t.Fatalf("payment %d signed %s, want the fallback %s", i, payment.Accepted.Amount, fallback.Amount)
		}
	}
}

func TestX402MCPClient_RecoveryRetryKeepsApprovedTerms(t *testing.T) {
	approved := types.PaymentRequired{
		X402Version: 2,
		Resource:    &types.ResourceInfo{URL: "mcp://tool/approved"},
		Accepts:     []types.PaymentRequirements{testPaymentRequirements()},
		Extensions:  map[string]interface{}{"offer": "approved"},
	}
	otherPayTo := testPaymentRequirements()
	otherPayTo.PayTo = "0xother"
	corrective := types.PaymentRequired{
		X402Version: 2,
		Resource:    &types.ResourceInfo{URL: "mcp://tool/corrective"},
		Accepts:     []types.PaymentRequirements{otherPayTo},
		Extensions:  map[string]interface{}{"offer": "corrective"},
	}
	challenge, correction := paymentRequiredMCPToolResult(t, approved), paymentRequiredMCPToolResult(t, corrective)
	settled := MCPToolResult{Content: []MCPContentItem{{Type: "text", Text: "ok"}}}

	for _, tt := range []struct {
		name           string
		results        []MCPToolResult
		wantResource   *types.ResourceInfo
		wantExtensions map[string]interface{}
		call           func(*X402MCPClient) (*MCPToolCallResult, error)
	}{
		{
			name:           "CallTool",
			results:        []MCPToolResult{challenge, correction, settled},
			wantResource:   approved.Resource,
			wantExtensions: approved.Extensions,
			call: func(client *X402MCPClient) (*MCPToolCallResult, error) {
				return client.CallTool(context.Background(), "paid_tool", nil)
			},
		},
		{
			name:           "CallTool with a payment from the hook",
			results:        []MCPToolResult{challenge, correction, settled},
			wantResource:   approved.Resource,
			wantExtensions: approved.Extensions,
			call: func(client *X402MCPClient) (*MCPToolCallResult, error) {
				client.OnPaymentRequired(func(PaymentRequiredContext) (*PaymentRequiredHookResult, error) {
					return &PaymentRequiredHookResult{
						Payment: &types.PaymentPayload{X402Version: 2, Accepted: approved.Accepts[0]},
					}, nil
				})
				return client.CallTool(context.Background(), "paid_tool", nil)
			},
		},
		{
			// The payload's extensions hold data signed for the first payment.
			name:           "CallToolWithPayment",
			results:        []MCPToolResult{correction, settled},
			wantResource:   approved.Resource,
			wantExtensions: corrective.Extensions,
			call: func(client *X402MCPClient) (*MCPToolCallResult, error) {
				return client.CallToolWithPayment(context.Background(), "paid_tool", nil, types.PaymentPayload{
					X402Version: 2,
					Accepted:    approved.Accepts[0],
					Resource:    approved.Resource,
					Extensions:  map[string]interface{}{"offer": "signed"},
				})
			},
		},
		{
			name:           "CallToolWithPayment without a resource",
			results:        []MCPToolResult{correction, settled},
			wantResource:   corrective.Resource,
			wantExtensions: corrective.Extensions,
			call: func(client *X402MCPClient) (*MCPToolCallResult, error) {
				return client.CallToolWithPayment(context.Background(), "paid_tool", nil, types.PaymentPayload{
					X402Version: 2,
					Accepted:    approved.Accepts[0],
				})
			},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			scheme := &hookSchemeMCPClient{scheme: "test-scheme", signalRecover: true}
			paymentClient := x402.Newx402Client().DisableSpendControls().Register("eip155:1", scheme)
			// Fail every creation to see which 402 a failure fallback may pick an accept from.
			paymentClient.OnAfterPaymentCreation(func(x402.PaymentCreatedContext) error {
				return errors.New("creation fails")
			})
			var fallback *types.PaymentRequired
			paymentClient.OnPaymentCreationFailure(func(failure x402.PaymentCreationFailureContext) (*x402.PaymentCreationFailureHookResult, error) {
				fallback = failure.PaymentRequired
				return &x402.PaymentCreationFailureHookResult{Recovered: true, Payload: *failure.PaymentPayload}, nil
			})
			caller := &paymentRecordingCaller{mockMCPCaller: mockMCPCaller{callToolResults: tt.results}}

			result, err := tt.call(NewX402MCPClient(caller, paymentClient, Options{}))
			if err != nil {
				t.Fatalf("call: %v", err)
			}
			if result.IsError || len(caller.payments) != 2 {
				t.Fatalf("IsError = %v, paid calls = %d, want false, 2", result.IsError, len(caller.payments))
			}
			want := approved
			want.Resource = tt.wantResource
			want.Extensions = tt.wantExtensions
			retry := caller.payments[1]
			if !reflect.DeepEqual(retry.Accepted, want.Accepts[0]) ||
				!reflect.DeepEqual(retry.Resource, want.Resource) ||
				!reflect.DeepEqual(retry.Extensions, want.Extensions) {
				t.Errorf("retry payment = %+v, want the terms of %+v", retry, want)
			}
			if !reflect.DeepEqual(fallback, &want) {
				t.Errorf("402 for the creation-failure fallback = %+v, want %+v", fallback, want)
			}
		})
	}
}
