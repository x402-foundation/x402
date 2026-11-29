import {
  SettleError,
  SettleFailureResponse,
  SettleResponse,
  SettleSuccessResponse,
  VerifyFailureResponse,
  VerifyResponse,
  VerifySuccessResponse,
  SupportedResponse,
  SupportedKind,
  FacilitatorCapabilityError,
} from "../types/facilitator";
import {
  PaymentPayload,
  PaymentPayloadV2,
  PaymentRequirementsV2,
  PaymentRequiredV2,
  ResourceInfo,
} from "../types/payments";
import {
  PaymentFlowName,
  SchemeNetworkServer,
  SchemePaymentRequiredContext,
} from "../types/mechanisms";
import { Price, Network, ResourceServerExtension, ResourceServerExtensionHooks } from "../types";
import type { DeepReadonly } from "../types/readonly";
import {
  ADDITIVE_ARRAY_INFO_FIELDS,
  ADDITIVE_ARRAY_MAX_LENGTHS,
  SERVER_OWNED_INFO_FIELDS,
  findByNetworkAndScheme,
} from "../utils";
import { resolveSettlementOverrideAmount, SettlementOverrides } from "./settlementOverrides";
import {
  extensionInfoMatchesAdvertised,
  getExtensionInfo,
  omitFields,
  paymentRequirementsMatchAccepted,
  serverOwnedInfoFieldsMatch,
} from "./requirementsMatching";
import {
  assertAcceptsAllowlistedAfterExtensionEnrich,
  assertAcceptsAdditiveExtraAfterSchemeEnrich,
  assertAdditivePayloadEnrichment,
  assertAdditiveSettlementExtra,
  assertSettleResponseCoreUnchanged,
  mergeAdditiveSettlementExtra,
  snapshotPaymentRequirementsList,
  snapshotSettleResponseCore,
} from "./hookPolicy";
import {
  applyPaymentFlowWireExtra,
  resolvePaymentFlow,
  resolvePaymentFlowPhases,
} from "./paymentFlow";
import { FacilitatorClient, HTTPFacilitatorClient } from "../http/httpFacilitatorClient";
import { x402Version } from "..";

export { resolveSettlementOverrideAmount } from "./settlementOverrides";
export type { SettlementOverrides } from "./settlementOverrides";

/**
 * Compile-time initialization state for {@link x402ResourceServer} and
 * {@link x402HTTPResourceServer}.
 */
export type ServerInitState = "uninitialized" | "initialized";

/**
 * Unique phantom brand symbol encoding server initialization state in `.d.ts`.
 * Never exists at runtime.
 */
export declare const serverInitStateBrand: unique symbol;

/**
 * A resource server that has completed {@link x402ResourceServer.initialize}.
 */
export type InitializedResourceServer = x402ResourceServer<"initialized">;

/**
 * A resource server that has not yet completed {@link x402ResourceServer.initialize}.
 */
export type UninitializedResourceServer = x402ResourceServer<"uninitialized">;

/**
 * Which settle invocation is running for a payment.
 *
 * - `before-handler` — settle before the resource handler (e.g. escrow deposit)
 * - `after-handler` — settle after the resource handler (authorization charge, escrow charge)
 * - `cancel` — refund/close settle from verified-payment cancellation
 *
 * Settle lifecycle hooks (`beforeSettle`, `afterSettle`, `onSettleFailure`,
 * `enrichSettlementPayload`, `enrichSettlementResponse`) fire once per settle.
 * Multi-settle flows (`escrow`) therefore invoke them more than once; branch on
 * this field when a hook has side effects that must not double-run.
 */
export type SettlePhase = "before-handler" | "after-handler" | "cancel";

/**
 * Payment flows that perform settlement before invoking the resource handler.
 */
export type BeforeHandlerFlowName = "upfront" | "escrow";

/**
 * Payment flows that perform settlement after invoking the resource handler.
 */
export type AfterHandlerFlowName = "authorization" | "escrow";

/**
 * Configuration for a protected resource
 * Only contains payment-specific configuration, not resource metadata
 */
export interface ResourceConfig {
  scheme: string;
  /**
   * Payment recipient. Use a **vacant** value (`""` or whitespace-only) when an extension must
   * fill `payTo` during `enrichPaymentRequiredResponse`; non-vacant values are **immutable** there
   * so extensions cannot redirect funds to an arbitrary address.
   */
  payTo: string;
  price: Price;
  network: Network;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>; // Scheme-specific additional data
}

/**
 * Context for `enrichPaymentRequiredResponse`. Extensions may merge extension payload via the
 * return value. In-place edits to `paymentRequiredResponse.accepts` are **allowlisted** only
 * (see {@link assertAcceptsAllowlistedAfterExtensionEnrich}): `scheme`, `network`, and
 * `maxTimeoutSeconds` are immutable; `payTo`, `amount`, and `asset` may change only when the
 * baseline value was vacant; `extra` may add keys but must not change or remove baseline keys.
 * `extra.paymentFlow` and `extra.assetTransferMethod` are protocol-reserved and immutable
 * during enrichment (enrichment must not add or rewrite them).
 */
export interface PaymentRequiredContext {
  requirements: PaymentRequirementsV2[];
  resourceInfo: ResourceInfo;
  error?: string;
  paymentRequiredResponse: PaymentRequiredV2;
  transportContext?: unknown;
}

/**
 * Verify / settle lifecycle hook context: treat as **read-only** for core protocol fields.
 * Control flow uses **abort** / **recover** return values only, not in-place mutation.
 */
export interface VerifyContext {
  paymentPayload: DeepReadonly<PaymentPayloadV2>;
  requirements: DeepReadonly<PaymentRequirementsV2>;
  declaredExtensions: DeepReadonly<Record<string, unknown>>;
  transportContext?: unknown;
}

export interface VerifyResultContext extends VerifyContext {
  result: DeepReadonly<VerifyResponse>;
}

/**
 * Optional acknowledgement body returned to the caller when an `AfterVerifyHook`
 * requests that the resource handler be skipped for a self-contained operation
 * (e.g. cooperative refund). Travels in-process only — never on the facilitator wire.
 */
export interface SkipHandlerDirective {
  contentType?: string;
  body?: unknown;
}

/**
 * Valid verification response from {@link x402ResourceServer.verifyPayment},
 * optionally carrying an in-process `skipHandler` directive.
 */
export type ResourceVerifySuccessResponse = VerifySuccessResponse & {
  skipHandler?: SkipHandlerDirective;
};

/**
 * Verification response from {@link x402ResourceServer.verifyPayment}.
 * `skipHandler` is only present when `isValid` is `true`.
 */
export type ResourceVerifyResponse = ResourceVerifySuccessResponse | VerifyFailureResponse;

/**
 * Deprecated spelling alias for {@link ResourceVerifyResponse}.
 *
 * @deprecated Use {@link ResourceVerifyResponse}.
 */
export type ResourceVerifyRespone = ResourceVerifyResponse;

export interface VerifyFailureContext extends VerifyContext {
  error: Error;
}

export interface SettleContext {
  paymentPayload: DeepReadonly<PaymentPayloadV2>;
  requirements: DeepReadonly<PaymentRequirementsV2>;
  declaredExtensions: DeepReadonly<Record<string, unknown>>;
  phase: SettlePhase;
  transportContext?: unknown;
}

export interface SettleResultContext extends SettleContext {
  result: DeepReadonly<SettleSuccessResponse>;
}

export interface SettleFailureContext extends SettleContext {
  error: Error;
}

/**
 * Generic (scheme/network-agnostic) settle error reason meaning a
 * transaction broadcast successfully but its receipt/confirmation wait
 * failed — non-terminal, and always carries the broadcast transaction hash
 * so a caller can reconcile onchain. Duplicated here (rather than imported
 * from a mechanism package) so core does not depend on the mechanisms
 * packages, mirroring Go's `x402.ErrSettlementPending`
 * (`go/errors.go`) and its mechanism-level counterparts
 * (`evm.ErrSettlementPending`, `svm.ErrSettlementPending`). Used by
 * {@link x402ResourceServer.settlePayment}'s single automatic settle retry.
 */
const SETTLEMENT_PENDING_REASON = "settlement_pending";

export type VerifiedPaymentCancelOptions =
  | {
      reason: "handler_threw";
      error?: unknown;
      responseStatus?: never;
      verifyResult?: never;
    }
  | {
      reason: "handler_failed";
      responseStatus?: number;
      error?: unknown;
      verifyResult?: never;
    }
  | {
      reason: "after_verify_aborted";
      verifyResult?: VerifyResponse;
      error?: unknown;
      responseStatus?: never;
    }
  | {
      reason: "settlement_preflight_failed";
      error?: unknown;
      responseStatus?: never;
      verifyResult?: never;
    };

export type VerifiedPaymentCancellationReason = VerifiedPaymentCancelOptions["reason"];

interface VerifiedPaymentCanceledBase extends SettleContext {
  readonly phase: "cancel";
  readonly settledPhases: readonly SettlePhase[];
}

export type VerifiedPaymentCanceledContext =
  | (VerifiedPaymentCanceledBase & {
      reason: "handler_threw";
      error?: unknown;
      responseStatus?: never;
      readonly verifyResult?: never;
    })
  | (VerifiedPaymentCanceledBase & {
      reason: "handler_failed";
      responseStatus?: number;
      error?: unknown;
      readonly verifyResult?: never;
    })
  | (VerifiedPaymentCanceledBase & {
      reason: "after_verify_aborted";
      readonly verifyResult?: DeepReadonly<VerifyResponse>;
      error?: unknown;
      responseStatus?: never;
    })
  | (VerifiedPaymentCanceledBase & {
      reason: "settlement_preflight_failed";
      error?: unknown;
      responseStatus?: never;
      readonly verifyResult?: never;
    });

/**
 * A completed successful settlement that ran before the resource handler
 * (valid only for `"upfront"` and `"escrow"` flows).
 */
export interface CompletedBeforeHandlerSettlement {
  phase: "before-handler";
  flow: BeforeHandlerFlowName;
  result: SettleSuccessResponse;
  requirements: PaymentRequirementsV2;
}

/**
 * A completed successful settlement, with `flow` constrained to flows that
 * support `phase`.
 */
