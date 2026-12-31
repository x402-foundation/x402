package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/types"
)

// MCPCaller is the interface for making MCP tool calls.
// This is satisfied by the official MCP SDK's *mcp.ClientSession.
type MCPCaller interface {
	CallTool(ctx context.Context, params *mcp.CallToolParams) (*mcp.CallToolResult, error)
}

// X402MCPClient wraps an MCP session (MCPCaller) with automatic x402 payment handling.
// Use NewX402MCPClient or NewX402MCPClientFromConfig with *mcp.ClientSession.
type X402MCPClient struct {
	caller        MCPCaller
	paymentClient *x402.X402Client
	options       Options
	onPaymentReq  PaymentRequiredHook
	onBeforePay   BeforePaymentHook
	onAfterPay    AfterPaymentHook
}

// NewX402MCPClient creates an x402-aware MCP client wrapping an existing payment client.
// Configure spend controls on paymentClient (SetSpendControls / DisableSpendControls)
// before wrapping; this constructor does not change them.
func NewX402MCPClient(caller MCPCaller, paymentClient *x402.X402Client, options Options) *X402MCPClient {
	return &X402MCPClient{
		caller:        caller,
		paymentClient: paymentClient,
		options:       options,
	}
}

// NewX402MCPClientFromConfig creates an x402-aware MCP client from scheme registrations.
// The constructed payment client uses the default $1 cap and default-asset allowlist.
// For custom spend controls, configure an *x402.X402Client and pass it to NewX402MCPClient.
func NewX402MCPClientFromConfig(caller MCPCaller, schemes []SchemeRegistration, options Options) *X402MCPClient {
	paymentClient := x402.Newx402Client()
	for _, reg := range schemes {
		if reg.Client != nil {
			paymentClient.Register(reg.Network, reg.Client)
		}
		if reg.ClientV1 != nil {
			paymentClient.RegisterV1(reg.Network, reg.ClientV1)
		}
	}
	return NewX402MCPClient(caller, paymentClient, options)
}

// Client returns the underlying MCP caller (e.g. *mcp.ClientSession).
func (c *X402MCPClient) Client() MCPCaller {
	return c.caller
}

// PaymentClient returns the underlying x402 payment client.
func (c *X402MCPClient) PaymentClient() *x402.X402Client {
	return c.paymentClient
}

// OnPaymentRequired registers a hook called when payment is required.
func (c *X402MCPClient) OnPaymentRequired(hook PaymentRequiredHook) *X402MCPClient {
	c.onPaymentReq = hook
	return c
}

// OnBeforePayment registers a hook called before creating payment.
func (c *X402MCPClient) OnBeforePayment(hook BeforePaymentHook) *X402MCPClient {
	c.onBeforePay = hook
	return c
}

// OnAfterPayment registers a hook called after payment is submitted.
func (c *X402MCPClient) OnAfterPayment(hook AfterPaymentHook) *X402MCPClient {
	c.onAfterPay = hook
	return c
}

