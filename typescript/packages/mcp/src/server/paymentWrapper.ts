/**
 * Payment wrapper for MCP tool handlers
 *
 * This module provides a functional API for adding x402 payment to MCP tool handlers.
 * Use createPaymentWrapper to wrap tool handlers with payment verification and settlement.
 */

import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  ResourceInfo,
  SettleResponse,
} from "@x402/core/types";
import {
  CompletedSettlement,
  isAfterSettleAborted,
  resolveFailurePathSettlement,
  resolvePaymentFlow,
  resolvePaymentFlowPhases,
  snapshotPaymentRequirementsList,
  x402ResourceServer,
} from "@x402/core/server";

import type {
  MCPToolContext,
  BeforeExecutionHook,
  AfterExecutionHook,
  AfterSettlementHook,
  ServerHookContext,
  AfterExecutionContext,
  SettlementContext,
} from "../types";
import { MCP_PAYMENT_RESPONSE_META_KEY } from "../types";
import { createToolResourceUrl, extractPaymentFromMeta } from "../utils";

/**
 * Configuration for payment wrapper.
 */
export interface PaymentWrapperConfig {
  /**
   * Payment requirements that must be satisfied to call the tool.
   * Typically a single entry, but can support multiple payment options.
   *
   * Each requirement specifies:
   * - scheme: Payment scheme identifier (e.g., "exact")
   * - network: Blockchain network in CAIP-2 format (e.g., "eip155:84532")
   * - amount: Payment amount in token's smallest unit
   * - asset: Token contract address
   * - payTo: Recipient wallet address
   * - maxTimeoutSeconds: Payment timeout (optional)
   * - extra: Scheme-specific data (optional)
   */
  accepts: PaymentRequirements[];

  /** Resource metadata for the tool */
  resource?: {
    /** Custom URL for the resource (defaults to mcp://tool/{toolName}) */
    url?: string;
    /** Human-readable description of the tool */
    description?: string;
    /** MIME type of the tool response */
    mimeType?: string;
    /** Human-readable name for the service hosting the tool */
    serviceName?: string;
    /** Short topical tags for discovery search */
    tags?: string[];
    /** Absolute http(s) URL to a service icon */
    iconUrl?: string;
  };

  /** Hooks for payment lifecycle events */
  hooks?: {
    /** Called after payment verification, before tool execution. Return false to abort. */
    onBeforeExecution?: BeforeExecutionHook;
    /** Called after tool execution, before settlement */
    onAfterExecution?: AfterExecutionHook;
    /** Called after successful settlement */
    onAfterSettlement?: AfterSettlementHook;
  };

  /**
   * x402 extensions to include in the PaymentRequired response.
   * Use this to attach Bazaar discovery metadata so facilitators can index the tool.
   *
   * @example
   * ```typescript
   * import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
   *
   * resource: { url: "mcp://tool/get_weather" },
   * extensions: declareDiscoveryExtension({
   *   toolName: "get_weather",
   *   description: "Get current weather for a city",
   *   inputSchema: {
   *     properties: { city: { type: "string" } },
   *     required: ["city"],
   *   },
   * })
   * ```
   */
  extensions?: Record<string, unknown>;
}

/**
 * Result type for wrapped tool handlers.
 * Matches the MCP SDK's expected tool result format with optional _meta.
 */
export interface WrappedToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
  structuredContent?: Record<string, unknown>;
}

/**
 * Tool result type without payment metadata
 */
export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

interface MCPPaymentTransportContext {
  toolName: string;
  arguments: Record<string, unknown>;
  meta?: Record<string, unknown>;
  result?: ToolResult | WrappedToolResult;
}

/**
 * Handler function type for tools to be wrapped with payment.
 */
export type PaymentWrappedHandler<TArgs = Record<string, unknown>> = (
  args: TArgs,
  context: MCPToolContext,
) => Promise<ToolResult> | ToolResult;

/**
 * MCP SDK compatible tool callback type.
 * This type matches the signature expected by McpServer.tool() for tools with arguments.
 * The extra parameter contains _meta and other request context from the MCP SDK.
 */