export type CompletedSettlement =
  | CompletedBeforeHandlerSettlement
  | {
      phase: "after-handler";
      flow: AfterHandlerFlowName;
      result: SettleSuccessResponse;
      requirements: PaymentRequirementsV2;
    }
  | {
      phase: "cancel";
      flow: PaymentFlowName;
      result: SettleSuccessResponse;
      requirements: PaymentRequirementsV2;
    };

/**
 * Failure-path cancel hook for a payment that already passed pre-handler gates.
 * Created by {@link x402ResourceServer.createPaymentCancellationDispatcher}.
 * Success-path settle results are not stored here — callers pass
 * `beforeHandlerSettlement` into settlement separately when echoing PAYMENT-RESPONSE.
 */
export interface PaymentCancellationDispatcher {
  cancel(options: VerifiedPaymentCancelOptions): Promise<SettleResponse | void>;
}

export type BeforeVerifyHook = (
  context: VerifyContext,
) => Promise<
  | void
  | { abort: true; reason: string; message?: string; skip?: never }
  | { skip: true; result: VerifyResponse; abort?: never }
>;

export type AfterVerifyHook = (
  context: VerifyResultContext,
) => Promise<
  | void
  | { skipHandler: true; response?: SkipHandlerDirective; abort?: never }
  | { abort: true; reason: string; message?: string; skipHandler?: never }
>;

export type OnVerifyFailureHook = (
  context: VerifyFailureContext,
) => Promise<void | { recovered: true; result: VerifyResponse }>;

export type BeforeSettleHook = (
  context: SettleContext,
) => Promise<
  | void
  | { abort: true; reason: string; message?: string; skip?: never }
  | { skip: true; result: SettleResponse; abort?: never }
>;

/**
 * Runs after a successful settle. Thrown errors are logged and do not affect the
 * settlement, except {@link AfterSettleAbortError}, which fails the settle closed
 * (`success: false`) while keeping transaction, amount, payer, and onchain extra.
 */
export type AfterSettleHook = (context: SettleResultContext) => Promise<void>;

const AFTER_SETTLE_ABORT_NAME = "AfterSettleAbortError";
// Registry symbol so separately bundled copies of this module share the marker.
const AFTER_SETTLE_ABORTED = Symbol.for("x402.afterSettleAborted");

/**
 * Phantom brand symbol marking a failed settle response whose funds already
 * settled onchain before an `afterSettle` hook threw {@link AfterSettleAbortError}.
 */
export declare const afterSettleAbortedBrand: unique symbol;

/**
 * A failed settle response produced when an `afterSettle` hook aborts an
 * already-settled onchain transaction.
 */
export type AfterSettleAbortedSettleResponse = SettleFailureResponse & {
  readonly [afterSettleAbortedBrand]: true;
};

/**
 * Thrown from an `afterSettle` hook to fail a successful settle closed after funds
 * moved onchain but the server could not persist the outcome (e.g. a voucher store failure).
 */
export class AfterSettleAbortError extends Error {
  readonly reason: string;

  /**
   * Creates an AfterSettleAbortError.
   *
   * @param reason - Machine-readable failure reason surfaced as `errorReason`
   * @param message - Optional human-readable detail surfaced as `errorMessage`
   */
  constructor(reason: string, message?: string) {
    super(message || reason);
    this.name = AFTER_SETTLE_ABORT_NAME;
    this.reason = reason;
  }
}

/**
 * Reports whether an `afterSettle` hook error is an {@link AfterSettleAbortError}. Matches on
 * `name` as well as `instanceof` so an abort thrown from another bundled copy of this package
 * still fails the settle closed.
 *
 * @param error - Value thrown by an `afterSettle` hook
 * @returns True when the error is an AfterSettleAbortError
 */
function isAfterSettleAbortError(error: unknown): error is AfterSettleAbortError {
  return (
    error instanceof AfterSettleAbortError ||
    (error instanceof Error && error.name === AFTER_SETTLE_ABORT_NAME)
  );
}

/**
 * Reports whether an `afterSettle` abort failed this onchain-successful settle response closed.
 * The marker is a non-enumerable symbol property, so it never reaches the wire.
 *
 * @param response - Settlement response returned by {@link x402ResourceServer.settlePayment}
 * @returns True when the response was failed closed by an {@link AfterSettleAbortError}
 */
export function isAfterSettleAborted(
  response: SettleResponse,
): response is AfterSettleAbortedSettleResponse {
  return AFTER_SETTLE_ABORTED in response;
}

export type OnSettleFailureHook = (
  context: SettleFailureContext,
) => Promise<void | { recovered: true; result: SettleResponse }>;

export type OnVerifiedPaymentCanceledHook = (
  context: VerifiedPaymentCanceledContext,
) => Promise<void>;

export type ExtensionValidationResult =
  | { valid: true }
  | { valid: false; invalidReason: "extension_echo_mismatch"; extensionKey: string };

type HookAdapterHandles = {
  beforeVerify?: BeforeVerifyHook;
  afterVerify?: AfterVerifyHook;
  onVerifyFailure?: OnVerifyFailureHook;
  beforeSettle?: BeforeSettleHook;
  afterSettle?: AfterSettleHook;
  onSettleFailure?: OnSettleFailureHook;
  onVerifiedPaymentCanceled?: OnVerifiedPaymentCanceledHook;
};

type ExtensionAdapterHandles = HookAdapterHandles;
type SchemeAdapterHandles = HookAdapterHandles;

/** Keys shared by adapter handles and manual `*Hooks` arrays on the server. */
type ResourceServerHookPhase = keyof HookAdapterHandles;

type PendingRetryDecision = { action: "return"; result: SettleResponse } | { action: "retry" };

type SettlementProgress = { stage: "preflight" } | { stage: "facilitator_called" };

type CancellationState =
  | { status: "idle" }
  | { status: "dispatched"; promise: Promise<SettleResponse | void> };

type AfterSettleOutcome =
  | { aborted: false }
  | { aborted: true; response: AfterSettleAbortedSettleResponse };

/**
 * Core x402 protocol server for resource protection.
 * Transport-agnostic implementation of the x402 payment protocol.
 *
 * Call {@link initialize} to transition from `"uninitialized"` to
 * {@link InitializedResourceServer} before building requirements, verifying,
 * or settling payments.
 */
export class x402ResourceServer<TState extends ServerInitState = "uninitialized"> {
  declare readonly [serverInitStateBrand]: TState;

  private facilitatorClients: FacilitatorClient[];
  private registeredServerSchemes: Map<string, Map<string, SchemeNetworkServer>> = new Map();
  private schemeHookAdapters: Map<string, Map<string, SchemeAdapterHandles>> = new Map();
  private supportedResponsesMap: Map<number, Map<string, Map<string, SupportedResponse>>> =
    new Map();
  private facilitatorClientsMap: Map<number, Map<string, Map<string, FacilitatorClient>>> =
    new Map();
  private registeredExtensions: Map<string, ResourceServerExtension> = new Map();
  private extensionHookAdapters = new Map<string, ExtensionAdapterHandles>();
  private _initialized = false;

  private beforeVerifyHooks: BeforeVerifyHook[] = [];
  private afterVerifyHooks: AfterVerifyHook[] = [];
  private onVerifyFailureHooks: OnVerifyFailureHook[] = [];
  private beforeSettleHooks: BeforeSettleHook[] = [];
  private afterSettleHooks: AfterSettleHook[] = [];
  private onSettleFailureHooks: OnSettleFailureHook[] = [];
  private onVerifiedPaymentCanceledHooks: OnVerifiedPaymentCanceledHook[] = [];

  /**
   * Creates a new x402ResourceServer instance.
   *
   * @param facilitatorClients - Optional facilitator client(s) for payment processing
   */
  constructor(facilitatorClients?: FacilitatorClient | FacilitatorClient[]) {
    if (!facilitatorClients) {
      this.facilitatorClients = [new HTTPFacilitatorClient()];
    } else if (Array.isArray(facilitatorClients)) {
      this.facilitatorClients =
        facilitatorClients.length > 0 ? facilitatorClients : [new HTTPFacilitatorClient()];
    } else {
      this.facilitatorClients = [facilitatorClients];
    }
  }

  /**
   * Runtime type guard reporting whether {@link initialize} has succeeded.
   *
   * @returns True when this server has completed facilitator initialization
   */
  isInitialized(): this is InitializedResourceServer {
    return this._initialized;
  }

  /**
   * Register a scheme/network server implementation before initialization.
   *
   * @param this - Uninitialized resource server instance
   * @param network - The network identifier
   * @param server - The scheme/network server implementation
   * @returns The x402ResourceServer instance for chaining
   */
  register(
    this: UninitializedResourceServer,
    network: Network,
    server: SchemeNetworkServer,
  ): UninitializedResourceServer {
    if (!this.registeredServerSchemes.has(network)) {
      this.registeredServerSchemes.set(network, new Map());
    }

    const serverByScheme = this.registeredServerSchemes.get(network)!;
    serverByScheme.set(server.scheme, server);

    if (!this.schemeHookAdapters.has(network)) {
      this.schemeHookAdapters.set(network, new Map());
    }

    const hooksByScheme = this.schemeHookAdapters.get(network)!;
    const hooks = server.schemeHooks;
    if (!hooks) {
      hooksByScheme.delete(server.scheme);
      return this;
    }

    const handles: SchemeAdapterHandles = {};
    if (hooks.onBeforeVerify) handles.beforeVerify = hooks.onBeforeVerify;
    if (hooks.onAfterVerify) handles.afterVerify = hooks.onAfterVerify;
    if (hooks.onVerifyFailure) handles.onVerifyFailure = hooks.onVerifyFailure;
    if (hooks.onBeforeSettle) handles.beforeSettle = hooks.onBeforeSettle;
    if (hooks.onAfterSettle) handles.afterSettle = hooks.onAfterSettle;
    if (hooks.onSettleFailure) handles.onSettleFailure = hooks.onSettleFailure;
    if (hooks.onVerifiedPaymentCanceled) {
      handles.onVerifiedPaymentCanceled = hooks.onVerifiedPaymentCanceled;
    }

    if (Object.keys(handles).length > 0) {
      hooksByScheme.set(server.scheme, handles);
    } else {
      hooksByScheme.delete(server.scheme);
    }

    return this;
  }