// CallTool calls a tool with automatic payment handling.
func (c *X402MCPClient) CallTool(ctx context.Context, name string, args map[string]interface{}) (*MCPToolCallResult, error) {
	params := &mcp.CallToolParams{
		Name:      name,
		Arguments: args,
	}

	probeCtx, probeCancel := withTimeoutIfNone(ctx, c.probeTimeout())
	defer probeCancel()

	result, err := c.caller.CallTool(probeCtx, params)
	if err != nil {
		return nil, fmt.Errorf("tool call failed: %w", err)
	}

	if !result.IsError {
		return buildMCPToolCallResultFromSDK(result, false), nil
	}

	paymentRequired := extractPaymentRequired(result)
	if paymentRequired == nil || len(paymentRequired.Accepts) == 0 {
		// No v2 requirement — try v1 (e.g. a Bazaar proxy bridging a legacy v1 service).
		if prV1 := extractPaymentRequiredV1(result); prV1 != nil && len(prV1.Accepts) > 0 {
			return c.callToolWithV1Payment(ctx, name, args, prV1)
		}
		return buildMCPToolCallResultFromSDK(result, false), nil
	}

	// Payment required - check auto-payment
	autoPayment := true
	if c.options.AutoPayment != nil {
		autoPayment = *c.options.AutoPayment
	}

	prCtx := PaymentRequiredContext{
		ToolName:        name,
		Arguments:       args,
		PaymentRequired: *paymentRequired,
	}

	// OnPaymentRequired hook - can provide custom payment or abort
	if c.onPaymentReq != nil {
		hookResult, err := c.onPaymentReq(prCtx)
		if err != nil {
			return nil, fmt.Errorf("payment required hook error: %w", err)
		}
		if hookResult != nil {
			if hookResult.Abort {
				return nil, &PaymentRequiredError{
					Code:            MCP_PAYMENT_REQUIRED_CODE,
					Message:         "Payment required",
					PaymentRequired: paymentRequired,
				}
			}
			if hookResult.Payment != nil {
				return c.callToolWithPayload(ctx, name, args, *hookResult.Payment, paymentRequired)
			}
		}
	}

	if !autoPayment {
		return nil, &PaymentRequiredError{
			Code:            MCP_PAYMENT_REQUIRED_CODE,
			Message:         "Payment required",
			PaymentRequired: paymentRequired,
		}
	}

	// OnPaymentRequested - can approve/deny
	if c.options.OnPaymentRequested != nil {
		ok, err := c.options.OnPaymentRequested(prCtx)
		if err != nil {
			return nil, fmt.Errorf("payment requested hook error: %w", err)
		}
		if !ok {
			return nil, &PaymentRequiredError{
				Code:            MCP_PAYMENT_REQUIRED_CODE,
				Message:         "Payment denied by user",
				PaymentRequired: paymentRequired,
			}
		}
	}

	// OnBeforePayment hook
	if c.onBeforePay != nil {
		if err := c.onBeforePay(prCtx); err != nil {
			return nil, fmt.Errorf("before payment hook error: %w", err)
		}
	}

	// Select a supported requirement via the policy-aware selector
	selected, err := c.paymentClient.SelectPaymentRequirements(paymentRequired.Accepts)
	if err != nil {
		return nil, fmt.Errorf("failed to select payment requirements: %w", err)
	}

	payload, err := c.paymentClient.CreatePaymentPayload(
		x402.WithPaymentRequired(ctx, *paymentRequired),
		selected,
		paymentRequired.Resource,
		paymentRequired.Extensions,
	)
	if err != nil {
		return nil, fmt.Errorf("failed to create payment: %w", err)
	}

	return c.callToolWithPayload(ctx, name, args, payload, paymentRequired)
}

// CallToolWithPayment calls a tool with a pre-created payment payload.
func (c *X402MCPClient) CallToolWithPayment(ctx context.Context, name string, args map[string]interface{}, payload types.PaymentPayload) (*MCPToolCallResult, error) {
	return c.callToolWithPayload(ctx, name, args, payload, nil)
}