export type MCPToolCallback<TArgs = Record<string, unknown>> = (
  args: TArgs,
  extra: unknown,
) => WrappedToolResult | Promise<WrappedToolResult>;

/**
 * Creates a reusable payment wrapper for adding x402 payment to MCP tool handlers.
 *
 * This is the primary API for integrating x402 payments with MCP servers.
 * Use this when you have an existing McpServer and want to add payment to specific tools.
 *
 * @param resourceServer - The x402 resource server for payment verification/settlement
 * @param config - Payment configuration with accepts array
 * @returns A function that wraps tool handlers with payment logic
 *
 * @example
 * ```typescript
 * // Build payment requirements using resource server
 * const accepts = await resourceServer.buildPaymentRequirements({
 *   scheme: "exact",
 *   network: "eip155:84532",
 *   payTo: "0xRecipient",
 *   price: "$0.10",
 * });
 *
 * // Create wrapper with payment requirements
 * const paid = createPaymentWrapper(resourceServer, {
 *   accepts,
 *   hooks: {
 *     onBeforeExecution: async ({ paymentPayload }) => {
 *       if (await isRateLimited(paymentPayload.payer)) return false;
 *     },
 *     onAfterSettlement: async ({ settlement }) => {
 *       await sendReceipt(settlement.transaction);
 *     },
 *   },
 * });
 *
 * // Use with McpServer.tool()
 * mcpServer.tool("search", "Premium search ($0.10)", { query: z.string() },
 *   paid(async (args) => ({
 *     content: [{ type: "text", text: "Search results..." }]
 *   }))
 * );
 * ```
 */
export function createPaymentWrapper(
  resourceServer: x402ResourceServer,
  config: PaymentWrapperConfig,
): <TArgs extends Record<string, unknown>>(
  handler: PaymentWrappedHandler<TArgs>,
) => MCPToolCallback<TArgs> {
  // Validate accepts array
  if (!config.accepts || config.accepts.length === 0) {
    throw new Error("PaymentWrapperConfig.accepts must have at least one payment requirement");
  }

  for (const requirement of config.accepts) {
    const schemeServer = resourceServer.getRegisteredScheme(
      requirement.network as Network,
      requirement.scheme,
    );
    if (!schemeServer) {
      throw new Error(
        `[x402] No scheme implementation registered for "${requirement.scheme}" on network "${requirement.network}"`,
      );
    }
    resolvePaymentFlow(schemeServer, requirement);
  }

  // Return wrapper function that takes only the handler
  return <TArgs extends Record<string, unknown>>(
    handler: PaymentWrappedHandler<TArgs>,
  ): MCPToolCallback<TArgs> => {
    return async (args: TArgs, extra: unknown): Promise<WrappedToolResult> => {
      let handlerThrew = false;
      try {
        return await processPaidToolCall(resourceServer, config, handler, args, extra, () => {
          handlerThrew = true;
        });
      } catch (error) {
        if (handlerThrew) {
          throw error;
        }
        console.error(error);
        return {
          content: [{ type: "text", text: "Internal Server Error" }],
          isError: true,
        };
      }
    };
  };
}

const PAYMENT_METERING_FAILED = "Payment metering failed";
const PAYMENT_CANCELLATION_UNKNOWN = "Payment cancellation outcome unknown";

/**
 * Accept an atomic settlement amount within the verified ceiling.
 *
 * Nonnegative integers are decimal strings. Anything else, including a value
 * above the verified amount, is rejected so settlement cannot charge it.
 *
 * @param verifiedAmount - Amount on the verified payment requirements
 * @param amount - Amount proposed by a metering hook
 * @returns Decimal amount to settle
 */
function meteredSettlementAmount(verifiedAmount: string, amount: unknown): string {
  const normalized =
    typeof amount === "number" && Number.isInteger(amount) && amount >= 0 ? String(amount) : amount;
  if (
    typeof normalized !== "string" ||
    !/^[0-9]+$/.test(normalized) ||
    !/^[0-9]+$/.test(verifiedAmount)
  ) {
    throw new Error("Settlement amount must be an ASCII decimal string");
  }
  if (BigInt(normalized) > BigInt(verifiedAmount)) {
    throw new Error("Settlement amount exceeds the verified ceiling");
  }
  return normalized;
}

