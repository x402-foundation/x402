// Package mcp provides MCP (Model Context Protocol) integration for x402.
//
// Server-side: Use NewPaymentWrapper to wrap MCP tool handlers with
// automatic x402 payment verification and settlement.
//
// Client-side: Use CallPaidTool to make MCP tool calls with automatic
// x402 payment handling.
package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/types"
)

// ToolHandler is the function signature for MCP tool handlers.
// This is an alias for the official MCP SDK's mcp.ToolHandler type.
type ToolHandler = mcp.ToolHandler

// PaymentWrapper wraps MCP tool handlers with x402 payment verification and settlement.
type PaymentWrapper struct {
	server *x402.X402ResourceServer
	config PaymentWrapperConfig
}

// NewPaymentWrapper creates a new payment wrapper for MCP tool handlers.
//
// Example:
//
//	wrapper := mcp402.NewPaymentWrapper(resourceServer, mcp402.PaymentWrapperConfig{
//	    Accepts:  weatherAccepts,
//	    Resource: &types.ResourceInfo{URL: "mcp://tool/get_weather", Description: "Get weather"},
//	})
//
//	wrappedHandler := wrapper.Wrap(func(ctx context.Context, request *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
//	    // extract args from request.Params.Arguments
//	    return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "result"}}}, nil
//	})
func NewPaymentWrapper(server *x402.X402ResourceServer, config PaymentWrapperConfig) *PaymentWrapper {
	if len(config.Accepts) == 0 {
		panic("PaymentWrapperConfig.Accepts must have at least one payment requirement")
	}
	for _, requirement := range config.Accepts {
		schemeServer := server.GetRegisteredScheme(x402.Network(requirement.Network), requirement.Scheme)
		if schemeServer == nil {
			panic(fmt.Sprintf(
				`[x402] No scheme implementation registered for %q on network %q`,
				requirement.Scheme, requirement.Network,
			))
		}
		if _, _, err := x402.ResolvePaymentFlow(schemeServer, requirement); err != nil {
			panic(err.Error())
		}
	}
	return &PaymentWrapper{server: server, config: config}
}