// callToolWithPayload pays for a tool call. A recovery retry signs from approved, the 402 being
// paid, because a corrective 402 could name another payTo. It is nil when only a payload is known.
func (c *X402MCPClient) callToolWithPayload(ctx context.Context, name string, args map[string]interface{}, payload types.PaymentPayload, approved *types.PaymentRequired) (*MCPToolCallResult, error) {
	params := &mcp.CallToolParams{
		Name:      name,
		Arguments: args,
		Meta:      mcp.Meta{MCP_PAYMENT_META_KEY: payload},
	}

	timeoutSeconds := payload.Accepted.MaxTimeoutSeconds
	paidCtx, paidCancel := withTimeoutIfNone(ctx, c.paidTimeout(timeoutSeconds))
	defer paidCancel()

	result, err := c.caller.CallTool(paidCtx, params)
	if err != nil {
		return nil, fmt.Errorf("paid tool call failed: %w", err)
	}

	paymentResponse := extractPaymentResponseFromSDK(result)

	// OnAfterPayment hook
	if c.onAfterPay != nil && paymentResponse != nil {
		mcpResult := callToolResultToMCPToolResult(result)
		_ = c.onAfterPay(AfterPaymentContext{
			ToolName:       name,
			PaymentPayload: payload,
			Result:         mcpResult,
			SettleResponse: paymentResponse,
		})
	}

	corrective, err := handlePaidToolPaymentResponse(ctx, c.paymentClient, payload, result)
	if err != nil {
		return nil, err
	}

	if corrective != nil {
		if approved == nil {
			approved = &types.PaymentRequired{
				X402Version: payload.X402Version,
				Resource:    payload.Resource,
				Accepts:     []types.PaymentRequirements{payload.Accepted},
				// Not payload.Extensions: its signed data would override what the retry signs.
				Extensions: corrective.Extensions,
			}
			if approved.Resource == nil {
				approved.Resource = corrective.Resource
			}
		}
		freshPayload, err := c.paymentClient.CreatePaymentPayload(
			x402.WithPaymentRequired(ctx, *approved),
			payload.Accepted,
			approved.Resource,
			approved.Extensions,
		)
		if err != nil {
			return buildMCPToolCallResultFromSDK(result, true), nil
		}

		retryParams := &mcp.CallToolParams{
			Name:      name,
			Arguments: args,
			Meta:      mcp.Meta{MCP_PAYMENT_META_KEY: freshPayload},
		}
		retryTimeout := freshPayload.Accepted.MaxTimeoutSeconds
		retryCtx, retryCancel := withTimeoutIfNone(ctx, c.paidTimeout(retryTimeout))
		defer retryCancel()

		retryResult, err := c.caller.CallTool(retryCtx, retryParams)
		if err != nil {
			return nil, fmt.Errorf("paid tool call failed: %w", err)
		}

		retryPaymentResponse := extractPaymentResponseFromSDK(retryResult)
		if c.onAfterPay != nil && retryPaymentResponse != nil {
			mcpResult := callToolResultToMCPToolResult(retryResult)
			_ = c.onAfterPay(AfterPaymentContext{
				ToolName:       name,
				PaymentPayload: freshPayload,
				Result:         mcpResult,
				SettleResponse: retryPaymentResponse,
			})
		}

		if _, err := handlePaidToolPaymentResponse(ctx, c.paymentClient, freshPayload, retryResult); err != nil {
			return nil, err
		}

		return buildMCPToolCallResultFromSDK(retryResult, true), nil
	}

	return buildMCPToolCallResultFromSDK(result, true), nil
}

// handlePaidToolPaymentResponse runs the payment-response hooks for a paid call.
// It returns the corrective 402 when a hook recovered from it, otherwise nil.
func handlePaidToolPaymentResponse(
	ctx context.Context,
	paymentClient *x402.X402Client,
	payload types.PaymentPayload,
	result *mcp.CallToolResult,
) (*types.PaymentRequired, error) {
	settleResponse := extractPaymentResponseFromSDK(result)
	var paymentRequired *types.PaymentRequired
	if settleResponse == nil && result.IsError {
		paymentRequired = extractPaymentRequired(result)
	}
	if settleResponse == nil && paymentRequired == nil {
		return nil, nil
	}

	delivered := !result.IsError
	hookResult, err := paymentClient.HandlePaymentResponse(ctx, x402.PaymentResponseContext{
		PaymentPayload:  payload,
		Requirements:    payload.Accepted,
		Delivered:       &delivered,
		SettleResponse:  settleResponse,
		PaymentRequired: paymentRequired,
	})
	if err != nil || !hookResult.Recovered {
		return nil, err
	}
	return paymentRequired, nil
}