  /**
   * Check if a scheme is registered for a given network.
   *
   * @param network - The network identifier
   * @param scheme - The payment scheme name
   * @returns True if the scheme is registered for the network, false otherwise
   */
  hasRegisteredScheme(network: Network, scheme: string): boolean {
    return !!findByNetworkAndScheme(this.registeredServerSchemes, scheme, network);
  }

  /**
   * Get the registered scheme implementation for a network and scheme name.
   *
   * @param network - The network identifier
   * @param scheme - The payment scheme name
   * @returns The registered scheme, or undefined if none is registered
   */
  getRegisteredScheme(network: Network, scheme: string): SchemeNetworkServer | undefined {
    return findByNetworkAndScheme(this.registeredServerSchemes, scheme, network);
  }

  /**
   * Returns the decimal precision for display of the asset in the given payment
   * requirements. Looks up the registered scheme and delegates to getAssetDecimals
   * when available. Falls back to 6 for display-only callers. Settlement `$…`
   * overrides must not use this fallback — they throw when decimals are unknown.
   *
   * @param requirements - The payment requirements containing scheme, network, and asset
   * @returns The number of decimal places for the asset
   */
  getAssetDecimalsForRequirements(requirements: PaymentRequirementsV2): number {
    const scheme = findByNetworkAndScheme(
      this.registeredServerSchemes,
      requirements.scheme,
      requirements.network as Network,
    );
    return (
      scheme?.getAssetDecimals?.(requirements.asset ?? "", requirements.network as Network) ?? 6
    );
  }

  /**
   * Registers a resource server extension (enrichment and optional verify/settle hooks).
   * Re-registering the same key overwrites; omitting `hooks` removes adapter handles for that key.
   *
   * @param extension - Extension definition including `key` and optional `hooks`
   * @returns This server instance for chaining
   */
  registerExtension(extension: ResourceServerExtension): this {
    this.registeredExtensions.set(extension.key, extension);
    const extensionKey = extension.key;
    const extensionHooks = extension.hooks;
    if (!extensionHooks) {
      this.extensionHookAdapters.delete(extensionKey);
      return this;
    }
    const handles: ExtensionAdapterHandles = {};

    const bindExtensionHookAdapter = <
      ExtKey extends keyof ResourceServerExtensionHooks,
      Phase extends ResourceServerHookPhase,
    >(
      extensionHookKey: ExtKey,
      adapterPhase: Phase,
    ): void => {
      const impl = extensionHooks[extensionHookKey];
      if (!impl) return;

      type AdapterContext = Parameters<NonNullable<ExtensionAdapterHandles[Phase]>>[0];

      handles[adapterPhase] = (async (ctx: AdapterContext) => {
        if (ctx.declaredExtensions[extensionKey] === undefined) return;
        return (impl as (declaration: unknown, context: AdapterContext) => Promise<unknown>)(
          ctx.declaredExtensions[extensionKey],
          ctx,
        );
      }) as ExtensionAdapterHandles[Phase];
    };

    bindExtensionHookAdapter("onBeforeVerify", "beforeVerify");
    bindExtensionHookAdapter("onAfterVerify", "afterVerify");
    bindExtensionHookAdapter("onVerifyFailure", "onVerifyFailure");
    bindExtensionHookAdapter("onBeforeSettle", "beforeSettle");
    bindExtensionHookAdapter("onAfterSettle", "afterSettle");
    bindExtensionHookAdapter("onSettleFailure", "onSettleFailure");
    bindExtensionHookAdapter("onVerifiedPaymentCanceled", "onVerifiedPaymentCanceled");
    if (Object.keys(handles).length > 0) {
      this.extensionHookAdapters.set(extensionKey, handles);
    } else {
      this.extensionHookAdapters.delete(extensionKey);
    }
    return this;
  }

  /**
   * Check if an extension is registered.
   *
   * @param key - The extension key
   * @returns True if the extension is registered
   */
  hasExtension(key: string): boolean {
    return this.registeredExtensions.has(key);
  }

  /**
   * Get all registered extensions.
   *
   * @returns Array of registered extensions
   */
  getExtensions(): ResourceServerExtension[] {
    return Array.from(this.registeredExtensions.values());
  }

  /**
   * Enriches declared extensions using registered extension hooks.
   *
   * @param declaredExtensions - Extensions declared on the route
   * @param transportContext - Transport-specific context (HTTP, A2A, MCP, etc.)
   * @returns Enriched extensions map
   */
  enrichExtensions(
    declaredExtensions: Record<string, unknown>,
    transportContext: unknown,
  ): Record<string, unknown> {
    const enriched: Record<string, unknown> = {};

    for (const [key, declaration] of Object.entries(declaredExtensions)) {
      const extension = this.registeredExtensions.get(key);

      if (extension?.enrichDeclaration) {
        try {
          enriched[key] = extension.enrichDeclaration(declaration, transportContext);
        } catch (error) {
          this.warnExtensionHookFailure(key, "enrichDeclaration", error);
          enriched[key] = declaration;
        }
      } else {
        enriched[key] = declaration;
      }
    }

    return enriched;
  }