// Wrap wraps a tool handler with x402 payment verification and settlement.
// The returned handler can be used directly with mcpServer.AddTool().
//
// Flow:
//  1. Extracts x402/payment from request _meta
//  2. If no payment, returns 402 payment required error
//  3. Verifies payment via facilitator (when the flow requires it)
//  4. On SkipHandler, settles without running the tool
//  5. Settles before the handler when the flow requires it
//  6. Creates a cancellation dispatcher for settleOnCancel / cancel hooks
//  7. OnBeforeExecution hook (if configured)
//  8. Executes the original handler
//  9. OnAfterExecution hook (if configured), including IsError results
//  10. On handler throw / IsError, Cancel and attach failure-path payment-response when present
//  11. Settles after the handler when the flow requires it (else echoes before-handler settle)
//  12. OnAfterSettlement hook (if configured)
//  13. Returns result with settlement info in _meta
func (w *PaymentWrapper) Wrap(handler ToolHandler) ToolHandler {
	return func(ctx context.Context, request *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		toolName := ""
		if request != nil && request.Params != nil {
			toolName = request.Params.Name
		}

		// Extract payment from _meta
		paymentData := extractPaymentFromRequest(request)

		if paymentData == nil {
			return w.paymentRequiredResult(toolName, "Payment Required", nil), nil
		}

		// Marshal/unmarshal to convert to PaymentPayload
		payloadBytes, err := json.Marshal(paymentData)
		if err != nil {
			return w.paymentRequiredResult(toolName, fmt.Sprintf("Invalid payment: %v", err), nil), nil
		}

		var payload types.PaymentPayload
		if err := json.Unmarshal(payloadBytes, &payload); err != nil {
			return w.paymentRequiredResult(toolName, fmt.Sprintf("Invalid payment payload: %v", err), nil), nil
		}

		resource := w.buildToolResourceInfo(toolName)
		clonedAccepts := x402.SnapshotPaymentRequirementsList(w.config.Accepts)
		paymentRequiredForMatch := w.server.CreatePaymentRequiredResponse(
			clonedAccepts, resource, "", w.config.Extensions,
		)
		matched := w.server.FindMatchingRequirements(paymentRequiredForMatch.Accepts, payload)
		if matched == nil {
			return w.paymentRequiredResult(toolName, "No matching payment requirements found", &payload), nil
		}
		requirements := *matched
		declaredExtensions := w.config.Extensions

		if result := w.server.ValidateExtensions(paymentRequiredForMatch.Extensions, payload); !result.Valid {
			return w.paymentRequiredResult(toolName, result.InvalidReason, &payload), nil
		}

		flow, err := w.server.GetPaymentFlow(requirements)
		if err != nil {
			log.Printf("[x402] MCP payment flow resolve error: %v", err)
			return w.internalServerErrorResult(nil), nil
		}
		phases, err := x402.ResolvePaymentFlowPhases(flow)
		if err != nil {
			log.Printf("[x402] MCP payment flow phases error: %v", err)
			return w.internalServerErrorResult(nil), nil
		}

		// Verify payment -- return tool error result, NOT Go error
		verifyResp, err := w.server.VerifyPaymentWithExtensions(ctx, payload, requirements, declaredExtensions)
		if err != nil || verifyResp == nil || !verifyResp.IsValid {
			return w.paymentRequiredResult(
				toolName, paymentRequiredErrorFromVerify(err, verifyResp), &payload), nil
		}

		args := parseArgsFromRequest(request)
		hookCtx := ServerHookContext{
			ToolName:            toolName,
			Arguments:           args,
			PaymentRequirements: requirements,
			PaymentPayload:      payload,
		}

		// SkipHandler: bypass the tool, settle inline, do not create a cancel dispatcher.
		if verifyResp.SkipHandler != nil {
			skipResult := createSkipHandlerResult(verifyResp.SkipHandler.Body)
			return w.settlePaymentResult(
				ctx, hookCtx, payload, requirements, declaredExtensions, phases, skipResult, skipHandlerSettlementMode{},
			)
		}

		var beforeHandlerSettlement *x402.CompletedSettlement
		if phases.SettleBeforeHandler {
			settleResp, settleErr := w.server.SettlePaymentWithExtensions(
				ctx, payload, requirements, nil, declaredExtensions, x402.SettlePhaseBeforeHandler,
			)
			if settleErr != nil {
				log.Printf("[x402] MCP before-handler settlement error: %v", settleErr)
				return w.settlementFailedResult(toolName, "Settlement failed"), nil
			}
			if !settleResp.Success {
				return w.settlementFailedResultWithReceipt(
					toolName, fmt.Sprintf("Settlement failed: %s", settleResp.ErrorReason), settleResp), nil
			}
			beforeHandlerSettlement = &x402.CompletedSettlement{
				Phase:        x402.SettlePhaseBeforeHandler,
				Flow:         flow,
				Result:       settleResp,
				Requirements: requirements,
			}
		}

		dispatcher := w.server.CreatePaymentCancellationDispatcherForSettlement(
			ctx, payload, requirements, declaredExtensions, beforeHandlerSettlement,
		)

		// OnBeforeExecution hook
		if w.config.Hooks != nil && w.config.Hooks.OnBeforeExecution != nil {
			ok, err := (*w.config.Hooks.OnBeforeExecution)(hookCtx)
			if err != nil {
				blocked := w.paymentRequiredResult(toolName, fmt.Sprintf("before execution hook error: %v", err), nil)
				return cancelBlockedExecution(dispatcher, beforeHandlerSettlement, &payload, blocked, err), nil
			}
			if !ok {
				blocked := w.paymentRequiredResult(toolName, "Execution aborted by OnBeforeExecution hook", nil)
				return cancelBlockedExecution(dispatcher, beforeHandlerSettlement, &payload, blocked,
					errors.New("execution aborted by OnBeforeExecution hook")), nil
			}
		}

		// Execute the original handler
		result, err := handler(ctx, request)
		if err != nil {
			log.Printf("[x402] MCP handler error: %v", err)
			cancelSettlement := dispatcher.Cancel(x402.VerifiedPaymentCancelOptions{
				Reason: x402.CancellationReasonHandlerThrew,
				Err:    err,
			})
			unknown := dispatcher.Err()
			receipt := x402.BuildFailurePathSettlementResponse(
				cancelSettlement, beforeHandlerSettlement, &payload,
			)
			if receipt == nil && unknown != nil {
				return nil, unknown
			}
			if receipt == nil {
				return nil, err
			}
			return w.internalServerErrorResult(receipt), nil
		}

		// OnAfterExecution hook (including IsError results; skipped on handler throw)
		if w.config.Hooks != nil && w.config.Hooks.OnAfterExecution != nil {
			mcpResult := callToolResultToMCPToolResult(result)
			afterCtx := AfterExecutionContext{
				ServerHookContext: hookCtx,
				Result:            mcpResult,
			}
			_ = (*w.config.Hooks.OnAfterExecution)(afterCtx) // Non-fatal
		}

		// If handler returned an error result, don't settle after-handler;
		// cancel and attach failure-path payment-response when present.
		if result.IsError {
			cancelSettlement := dispatcher.Cancel(x402.VerifiedPaymentCancelOptions{
				Reason: x402.CancellationReasonHandlerFailed,
			})
			if dispatcher.Err() != nil {
				result.Content = append(result.Content, &mcp.TextContent{
					Text: x402.ErrCancellationOutcomeUnknown.Error(),
				})
			}
			receipt := x402.BuildFailurePathSettlementResponse(
				cancelSettlement, beforeHandlerSettlement, &payload,
			)
			if receipt != nil {
				if result.Meta == nil {
					result.Meta = mcp.Meta{}
				}
				result.Meta[PaymentResponseMetaKey] = receipt
			}
			return result, nil
		}

		return w.settlePaymentResult(
			ctx, hookCtx, payload, requirements, declaredExtensions, phases, result,
			afterHandlerSettlementMode{beforeHandlerSettlement: beforeHandlerSettlement},
		)
	}
}