// callToolWithV1Payment handles the x402 v1 payment flow (legacy). v1 PaymentRequired
// has no `accepted` wrapper and uses maxAmountRequired / legacy network names; the v1
// scheme registered via RegisterV1 signs it. Hooks receive a v2-shaped view for approval.
func (c *X402MCPClient) callToolWithV1Payment(
	ctx context.Context,
	name string,
	args map[string]interface{},
	paymentRequired *types.PaymentRequiredV1,
) (*MCPToolCallResult, error) {
	view := paymentRequiredV1ToView(paymentRequired)
	prCtx := PaymentRequiredContext{
		ToolName:        name,
		Arguments:       args,
		PaymentRequired: view,
	}
	paymentErr := func(msg string) *PaymentRequiredError {
		return &PaymentRequiredError{Code: MCP_PAYMENT_REQUIRED_CODE, Message: msg, PaymentRequired: &view}
	}

	autoPayment := true
	if c.options.AutoPayment != nil {
		autoPayment = *c.options.AutoPayment
	}

	// OnPaymentRequired hook - can abort (a v2 payment override can't satisfy v1, so it's ignored).
	if c.onPaymentReq != nil {
		hookResult, err := c.onPaymentReq(prCtx)
		if err != nil {
			return nil, fmt.Errorf("payment required hook error: %w", err)
		}
		if hookResult != nil && hookResult.Abort {
			return nil, paymentErr("Payment required")
		}
	}

	if !autoPayment {
		return nil, paymentErr("Payment required")
	}

	// OnPaymentRequested - can approve/deny
	if c.options.OnPaymentRequested != nil {
		ok, err := c.options.OnPaymentRequested(prCtx)
		if err != nil {
			return nil, fmt.Errorf("payment requested hook error: %w", err)
		}
		if !ok {
			return nil, paymentErr("Payment denied by user")
		}
	}

	// OnBeforePayment hook
	if c.onBeforePay != nil {
		if err := c.onBeforePay(prCtx); err != nil {
			return nil, fmt.Errorf("before payment hook error: %w", err)
		}
	}

	selected, err := c.paymentClient.SelectPaymentRequirementsV1(paymentRequired.Accepts)
	if err != nil {
		return nil, fmt.Errorf("failed to select v1 payment requirements: %w", err)
	}

	payload, err := c.paymentClient.CreatePaymentPayloadV1(ctx, selected)
	if err != nil {
		return nil, fmt.Errorf("failed to create v1 payment: %w", err)
	}

	paidCtx, paidCancel := withTimeoutIfNone(ctx, c.paidTimeout(selected.MaxTimeoutSeconds))
	defer paidCancel()

	return c.callToolWithPayloadV1(paidCtx, name, args, payload)
}

// callToolWithPayloadV1 retries a tool call with a v1 payment attached in _meta.
func (c *X402MCPClient) callToolWithPayloadV1(ctx context.Context, name string, args map[string]interface{}, payload types.PaymentPayloadV1) (*MCPToolCallResult, error) {
	params := &mcp.CallToolParams{
		Name:      name,
		Arguments: args,
		Meta:      mcp.Meta{MCP_PAYMENT_META_KEY: payload},
	}

	result, err := c.caller.CallTool(ctx, params)
	if err != nil {
		return nil, fmt.Errorf("paid tool call failed: %w", err)
	}

	paymentResponse := extractPaymentResponseFromSDK(result)

	// OnAfterPayment hook (v2-typed; project the v1 payload into a v2-shaped view).
	if c.onAfterPay != nil && paymentResponse != nil {
		mcpResult := callToolResultToMCPToolResult(result)
		_ = c.onAfterPay(AfterPaymentContext{
			ToolName: name,
			PaymentPayload: types.PaymentPayload{
				X402Version: 1,
				Payload:     payload.Payload,
				Accepted:    types.PaymentRequirements{Scheme: payload.Scheme, Network: payload.Network},
			},
			Result:         mcpResult,
			SettleResponse: paymentResponse,
		})
	}

	return buildMCPToolCallResultFromSDK(result, true), nil
}

// GetToolPaymentRequirements fetches payment requirements for a tool without paying.
func (c *X402MCPClient) GetToolPaymentRequirements(ctx context.Context, name string, args map[string]interface{}) (*types.PaymentRequired, error) {
	params := &mcp.CallToolParams{
		Name:      name,
		Arguments: args,
	}

	result, err := c.caller.CallTool(ctx, params)
	if err != nil {
		return nil, err
	}

	return extractPaymentRequired(result), nil
}

// buildMCPToolCallResultFromSDK converts *mcp.CallToolResult to MCPToolCallResult.
func buildMCPToolCallResultFromSDK(result *mcp.CallToolResult, paymentMade bool) *MCPToolCallResult {
	paymentResponse := extractPaymentResponseFromSDK(result)

	content := make([]MCPContentItem, 0, len(result.Content))
	for _, item := range result.Content {
		if tc, ok := item.(*mcp.TextContent); ok {
			content = append(content, MCPContentItem{Type: "text", Text: tc.Text})
		}
	}

	built := &MCPToolCallResult{
		Content:         content,
		IsError:         result.IsError,
		PaymentResponse: paymentResponse,
		PaymentMade:     paymentMade,
	}
	if sc, ok := result.StructuredContent.(map[string]interface{}); ok {
		built.StructuredContent = sc
	}
	return built
}