  /**
   * Register a hook to execute before payment verification.
   * Can abort verification by returning { abort: true, reason: string }
   *
   * @param hook - The hook function to register
   * @returns This x402ResourceServer instance for chaining
   */
  onBeforeVerify(hook: BeforeVerifyHook): this {
    this.beforeVerifyHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute after verification returns a result, including
   * a facilitator response with `isValid: false`.
   *
   * @param hook - The hook function to register
   * @returns This x402ResourceServer instance for chaining
   */
  onAfterVerify(hook: AfterVerifyHook): this {
    this.afterVerifyHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute when payment verification throws.
   * It does not run for a facilitator response with `isValid: false`.
   * Can recover from failure by returning { recovered: true, result: VerifyResponse }
   *
   * @param hook - The hook function to register
   * @returns This x402ResourceServer instance for chaining
   */
  onVerifyFailure(hook: OnVerifyFailureHook): this {
    this.onVerifyFailureHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute before payment settlement.
   * Can abort settlement by returning { abort: true, reason: string }
   *
   * @param hook - The hook function to register
   * @returns This x402ResourceServer instance for chaining
   */
  onBeforeSettle(hook: BeforeSettleHook): this {
    this.beforeSettleHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute after successful payment settlement.
   *
   * @param hook - The hook function to register
   * @returns This x402ResourceServer instance for chaining
   */
  onAfterSettle(hook: AfterSettleHook): this {
    this.afterSettleHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute when payment settlement fails.
   * Can recover from failure by returning { recovered: true, result: SettleResponse }
   *
   * @param hook - The hook function to register
   * @returns This x402ResourceServer instance for chaining
   */
  onSettleFailure(hook: OnSettleFailureHook): this {
    this.onSettleFailureHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute when verified payment work is canceled before settlement.
   *
   * @param hook - The hook function to register
   * @returns This x402ResourceServer instance for chaining
   */
  onVerifiedPaymentCanceled(hook: OnVerifiedPaymentCanceledHook): this {
    this.onVerifiedPaymentCanceledHooks.push(hook);
    return this;
  }

  /**
   * Initialize by fetching supported kinds from all facilitators.
   * Builds candidate mappings locally and swaps them atomically after capability
   * validation succeeds, so a failed re-initialization never leaves torn state.
   * Earlier facilitators in the array get precedence.
   *
   * @returns This server narrowed to {@link InitializedResourceServer}
   */
  async initialize(): Promise<InitializedResourceServer> {
    const nextSupportedResponsesMap: Map<
      number,
      Map<string, Map<string, SupportedResponse>>
    > = new Map();
    const nextFacilitatorClientsMap: Map<
      number,
      Map<string, Map<string, FacilitatorClient>>
    > = new Map();
    let lastError: Error | undefined;

    for (const facilitatorClient of this.facilitatorClients) {
      try {
        const supported = await facilitatorClient.getSupported();

        for (const kind of supported.kinds) {
          const kindVersion = kind.x402Version;

          if (!nextSupportedResponsesMap.has(kindVersion)) {
            nextSupportedResponsesMap.set(kindVersion, new Map());
          }
          const responseVersionMap = nextSupportedResponsesMap.get(kindVersion)!;

          if (!nextFacilitatorClientsMap.has(kindVersion)) {
            nextFacilitatorClientsMap.set(kindVersion, new Map());
          }
          const clientVersionMap = nextFacilitatorClientsMap.get(kindVersion)!;

          if (!responseVersionMap.has(kind.network)) {
            responseVersionMap.set(kind.network, new Map());
          }
          const responseNetworkMap = responseVersionMap.get(kind.network)!;

          if (!clientVersionMap.has(kind.network)) {
            clientVersionMap.set(kind.network, new Map());
          }
          const clientNetworkMap = clientVersionMap.get(kind.network)!;

          // Earlier facilitators keep precedence.
          if (!responseNetworkMap.has(kind.scheme)) {
            responseNetworkMap.set(kind.scheme, supported);
            clientNetworkMap.set(kind.scheme, facilitatorClient);
          }
        }
      } catch (error) {
        lastError = error as Error;
        // Log error but continue with other facilitators
        console.warn(`Failed to fetch supported kinds from facilitator: ${error}`);
      }
    }

    if (nextSupportedResponsesMap.size === 0) {
      throw lastError
        ? new Error(
            "Failed to initialize: no supported payment kinds loaded from any facilitator.",
            {
              cause: lastError,
            },
          )
        : new Error(
            "Failed to initialize: no supported payment kinds loaded from any facilitator.",
          );
    }

    this.validateFacilitatorCapabilities(nextSupportedResponsesMap);

    this.supportedResponsesMap = nextSupportedResponsesMap;
    this.facilitatorClientsMap = nextFacilitatorClientsMap;
    this._initialized = true;
    return this as unknown as InitializedResourceServer;
  }

  /**
   * Get supported kind for a specific version, network, and scheme.
   *
   * @param this - Initialized resource server instance
   * @param x402Version - The x402 version
   * @param network - The network identifier
   * @param scheme - The payment scheme
   * @returns The supported kind or undefined if not found
   */
  getSupportedKind(
    this: InitializedResourceServer,
    x402Version: number,
    network: Network,
    scheme: string,
  ): SupportedKind | undefined {
    return lookupSupportedKind(this.supportedResponsesMap, x402Version, network, scheme);
  }

  /**
   * Get facilitator extensions for a specific version, network, and scheme.
   *
   * @param this - Initialized resource server instance
   * @param x402Version - The x402 version
   * @param network - The network identifier
   * @param scheme - The payment scheme
   * @returns The facilitator extensions or empty array if not found
   */
  getFacilitatorExtensions(
    this: InitializedResourceServer,
    x402Version: number,
    network: Network,
    scheme: string,
  ): string[] {
    return lookupFacilitatorExtensions(this.supportedResponsesMap, x402Version, network, scheme);
  }

  /**
   * Build payment requirements for a protected resource.
   *
   * @param this - Initialized resource server instance
   * @param resourceConfig - Configuration for the protected resource
   * @returns Array of payment requirements
   */
  async buildPaymentRequirements(
    this: InitializedResourceServer,
    resourceConfig: ResourceConfig,
  ): Promise<PaymentRequirementsV2[]> {
    const requirements: PaymentRequirementsV2[] = [];

    const scheme = resourceConfig.scheme;
    const SchemeNetworkServer = findByNetworkAndScheme(
      this.registeredServerSchemes,
      scheme,
      resourceConfig.network,
    );

    if (!SchemeNetworkServer) {
      throw new Error(
        `No server implementation registered for ${scheme} on ${resourceConfig.network}. ` +
          `Make sure to call register() with a scheme server for this network.`,
      );
    }

    const supportedKind = this.getSupportedKind(
      x402Version,
      resourceConfig.network,
      SchemeNetworkServer.scheme,
    );

    if (!supportedKind) {
      throw new Error(
        `Facilitator does not support ${SchemeNetworkServer.scheme} on ${resourceConfig.network}. ` +
          `Make sure to call initialize() to fetch supported kinds from facilitators.`,
      );
    }

    const facilitatorExtensions = this.getFacilitatorExtensions(
      x402Version,
      resourceConfig.network,
      SchemeNetworkServer.scheme,
    );

    const parsedPrice = await SchemeNetworkServer.parsePrice(
      resourceConfig.price,
      resourceConfig.network,
    );

    const baseRequirements: PaymentRequirementsV2 = {
      scheme: SchemeNetworkServer.scheme,
      network: resourceConfig.network,
      amount: parsedPrice.amount,
      asset: parsedPrice.asset,
      payTo: resourceConfig.payTo,
      maxTimeoutSeconds: resourceConfig.maxTimeoutSeconds || 300, // Default 5 minutes
      extra: {
        ...parsedPrice.extra,
        ...resourceConfig.extra,
      },
    };

    const requirement = await SchemeNetworkServer.enhancePaymentRequirements(
      baseRequirements,
      supportedKind,
      facilitatorExtensions,
    );

    const resolved = resolvePaymentFlow(SchemeNetworkServer, requirement);
    requirement.extra = applyPaymentFlowWireExtra(requirement.extra ?? {}, resolved);

    requirements.push(requirement);
    return requirements;
  }

  /**
   * Build payment requirements from multiple payment options.
   * This method handles resolving dynamic payTo/price functions and builds requirements for each option.
   *
   * @param this - Initialized resource server instance
   * @param paymentOptions - Array of payment options to convert
   * @param context - HTTP request context for resolving dynamic functions
   * @returns Array of payment requirements (one per option)
   */
  async buildPaymentRequirementsFromOptions<TContext = unknown>(
    this: InitializedResourceServer,
    paymentOptions: Array<{
      scheme: string;
      payTo: string | ((context: TContext) => string | Promise<string>);
      price: Price | ((context: TContext) => Price | Promise<Price>);
      network: Network;
      maxTimeoutSeconds?: number;
      extra?: Record<string, unknown>;
    }>,
    context: TContext,
  ): Promise<PaymentRequirementsV2[]> {
    const allRequirements: PaymentRequirementsV2[] = [];

    for (const option of paymentOptions) {
      const resolvedPayTo =
        typeof option.payTo === "function" ? await option.payTo(context) : option.payTo;
      const resolvedPrice =
        typeof option.price === "function" ? await option.price(context) : option.price;

      const resourceConfig: ResourceConfig = {
        scheme: option.scheme,
        payTo: resolvedPayTo,
        price: resolvedPrice,
        network: option.network,
        maxTimeoutSeconds: option.maxTimeoutSeconds,
        extra: option.extra,
      };

      const requirements = await this.buildPaymentRequirements(resourceConfig);
      allRequirements.push(...requirements);
    }

    return allRequirements;
  }

  /**
   * Create a payment required response
   *
   * @param requirements - Payment requirements
   * @param resourceInfo - Resource information
   * @param error - Error message
   * @param extensions - Optional declared extensions (for per-key enrichment)
   * @param transportContext - Optional transport-specific context (e.g., HTTP request, MCP tool context)
   * @param paymentPayload - Optional failed payment payload for response-time scheme enrichment
   * @returns Payment required response object
   */
  async createPaymentRequiredResponse(
    requirements: PaymentRequirementsV2[],
    resourceInfo: ResourceInfo,
    error?: string,
    extensions?: Record<string, unknown>,
    transportContext?: unknown,
    paymentPayload?: PaymentPayloadV2,
  ): Promise<PaymentRequiredV2> {
    const acceptsClone = requirements.map(req => ({
      ...req,
      extra: structuredClone(req.extra),
    }));
    let workingAccepts = acceptsClone;
    let baselineAccepts = snapshotPaymentRequirementsList(workingAccepts);

    // V2 response with resource at top level
    const response: PaymentRequiredV2 = {
      x402Version: 2,
      error,
      resource: resourceInfo,
      accepts: workingAccepts,
    };

    if (extensions && Object.keys(extensions).length > 0) {
      // Shallow copy rather than alias: the enrichment below writes into
      // response.extensions, and sharing the reference would overwrite the
      // route declaration itself. That declaration is read again later, when
      // enrichSettlementResponse runs, so mutating it here silently strips the
      // route config an extension needs at settlement time. accepts is already
      // cloned a few lines above for the same reason.
      response.extensions = { ...extensions };
    }

    for (let i = 0; i < workingAccepts.length; i++) {
      const accept = workingAccepts[i];
      const scheme = findByNetworkAndScheme(
        this.registeredServerSchemes,
        accept.scheme,
        accept.network as Network,
      );
      if (!scheme?.enrichPaymentRequiredResponse) {
        continue;
      }

      const context: SchemePaymentRequiredContext = {
        requirements: workingAccepts,
        paymentPayload,
        resourceInfo,
        error,
        paymentRequiredResponse: response,
        transportContext,
      };
      const enrichedAccepts = await scheme.enrichPaymentRequiredResponse(context);
      if (enrichedAccepts !== undefined) {
        workingAccepts = enrichedAccepts;
        response.accepts = workingAccepts;
      }
      assertAcceptsAdditiveExtraAfterSchemeEnrich(
        baselineAccepts,
        response.accepts,
        accept.scheme,
        accept.network,
      );
      baselineAccepts = snapshotPaymentRequirementsList(response.accepts);
    }

    if (extensions) {
      for (const [key, declaration] of Object.entries(extensions)) {
        const extension = this.registeredExtensions.get(key);
        if (extension?.enrichPaymentRequiredResponse) {
          try {
            const context: PaymentRequiredContext = {
              requirements: workingAccepts,
              resourceInfo,
              error,
              paymentRequiredResponse: response,
              transportContext,
            };
            const extensionData = await extension.enrichPaymentRequiredResponse(
              declaration,
              context,
            );
            if (extensionData !== undefined) {
              if (!response.extensions) {
                response.extensions = {};
              }
              response.extensions[key] = extensionData;
            }
          } catch (error) {
            this.warnExtensionHookFailure(key, "enrichPaymentRequiredResponse", error);
          }
          assertAcceptsAllowlistedAfterExtensionEnrich(baselineAccepts, workingAccepts, key);
          baselineAccepts = snapshotPaymentRequirementsList(workingAccepts);
        }
      }
    }

    return response;
  }

  /**
   * Verifies a payment against requirements, running manual and in-use extension hooks.
   *
   * Resource-server `beforeVerify` hooks always run. Facilitator `/verify` runs only when
   * the scheme's payment flow has `verifyBeforeHandler` (the `authorization` flow). For
   * `upfront` / `escrow`, payment validity is established by settle; `afterVerify` /
   * `onVerifyFailure` still run when a `VerifyResponse` exists (facilitator result or a
   * beforeVerify skip).
   *
   * @param this - Initialized resource server instance
   * @param paymentPayload - Signed payment payload from the client
   * @param requirements - Requirements matched to the payload
   * @param declaredExtensions - Optional per-extension declarations for the request
   * @param transportContext - Optional transport-specific context (e.g. HTTP, MCP)
   * @returns Facilitator verify outcome (optionally carrying a `skipHandler` directive),
   *   or abort/recovery as driven by hooks
   */
  async verifyPayment(
    this: InitializedResourceServer,
    paymentPayload: PaymentPayloadV2,
    requirements: PaymentRequirementsV2,
    declaredExtensions?: Record<string, unknown>,
    transportContext?: unknown,
  ): Promise<ResourceVerifyResponse> {
    const resolvedDeclaredExtensions = declaredExtensions ?? {};
    const extensionKeysInUse = Object.keys(resolvedDeclaredExtensions);
    const matchedScheme = {
      network: requirements.network as Network,
      scheme: requirements.scheme,
    };

    const context: VerifyContext = {
      paymentPayload,
      requirements,
      declaredExtensions: resolvedDeclaredExtensions,
      transportContext,
    };

    for (const { label, hook } of this.getLabeledHooks(
      "beforeVerify",
      extensionKeysInUse,
      matchedScheme,
    )) {
      try {
        const result = await hook(context);
        if (result?.abort) {
          return {
            isValid: false,
            invalidReason: result.reason,
            invalidMessage: result.message,
          };
        }
        if (result?.skip) {
          return this.runAfterVerifyHooks(
            result.result,
            context,
            extensionKeysInUse,
            matchedScheme,
          );
        }
      } catch (error) {
        // Gate phases fail closed. A hook that cannot complete its check must
        // not authorize the payment (extension authors otherwise have to wrap
        // every gate in try/catch). Advisory phases still log and continue.
        this.warnResourceServerHookFailure("beforeVerify", label, error);
        // Client-facing text stays fixed. The thrown message can carry an RPC
        // URL, path, or storage error; the warning log already has the detail.
        return {
          isValid: false,
          invalidReason: "before_verify_hook_error",
          invalidMessage: "before verify hook failed",
        };
      }
    }

    const { verifyBeforeHandler } = resolvePaymentFlowPhases(
      this.getPaymentFlow(paymentPayload, requirements),
    );
    if (!verifyBeforeHandler) {
      return { isValid: true };
    }

    try {
      const verifyResult = await this.invokeFacilitator(
        paymentPayload.x402Version,
        requirements,
        client => client.verify(paymentPayload, requirements),
      );

      return this.runAfterVerifyHooks(verifyResult, context, extensionKeysInUse, matchedScheme);
    } catch (error) {
      const failureContext: VerifyFailureContext = {
        ...context,
        error: error as Error,
      };

      for (const { label, hook } of this.getLabeledHooks(
        "onVerifyFailure",
        extensionKeysInUse,
        matchedScheme,
      )) {
        try {
          const result = await hook(failureContext);
          if (result && "recovered" in result && result.recovered) {
            return this.runAfterVerifyHooks(
              result.result,
              context,
              extensionKeysInUse,
              matchedScheme,
            );
          }
        } catch (error) {
          this.warnResourceServerHookFailure("onVerifyFailure", label, error);
        }
      }

      throw error;
    }
  }

  /**
   * Resolve the payment flow name for a payload/requirements pair from the
   * scheme's ATM-keyed {@link SchemeNetworkServer.paymentFlows} table.
   *
   * @param _payload - Client payment payload (unused; flow is requirements-driven)
   * @param requirements - Matched payment requirements
   * @returns Resolved payment flow name
   */
  getPaymentFlow(
    _payload: DeepReadonly<PaymentPayloadV2>,
    requirements: DeepReadonly<PaymentRequirementsV2>,
  ): PaymentFlowName {
    const scheme = findByNetworkAndScheme(
      this.registeredServerSchemes,
      requirements.scheme,
      requirements.network as Network,
    );
    if (!scheme) {
      throw new Error(
        `[x402] No server implementation registered for scheme: ${requirements.scheme}, network: ${requirements.network}`,
      );
    }
    return resolvePaymentFlow(scheme, requirements).paymentFlow;
  }

  /**
   * Create a failure-path cancel hook for a payment that passed pre-handler gates.
   *
   * @param paymentPayload - Signed payment payload from the client
   * @param requirements - Requirements matched to the payload
   * @param declaredExtensions - Optional per-extension declarations for the request
   * @param transportContext - Optional transport-specific context
   * @param settledPhases - Settle phases that already completed for this payment
   * @returns Dispatcher with cancel only
   */
  createPaymentCancellationDispatcher(
    paymentPayload: PaymentPayloadV2,
    requirements: PaymentRequirementsV2,
    declaredExtensions?: Record<string, unknown>,
    transportContext?: unknown,
    settledPhases: readonly SettlePhase[] = [],
  ): PaymentCancellationDispatcher {
    const resolvedDeclaredExtensions = declaredExtensions ?? {};
    const resolvedSettledPhases = settledPhases;
    let state: CancellationState = { status: "idle" };

    return {
      cancel: (options: VerifiedPaymentCancelOptions) => {
        switch (state.status) {
          case "idle": {
            const promise = this.dispatchVerifiedPaymentCanceled(
              paymentPayload,
              requirements,
              resolvedDeclaredExtensions,
              options,
              transportContext,
              resolvedSettledPhases,
            );
            state = { status: "dispatched", promise };
            return promise;
          }
          case "dispatched":
            return state.promise;
          /* v8 ignore start */
          default: {
            const _exhaustive: never = state;
            return _exhaustive;
          }
          /* v8 ignore stop */
        }
      },
    };
  }

  /**
   * Settle a verified payment.
   *
   * @param this - Initialized resource server instance
   * @param paymentPayload - The payment payload to settle
   * @param requirements - The payment requirements
   * @param declaredExtensions - Optional declared extensions (for per-key enrichment)
   * @param transportContext - Optional transport-specific context (e.g., HTTP request/response, MCP tool context)
   * @param settlementOverrides - Optional overrides for settlement parameters (e.g., partial settlement amount)
   * @param phase - Which settle invocation this is (defaults to `after-handler`)
   * @returns Settlement response
   */
  async settlePayment(
    this: InitializedResourceServer,
    paymentPayload: PaymentPayloadV2,
    requirements: PaymentRequirementsV2,
    declaredExtensions?: Record<string, unknown>,
    transportContext?: unknown,
    settlementOverrides?: SettlementOverrides,
    phase: SettlePhase = "after-handler",
  ): Promise<SettleResponse> {
    return this.settlePaymentCore(
      paymentPayload,
      requirements,
      declaredExtensions,
      transportContext,
      settlementOverrides,
      phase,
    );
  }

  /**
   * Validates optional client extension echoes against server-advertised extension info.
   * When the client omits extensions entirely, validation passes.
   *
   * @param paymentRequired - Server payment required response used for matching
   * @param paymentPayload - Client payment payload
   * @returns Whether echoed extension info preserves server-advertised values
   */
  validateExtensions(
    paymentRequired: PaymentRequiredV2,
    paymentPayload: PaymentPayload,
  ): ExtensionValidationResult {
    if (paymentPayload.x402Version !== 2) {
      return { valid: true };
    }

    const serverExtensions = paymentRequired.extensions;
    const clientExtensions = paymentPayload.extensions;
    if (!clientExtensions || Object.keys(clientExtensions).length === 0) {
      return { valid: true };
    }

    for (const [key, echoedValue] of Object.entries(clientExtensions)) {
      const advertisedInfo = getExtensionInfo(serverExtensions?.[key]);
      const echoedInfo = getExtensionInfo(echoedValue);

      if (serverExtensions && Object.prototype.hasOwnProperty.call(serverExtensions, key)) {
        const dynamicFields = this.registeredExtensions.get(key)?.dynamicInfoFields;
        const additiveFields = ADDITIVE_ARRAY_INFO_FIELDS[key];
        const maxLengths = ADDITIVE_ARRAY_MAX_LENGTHS[key];
        if (
          !extensionInfoMatchesAdvertised(
            omitFields(advertisedInfo, dynamicFields),
            omitFields(echoedInfo, dynamicFields),
            additiveFields,
            maxLengths,
          )
        ) {
          return {
            valid: false,
            invalidReason: "extension_echo_mismatch",
            extensionKey: key,
          };
        }
      }

      const serverOwnedFields = SERVER_OWNED_INFO_FIELDS[key];
      if (
        serverOwnedFields &&
        !serverOwnedInfoFieldsMatch(advertisedInfo, echoedInfo, serverOwnedFields)
      ) {
        return {
          valid: false,
          invalidReason: "extension_echo_mismatch",
          extensionKey: key,
        };
      }
    }

    return { valid: true };
  }

  /**
   * Finds the server-advertised requirement that matches a client payment payload.
   *
   * @param availableRequirements - Payment requirements advertised for the resource.
   * @param paymentPayload - Signed payment payload from the client (V1 or V2).
   * @returns The matching requirement, or undefined when none match.
   */
  findMatchingRequirements(
    availableRequirements: PaymentRequirementsV2[],
    paymentPayload: PaymentPayload,
  ): PaymentRequirementsV2 | undefined {
    switch (paymentPayload.x402Version) {
      case 2:
        if (!paymentPayload.accepted) {
          return undefined;
        }

        return availableRequirements.find(paymentRequirements => {
          const scheme = findByNetworkAndScheme(
            this.registeredServerSchemes,
            paymentRequirements.scheme,
            paymentRequirements.network,
          );
          return paymentRequirementsMatchAccepted(
            paymentRequirements,
            paymentPayload.accepted,
            scheme?.dynamicExtraFields,
          );
        });
      case 1:
        return availableRequirements.find(
          req => req.scheme === paymentPayload.scheme && req.network === paymentPayload.network,
        );
      default: {
        const _exhaustive: never = paymentPayload;
        throw new Error(
          `Unsupported x402 version: ${String((_exhaustive as { x402Version?: unknown }).x402Version)}`,
        );
      }
    }
  }

  /**
   * Shared settlement implementation invoked by {@link settlePayment} and
   * cancel settlement dispatch.
   *
   * @param paymentPayload - The payment payload to settle
   * @param requirements - The payment requirements
   * @param declaredExtensions - Optional declared extensions
   * @param transportContext - Optional transport-specific context
   * @param settlementOverrides - Optional settlement parameter overrides
   * @param phase - Settle phase
   * @returns Settlement response
   */
  private async settlePaymentCore(
    paymentPayload: PaymentPayloadV2,
    requirements: PaymentRequirementsV2,
    declaredExtensions?: Record<string, unknown>,
    transportContext?: unknown,
    settlementOverrides?: SettlementOverrides,
    phase: SettlePhase = "after-handler",
  ): Promise<SettleResponse> {
    const resolvedDeclaredExtensions = declaredExtensions ?? {};
    const progress: { current: SettlementProgress } = { current: { stage: "preflight" } };
    try {
      return await this.settlePaymentInternal(
        paymentPayload,
        requirements,
        resolvedDeclaredExtensions,
        transportContext,
        settlementOverrides,
        phase,
        progress,
      );
    } catch (error) {
      if (progress.current.stage === "preflight") {
        await this.cancelUnsettledPayment(
          paymentPayload,
          requirements,
          resolvedDeclaredExtensions,
          phase,
          error,
          transportContext,
        );
      }
      throw error;
    }
  }

  /**
   * Runs one settlement lifecycle.
   *
   * @param paymentPayload - Payment payload to settle.
   * @param requirements - Payment requirements for the settlement.
   * @param declaredExtensions - Declared route extensions.
   * @param transportContext - Optional transport context.
   * @param settlementOverrides - Optional settlement amount override.
   * @param phase - Settlement phase.
   * @param progress - Mutable settlement progress tracker.
   * @param progress.current - Transitions from `preflight` to `facilitator_called`.
   * @returns Settlement response.
   */
  private async settlePaymentInternal(
    paymentPayload: PaymentPayloadV2,
    requirements: PaymentRequirementsV2,
    declaredExtensions: Record<string, unknown>,
    transportContext: unknown,
    settlementOverrides: SettlementOverrides | undefined,
    phase: SettlePhase,
    progress: { current: SettlementProgress },
  ): Promise<SettleResponse> {
    const extensionKeysInUse = Object.keys(declaredExtensions);

    // Apply settlement overrides (e.g., partial settlement for upto scheme)
    let effectiveRequirements = requirements;
    if (settlementOverrides?.amount !== undefined) {
      // Only `$…` overrides need asset decimals. Atomic and percent formats must
      // not force a decimals lookup (unknown custom mints would otherwise fail).
      let decimals: number | undefined;
      if (/^\$\d+(?:\.\d+)?$/.test(settlementOverrides.amount)) {
        const scheme = findByNetworkAndScheme(
          this.registeredServerSchemes,
          requirements.scheme,
          requirements.network as Network,
        );
        decimals = scheme?.getAssetDecimals?.(
          requirements.asset ?? "",
          requirements.network as Network,
        );
      }
      effectiveRequirements = {
        ...requirements,
        amount: resolveSettlementOverrideAmount(settlementOverrides.amount, requirements, decimals),
      };
    }

    const context: SettleContext = {
      paymentPayload,
      requirements: effectiveRequirements,
      declaredExtensions: declaredExtensions,
      phase,
      transportContext,
    };
    const matchedScheme = {
      network: effectiveRequirements.network as Network,
      scheme: effectiveRequirements.scheme,
    };

    for (const { label, hook } of this.getLabeledHooks(
      "beforeSettle",
      extensionKeysInUse,
      matchedScheme,
    )) {
      try {
        const result = await hook(context);
        if (result?.abort) {
          throw new SettleError(400, {
            success: false,
            errorReason: result.reason,
            errorMessage: result.message,
            transaction: "",
            network: requirements.network,
          });
        }
        if (result?.skip) {
          const settleResult = result.result;
          if (!settleResult.success) {
            return settleResult;
          }
          const skipResultContext: SettleResultContext = {
            ...context,
            result: settleResult,
            transportContext,
          };
          const afterSettleOutcome = await this.runAfterSettleHooks(
            settleResult,
            skipResultContext,
            extensionKeysInUse,
            matchedScheme,
          );
          if (afterSettleOutcome.aborted) {
            return afterSettleOutcome.response;
          }
          await this.enrichSettlementResponse(
            settleResult,
            skipResultContext,
            declaredExtensions,
            matchedScheme,
          );
          return settleResult;
        }
      } catch (error) {
        if (error instanceof SettleError) {
          throw error;
        }
        this.warnResourceServerHookFailure("beforeSettle", label, error);
        // Same as beforeVerify: do not echo the thrown message to the payer.
        throw new SettleError(400, {
          success: false,
          errorReason: "before_settle_hook_error",
          errorMessage: "before settle hook failed",
          transaction: "",
          network: requirements.network,
        });
      }
    }

    try {
      const scheme = findByNetworkAndScheme(
        this.registeredServerSchemes,
        matchedScheme.scheme,
        matchedScheme.network,
      );
      // Settle-local payload copy so a second settle can enrich the same keys
      // without mutating the caller's object (assertAdditivePayloadEnrichment
      // still runs against the original client payload).
      let settlePayload: PaymentPayloadV2 = paymentPayload;
      const payloadEnrichmentHook = scheme?.enrichSettlementPayload;
      if (payloadEnrichmentHook) {
        const label = `scheme "${matchedScheme.scheme}" enrichSettlementPayload`;
        const enrichment = await payloadEnrichmentHook(context);
        if (enrichment !== undefined) {
          assertAdditivePayloadEnrichment(paymentPayload.payload, enrichment, label);
          settlePayload = {
            ...paymentPayload,
            payload: { ...paymentPayload.payload, ...enrichment },
          };
        }
      }

      const settleResult = await this.invokeFacilitator(
        settlePayload.x402Version,
        effectiveRequirements,
        client => {
          progress.current = { stage: "facilitator_called" };
          return this.settleWithPendingRetry(client, settlePayload, effectiveRequirements);
        },
      );

      // A returned (non-thrown) settleResult with success:false — e.g. from a
      // remote/HTTP facilitator, or a settlement_pending outcome that
      // survived the single automatic retry above — previously looked like a
      // success: afterSettle hooks would run and callers would treat the
      // response as settled. Route it through onSettleFailure like a thrown
      // error so hooks get a chance to recover.
      if (!settleResult.success) {
        const failureContext: SettleFailureContext = {
          ...context,
          error: settleResponseToError(settleResult),
        };

        for (const { label, hook } of this.getLabeledHooks(
          "onSettleFailure",
          extensionKeysInUse,
          matchedScheme,
        )) {
          try {
            const result = await hook(failureContext);
            if (result && "recovered" in result) {
              return result.result;
            }
          } catch (error) {
            this.warnResourceServerHookFailure("onSettleFailure", label, error);
          }
        }

        return settleResult;
      }

      const resultContext: SettleResultContext = {
        ...context,
        result: settleResult,
      };

      // Enrichment must not replace an aborted receipt, which carries the onchain transaction.
      const afterSettleOutcome = await this.runAfterSettleHooks(
        settleResult,
        resultContext,
        extensionKeysInUse,
        matchedScheme,
      );
      if (afterSettleOutcome.aborted) {
        return afterSettleOutcome.response;
      }

      await this.enrichSettlementResponse(
        settleResult,
        resultContext,
        declaredExtensions,
        matchedScheme,
      );

      return settleResult;
    } catch (error) {
      const failureContext: SettleFailureContext = {
        ...context,
        error: error as Error,
      };

      if (progress.current.stage === "facilitator_called") {
        for (const { label, hook } of this.getLabeledHooks(
          "onSettleFailure",
          extensionKeysInUse,
          matchedScheme,
        )) {
          try {
            const result = await hook(failureContext);
            if (result && "recovered" in result) {
              return result.result;
            }
          } catch (error) {
            this.warnResourceServerHookFailure("onSettleFailure", label, error);
          }
        }
      }

      throw error;
    }
  }

  /**
   * Cancels a payment when settlement failed before the facilitator was reached.
   *
   * @param paymentPayload - Signed payment payload for the failed settle.
   * @param requirements - Original payment requirements.
   * @param declaredExtensions - Declared route extensions.
   * @param phase - Settle phase that failed.
   * @param error - Failure that prevented facilitator settlement.
   * @param transportContext - Transport context to expose to cancellation hooks.
   * @returns A promise that resolves once cancellation completes.
   */
  private async cancelUnsettledPayment(
    paymentPayload: PaymentPayloadV2,
    requirements: PaymentRequirementsV2,
    declaredExtensions: Record<string, unknown>,
    phase: SettlePhase,
    error: unknown,
    transportContext: unknown,
  ): Promise<void> {
    switch (phase) {
      case "cancel":
        return;
      case "before-handler":
        break;
      case "after-handler": {
        try {
          const flow = this.getPaymentFlow(paymentPayload, requirements);
          if (resolvePaymentFlowPhases(flow).settleBeforeHandler) {
            return;
          }
        } catch {
          return;
        }
        break;
      }
      /* v8 ignore start */
      default: {
        const _exhaustive: never = phase;
        return _exhaustive;
      }
      /* v8 ignore stop */
    }

    const dispatcher = this.createPaymentCancellationDispatcher(
      paymentPayload,
      requirements,
      declaredExtensions,
      transportContext,
    );
    await dispatcher.cancel({ reason: "settlement_preflight_failed", error });
  }

  /**
   * Calls `facilitatorClient.settle` once, then retries exactly once with the
   * identical payload/requirements when the outcome is a non-terminal
   * `settlement_pending` failure carrying a broadcast transaction hash. Sits
   * above all scheme/network dispatch — the mechanism that actually handles
   * the retry (via its own `PendingSettlementStore` check) reconciles against
   * the already-broadcast transaction instead of verifying and broadcasting
   * a second one. No mutation, backoff, or sleep: the mechanism layer owns
   * any bounded waiting. Any other outcome (success, or a different failure
   * reason) short-circuits after the first call. Capped at exactly one retry
   * regardless of the second outcome, so this can never loop. Mirrors Go's
   * `settleWithPendingRetry` (`go/server.go`).
   *
   * @param facilitatorClient - The facilitator client to call
   * @param settlePayload - The (possibly enriched) settle-local payload
   * @param effectiveRequirements - The effective payment requirements
   * @returns The settle result, either from the first attempt or the single retry
   */
  private async settleWithPendingRetry(
    facilitatorClient: FacilitatorClient,
    settlePayload: PaymentPayloadV2,
    effectiveRequirements: PaymentRequirementsV2,
  ): Promise<SettleResponse> {
    let decision: PendingRetryDecision;
    try {
      const result = await facilitatorClient.settle(settlePayload, effectiveRequirements);
      decision = isRetryableSettlementPendingResult(result)
        ? { action: "retry" }
        : { action: "return", result };
    } catch (error) {
      if (!isRetryableSettlementPendingError(error)) {
        throw error;
      }
      decision = { action: "retry" };
    }

    switch (decision.action) {
      case "return":
        return decision.result;
      case "retry":
        return facilitatorClient.settle(settlePayload, effectiveRequirements);
      /* v8 ignore start */
      default: {
        const _exhaustive: never = decision;
        return _exhaustive;
      }
      /* v8 ignore stop */
    }
  }

  /**
   * Validates that each registered scheme's configuration is compatible with the
   * facilitator capabilities advertised for the scheme/network combinations it
   * supports. Only schemes the facilitator actually supports are validated.
   *
   * @param supportedResponsesMap - Candidate supported-response map built by `initialize()`
   * @throws Error listing every capability problem when one or more schemes report one.
   */
  private validateFacilitatorCapabilities(
    supportedResponsesMap: Map<number, Map<string, Map<string, SupportedResponse>>>,
  ): void {
    const configErrors: string[] = [];

    for (const [network, schemeMap] of this.registeredServerSchemes) {
      for (const [scheme, server] of schemeMap) {
        if (!server.validateFacilitatorSupport) continue;

        for (const kindVersion of supportedResponsesMap.keys()) {
          const supportedKind = lookupSupportedKind(
            supportedResponsesMap,
            kindVersion,
            network as Network,
            scheme,
          );
          if (!supportedKind) continue;

          const extensions = lookupFacilitatorExtensions(
            supportedResponsesMap,
            kindVersion,
            network as Network,
            scheme,
          );
          const problem = server.validateFacilitatorSupport(
            network as Network,
            supportedKind,
            extensions,
          );
          if (problem) configErrors.push(`${scheme} on ${network}: ${problem}`);
        }
      }
    }

    if (configErrors.length > 0) {
      throw new FacilitatorCapabilityError(configErrors);
    }
  }

  /**
   * Logs a warning when a manual or extension adapter lifecycle hook throws.
   *
   * @param phase - Lifecycle phase name (e.g. `beforeVerify`)
   * @param label - Hook source label from {@link getLabeledHooks} (manual index or extension key)
   * @param error - Thrown value or rejection reason
   */
  private warnResourceServerHookFailure(phase: string, label: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[x402] Resource server ${phase} hook threw (${label}): ${detail}`);
  }

  /**
   * Logs a warning when a registered extension enrichment hook throws.
   *
   * @param extensionKey - Registered extension identifier
   * @param hookName - Hook method name (e.g. `enrichDeclaration`)
   * @param error - Thrown value or rejection reason
   */
  private warnExtensionHookFailure(extensionKey: string, hookName: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[x402] extension "${extensionKey}" ${hookName} threw: ${detail}`);
  }

  /**
   * Executes after-verify hooks for facilitator and hook-provided verify results.
   *
   * @param verifyResult - Verify response passed to after-verify hooks.
   * @param context - Verify context shared with before-verify hooks.
   * @param extensionKeysInUse - Declared extension keys for this request.
   * @param matchedScheme - Scheme/network selected for this payment.
   * @param matchedScheme.network - Matched payment network.
   * @param matchedScheme.scheme - Matched payment scheme.
   * @returns Verify response with any in-process skip handler directive.
   */
  private async runAfterVerifyHooks(
    verifyResult: VerifyResponse,
    context: VerifyContext,
    extensionKeysInUse: readonly string[],
    matchedScheme: { network: Network; scheme: string },
  ): Promise<ResourceVerifyResponse> {
    const resultContext: VerifyResultContext = {
      ...context,
      result: verifyResult,
    };

    let skipHandler: SkipHandlerDirective | undefined;
    for (const { label, hook } of this.getLabeledHooks(
      "afterVerify",
      extensionKeysInUse,
      matchedScheme,
    )) {
      try {
        const directive = await hook(resultContext);
        if (directive?.abort) {
          await this.dispatchVerifiedPaymentCanceled(
            context.paymentPayload,
            context.requirements,
            context.declaredExtensions,
            { reason: "after_verify_aborted", verifyResult },
            context.transportContext,
            [],
          );
          return {
            isValid: false,
            invalidReason: directive.reason,
            invalidMessage: directive.message,
          };
        }
        if (directive?.skipHandler) {
          skipHandler = directive.response ?? {};
        }
      } catch (error) {
        this.warnResourceServerHookFailure("afterVerify", label, error);
      }
    }

    if (!verifyResult.isValid) {
      return verifyResult;
    }

    return skipHandler ? { ...verifyResult, skipHandler } : verifyResult;
  }

  /**
   * Runs response enrichment after settlement lifecycle hooks complete.
   *
   * @param settleResult - Mutable successful settlement result being returned to the caller
   * @param context - Read-only hook context for enrichment callbacks
   * @param declaredExtensions - Extension declarations present on this payment
   * @param matchedScheme - Scheme/network selected for this settlement
   * @param matchedScheme.network - Matched payment network
   * @param matchedScheme.scheme - Matched payment scheme
   */
  private async enrichSettlementResponse(
    settleResult: SettleSuccessResponse,
    context: SettleResultContext,
    declaredExtensions: Record<string, unknown>,
    matchedScheme: { network: Network; scheme: string },
  ): Promise<void> {
    if (Object.keys(declaredExtensions).length > 0) {
      const settleCoreSnapshot = snapshotSettleResponseCore(settleResult);
      for (const [key, declaration] of Object.entries(declaredExtensions)) {
        const extension = this.registeredExtensions.get(key);
        if (!extension?.enrichSettlementResponse) continue;

        try {
          const extensionData = await extension.enrichSettlementResponse(declaration, context);
          if (extensionData !== undefined) {
            if (!settleResult.extensions) {
              settleResult.extensions = {};
            }
            settleResult.extensions[key] = extensionData;
          }
        } catch (error) {
          this.warnExtensionHookFailure(key, "enrichSettlementResponse", error);
        }
        assertSettleResponseCoreUnchanged(settleCoreSnapshot, settleResult, key);
      }
    }

    const scheme = findByNetworkAndScheme(
      this.registeredServerSchemes,
      matchedScheme.scheme,
      matchedScheme.network,
    );
    const hook = scheme?.enrichSettlementResponse;
    if (!hook) return;

    const label = `scheme "${matchedScheme.scheme}" enrichSettlementResponse`;
    try {
      const enrichment = await hook(context);
      if (enrichment === undefined) return;

      assertAdditiveSettlementExtra(settleResult.extra ?? {}, enrichment, label);
      settleResult.extra = mergeAdditiveSettlementExtra(settleResult.extra ?? {}, enrichment);
    } catch (error) {
      this.warnResourceServerHookFailure("enrichSettlementResponse", label, error);
    }
  }

  /**
   * Notify hooks that verified work ended before settlement.
   * After cleanup hooks, asks the matched scheme for {@link SchemeNetworkServer.settleOnCancel}
   * requirements and settles once when provided. Settlement errors are warned, not thrown,
   * so transports can preserve the original application failure.
   *
   * @param paymentPayload - Signed payment payload from the client
   * @param requirements - Requirements matched to the payload
   * @param declaredExtensions - Optional per-extension declarations for the request
   * @param options - Cancellation reason and optional diagnostics
   * @param fallbackTransportContext - Optional transport-specific context
   * @param settledPhases - Settle phases that already completed for this payment
   * @returns Cancel settle response when the scheme provides settleOnCancel requirements, otherwise undefined
   */
  private async dispatchVerifiedPaymentCanceled(
    paymentPayload: DeepReadonly<PaymentPayloadV2>,
    requirements: DeepReadonly<PaymentRequirementsV2>,
    declaredExtensions: DeepReadonly<Record<string, unknown>>,
    options: VerifiedPaymentCancelOptions,
    fallbackTransportContext?: unknown,
    settledPhases: readonly SettlePhase[] = [],
  ): Promise<SettleResponse | void> {
    const extensionKeysInUse = Object.keys(declaredExtensions);
    const matchedScheme = {
      network: requirements.network as Network,
      scheme: requirements.scheme,
    };
    const baseContext: VerifiedPaymentCanceledBase = {
      paymentPayload,
      requirements,
      declaredExtensions,
      phase: "cancel",
      transportContext: fallbackTransportContext,
      settledPhases,
    };
    const context = buildVerifiedPaymentCanceledContext(baseContext, options);

    for (const { label, hook } of this.getLabeledHooks(
      "onVerifiedPaymentCanceled",
      extensionKeysInUse,
      matchedScheme,
    )) {
      try {
        await hook(context);
      } catch (error) {
        this.warnResourceServerHookFailure("onVerifiedPaymentCanceled", label, error);
      }
    }

    const scheme = findByNetworkAndScheme(
      this.registeredServerSchemes,
      matchedScheme.scheme,
      matchedScheme.network,
    );
    if (!scheme?.settleOnCancel) {
      return;
    }

    const label = `scheme "${matchedScheme.scheme}" settleOnCancel`;
    try {
      const cancelRequirements = await scheme.settleOnCancel(context);
      if (!cancelRequirements) {
        return;
      }
      return await this.settlePaymentCore(
        paymentPayload as PaymentPayloadV2,
        cancelRequirements,
        declaredExtensions as Record<string, unknown>,
        fallbackTransportContext,
        undefined,
        "cancel",
      );
    } catch (error) {
      this.warnResourceServerHookFailure("settleOnCancel", label, error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        errorReason:
          error instanceof SettleError ? error.errorReason || errorMessage : errorMessage,
        errorMessage: error instanceof SettleError ? error.errorMessage : undefined,
        transaction: "",
        network: requirements.network as Network,
      };
    }
  }

  /**
   * Runs `afterSettle` hooks. An {@link AfterSettleAbortError} fails the onchain-successful settle
   * closed without mutating the original response, returning a branded
   * {@link AfterSettleAbortedSettleResponse} that preserves transaction, amount, payer, and
   * onchain extra, and stops later hooks. Other thrown errors are logged and non-fatal.
   *
   * @param result - Successful settle response produced by the facilitator or beforeSettle skip
   * @param context - Settle result context passed to each hook
   * @param extensionKeysInUse - Declared extension keys for this request
   * @param matchedScheme - Scheme/network selected for this payment
   * @param matchedScheme.network - Matched payment network
   * @param matchedScheme.scheme - Matched payment scheme
   * @returns Outcome indicating whether an `afterSettle` hook aborted the settlement
   */
  private async runAfterSettleHooks(
    result: SettleSuccessResponse,
    context: SettleResultContext,
    extensionKeysInUse: readonly string[],
    matchedScheme: { network: Network; scheme: string },
  ): Promise<AfterSettleOutcome> {
    for (const { label, hook } of this.getLabeledHooks(
      "afterSettle",
      extensionKeysInUse,
      matchedScheme,
    )) {
      try {
        await hook(context);
      } catch (error) {
        if (!isAfterSettleAbortError(error)) {
          this.warnResourceServerHookFailure("afterSettle", label, error);
          continue;
        }
        const abortedResponse: AfterSettleAbortedSettleResponse = {
          ...result,
          success: false,
          errorReason: error.reason,
          errorMessage: error.message,
        } as AfterSettleAbortedSettleResponse;
        Object.defineProperty(abortedResponse, AFTER_SETTLE_ABORTED, { value: true });
        return { aborted: true, response: abortedResponse };
      }
    }
    return { aborted: false };
  }

  /**
   * Manual hooks first, then the matched scheme adapter, then extension adapters for keys in use.
   * Each entry carries a stable label for logging when a hook throws.
   *
   * @param phase - Hook slot (e.g. `beforeVerify`)
   * @param extensionKeysInUse - Declared extension keys for this request
   * @param matchedScheme - Scheme/network selected for this payment
   * @param matchedScheme.network - Matched payment network
   * @param matchedScheme.scheme - Matched payment scheme
   * @returns Hooks in invocation order with source labels
   */
  private getLabeledHooks<P extends ResourceServerHookPhase>(
    phase: P,
    extensionKeysInUse: readonly string[],
    matchedScheme?: { network: Network; scheme: string },
  ): Array<{
    label: string;
    hook: NonNullable<ExtensionAdapterHandles[P]>;
  }> {
    type HookFn = NonNullable<ExtensionAdapterHandles[P]>;
    const manual = this.getManualHooks(phase);

    const out: Array<{ label: string; hook: HookFn }> = [];
    manual.forEach((hook, index) => {
      out.push({ label: `manual ${phase} hook #${index}`, hook });
    });

    if (matchedScheme) {
      const schemeHandles = findByNetworkAndScheme(
        this.schemeHookAdapters,
        matchedScheme.scheme,
        matchedScheme.network,
      );
      const hook = schemeHandles?.[phase];
      if (hook !== undefined) {
        out.push({
          label: `scheme "${matchedScheme.scheme}" ${phase}`,
          hook,
        });
      }
    }

    const inUse = new Set(extensionKeysInUse);
    for (const [extensionKey, adapterHandles] of this.extensionHookAdapters.entries()) {
      if (!inUse.has(extensionKey)) continue;
      const hook = adapterHandles[phase];
      if (hook !== undefined) {
        out.push({ label: `extension "${extensionKey}" ${phase}`, hook });
      }
    }

    return out;
  }

  /**
   * Returns the manually registered hook array for a given lifecycle phase.
   *
   * @param phase - Lifecycle hook phase
   * @returns Readonly array of manually registered hooks for that phase
   */
  private getManualHooks<P extends ResourceServerHookPhase>(
    phase: P,
  ): readonly NonNullable<ExtensionAdapterHandles[P]>[] {
    switch (phase) {
      case "beforeVerify":
        return this.beforeVerifyHooks as unknown as readonly NonNullable<
          ExtensionAdapterHandles[P]
        >[];
      case "afterVerify":
        return this.afterVerifyHooks as unknown as readonly NonNullable<
          ExtensionAdapterHandles[P]
        >[];
      case "onVerifyFailure":
        return this.onVerifyFailureHooks as unknown as readonly NonNullable<
          ExtensionAdapterHandles[P]
        >[];
      case "beforeSettle":
        return this.beforeSettleHooks as unknown as readonly NonNullable<
          ExtensionAdapterHandles[P]
        >[];
      case "afterSettle":
        return this.afterSettleHooks as unknown as readonly NonNullable<
          ExtensionAdapterHandles[P]
        >[];
      case "onSettleFailure":
        return this.onSettleFailureHooks as unknown as readonly NonNullable<
          ExtensionAdapterHandles[P]
        >[];
      case "onVerifiedPaymentCanceled":
        return this.onVerifiedPaymentCanceledHooks as unknown as readonly NonNullable<
          ExtensionAdapterHandles[P]
        >[];
      /* v8 ignore start */
      default: {
        const _exhaustive: never = phase;
        return _exhaustive;
      }
      /* v8 ignore stop */
    }
  }

  /**
   * Calls the facilitator selected for this version, scheme, and network.
   * When none is selected, tries each registered client and keeps the first result that does not throw.
   *
   * @param x402Version - Payment payload version
   * @param requirements - Scheme and network used to select a client
   * @param invoke - Verify or settle call for one client
   * @returns The client result
   */
  private async invokeFacilitator<T>(
    x402Version: number,
    requirements: PaymentRequirementsV2,
    invoke: (client: FacilitatorClient) => Promise<T>,
  ): Promise<T> {
    const facilitatorClient = this.getFacilitatorClient(
      x402Version,
      requirements.network,
      requirements.scheme,
    );
    if (facilitatorClient) {
      return invoke(facilitatorClient);
    }

    let lastError: Error | undefined;
    let result: T | undefined;
    for (const client of this.facilitatorClients) {
      try {
        result = await invoke(client);
        break;
      } catch (error) {
        lastError = error as Error;
      }
    }

    if (!result) {
      throw (
        lastError ||
        new Error(
          `No facilitator supports ${requirements.scheme} on ${requirements.network} for v${x402Version}`,
        )
      );
    }
    return result;
  }

  /**
   * Get facilitator client for a specific version, network, and scheme
   *
   * @param x402Version - The x402 version
   * @param network - The network identifier
   * @param scheme - The payment scheme
   * @returns The facilitator client or undefined if not found
   */
  private getFacilitatorClient(
    x402Version: number,
    network: Network,
    scheme: string,
  ): FacilitatorClient | undefined {
    const versionMap = this.facilitatorClientsMap.get(x402Version);
    if (!versionMap) return undefined;

    // Use findByNetworkAndScheme for pattern matching
    return findByNetworkAndScheme(versionMap, scheme, network);
  }
}

/**
 * Looks up a supported kind from a supported-responses map.
 *
 * @param supportedResponsesMap - Map keyed by x402Version, network, and scheme
 * @param kindVersion - The x402 version
 * @param network - The network identifier
 * @param scheme - The payment scheme
 * @returns The supported kind or undefined if not found
 */
function lookupSupportedKind(
  supportedResponsesMap: Map<number, Map<string, Map<string, SupportedResponse>>>,
  kindVersion: number,
  network: Network,
  scheme: string,
): SupportedKind | undefined {
  const versionMap = supportedResponsesMap.get(kindVersion);
  if (!versionMap) return undefined;

  const supportedResponse = findByNetworkAndScheme(versionMap, scheme, network);
  if (!supportedResponse) return undefined;

  return supportedResponse.kinds.find(
    kind => kind.x402Version === kindVersion && kind.network === network && kind.scheme === scheme,
  );
}

/**
 * Looks up facilitator extensions from a supported-responses map.
 *
 * @param supportedResponsesMap - Map keyed by x402Version, network, and scheme
 * @param kindVersion - The x402 version
 * @param network - The network identifier
 * @param scheme - The payment scheme
 * @returns The facilitator extensions or an empty array if not found
 */
function lookupFacilitatorExtensions(
  supportedResponsesMap: Map<number, Map<string, Map<string, SupportedResponse>>>,
  kindVersion: number,
  network: Network,
  scheme: string,
): string[] {
  const versionMap = supportedResponsesMap.get(kindVersion);
  if (!versionMap) return [];

  const supportedResponse = findByNetworkAndScheme(versionMap, scheme, network);
  return supportedResponse?.extensions || [];
}

/**
 * Constructs a discriminated {@link VerifiedPaymentCanceledContext} from base
 * fields and cancellation options.
 *
 * @param base - Common cancel context fields
 * @param options - Cancellation reason and diagnostics
 * @returns Discriminated verified-payment canceled context
 */
function buildVerifiedPaymentCanceledContext(
  base: VerifiedPaymentCanceledBase,
  options: VerifiedPaymentCancelOptions,
): VerifiedPaymentCanceledContext {
  switch (options.reason) {
    case "handler_threw":
      return { ...base, reason: "handler_threw", error: options.error };
    case "handler_failed":
      return {
        ...base,
        reason: "handler_failed",
        responseStatus: options.responseStatus,
        error: options.error,
      };
    case "after_verify_aborted":
      return {
        ...base,
        reason: "after_verify_aborted",
        verifyResult: options.verifyResult,
        error: options.error,
      };
    case "settlement_preflight_failed":
      return { ...base, reason: "settlement_preflight_failed", error: options.error };
    /* v8 ignore start */
    default: {
      const _exhaustive: never = options;
      return _exhaustive;
    }
    /* v8 ignore stop */
  }
}

/**
 * Reports whether a returned (non-thrown) settle outcome is a retryable
 * `settlement_pending`: `success: false`, `errorReason === "settlement_pending"`,
 * and a non-empty `transaction` hash. Mirrors Go's `isRetryableSettlementPending`
 * (`go/server.go`) for the HTTP/remote `FacilitatorClient` path.
 *
 * @param result - The settle response to inspect
 * @returns Whether the result is a retryable settlement_pending outcome
 */
function isRetryableSettlementPendingResult(result: SettleResponse): boolean {
  return (
    !result.success && result.errorReason === SETTLEMENT_PENDING_REASON && !!result.transaction
  );
}

/**
 * Reports whether a thrown settle outcome is a retryable `settlement_pending`:
 * a {@link SettleError} with `errorReason === "settlement_pending"` and a
 * non-empty `transaction` hash. Mirrors Go's `isRetryableSettlementPending`
 * (`go/server.go`) for the local/in-process `FacilitatorClient` path, where a
 * business-logic settlement_pending failure is thrown rather than returned.
 *
 * @param error - The thrown value to inspect
 * @returns Whether the error is a retryable settlement_pending outcome
 */
function isRetryableSettlementPendingError(error: unknown): boolean {
  return (
    error instanceof SettleError &&
    error.errorReason === SETTLEMENT_PENDING_REASON &&
    !!error.transaction
  );
}

/**
 * Synthesizes an {@link Error} from a returned `success: false`
 * {@link SettleFailureResponse} so it can flow through the same
 * {@link SettleFailureContext} / {@link OnSettleFailureHook} path as a thrown
 * error. Mirrors Go's `settleResponseToError` (`go/server.go`) and Python's
 * `Exception(settle_result.error_reason or "Settlement failed")` fallback
 * (`python/x402/server_base.py`).
 *
 * @param result - The failed settle response
 * @returns A {@link SettleError} carrying the response's failure details
 */
function settleResponseToError(result: SettleFailureResponse): SettleError {
  const reason = result.errorReason || "Settlement failed";
  return new SettleError(500, { ...result, errorReason: reason });
}

export default x402ResourceServer;