/**
 * Runs verify / settle / handler for a single paid MCP tool call.
 *
 * @param resourceServer - Resource server used for payment processing
 * @param config - Payment wrapper configuration
 * @param handler - Underlying tool handler
 * @param args - Tool arguments
 * @param extra - MCP extra/context (may include _meta payment)
 * @param markHandlerThrew - Called when the tool handler throws so the outer
 *   catch can rethrow without sanitizing
 * @returns Wrapped MCP tool result
 */
async function processPaidToolCall<TArgs extends Record<string, unknown>>(
  resourceServer: x402ResourceServer,
  config: PaymentWrapperConfig,
  handler: PaymentWrappedHandler<TArgs>,
  args: TArgs,
  extra: unknown,
  markHandlerThrew: () => void,
): Promise<WrappedToolResult> {
  // Extract _meta from extra if it's an object
  const _meta = (extra as { _meta?: Record<string, unknown> })?._meta;
  // Derive toolName from resource URL if available, otherwise use placeholder
  const toolName = config.resource?.url?.replace("mcp://tool/", "") || "paid_tool";

  const context: MCPToolContext = {
    toolName,
    arguments: args,
    meta: _meta,
  };
  const transportContext: MCPPaymentTransportContext = {
    toolName,
    arguments: args,
    meta: _meta,
  };

  // Extract payment from _meta if present
  const paymentPayload = extractPaymentFromMeta({
    name: toolName,
    arguments: args,
    _meta,
  });

  // If no payment provided, return 402 error
  if (!paymentPayload) {
    return createPaymentRequiredResult(
      resourceServer,
      toolName,
      config,
      "Payment required to access this tool",
      transportContext,
    );
  }

  const resourceInfoForMatch = buildToolResourceInfo(toolName, config);
  // Match on post-enrichment accepts (same as HTTP): extensions may change payTo etc.
  const paymentRequiredForMatch = await resourceServer.createPaymentRequiredResponse(
    config.accepts,
    resourceInfoForMatch,
    undefined,
    config.extensions,
    transportContext,
  );
  const paymentRequirements = resourceServer.findMatchingRequirements(
    paymentRequiredForMatch.accepts,
    paymentPayload,
  );

  if (!paymentRequirements) {
    return createPaymentRequiredResult(
      resourceServer,
      toolName,
      config,
      "No matching payment requirements found",
      transportContext,
    );
  }

  const extensionResult = resourceServer.validateExtensions(
    paymentRequiredForMatch,
    paymentPayload,
  );
  if (!extensionResult.valid) {
    return createPaymentRequiredResult(
      resourceServer,
      toolName,
      config,
      extensionResult.invalidReason,
      transportContext,
      paymentPayload,
    );
  }

  const extMap = config.extensions ?? {};
  const flow = resourceServer.getPaymentFlow(paymentPayload, paymentRequirements);
  const phases = resolvePaymentFlowPhases(flow);

  // Hooks see a copy so amount edits do not rewrite the verified terms used to cancel.
  const hookRequirements: PaymentRequirements = { ...paymentRequirements };
  const hookContext: ServerHookContext = {
    toolName,
    arguments: args,
    paymentRequirements: hookRequirements,
    paymentPayload,
  };

  const verifyResult = await resourceServer.verifyPayment(
    paymentPayload,
    paymentRequirements,
    extMap,
    transportContext,
  );

  if (!verifyResult.isValid) {
    return createPaymentRequiredResult(
      resourceServer,
      toolName,
      config,
      verifyResult.invalidReason || "Payment verification failed",
      transportContext,
      paymentPayload,
    );
  }

  if (verifyResult.skipHandler) {
    return settlePaymentResult(
      resourceServer,
      toolName,
      config,
      hookContext,
      paymentPayload,
      paymentRequirements,
      extMap,
      transportContext,
      createSkipHandlerResult(verifyResult.skipHandler.body),
      { kind: "skip-handler" },
    );
  }

  let beforeHandlerSettlement: CompletedSettlement | undefined;

  if (phases.settleBeforeHandler) {
    try {
      const beforeSettle = await resourceServer.settlePayment(
        paymentPayload,
        paymentRequirements,
        extMap,
        transportContext,
        undefined,
        "before-handler",
      );
      if (!beforeSettle.success) {
        return createSettlementFailedResult(
          resourceServer,
          toolName,
          config,
          beforeSettle.errorReason || beforeSettle.errorMessage || "Settlement failed",
          transportContext,
          beforeSettle,
        );
      }
      beforeHandlerSettlement = {
        phase: "before-handler",
        flow,
        result: beforeSettle,
        requirements: paymentRequirements,
      };
    } catch (settleError) {
      console.error(settleError);
      return createSettlementFailedResult(
        resourceServer,
        toolName,
        config,
        "Settlement failed",
        transportContext,
      );
    }
  }

  const cancellationDispatcher = resourceServer.createPaymentCancellationDispatcher(
    paymentPayload,
    paymentRequirements,
    extMap,
    transportContext,
    beforeHandlerSettlement ? ["before-handler"] : [],
    beforeHandlerSettlement?.result,
  );
  // Re-bind after the null checks. A nested function does not keep that narrowing.
  const verifiedPayload = paymentPayload;
  const verifiedRequirements = paymentRequirements;

  /**
   * Cancel a verified payment after metering or a failed tool result.
   *
   * A thrown cancel is an unknown outcome: keep the tool error, append the
   * unknown-outcome text, and attach only a receipt that is already known.
   *
   * @param failedResult - Tool error to return to the client
   * @param meteringError - Set when settlement amount validation failed
   * @returns Tool result for the failure path
   */
  async function cancelFailedExecution(
    failedResult: ToolResult,
    meteringError?: unknown,
  ): Promise<WrappedToolResult> {
    let cancelSettlement: SettleResponse | undefined;
    let cancellationCompleted = false;
    let outcomeUnknown = false;
    try {
      const settled = await cancellationDispatcher.cancel(
        meteringError === undefined
          ? { reason: "handler_failed" }
          : { reason: "after_verify_aborted", error: meteringError },
      );
      cancellationCompleted = true;
      if (settled) {
        cancelSettlement = settled;
      }
    } catch {
      // The authorization may still be open. Do not offer another payment.
      outcomeUnknown = true;
    }

    const reported: ToolResult = outcomeUnknown
      ? {
          ...failedResult,
          content: [...failedResult.content, { type: "text", text: PAYMENT_CANCELLATION_UNKNOWN }],
          isError: true,
        }
      : failedResult;
    const failureReceipt = resolveFailurePathSettlement(
      cancelSettlement,
      beforeHandlerSettlement,
      verifiedPayload,
    );
    if (!failureReceipt) {
      if (meteringError !== undefined && cancellationCompleted) {
        const failedResultBody = await createSettlementFailedResult(
          resourceServer,
          toolName,
          config,
          PAYMENT_METERING_FAILED,
          transportContext,
        );
        const errorData = {
          ...(failedResultBody.structuredContent ?? {}),
          [MCP_PAYMENT_RESPONSE_META_KEY]: {
            success: false,
            errorReason: PAYMENT_METERING_FAILED,
            transaction: "",
            network: verifiedRequirements.network,
          },
        };
        return {
          structuredContent: errorData,
          content: [{ type: "text", text: JSON.stringify(errorData) }],
          isError: true,
        };
      }
      return { ...reported, isError: true };
    }
    return {
      ...reported,
      isError: true,
      _meta: {
        ...(reported._meta as Record<string, unknown> | undefined),
        [MCP_PAYMENT_RESPONSE_META_KEY]: failureReceipt,
      },
    };
  }

  /**
   * Cancel a payment settled before the handler when the tool will not run, and attach
   * the failure receipt to the payment-required result.
   *
   * @param blocked - Payment-required result to return to the client
   * @returns The result, with the failure receipt or the unknown-outcome text attached
   */
  async function cancelBlockedExecution(blocked: WrappedToolResult): Promise<WrappedToolResult> {
    let cancelSettlement: SettleResponse | undefined;
    try {
      const settled = await cancellationDispatcher.cancel({
        reason: "after_verify_aborted",
        error: new Error("Execution blocked by hook"),
      });
      if (settled) {
        cancelSettlement = settled;
      }
    } catch {
      return {
        ...blocked,
        content: [...blocked.content, { type: "text", text: PAYMENT_CANCELLATION_UNKNOWN }],
      };
    }
    const failureReceipt = resolveFailurePathSettlement(
      cancelSettlement,
      beforeHandlerSettlement,
      verifiedPayload,
    );
    if (!failureReceipt) {
      return blocked;
    }
    return {
      ...blocked,
      _meta: {
        ...(blocked._meta as Record<string, unknown> | undefined),
        [MCP_PAYMENT_RESPONSE_META_KEY]: failureReceipt,
      },
    };
  }

  // Run onBeforeExecution hook if present
  if (config.hooks?.onBeforeExecution) {
    const hookResult = await config.hooks.onBeforeExecution(hookContext);
    if (hookResult === false) {
      const blocked = await createPaymentRequiredResult(
        resourceServer,
        toolName,
        config,
        "Execution blocked by hook",
        transportContext,
      );
      return beforeHandlerSettlement ? cancelBlockedExecution(blocked) : blocked;
    }
    try {
      hookRequirements.amount = meteredSettlementAmount(
        paymentRequirements.amount,
        hookRequirements.amount,
      );
    } catch (error) {
      return cancelFailedExecution(
        {
          content: [{ type: "text", text: PAYMENT_METERING_FAILED }],
          isError: true,
        },
        error,
      );
    }
  }

  // Execute the tool handler
  let result: ToolResult;
  try {
    result = await handler(args, context);
  } catch (error) {
    markHandlerThrew();
    const cancelSettlement = await cancellationDispatcher.cancel({
      reason: "handler_threw",
      error: error instanceof Error ? error : new Error(String(error)),
    });
    const failureReceipt = resolveFailurePathSettlement(
      cancelSettlement,
      beforeHandlerSettlement,
      paymentPayload,
    );
    if (!failureReceipt) {
      throw error;
    }
    return {
      content: [{ type: "text", text: "Internal Server Error" }],
      isError: true,
      _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: failureReceipt },
    };
  }
  transportContext.result = result;

  // Build after execution context
  const afterExecContext: AfterExecutionContext = {
    ...hookContext,
    result,
  };

  // A throwing after-execution hook is a metering failure, same as an invalid amount.
  let meteringError: unknown;
  try {
    if (config.hooks?.onAfterExecution) {
      await config.hooks.onAfterExecution(afterExecContext);
    }
    hookRequirements.amount = meteredSettlementAmount(
      paymentRequirements.amount,
      hookRequirements.amount,
    );
  } catch (error) {
    meteringError = error;
    result = {
      content: [{ type: "text", text: PAYMENT_METERING_FAILED }],
      isError: true,
    };
  }

  // If the tool handler returned an error, don't proceed to settlement
  if (result.isError) {
    return cancelFailedExecution(result, meteringError);
  }

  const settlementRequirements =
    hookRequirements.amount === paymentRequirements.amount
      ? paymentRequirements
      : { ...paymentRequirements, amount: hookRequirements.amount };

  return settlePaymentResult(
    resourceServer,
    toolName,
    config,
    { ...hookContext, paymentRequirements: settlementRequirements },
    paymentPayload,
    settlementRequirements,
    extMap,
    transportContext,
    result,
    { kind: "after-handler", beforeHandlerSettlement },
  );
}