// settlementMode says why settlePaymentResult runs: a skipped handler or a
// completed tool call.
type settlementMode interface {
	isSettlementMode()
}

// skipHandlerSettlementMode settles a SkipHandler directive. No settle ran
// before it, so it always settles.
type skipHandlerSettlementMode struct{}

func (skipHandlerSettlementMode) isSettlementMode() {}

// afterHandlerSettlementMode settles after a successful tool call, or echoes
// beforeHandlerSettlement when the flow does not settle after the handler.
type afterHandlerSettlementMode struct {
	beforeHandlerSettlement *x402.CompletedSettlement
}

func (afterHandlerSettlementMode) isSettlementMode() {}

// settlePaymentResult settles (or echoes before-handler settle) and attaches
// payment-response meta. Used for successful tool results and SkipHandler.
func (w *PaymentWrapper) settlePaymentResult(
	ctx context.Context,
	hookCtx ServerHookContext,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	declaredExtensions map[string]interface{},
	phases x402.PaymentFlowPhases,
	result *mcp.CallToolResult,
	mode settlementMode,
) (*mcp.CallToolResult, error) {
	if result == nil {
		result = &mcp.CallToolResult{}
	}

	var settlePhase x402.SettlePhase
	switch m := mode.(type) {
	case skipHandlerSettlementMode:
		settlePhase = x402.SettlePhaseBeforeHandler
		if phases.SettleAfterHandler {
			settlePhase = x402.SettlePhaseAfterHandler
		}
	case afterHandlerSettlementMode:
		if !phases.SettleAfterHandler {
			if m.beforeHandlerSettlement == nil || m.beforeHandlerSettlement.Result == nil {
				return result, nil
			}
			return w.attachSettlement(hookCtx, result, m.beforeHandlerSettlement.Result), nil
		}
		settlePhase = x402.SettlePhaseAfterHandler
	default:
		panic(fmt.Sprintf("unhandled settlement mode: %T", mode))
	}

	settleResp, settleErr := w.server.SettlePaymentWithExtensions(
		ctx, payload, requirements, nil, declaredExtensions, settlePhase,
	)
	if settleErr != nil {
		log.Printf("[x402] MCP settlement error: %v", settleErr)
		return w.settlementFailedResult(hookCtx.ToolName, "Settlement failed"), nil
	}
	if !settleResp.Success {
		return w.settlementFailedResultWithReceipt(
			hookCtx.ToolName, fmt.Sprintf("Settlement failed: %s", settleResp.ErrorReason), settleResp), nil
	}
	return w.attachSettlement(hookCtx, result, settleResp), nil
}