// callToolResultToMCPToolResult converts *mcp.CallToolResult to MCPToolResult for hooks.
func callToolResultToMCPToolResult(result *mcp.CallToolResult) MCPToolResult {
	content := make([]MCPContentItem, 0, len(result.Content))
	for _, item := range result.Content {
		if tc, ok := item.(*mcp.TextContent); ok {
			content = append(content, MCPContentItem{Type: "text", Text: tc.Text})
		}
	}

	mcpResult := MCPToolResult{
		Content: content,
		IsError: result.IsError,
	}
	if result.Meta != nil {
		metaMap := result.GetMeta()
		if len(metaMap) > 0 {
			mcpResult.Meta = make(map[string]interface{}, len(metaMap))
			for k, v := range metaMap {
				mcpResult.Meta[k] = v
			}
		}
	}
	if result.StructuredContent != nil {
		if sc, ok := result.StructuredContent.(map[string]interface{}); ok {
			mcpResult.StructuredContent = sc
		}
	}
	return mcpResult
}

// extractPaymentResponseFromSDK extracts SettleResponse from *mcp.CallToolResult.Meta.
func extractPaymentResponseFromSDK(result *mcp.CallToolResult) *x402.SettleResponse {
	if result.Meta == nil {
		return nil
	}
	metaMap := result.GetMeta()
	if pr, ok := metaMap[MCP_PAYMENT_RESPONSE_META_KEY]; ok {
		prBytes, err := json.Marshal(pr)
		if err == nil {
			var sr x402.SettleResponse
			if json.Unmarshal(prBytes, &sr) == nil {
				return &sr
			}
		}
	}
	return nil
}

// ToolCallResult is the result of a paid MCP tool call.
type ToolCallResult struct {
	// Content is the list of content items from the tool response.
	Content []mcp.Content

	// IsError indicates whether the tool returned an error.
	IsError bool

	// PaymentResponse is the settlement response if payment was made.
	PaymentResponse *x402.SettleResponse

	// PaymentMade indicates whether a payment was made during this call.
	PaymentMade bool

	// RawResult is the original MCP CallToolResult.
	RawResult *mcp.CallToolResult
}

// CallPaidTool makes an MCP tool call with automatic x402 payment handling.
//
// Flow:
//  1. Calls the tool without payment
//  2. If the server returns a payment required error, creates a payment
//  3. Retries with payment attached in _meta
//  4. Runs the payment-response hooks, and pays once more if they recover from a corrective 402
//  5. Returns the result with payment response extracted
//
// Example:
//
//	result, err := mcp402.CallPaidTool(ctx, session, x402Client, "get_weather", map[string]any{"city": "SF"})
//	if err != nil {
//	    log.Fatal(err)
//	}
//	fmt.Println(result.PaymentResponse.Transaction)
func CallPaidTool(
	ctx context.Context,
	mcpClient MCPCaller,
	x402Client *x402.X402Client,
	name string,
	args map[string]any,
) (*ToolCallResult, error) {
	// First call without payment
	params := &mcp.CallToolParams{
		Name:      name,
		Arguments: args,
	}

	result, err := mcpClient.CallTool(ctx, params)
	if err != nil {
		return nil, fmt.Errorf("tool call failed: %w", err)
	}

	// If no error, return directly
	if !result.IsError {
		return buildResult(result, false), nil
	}

	// Try to extract payment required from error content (v2 first, then v1).
	paymentRequired := extractPaymentRequired(result)
	if paymentRequired == nil || len(paymentRequired.Accepts) == 0 {
		// v1 fallback (e.g. a Bazaar proxy bridging a legacy v1 service).
		prV1 := extractPaymentRequiredV1(result)
		if prV1 == nil || len(prV1.Accepts) == 0 {
			return buildResult(result, false), nil
		}

		selected, err := x402Client.SelectPaymentRequirementsV1(prV1.Accepts)
		if err != nil {
			return nil, fmt.Errorf("failed to select v1 payment requirements: %w", err)
		}
		payloadV1, err := x402Client.CreatePaymentPayloadV1(ctx, selected)
		if err != nil {
			return nil, fmt.Errorf("failed to create v1 payment: %w", err)
		}

		params.Meta = mcp.Meta{PaymentMetaKey: payloadV1}
		result, err = mcpClient.CallTool(ctx, params)
		if err != nil {
			return nil, fmt.Errorf("paid tool call failed: %w", err)
		}
		return buildResult(result, true), nil
	}

	// Select a supported requirement via the policy-aware selector
	selected, err := x402Client.SelectPaymentRequirements(paymentRequired.Accepts)
	if err != nil {
		return nil, fmt.Errorf("failed to select payment requirements: %w", err)
	}

	// The recovery retry also signs from the first 402: a corrective 402 could name another payTo.
	createPayment := func(requirements types.PaymentRequirements) (types.PaymentPayload, error) {
		return x402Client.CreatePaymentPayload(
			x402.WithPaymentRequired(ctx, *paymentRequired),
			requirements,
			paymentRequired.Resource,
			paymentRequired.Extensions,
		)
	}
	paymentPayload, err := createPayment(selected)
	if err != nil {
		return nil, fmt.Errorf("failed to create payment: %w", err)
	}

	for attempt := 0; ; attempt++ {
		// Retry with payment in _meta
		params.Meta = mcp.Meta{
			PaymentMetaKey: paymentPayload,
		}

		result, err = mcpClient.CallTool(ctx, params)
		if err != nil {
			return nil, fmt.Errorf("paid tool call failed: %w", err)
		}

		corrective, err := handlePaidToolPaymentResponse(ctx, x402Client, paymentPayload, result)
		if err != nil {
			return nil, err
		}
		if corrective == nil || attempt > 0 {
			return buildResult(result, true), nil
		}

		paymentPayload, err = createPayment(paymentPayload.Accepted)
		if err != nil {
			return buildResult(result, true), nil //nolint:nilerr // return the server's 402, as X402MCPClient does
		}
	}
}