type SettlementMode =
  | { kind: "skip-handler" }
  | { kind: "after-handler"; beforeHandlerSettlement?: CompletedSettlement };

/**
 * Builds a tool result from the verifier's `skipHandler` body when the handler is skipped but settlement still runs.
 *
 * @param body - Verifier-supplied body to expose as text; objects become JSON text and optional structured content.
 * @returns MCP-compatible wrapped result with text content and optional structured content.
 */
function createSkipHandlerResult(body: unknown): WrappedToolResult {
  const result: WrappedToolResult = {
    content: [
      {
        type: "text",
        text: typeof body === "string" ? body : JSON.stringify(body ?? {}),
      },
    ],
  };

  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    result.structuredContent = body as Record<string, unknown>;
  }

  return result;
}

/**
 * Settles payment after tool execution and attaches settlement metadata to the tool result.
 *
 * @param resourceServer - x402 resource server used to perform settlement.
 * @param toolName - Name of the MCP tool that produced the result.
 * @param config - Payment wrapper configuration (e.g. settlement hooks).
 * @param hookContext - Hook context for the current server invocation.
 * @param paymentPayload - Verified payment payload from the client.
 * @param paymentRequirements - Payment requirements satisfied for this call.
 * @param extMap - Extension map forwarded to the settlement call.
 * @param transportContext - MCP payment transport context for this invocation.
 * @param result - Successful tool result to merge settlement metadata into.
 * @param mode - Whether settlement runs for a skipped handler or after tool execution.
 * @returns Tool result including `_meta` with settlement details, or a settlement-failure error result.
 */