// attachSettlement runs OnAfterSettlement and attaches settleResp as
// payment-response meta.
func (w *PaymentWrapper) attachSettlement(
	hookCtx ServerHookContext,
	result *mcp.CallToolResult,
	settleResp *x402.SettleResponse,
) *mcp.CallToolResult {
	// OnAfterSettlement hook
	if w.config.Hooks != nil && w.config.Hooks.OnAfterSettlement != nil {
		settlementCtx := SettlementContext{
			ServerHookContext: hookCtx,
			Settlement:        *settleResp,
		}
		_ = (*w.config.Hooks.OnAfterSettlement)(settlementCtx) // Non-fatal
	}

	if result.Meta == nil {
		result.Meta = mcp.Meta{}
	}
	result.Meta[PaymentResponseMetaKey] = settleResp
	return result
}

// createSkipHandlerResult builds a tool result from the verifier's SkipHandler body.
func createSkipHandlerResult(body interface{}) *mcp.CallToolResult {
	var text string
	switch v := body.(type) {
	case string:
		text = v
	case nil:
		text = "{}"
	default:
		data, err := json.Marshal(v)
		if err != nil {
			text = fmt.Sprintf("%v", v)
		} else {
			text = string(data)
		}
	}

	result := &mcp.CallToolResult{
		Content: []mcp.Content{
			&mcp.TextContent{Text: text},
		},
	}
	if m, ok := body.(map[string]interface{}); ok {
		result.StructuredContent = m
	}
	return result
}

// parseArgsFromRequest extracts arguments from the request as map[string]interface{}.
func parseArgsFromRequest(request *mcp.CallToolRequest) map[string]interface{} {
	args := make(map[string]interface{})
	if request != nil && request.Params != nil && request.Params.Arguments != nil {
		if err := json.Unmarshal(request.Params.Arguments, &args); err != nil {
			return args
		}
	}
	return args
}

// buildToolResourceInfo builds ResourceInfo for an MCP tool from wrapper config.
func (w *PaymentWrapper) buildToolResourceInfo(toolName string) *types.ResourceInfo {
	if w.config.Resource != nil {
		info := *w.config.Resource
		if info.URL == "" && toolName != "" {
			info.URL = "mcp://tool/" + toolName
		}
		if info.Description == "" && toolName != "" {
			info.Description = "Tool: " + toolName
		}
		if info.MimeType == "" {
			info.MimeType = "application/json"
		}
		return &info
	}
	url := "mcp://tool/unknown"
	description := "Unknown tool"
	if toolName != "" {
		url = "mcp://tool/" + toolName
		description = "Tool: " + toolName
	}
	return &types.ResourceInfo{
		URL:         url,
		Description: description,
		MimeType:    "application/json",
	}
}

// paymentRequiredErrorFromVerify prefers the protocol error code (VerifyError.InvalidReason
// or VerifyResponse.InvalidReason) over a free-form wrapped message so scheme enrichers
// and client recovery can match on a stable identifier. Mirrors HTTP ProcessHTTPRequest.
func paymentRequiredErrorFromVerify(err error, verifyResp *x402.VerifyResponse) string {
	var ve *x402.VerifyError
	if errors.As(err, &ve) && ve.InvalidReason != "" {
		return ve.InvalidReason
	}
	if verifyResp != nil && verifyResp.InvalidReason != "" {
		return verifyResp.InvalidReason
	}
	if err != nil {
		return err.Error()
	}
	return "Payment verification failed"
}