// buildResult converts an MCP CallToolResult into a ToolCallResult.
func buildResult(result *mcp.CallToolResult, paymentMade bool) *ToolCallResult {
	var paymentResponse *x402.SettleResponse
	if result.Meta != nil {
		if pr, ok := result.Meta[PaymentResponseMetaKey]; ok {
			// Marshal and unmarshal to convert to SettleResponse
			prBytes, err := json.Marshal(pr)
			if err == nil {
				var sr x402.SettleResponse
				if json.Unmarshal(prBytes, &sr) == nil {
					paymentResponse = &sr
				}
			}
		}
	}

	return &ToolCallResult{
		Content:         result.Content,
		IsError:         result.IsError,
		PaymentResponse: paymentResponse,
		PaymentMade:     paymentMade,
		RawResult:       result,
	}
}

// extractPaymentRequired extracts a v2 PaymentRequired from an error result.
// Returns nil for v1 responses (use extractPaymentRequiredV1) or non-payment results.
func extractPaymentRequired(result *mcp.CallToolResult) *types.PaymentRequired {
	obj := paymentRequiredObject(result)
	if obj == nil || paymentRequiredVersion(obj) != 2 {
		return nil
	}
	return unmarshalPaymentRequired(obj)
}

// extractPaymentRequiredV1 extracts a v1 PaymentRequired from an error result.
// Returns nil for v2 responses or non-payment results. v1 is what a Bazaar proxy
// surfaces when it bridges a legacy v1 HTTP service into an MCP proxy tool call.
func extractPaymentRequiredV1(result *mcp.CallToolResult) *types.PaymentRequiredV1 {
	obj := paymentRequiredObject(result)
	if obj == nil || paymentRequiredVersion(obj) != 1 {
		return nil
	}
	return unmarshalPaymentRequiredV1(obj)
}

// paymentRequiredObject returns the payment-required JSON object from a result,
// preferring structuredContent (per spec), then content[0].text. It requires an
// "accepts" array and an "x402Version" field; returns nil otherwise.
func paymentRequiredObject(result *mcp.CallToolResult) map[string]any {
	if result.StructuredContent != nil {
		if sc, ok := result.StructuredContent.(map[string]any); ok && isPaymentRequiredObject(sc) {
			return sc
		}
	}
	for _, content := range result.Content {
		textContent, ok := content.(*mcp.TextContent)
		if !ok {
			continue
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(textContent.Text), &parsed); err != nil {
			continue
		}
		if isPaymentRequiredObject(parsed) {
			return parsed
		}
	}
	return nil
}