async function settlePaymentResult(
  resourceServer: x402ResourceServer,
  toolName: string,
  config: PaymentWrapperConfig,
  hookContext: ServerHookContext,
  paymentPayload: PaymentPayload,
  paymentRequirements: PaymentRequirements,
  extMap: Record<string, unknown>,
  transportContext: MCPPaymentTransportContext,
  result: WrappedToolResult | ToolResult,
  mode: SettlementMode,
): Promise<WrappedToolResult> {
  try {
    let settlePhase: "before-handler" | "after-handler";
    switch (mode.kind) {
      case "skip-handler": {
        const flow = resourceServer.getPaymentFlow(paymentPayload, paymentRequirements);
        const phases = resolvePaymentFlowPhases(flow);
        settlePhase = phases.settleAfterHandler ? "after-handler" : "before-handler";
        break;
      }
      case "after-handler": {
        const flow =
          mode.beforeHandlerSettlement?.flow ??
          resourceServer.getPaymentFlow(paymentPayload, paymentRequirements);
        const phases = resolvePaymentFlowPhases(flow);

        if (!phases.settleAfterHandler) {
          const settleResult = mode.beforeHandlerSettlement?.result;
          if (!settleResult) {
            return {
              ...result,
              _meta: {
                ...(result._meta as Record<string, unknown> | undefined),
              },
            };
          }

          if (config.hooks?.onAfterSettlement) {
            const settlementContext: SettlementContext = {
              ...hookContext,
              settlement: settleResult,
            };
            await config.hooks.onAfterSettlement(settlementContext);
          }

          return {
            ...result,
            _meta: {
              ...(result._meta as Record<string, unknown> | undefined),
              [MCP_PAYMENT_RESPONSE_META_KEY]: settleResult,
            },
          };
        }
        settlePhase = "after-handler";
        break;
      }
      default: {
        const _exhaustive: never = mode;
        return _exhaustive;
      }
    }

    const settleResult = await resourceServer.settlePayment(
      paymentPayload,
      paymentRequirements,
      extMap,
      transportContext,
      undefined,
      settlePhase,
    );

    if (!settleResult.success) {
      return createSettlementFailedResult(
        resourceServer,
        toolName,
        config,
        settleResult.errorReason || settleResult.errorMessage || "Settlement failed",
        transportContext,
        settleResult,
      );
    }

    if (config.hooks?.onAfterSettlement) {
      const settlementContext: SettlementContext = {
        ...hookContext,
        settlement: settleResult,
      };
      await config.hooks.onAfterSettlement(settlementContext);
    }

    return {
      ...result,
      _meta: {
        ...(result._meta as Record<string, unknown> | undefined),
        [MCP_PAYMENT_RESPONSE_META_KEY]: settleResult,
      },
    };
  } catch (settleError) {
    console.error(settleError);
    return createSettlementFailedResult(
      resourceServer,
      toolName,
      config,
      "Settlement failed",
      transportContext,
    );
  }
}