// paymentRequiredResult creates an MCP error result with payment required info.
// Per spec, sets both structuredContent and content[0].text with isError: true.
func (w *PaymentWrapper) paymentRequiredResult(toolName, errorMsg string, payload *types.PaymentPayload) *mcp.CallToolResult {
	resource := w.buildToolResourceInfo(toolName)
	// Enrichers may mutate Extra in place (e.g. batch-settlement channelState).
	// Snapshot so wrapper config stays a stable match baseline across tool calls.
	accepts := x402.SnapshotPaymentRequirementsList(w.config.Accepts)

	var pr types.PaymentRequired
	if payload != nil {
		pr = w.server.CreatePaymentRequiredResponseWithPayload(
			accepts, resource, errorMsg, w.config.Extensions, payload,
		)
	} else {
		pr = w.server.CreatePaymentRequiredResponse(
			accepts, resource, errorMsg, w.config.Extensions,
		)
	}

	data, _ := json.Marshal(pr)

	// Unmarshal to map for structuredContent (any type)
	var structuredContent map[string]any
	_ = json.Unmarshal(data, &structuredContent)

	return &mcp.CallToolResult{
		Content: []mcp.Content{
			&mcp.TextContent{Text: string(data)},
		},
		StructuredContent: structuredContent,
		IsError:           true,
	}
}

// settlementFailedResult creates a spec-compliant settlement failure result.
// Per spec R5, settlement failure follows the same format as payment required
// (structuredContent + content[0].text + isError: true).
func (w *PaymentWrapper) settlementFailedResult(toolName, errorMsg string) *mcp.CallToolResult {
	return w.paymentRequiredResult(toolName, errorMsg, nil)
}

// settlementFailedResultWithReceipt is settlementFailedResult, plus the settle
// receipt in _meta when an afterSettle abort failed an onchain settle.
func (w *PaymentWrapper) settlementFailedResultWithReceipt(toolName, errorMsg string, settleResp *x402.SettleResponse) *mcp.CallToolResult {
	result := w.settlementFailedResult(toolName, errorMsg)
	if settleResp.AfterSettleAborted {
		result.Meta = mcp.Meta{PaymentResponseMetaKey: settleResp}
	}
	return result
}

// internalServerErrorResult returns a generic internal error, optionally echoing
// a settlement receipt in _meta.
// cancelBlockedExecution cancels a payment settled before the handler when the tool
// will not run, and attaches the failure receipt to the payment-required result.
// Without a before-handler settle the result is returned unchanged.
func cancelBlockedExecution(
	dispatcher *x402.PaymentCancellationDispatcher,
	beforeHandlerSettlement *x402.CompletedSettlement,
	payload *types.PaymentPayload,
	blocked *mcp.CallToolResult,
	cause error,
) *mcp.CallToolResult {
	if beforeHandlerSettlement == nil {
		return blocked
	}
	cancelSettlement := dispatcher.Cancel(x402.VerifiedPaymentCancelOptions{
		Reason: x402.CancellationReasonAfterVerifyAborted,
		Err:    cause,
	})
	if dispatcher.Err() != nil {
		blocked.Content = append(blocked.Content, &mcp.TextContent{
			Text: x402.ErrCancellationOutcomeUnknown.Error(),
		})
	}
	receipt := x402.BuildFailurePathSettlementResponse(cancelSettlement, beforeHandlerSettlement, payload)
	if receipt != nil {
		if blocked.Meta == nil {
			blocked.Meta = mcp.Meta{}
		}
		blocked.Meta[PaymentResponseMetaKey] = receipt
	}
	return blocked
}

func (w *PaymentWrapper) internalServerErrorResult(settleResp *x402.SettleResponse) *mcp.CallToolResult {
	result := &mcp.CallToolResult{
		Content: []mcp.Content{
			&mcp.TextContent{Text: "Internal Server Error"},
		},
		IsError: true,
	}
	if settleResp != nil {
		result.Meta = mcp.Meta{PaymentResponseMetaKey: settleResp}
	}
	return result
}

// extractPaymentFromRequest extracts x402/payment from the request's _meta.
func extractPaymentFromRequest(request *mcp.CallToolRequest) interface{} {
	if request == nil || request.Params == nil {
		return nil
	}
	meta := request.Params.Meta
	if meta == nil {
		return nil
	}
	return meta[PaymentMetaKey]
}