// isPaymentRequiredObject reports whether obj looks like an x402 payment-required
// (has both "accepts" and "x402Version").
func isPaymentRequiredObject(obj map[string]any) bool {
	if _, hasAccepts := obj["accepts"]; !hasAccepts {
		return false
	}
	_, hasVersion := obj["x402Version"]
	return hasVersion
}

// paymentRequiredVersion reads the numeric x402Version (0 if unparseable).
func paymentRequiredVersion(obj map[string]any) int {
	switch v := obj["x402Version"].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case json.Number:
		n, _ := v.Int64()
		return int(n)
	}
	return 0
}

// unmarshalPaymentRequired converts a map to a v2 PaymentRequired via JSON roundtrip.
func unmarshalPaymentRequired(data map[string]any) *types.PaymentRequired {
	bytes, err := json.Marshal(data)
	if err != nil {
		return nil
	}
	var pr types.PaymentRequired
	if err := json.Unmarshal(bytes, &pr); err != nil {
		return nil
	}
	return &pr
}

// unmarshalPaymentRequiredV1 converts a map to a v1 PaymentRequired via JSON roundtrip.
func unmarshalPaymentRequiredV1(data map[string]any) *types.PaymentRequiredV1 {
	bytes, err := json.Marshal(data)
	if err != nil {
		return nil
	}
	var pr types.PaymentRequiredV1
	if err := json.Unmarshal(bytes, &pr); err != nil {
		return nil
	}
	return &pr
}

// paymentRequiredV1ToView projects a v1 PaymentRequired into the v2-shaped
// types.PaymentRequired used by the (v2-typed) hook contexts. This is informational
// only — signing always uses the original v1 requirement via CreatePaymentPayloadV1.
func paymentRequiredV1ToView(pr *types.PaymentRequiredV1) types.PaymentRequired {
	accepts := make([]types.PaymentRequirements, 0, len(pr.Accepts))
	for _, r := range pr.Accepts {
		accepts = append(accepts, types.PaymentRequirements{
			Scheme:            r.Scheme,
			Network:           r.Network,
			Asset:             r.Asset,
			Amount:            r.MaxAmountRequired,
			PayTo:             r.PayTo,
			MaxTimeoutSeconds: r.MaxTimeoutSeconds,
			Extra:             r.GetExtra(),
		})
	}
	return types.PaymentRequired{X402Version: 1, Error: pr.Error, Accepts: accepts}
}

// withTimeoutIfNone adds a deadline only when ctx has none.
func withTimeoutIfNone(ctx context.Context, timeout time.Duration) (context.Context, context.CancelFunc) {
	if _, ok := ctx.Deadline(); ok {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, timeout)
}

const (
	defaultProbeTimeoutSeconds  = 300
	defaultAcceptTimeoutSeconds = 300
	defaultMaxRequestTimeout    = 10 * time.Minute
	maxTimerSafeDuration        = time.Duration(1<<31-1) * time.Millisecond
)

func (c *X402MCPClient) maxRequestTimeout() time.Duration {
	if c.options.MaxRequestTimeout <= 0 {
		return defaultMaxRequestTimeout
	}
	return c.options.MaxRequestTimeout
}

func (c *X402MCPClient) capSeconds() int {
	sec := int(c.maxRequestTimeout() / time.Second)
	if sec <= 0 {
		sec = int(defaultMaxRequestTimeout / time.Second)
	}
	return sec
}

func clampTimerSafeDuration(d time.Duration) time.Duration {
	if d > maxTimerSafeDuration {
		return maxTimerSafeDuration
	}
	if d < 0 {
		return 0
	}
	return d
}

func (c *X402MCPClient) probeTimeout() time.Duration {
	capSec := c.capSeconds()
	probeSec := defaultProbeTimeoutSeconds
	if probeSec > capSec {
		probeSec = capSec
	}
	return clampTimerSafeDuration(time.Duration(probeSec) * time.Second)
}

func (c *X402MCPClient) paidTimeout(maxTimeoutSeconds int) time.Duration {
	acceptSec := defaultAcceptTimeoutSeconds
	if maxTimeoutSeconds > 0 {
		acceptSec = maxTimeoutSeconds
	}
	capSec := c.capSeconds()
	if acceptSec > capSec {
		acceptSec = capSec
	}
	return clampTimerSafeDuration(time.Duration(acceptSec) * time.Second)
}