/**
 * Builds ResourceInfo for an MCP tool from wrapper config.
 *
 * @param toolName - Name of the MCP tool
 * @param config - Payment wrapper configuration
 * @returns Resource metadata for PaymentRequired / matching
 */
function buildToolResourceInfo(toolName: string, config: PaymentWrapperConfig): ResourceInfo {
  const resourceInfo: ResourceInfo = {
    url: createToolResourceUrl(toolName, config.resource?.url),
    description: config.resource?.description || `Tool: ${toolName}`,
    mimeType: config.resource?.mimeType || "application/json",
  };
  if (config.resource?.serviceName !== undefined) {
    resourceInfo.serviceName = config.resource.serviceName;
  }
  if (config.resource?.tags !== undefined) {
    resourceInfo.tags = config.resource.tags;
  }
  if (config.resource?.iconUrl !== undefined) {
    resourceInfo.iconUrl = config.resource.iconUrl;
  }
  return resourceInfo;
}

/**
 * Helper to create 402 payment required result from wrapper config.
 *
 * @param resourceServer - The x402 resource server for creating payment required response
 * @param toolName - Name of the tool for resource URL
 * @param config - Payment wrapper configuration
 * @param errorMessage - Error message describing why payment is required
 * @param transportContext - Optional MCP payment transport context for the current tool call.
 * @param paymentPayload - Optional client payment payload to include when building the 402 response.
 * @returns Promise resolving to structured 402 error result with payment requirements
 */
async function createPaymentRequiredResult(
  resourceServer: x402ResourceServer,
  toolName: string,
  config: PaymentWrapperConfig,
  errorMessage: string,
  transportContext?: MCPPaymentTransportContext,
  paymentPayload?: PaymentPayload,
): Promise<WrappedToolResult> {
  const resourceInfo = buildToolResourceInfo(toolName, config);
  // Enrichers may mutate Extra in place (e.g. batch-settlement channelState).
  // Snapshot so wrapper config stays a stable match baseline across tool calls.
  const accepts = snapshotPaymentRequirementsList(config.accepts);

  const paymentRequired = await resourceServer.createPaymentRequiredResponse(
    accepts,
    resourceInfo,
    errorMessage,
    config.extensions,
    transportContext,
    paymentPayload,
  );

  return {
    structuredContent: paymentRequired as unknown as Record<string, unknown>,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(paymentRequired),
      },
    ],
    isError: true,
  };
}

/**
 * Helper to create 402 settlement failed result from wrapper config.
 *
 * @param resourceServer - The x402 resource server for creating error response
 * @param toolName - Name of the tool for resource URL
 * @param config - Payment wrapper configuration
 * @param errorMessage - Error message describing the settlement failure
 * @param transportContext - Optional MCP payment transport context forwarded into the error result.
 * @param failedSettlement - Failed settle response; its receipt is attached to `_meta` when an afterSettle abort failed an onchain settle closed.
 * @returns Promise resolving to structured 402 error result with settlement failure info
 */
async function createSettlementFailedResult(
  resourceServer: x402ResourceServer,
  toolName: string,
  config: PaymentWrapperConfig,
  errorMessage: string,
  transportContext?: MCPPaymentTransportContext,
  failedSettlement?: SettleResponse,
): Promise<WrappedToolResult> {
  // Per spec R5, settlement failure follows the same format as payment required
  // (structuredContent + content[0].text + isError: true) with the error message
  // describing the settlement failure. We intentionally do NOT embed the
  // x402/payment-response in the PaymentRequired object to avoid clients
  // misinterpreting it as a new 402 and attempting to pay again.
  const failedResult = await createPaymentRequiredResult(
    resourceServer,
    toolName,
    config,
    `Payment settlement failed: ${errorMessage}`,
    transportContext,
  );
  if (!failedSettlement || !isAfterSettleAborted(failedSettlement)) {
    return failedResult;
  }
  return {
    ...failedResult,
    _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: failedSettlement },
  };
}
