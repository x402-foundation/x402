import { DefaultAsset, SchemeNetworkClient, SchemeNetworkClientV1 } from "../types/mechanisms";
import {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  PaymentPayloadV2,
  PaymentRequirementsV2,
  X402Version,
} from "../types/payments";
import type { PaymentPayloadV1, PaymentRequiredV1, PaymentRequirementsV1 } from "../types/v1";
import {
  Money,
  Network,
  PaymentRequiredV2,
  SettleFailureResponse,
  SettleSuccessResponse,
} from "../types";
import {
  ADDITIVE_ARRAY_INFO_FIELDS,
  convertToTokenAmount,
  deepEqual,
  findByNetworkAndScheme,
  networkMatchesPattern,
  parseMoney,
  toComparableArray,
} from "../utils";

/**
 * Integer atomic token amount string (e.g. `"2000000"`).
 * Rejects dollar strings (`"$1"`) and decimal values (`"1.5"`) at compile time.
 */
export type AtomicAmount = `${bigint}`;

/**
 * Client Hook Context Types
 */

export type PaymentCreationContext =
  | {
      paymentRequired: PaymentRequiredV2;
      selectedRequirements: PaymentRequirementsV2;
    }
  | {
      paymentRequired: PaymentRequiredV1;
      selectedRequirements: PaymentRequirementsV1;
    };

export type PaymentCreatedContext =
  | {
      paymentRequired: PaymentRequiredV2;
      selectedRequirements: PaymentRequirementsV2;
      paymentPayload: PaymentPayloadV2;
    }
  | {
      paymentRequired: PaymentRequiredV1;
      selectedRequirements: PaymentRequirementsV1;
      paymentPayload: PaymentPayloadV1;
    };

export type PaymentCreationFailureContext = PaymentCreationContext & {
  error: Error;
};

/**
 * Client Hook Type Definitions
 */

export type BeforePaymentCreationHook = (
  context: PaymentCreationContext,
) => Promise<void | { abort: true; reason: string }>;

export type AfterPaymentCreationHook = (context: PaymentCreatedContext) => Promise<void>;

export type OnPaymentCreationFailureHook = (
  context: PaymentCreationFailureContext,
) => Promise<void | { recovered: true; payload: PaymentPayload }>;

interface PaymentResponseContextBase {
  paymentPayload: PaymentPayloadV2;
  requirements: PaymentRequirementsV2;
}

/**
 * Discriminated context provided to payment response hooks after a paid request completes.
 *
 * Narrow on `outcome` (or presence of `settleResponse` / `paymentRequired` / `error`):
 * - `"settled"` → settle succeeded (`settleResponse.success === true`)
 * - `"settle_failed"` → settle failed (`settleResponse.success === false`)
 * - `"payment_required"` → verify failed (`paymentRequired` present, no `settleResponse`)
 * - `"transport_error"` → transport or parse error (`error` present)
 * - `"no_payment_header"` → response returned without any payment header
 */
export type PaymentResponseContext =
  | (PaymentResponseContextBase & {
      outcome: "settled";
      settleResponse: SettleSuccessResponse;
      paymentRequired?: never;
      error?: never;
    })
  | (PaymentResponseContextBase & {
      outcome: "settle_failed";
      settleResponse: SettleFailureResponse;
      paymentRequired?: never;
      error?: never;
    })
  | (PaymentResponseContextBase & {
      outcome: "payment_required";
      paymentRequired: PaymentRequiredV2;
      settleResponse?: never;
      error?: never;
    })
  | (PaymentResponseContextBase & {
      outcome: "transport_error";
      error: Error;
      settleResponse?: never;
      paymentRequired?: never;
    })
  | (PaymentResponseContextBase & {
      outcome: "no_payment_header";
      settleResponse?: never;
      paymentRequired?: never;
      error?: never;
    });

/**
 * Hook fired after a paid request completes.
 * Return `{ recovered: true }` to signal the transport should retry with a fresh payload.
 */
export type OnPaymentResponseHook = (
  ctx: PaymentResponseContext,
) => Promise<void | { recovered: true }>;

export type SelectPaymentRequirements = (
  x402Version: X402Version,
  paymentRequirements: PaymentRequirementsV2[],
) => PaymentRequirementsV2;

type ClientHookAdapterHandles = {
  beforePaymentCreation?: BeforePaymentCreationHook;
  afterPaymentCreation?: AfterPaymentCreationHook;
  onPaymentCreationFailure?: OnPaymentCreationFailureHook;
  onPaymentResponse?: OnPaymentResponseHook;
};

type ClientHookPhase = keyof ClientHookAdapterHandles;

export interface ClientExtensionHooks {
  onBeforePaymentCreation?: (
    declaration: unknown,
    context: PaymentCreationContext,
  ) => Promise<void | { abort: true; reason: string }>;
  onAfterPaymentCreation?: (declaration: unknown, context: PaymentCreatedContext) => Promise<void>;
  onPaymentCreationFailure?: (
    declaration: unknown,
    context: PaymentCreationFailureContext,
  ) => Promise<void | { recovered: true; payload: PaymentPayload }>;
  onPaymentResponse?: (
    declaration: unknown,
    context: PaymentResponseContext,
  ) => Promise<void | { recovered: true }>;
}

export interface ClientTransportExtensionHooks {
  [transport: string]: unknown;
}

/**
 * Extension that can enrich payment payloads on the client side.
 *
 * Client extensions are invoked after the scheme creates the base payment payload
 * but before it is returned. This allows mechanism-specific logic (e.g., EVM EIP-2612
 * permit signing) to enrich the payload's extensions data.
 */
export interface ClientExtension {
  /**
   * Unique key identifying this extension (e.g., "eip2612GasSponsoring").
   * Must match the extension key used in PaymentRequired.extensions.
   */
  key: string;

  /**
   * Called after payload creation for every registered extension. Allows the
   * extension to enrich the payload with extension-specific data. Extensions
   * that require a server declaration must no-op internally when the server
   * did not advertise them in paymentRequired.extensions.
   *
   * @param paymentPayload - The payment payload to enrich
   * @param paymentRequired - The original PaymentRequired response
   * @returns The enriched payment payload
   */
  enrichPaymentPayload?: (
    paymentPayload: PaymentPayloadV2,
    paymentRequired: PaymentRequiredV2,
  ) => Promise<PaymentPayloadV2>;

  hooks?: ClientExtensionHooks;
  transportHooks?: ClientTransportExtensionHooks;
}

/**
 * A policy function that filters or transforms payment requirements.
 * Policies are applied in order before the selector chooses the final option.
 *
 * @param x402Version - The x402 protocol version
 * @param paymentRequirements - Array of payment requirements to filter/transform
 * @returns Filtered array of payment requirements
 */
export type PaymentPolicy = (
  x402Version: X402Version,
  paymentRequirements: PaymentRequirementsV2[],
) => PaymentRequirementsV2[];

/** Default USD cap for recognized default assets. Override via {@link SpendControls}. */
export const DEFAULT_MAX_AMOUNT_PER_PAYMENT: Money = "$1";

/**
 * Opt-in asset for {@link SpendControls.allowedAssets}.
 * Default assets are always allowed; list non-default tokens here (and optional atomic caps).
 */
export interface SpendControlAsset {
  network: Network;
  /** On-chain asset id, or a default-asset symbol (e.g. `"PYUSD"`). */
  asset: string;
  /** Optional integer atomic per-payment cap (e.g. `"2000000"`), not `"$1"`. Omit to allow uncapped. */
  maxAmountPerPayment?: AtomicAmount;
}

/**
 * Client spend controls (enforced before policies).
 * Network scoping is scheme registration, not a control here.
 *
 * By default only assets `findDefaultAsset` recognizes are allowed, capped at
 * {@link DEFAULT_MAX_AMOUNT_PER_PAYMENT}. Pass `spendControls: false` to disable
 * all spend controls (any asset, no caps).
 */
export interface SpendControls {
  /**
   * Per-payment USD cap on assets `findDefaultAsset` recognizes.
   * `false` disables. Override per asset with `allowedAssets[].maxAmountPerPayment`.
   *
   * @default "$1"
   */
  maxAmountPerPayment?: Money | false;
  /**
   * Opt-in non-default assets.
   * - omit: default assets only
   * - `true`: allow any asset (USD cap still applies to defaults)
   * - list: defaults plus listed entries; optional integer atomic `maxAmountPerPayment` per entry
   */
  allowedAssets?: true | SpendControlAsset[];
}

type SpendCapRejection =
  | { kind: "none" }
  | { kind: "asset_cap" }
  | { kind: "usd_cap"; symbol?: string };

/**
 * Returns whether `amount` is an integer atomic string.
 *
 * @param amount - Amount to test
 * @returns True when the value is all digits
 */
function isAtomicAmount(amount: string): boolean {
  return /^\d+$/.test(amount);
}

/**
 * Finds the matching `allowedAssets` entry for a requirement.
 *
 * @param controls - Active spend controls
 * @param requirement - Payment requirement
 * @param defaultAsset - Default-asset lookup result
 * @returns Matching entry, if any
 */
function findSpendControlAssetEntry(
  controls: SpendControls,
  requirement: Pick<PaymentRequirements, "network" | "asset">,
  defaultAsset: DefaultAsset | undefined,
): SpendControlAsset | undefined {
  if (controls.allowedAssets === true) {
    return undefined;
  }
  return controls.allowedAssets?.find(entry => {
    if (!networkMatchesPattern(entry.network, requirement.network)) {
      return false;
    }
    if (entry.asset.toLowerCase() === requirement.asset.toLowerCase()) {
      return true;
    }
    return (
      defaultAsset != null && defaultAsset.symbol.toLowerCase() === entry.asset.toLowerCase()
    );
  });
}

type ResolvedSpendCap =
  | { kind: "uncapped" }
  | { kind: "asset_cap"; cap: string }
  | { kind: "usd_cap"; cap: string; usdLimit: Money };

/**
 * Resolves the spend cap decision for a single payment requirement.
 *
 * @param controls - Client spend controls
 * @param requirement - Payment requirement
 * @param defaultAsset - Default-asset lookup result
 * @returns Discriminated spend cap decision
 */
function resolveSpendCap(
  controls: SpendControls | false,
  requirement: Pick<PaymentRequirements, "network" | "asset">,
  defaultAsset: DefaultAsset | undefined,
): ResolvedSpendCap {
  if (controls === false) {
    return { kind: "uncapped" };
  }

  const assetEntry = findSpendControlAssetEntry(controls, requirement, defaultAsset);
  if (assetEntry?.maxAmountPerPayment != null) {
    if (!isAtomicAmount(assetEntry.maxAmountPerPayment)) {
      throw new Error(
        `spendControls.allowedAssets[].maxAmountPerPayment must be an integer atomic amount, not a dollar value; got ${JSON.stringify(assetEntry.maxAmountPerPayment)}`,
      );
    }
    return { kind: "asset_cap", cap: assetEntry.maxAmountPerPayment };
  }

  if (!defaultAsset || controls.maxAmountPerPayment === false) {
    return { kind: "uncapped" };
  }

  const usdLimit = controls.maxAmountPerPayment ?? DEFAULT_MAX_AMOUNT_PER_PAYMENT;
  return {
    kind: "usd_cap",
    cap: convertToTokenAmount(parseMoney(usdLimit).amount, defaultAsset.decimals),
    usdLimit,
  };
}

/**
 * Resolves the atomic spend cap for filtering and payload context.
 *
 * @param controls - Client spend controls
 * @param requirement - Payment requirement
 * @param defaultAsset - Default-asset lookup result
 * @returns Atomic cap, or undefined when uncapped
 */
function resolveAtomicSpendCap(
  controls: SpendControls | false,
  requirement: Pick<PaymentRequirements, "network" | "asset">,
  defaultAsset: DefaultAsset | undefined,
): string | undefined {
  const resolved = resolveSpendCap(controls, requirement, defaultAsset);
  return resolved.kind === "uncapped" ? undefined : resolved.cap;
}

/**
 * Configuration for registering a payment scheme with a specific network.
 * Discriminated by `x402Version` so V1 schemes pair with `SchemeNetworkClientV1`
 * and V2 schemes pair with `SchemeNetworkClient`.
 */
export type SchemeRegistration =
  | {
      /**
       * The CAIP-2 network identifier (e.g., 'eip155:8453', 'solana:mainnet')
       */
      network: Network;

      /**
       * The V2 scheme client implementation for this network
       */
      client: SchemeNetworkClient;

      /**
       * The x402 protocol version to use for this scheme
       *
       * @default 2
       */
      x402Version?: 2;
    }
  | {
      /**
       * The V1 network identifier (e.g., 'base-sepolia', 'solana-devnet')
       */
      network: string;

      /**
       * The V1 scheme client implementation for this network
       */
      client: SchemeNetworkClientV1;

      /**
       * Protocol version 1
       */
      x402Version: 1;
    };

/**
 * Configuration options for the fetch wrapper
 */
export interface x402ClientConfig {
  /**
   * Array of scheme registrations defining which payment methods are supported
   */
  schemes: SchemeRegistration[];

  /**
   * Policies to apply to the client
   */
  policies?: PaymentPolicy[];

  /**
   * Spend controls; default is default assets only + {@link DEFAULT_MAX_AMOUNT_PER_PAYMENT}.
   * Pass `false` to disable all spend controls (any asset, no caps).
   */
  spendControls?: SpendControls | false;

  /**
   * Custom payment requirements selector function
   * If not provided, uses the default selector (first available option)
   */
  paymentRequirementsSelector?: SelectPaymentRequirements;
}

/**
 * Core client for managing x402 payment schemes and creating payment payloads.
 *
 * Handles registration of payment schemes, policy-based filtering of payment requirements,
 * and creation of payment payloads based on server requirements.
 */
export class x402Client {
  private readonly paymentRequirementsSelector: SelectPaymentRequirements;
  private readonly registeredClientSchemesV2: Map<string, Map<string, SchemeNetworkClient>> =
    new Map();
  private readonly registeredClientSchemesV1: Map<string, Map<string, SchemeNetworkClientV1>> =
    new Map();
  private readonly schemeClientHookAdapters: Map<
    X402Version,
    Map<string, Map<string, ClientHookAdapterHandles>>
  > = new Map();
  private readonly policies: PaymentPolicy[] = [];
  private readonly registeredExtensions: Map<string, ClientExtension> = new Map();
  private spendControls: SpendControls | false = {};

  private beforePaymentCreationHooks: BeforePaymentCreationHook[] = [];
  private afterPaymentCreationHooks: AfterPaymentCreationHook[] = [];
  private onPaymentCreationFailureHooks: OnPaymentCreationFailureHook[] = [];
  private paymentResponseHooks: OnPaymentResponseHook[] = [];

  /**
   * Creates a new x402Client instance.
   *
   * @param paymentRequirementsSelector - Function to select payment requirements from available options
   */
  constructor(paymentRequirementsSelector?: SelectPaymentRequirements) {
    this.paymentRequirementsSelector =
      paymentRequirementsSelector || ((_x402Version, accepts) => accepts[0]);
  }

  /**
   * Creates a new x402Client instance from a configuration object.
   *
   * @param config - The client configuration including schemes, policies, and payment requirements selector
   * @returns A configured x402Client instance
   */
  static fromConfig(config: x402ClientConfig): x402Client {
    const client = new x402Client(config.paymentRequirementsSelector);
    config.schemes.forEach(scheme => {
      if (scheme.x402Version === 1) {
        client.registerV1(scheme.network, scheme.client);
      } else {
        client.register(scheme.network, scheme.client);
      }
    });
    config.policies?.forEach(policy => {
      client.registerPolicy(policy);
    });
    if (config.spendControls !== undefined) {
      client.setSpendControls(config.spendControls);
    }
    return client;
  }

  /**
   * Registers a scheme client for the current x402 version (v2).
   *
   * @param network - The network to register the client for
   * @param client - The scheme network client to register
   * @returns The x402Client instance for chaining
   */
  register(network: Network, client: SchemeNetworkClient): x402Client {
    this._registerScheme(this.registeredClientSchemesV2, 2, network, client);
    return this;
  }

  /**
   * Registers a scheme client for x402 version 1.
   *
   * @param network - The v1 network identifier (e.g., 'base-sepolia', 'solana-devnet')
   * @param client - The V1 scheme network client to register
   * @returns The x402Client instance for chaining
   */
  registerV1(network: string, client: SchemeNetworkClientV1): x402Client {
    this._registerScheme(this.registeredClientSchemesV1, 1, network as Network, client);
    return this;
  }

  /**
   * Registers a policy to filter or transform payment requirements.
   *
   * Policies are applied in order after filtering by registered schemes
   * and before the selector chooses the final payment requirement.
   *
   * @param policy - Function to filter/transform payment requirements
   * @returns The x402Client instance for chaining
   */
  registerPolicy(policy: PaymentPolicy): x402Client {
    this.policies.push(policy);
    return this;
  }

  /**
   * Replace spend controls. Pass `false` to disable all spend controls.
   * When an object is passed, omitted `maxAmountPerPayment` still defaults to
   * {@link DEFAULT_MAX_AMOUNT_PER_PAYMENT}.
   *
   * @param controls - Spend control configuration, or `false` to disable
   * @returns This client for chaining
   */
  setSpendControls(controls: SpendControls | false): x402Client {
    this.spendControls = controls;
    return this;
  }

  /**
   * Registers a client extension that can enrich payment payloads.
   *
   * Extensions are invoked after the scheme creates the base payload and the
   * payload is wrapped with extensions/resource/accepted data. Every registered
   * extension's `enrichPaymentPayload` hook is called to modify the payload.
   * Server-declared fields are preserved via merge after enrichment.
   *
   * @param extension - The client extension to register
   * @returns The x402Client instance for chaining
   */
  registerExtension(extension: ClientExtension): x402Client {
    this.registeredExtensions.set(extension.key, extension);
    return this;
  }

  /**
   * Get all registered client extensions.
   *
   * @returns Array of registered extensions
   */
  getExtensions(): ClientExtension[] {
    return Array.from(this.registeredExtensions.values());
  }

  /**
   * Register a hook to execute before payment payload creation.
   * Can abort creation by returning { abort: true, reason: string }
   *
   * @param hook - The hook function to register
   * @returns The x402Client instance for chaining
   */
  onBeforePaymentCreation(hook: BeforePaymentCreationHook): x402Client {
    this.beforePaymentCreationHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute after successful payment payload creation.
   *
   * @param hook - The hook function to register
   * @returns The x402Client instance for chaining
   */
  onAfterPaymentCreation(hook: AfterPaymentCreationHook): x402Client {
    this.afterPaymentCreationHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute when payment payload creation fails.
   * Can recover from failure by returning { recovered: true, payload: PaymentPayload }
   *
   * @param hook - The hook function to register
   * @returns The x402Client instance for chaining
   */
  onPaymentCreationFailure(hook: OnPaymentCreationFailureHook): x402Client {
    this.onPaymentCreationFailureHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute after a paid request completes.
   * Can signal recovery by returning { recovered: true }, causing the transport to retry.
   *
   * @param hook - The hook function to register
   * @returns The x402Client instance for chaining
   */
  onPaymentResponse(hook: OnPaymentResponseHook): x402Client {
    this.paymentResponseHooks.push(hook);
    return this;
  }

  /**
   * Fires all registered payment response hooks in order.
   * Returns `{ recovered: true }` if any hook signals recovery (first wins).
   *
   * @param ctx - The payment response context
   * @returns Recovery signal or undefined
   */
  async handlePaymentResponse(
    ctx: PaymentResponseContext,
  ): Promise<{ recovered: true } | undefined> {
    const declaredExtensions =
      ctx.outcome === "payment_required"
        ? (ctx.paymentRequired.extensions ?? ctx.paymentPayload.extensions)
        : ctx.paymentPayload.extensions;

    for (const hook of this.getLabeledHooks(
      "onPaymentResponse",
      ctx.paymentPayload.x402Version,
      ctx.requirements,
      declaredExtensions,
    )) {
      const result = await hook(ctx);
      if (result && "recovered" in result && result.recovered) {
        return { recovered: true };
      }
    }
    return undefined;
  }

  /**
   * Creates a V2 payment payload based on a V2 PaymentRequired response.
   *
   * @param paymentRequired - The V2 PaymentRequired response from the server
   * @returns Promise resolving to the complete V2 payment payload
   */
  createPaymentPayload(paymentRequired: PaymentRequiredV2): Promise<PaymentPayloadV2>;
  /**
   * Creates a V1 payment payload based on a V1 PaymentRequired response.
   *
   * @param paymentRequired - The V1 PaymentRequired response from the server
   * @returns Promise resolving to the complete V1 payment payload
   */
  createPaymentPayload(paymentRequired: PaymentRequiredV1): Promise<PaymentPayloadV1>;
  /**
   * Creates a payment payload matching the protocol version of the PaymentRequired response.
   *
   * @param paymentRequired - The PaymentRequired response from the server (V1 or V2)
   * @returns Promise resolving to the complete payment payload
   */
  createPaymentPayload(paymentRequired: PaymentRequired): Promise<PaymentPayload>;
  /**
   * Creates a payment payload based on a PaymentRequired response.
   *
   * Automatically extracts x402Version, resource, and extensions from the PaymentRequired
   * response and constructs a complete PaymentPayload with the accepted requirements.
   *
   * @param paymentRequired - The PaymentRequired response from the server
   * @returns Promise resolving to the complete payment payload
   */
  async createPaymentPayload(paymentRequired: PaymentRequired): Promise<PaymentPayload> {
    switch (paymentRequired.x402Version) {
      case 2:
        return this.createPaymentPayloadV2(paymentRequired);
      case 1:
        return this.createPaymentPayloadV1(paymentRequired);
      default: {
        const _exhaustive: never = paymentRequired;
        throw new Error(
          `No client registered for x402 version: ${String((_exhaustive as { x402Version: unknown }).x402Version)}`,
        );
      }
    }
  }

  /**
   * Creates a V2 payment payload with full extension merging and hooks.
   *
   * @param paymentRequired - V2 PaymentRequired response
   * @returns Complete V2 PaymentPayload
   */
  private async createPaymentPayloadV2(paymentRequired: PaymentRequiredV2): Promise<PaymentPayloadV2> {
    if (this.registeredClientSchemesV2.size === 0) {
      throw new Error("No client registered for x402 version: 2");
    }

    const requirements = this.selectPaymentRequirements(
      2,
      paymentRequired.accepts,
      this.registeredClientSchemesV2,
    );

    const context: PaymentCreationContext = {
      paymentRequired,
      selectedRequirements: requirements,
    };

    for (const hook of this.getLabeledHooks(
      "beforePaymentCreation",
      2,
      requirements,
      paymentRequired.extensions,
    )) {
      const result = await hook(context);
      if (result && "abort" in result && result.abort) {
        throw new Error(`Payment creation aborted: ${result.reason}`);
      }
    }

    try {
      const schemeNetworkClient = findByNetworkAndScheme(
        this.registeredClientSchemesV2,
        requirements.scheme,
        requirements.network,
      );
      if (!schemeNetworkClient) {
        throw new Error(
          `No client registered for scheme: ${requirements.scheme} and network: ${requirements.network}`,
        );
      }

      const partialPayload = await schemeNetworkClient.createPaymentPayload(2, requirements, {
        extensions: paymentRequired.extensions,
        maxAmountPerPayment: resolveAtomicSpendCap(
          this.spendControls,
          requirements,
          schemeNetworkClient.findDefaultAsset?.(requirements.asset, requirements.network),
        ),
      });

      const mergedExtensions = this.mergeExtensions(
        paymentRequired.extensions,
        partialPayload.extensions,
      );

      let paymentPayload: PaymentPayloadV2 = {
        x402Version: partialPayload.x402Version,
        payload: partialPayload.payload,
        extensions: mergedExtensions,
        resource: paymentRequired.resource,
        accepted: requirements,
      };

      paymentPayload = await this.enrichPaymentPayloadWithExtensions(
        paymentPayload,
        paymentRequired,
      );

      const createdContext: PaymentCreatedContext = {
        ...context,
        paymentPayload,
      };

      for (const hook of this.getLabeledHooks(
        "afterPaymentCreation",
        2,
        requirements,
        paymentRequired.extensions,
      )) {
        await hook(createdContext);
      }

      return paymentPayload;
    } catch (error) {
      const failureContext: PaymentCreationFailureContext = {
        ...context,
        error: error as Error,
      };

      for (const hook of this.getLabeledHooks(
        "onPaymentCreationFailure",
        2,
        requirements,
        paymentRequired.extensions,
      )) {
        const result = await hook(failureContext);
        if (result && "recovered" in result && result.recovered) {
          return result.payload as PaymentPayloadV2;
        }
      }

      throw error;
    }
  }

  /**
   * Creates a V1 payment payload with spend controls, policies, and hooks.
   *
   * @param paymentRequired - V1 PaymentRequired response
   * @returns Complete V1 PaymentPayload
   */
  private async createPaymentPayloadV1(
    paymentRequired: PaymentRequiredV1,
  ): Promise<PaymentPayloadV1> {
    if (this.registeredClientSchemesV1.size === 0) {
      throw new Error("No client registered for x402 version: 1");
    }

    const requirements = this.selectPaymentRequirements(
      1,
      paymentRequired.accepts,
      this.registeredClientSchemesV1,
    );

    const context: PaymentCreationContext = {
      paymentRequired,
      selectedRequirements: requirements,
    };

    for (const hook of this.getLabeledHooks("beforePaymentCreation", 1, requirements)) {
      const result = await hook(context);
      if (result && "abort" in result && result.abort) {
        throw new Error(`Payment creation aborted: ${result.reason}`);
      }
    }

    try {
      const schemeNetworkClient = findByNetworkAndScheme(
        this.registeredClientSchemesV1,
        requirements.scheme,
        requirements.network,
      );
      if (!schemeNetworkClient) {
        throw new Error(
          `No client registered for scheme: ${requirements.scheme} and network: ${requirements.network}`,
        );
      }

      const paymentPayload = await schemeNetworkClient.createPaymentPayload(1, requirements, {
        maxAmountPerPayment: resolveAtomicSpendCap(
          this.spendControls,
          requirements,
          schemeNetworkClient.findDefaultAsset?.(requirements.asset, requirements.network),
        ),
      });

      const createdContext: PaymentCreatedContext = {
        ...context,
        paymentPayload,
      };

      for (const hook of this.getLabeledHooks("afterPaymentCreation", 1, requirements)) {
        await hook(createdContext);
      }

      return paymentPayload;
    } catch (error) {
      const failureContext: PaymentCreationFailureContext = {
        ...context,
        error: error as Error,
      };

      for (const hook of this.getLabeledHooks("onPaymentCreationFailure", 1, requirements)) {
        const result = await hook(failureContext);
        if (result && "recovered" in result && result.recovered) {
          return result.payload as PaymentPayloadV1;
        }
      }

      throw error;
    }
  }

  /**
   * Merges server-declared extensions with client extension echoes.
   * Client extension data may add fields, but server-declared fields remain intact.
   * For fields listed in `ADDITIVE_ARRAY_INFO_FIELDS` (e.g. builder-code `s`), a
   * conflicting array is concatenated with client entries first (so a downstream
   * length cap trims server entries rather than the client's) and duplicates
   * removed; a scalar on either side is treated as a single-element array. Every
   * other conflicting array keeps the server's value, same as any other scalar.
   *
   * @param serverExtensions - Extensions declared by the server in the 402 response
   * @param clientExtensions - Extensions provided by the client or scheme
   * @returns The merged extensions object, or undefined if both inputs are undefined
   */
  private mergeExtensions(
    serverExtensions?: Record<string, unknown>,
    clientExtensions?: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    if (!clientExtensions) return serverExtensions;
    if (!serverExtensions) return clientExtensions;

    const merged = { ...serverExtensions };
    for (const [key, clientValue] of Object.entries(clientExtensions)) {
      const serverValue = merged[key];
      if (
        serverValue === null ||
        typeof serverValue !== "object" ||
        Array.isArray(serverValue) ||
        clientValue === null ||
        typeof clientValue !== "object" ||
        Array.isArray(clientValue)
      ) {
        merged[key] = clientValue;
        continue;
      }

      const serverRecord = serverValue as Record<string, unknown>;
      const clientRecord = clientValue as Record<string, unknown>;
      const additiveFields = ADDITIVE_ARRAY_INFO_FIELDS[key];
      const extensionValue = { ...serverRecord };
      const pending = [{ target: extensionValue, source: clientRecord }];
      for (const item of pending) {
        for (const [fieldKey, clientFieldValue] of Object.entries(item.source)) {
          const serverFieldValue = item.target[fieldKey];
          if (
            serverFieldValue !== null &&
            typeof serverFieldValue === "object" &&
            !Array.isArray(serverFieldValue) &&
            clientFieldValue !== null &&
            typeof clientFieldValue === "object" &&
            !Array.isArray(clientFieldValue)
          ) {
            const nestedValue = { ...(serverFieldValue as Record<string, unknown>) };
            item.target[fieldKey] = nestedValue;
            pending.push({
              target: nestedValue,
              source: clientFieldValue as Record<string, unknown>,
            });
            continue;
          }

          if (
            additiveFields?.has(fieldKey) &&
            (Array.isArray(serverFieldValue) || Array.isArray(clientFieldValue))
          ) {
            const serverArray = toComparableArray(serverFieldValue);
            const clientArray = toComparableArray(clientFieldValue);
            if (serverArray && clientArray) {
              item.target[fieldKey] = mergeArraysUnique(clientArray, serverArray);
              continue;
            }
          }

          if (!Object.prototype.hasOwnProperty.call(item.target, fieldKey)) {
            item.target[fieldKey] = clientFieldValue;
          }
        }
      }

      merged[key] = extensionValue;
    }
    return merged;
  }

  /**
   * Enriches a payment payload by calling registered extension hooks.
   * Invokes enrichPaymentPayload for every registered extension, then merges
   * server-declared extension fields back into the result.
   *
   * @param paymentPayload - The payment payload to enrich with extension data
   * @param paymentRequired - The PaymentRequired response containing extension declarations
   * @returns The enriched payment payload with extension data applied
   */
  private async enrichPaymentPayloadWithExtensions(
    paymentPayload: PaymentPayloadV2,
    paymentRequired: PaymentRequiredV2,
  ): Promise<PaymentPayloadV2> {
    if (this.registeredExtensions.size === 0) {
      return paymentPayload;
    }

    let enriched = paymentPayload;
    for (const [, extension] of this.registeredExtensions) {
      if (extension.enrichPaymentPayload) {
        enriched = await extension.enrichPaymentPayload(enriched, paymentRequired);
      }
    }

    return {
      ...enriched,
      extensions: this.mergeExtensions(paymentRequired.extensions, enriched.extensions),
    };
  }

  /**
   * Selects appropriate payment requirements based on registered clients and policies.
   *
   * Selection process:
   * 1. Filter by registered schemes (network + scheme support)
   * 2. Drop accepts with unrecognized `extra.paymentFlow`
   * 3. Drop accepts whose `asset` is not a non-empty string
   * 4. Enforce spend controls (allowlist, per-asset caps, USD cap on default assets)
   * 5. Apply all registered policies in order
   * 6. Prefer authorization (omit or explicit) over upfront/escrow when both remain
   * 7. Use selector to choose final requirement
   *
   * @param version - The x402 protocol version
   * @param paymentRequirements - Array of available payment requirements
   * @param clientSchemesByNetwork - Registered clients for this version
   * @returns The selected payment requirements
   */
  private selectPaymentRequirements<
    TReq extends PaymentRequirements,
    TClient extends SchemeNetworkClient | SchemeNetworkClientV1,
  >(
    version: X402Version,
    paymentRequirements: TReq[],
    clientSchemesByNetwork: Map<string, Map<string, TClient>>,
  ): TReq {
    // Step 1: Filter by registered schemes
    const supportedPaymentRequirements = paymentRequirements.filter(requirement => {
      return !!findByNetworkAndScheme(
        clientSchemesByNetwork,
        requirement.scheme,
        requirement.network,
      );
    });

    if (supportedPaymentRequirements.length === 0) {
      const registeredVersions: X402Version[] = [];
      if (this.registeredClientSchemesV2.size > 0) registeredVersions.push(2);
      if (this.registeredClientSchemesV1.size > 0) registeredVersions.push(1);
      throw new Error(
        `No network/scheme registered for x402 version: ${version} which comply with the payment requirements. ${JSON.stringify(
          {
            x402Version: version,
            paymentRequirements,
            x402Versions: registeredVersions,
            networks: Array.from(clientSchemesByNetwork.keys()),
            schemes: Array.from(clientSchemesByNetwork.values())
              .map(schemes => Array.from(schemes.keys()))
              .flat(),
          },
        )}`,
      );
    }

    // Step 2: Drop unrecognized paymentFlow values
    const recognizedFlowRequirements = supportedPaymentRequirements.filter(requirement => {
      const flow = requirement.extra?.paymentFlow;
      return (
        flow == null || flow === "authorization" || flow === "upfront" || flow === "escrow"
      );
    });
    if (recognizedFlowRequirements.length === 0) {
      throw new Error(
        `No payment requirements with a recognized paymentFlow for x402 version: ${version}`,
      );
    }

    // Step 3: Drop accepts whose asset is not a non-empty string
    const assetRequirements = recognizedFlowRequirements.filter(
      requirement => typeof requirement.asset === "string" && requirement.asset.length > 0,
    );
    if (assetRequirements.length === 0) {
      throw new Error(`Payment requirement is missing asset for x402 version: ${version}`);
    }

    // Step 4: Enforce spend controls
    let filteredRequirements = this.applySpendControls(
      version,
      assetRequirements,
      clientSchemesByNetwork,
    );

    // Step 5: Apply all policies in order
    for (const policy of this.policies) {
      filteredRequirements = policy(
        version,
        filteredRequirements as unknown as PaymentRequirementsV2[],
      ) as unknown as TReq[];

      if (filteredRequirements.length === 0) {
        throw new Error(
          `All payment requirements were filtered out by policies for x402 version: ${version}`,
        );
      }
    }

    // Step 6: Prefer authorization when both post- and pre-handler flows remain
    const authorizationAccepts = filteredRequirements.filter(
      requirement =>
        requirement.extra?.paymentFlow == null ||
        requirement.extra?.paymentFlow === "authorization",
    );
    if (authorizationAccepts.length > 0) {
      filteredRequirements = authorizationAccepts;
    }

    // Step 7: Use selector to choose final requirement
    return this.paymentRequirementsSelector(
      version,
      filteredRequirements as unknown as PaymentRequirementsV2[],
    ) as unknown as TReq;
  }

  /**
   * Filter by spend controls (default-asset allowlist → opt-in assets → caps).
   * Keeps any accept that fits so a mixed offer can still pay the affordable option.
   *
   * @param version - Protocol version (v1 uses `maxAmountRequired`)
   * @param requirements - Post scheme/flow filter
   * @param clientSchemesByNetwork - Registered clients for this version
   * @returns Requirements that pass spend controls
   */
  private applySpendControls<
    TReq extends PaymentRequirements,
    TClient extends SchemeNetworkClient | SchemeNetworkClientV1,
  >(
    version: X402Version,
    requirements: TReq[],
    clientSchemesByNetwork: Map<string, Map<string, TClient>>,
  ): TReq[] {
    const controls = this.spendControls;
    if (controls === false) {
      return requirements;
    }

    const rawAmountOf = (requirement: TReq): string =>
      version === 1
        ? (requirement as PaymentRequirementsV1).maxAmountRequired
        : (requirement as PaymentRequirementsV2).amount;
    const schemeFor = (requirement: TReq) =>
      findByNetworkAndScheme(clientSchemesByNetwork, requirement.scheme, requirement.network);
    const defaultAssetFor = (requirement: TReq) =>
      schemeFor(requirement)?.findDefaultAsset?.(requirement.asset, requirement.network);
    const findAssetEntry = (requirement: TReq) =>
      findSpendControlAssetEntry(controls, requirement, defaultAssetFor(requirement));
    const allowAnyAsset = controls.allowedAssets === true;

    let filtered = allowAnyAsset
      ? requirements
      : requirements.filter(requirement => {
          if (defaultAssetFor(requirement) != null) {
            return true;
          }
          return findAssetEntry(requirement) != null;
        });
    if (filtered.length === 0) {
      throw new Error(
        `All payment requirements were rejected by spendControls: only default assets ` +
          `or entries in spendControls.allowedAssets are allowed. Add an allowedAssets ` +
          `entry for non-default tokens, set allowedAssets: true, or set spendControls: false.`,
      );
    }

    const usdLimit =
      controls.maxAmountPerPayment === false
        ? false
        : (controls.maxAmountPerPayment ?? DEFAULT_MAX_AMOUNT_PER_PAYMENT);

    const beforeAmountCaps = filtered;
    let rejection: SpendCapRejection = { kind: "none" };
    const afterAmountCaps: TReq[] = [];

    for (const requirement of beforeAmountCaps) {
      const defaultAsset = defaultAssetFor(requirement);
      const resolvedCap = resolveSpendCap(controls, requirement, defaultAsset);
      if (resolvedCap.kind === "uncapped") {
        afterAmountCaps.push(requirement);
        continue;
      }

      const rawAmount = rawAmountOf(requirement);
      if (!isAtomicAmount(rawAmount)) {
        if (resolvedCap.kind === "asset_cap") {
          if (rejection.kind !== "usd_cap") {
            rejection = { kind: "asset_cap" };
          }
          continue;
        }
        // Decimal ledger value (e.g. XRPL IOU "0.01") — 1:1 USD vs the Money cap.
        const valueScaled = BigInt(convertToTokenAmount(rawAmount, 18));
        const capScaled = BigInt(convertToTokenAmount(parseMoney(resolvedCap.usdLimit).amount, 18));
        if (valueScaled <= capScaled) {
          afterAmountCaps.push(requirement);
        } else {
          rejection = { kind: "usd_cap", symbol: defaultAsset?.symbol };
        }
        continue;
      }

      if (BigInt(rawAmount) <= BigInt(resolvedCap.cap)) {
        afterAmountCaps.push(requirement);
      } else if (resolvedCap.kind === "asset_cap") {
        if (rejection.kind !== "usd_cap") {
          rejection = { kind: "asset_cap" };
        }
      } else {
        rejection = { kind: "usd_cap", symbol: defaultAsset?.symbol };
      }
    }

    filtered = afterAmountCaps;

    if (filtered.length === 0) {
      if (
        rejection.kind === "asset_cap" &&
        beforeAmountCaps.every(requirement => findAssetEntry(requirement)?.maxAmountPerPayment != null)
      ) {
        throw new Error(
          `All payment requirements were rejected by spendControls.allowedAssets maxAmountPerPayment. ` +
            `Raise the per-asset cap, or omit maxAmountPerPayment to allow uncapped ` +
            `(default assets then fall back to the top-level USD cap).`,
        );
      }
      const rejectedUsdSymbol = rejection.kind === "usd_cap" ? rejection.symbol : undefined;
      throw new Error(
        `All payment requirements were rejected by spendControls.maxAmountPerPayment ` +
          `(${String(usdLimit)}${rejectedUsdSymbol ? `, including ${rejectedUsdSymbol}` : ""}). ` +
          `Raise maxAmountPerPayment, set it to false to disable, ` +
          `set allowedAssets[].maxAmountPerPayment for a per-asset atomic cap, ` +
          `or set spendControls: false to disable all spend controls.`,
      );
    }

    return filtered;
  }

  /**
   * Internal method to register a scheme client and its hooks.
   *
   * @param targetMap - Version-specific scheme registry map
   * @param version - The x402 protocol version
   * @param network - The network to register the client for
   * @param client - The scheme network client to register
   */
  private _registerScheme<TClient extends SchemeNetworkClient | SchemeNetworkClientV1>(
    targetMap: Map<string, Map<string, TClient>>,
    version: X402Version,
    network: Network,
    client: TClient,
  ): void {
    if (!targetMap.has(network)) {
      targetMap.set(network, new Map());
    }

    const clientByScheme = targetMap.get(network)!;
    clientByScheme.set(client.scheme, client);

    if (!this.schemeClientHookAdapters.has(version)) {
      this.schemeClientHookAdapters.set(version, new Map());
    }
    const adaptersByNetwork = this.schemeClientHookAdapters.get(version)!;
    if (!adaptersByNetwork.has(network)) {
      adaptersByNetwork.set(network, new Map());
    }

    const adaptersByScheme = adaptersByNetwork.get(network)!;
    const hooks = client.schemeHooks;
    if (!hooks) {
      adaptersByScheme.delete(client.scheme);
      return;
    }

    const handles: ClientHookAdapterHandles = {};
    if (hooks.onBeforePaymentCreation) {
      handles.beforePaymentCreation = hooks.onBeforePaymentCreation;
    }
    if (hooks.onAfterPaymentCreation) {
      handles.afterPaymentCreation = hooks.onAfterPaymentCreation;
    }
    if (hooks.onPaymentCreationFailure) {
      handles.onPaymentCreationFailure = hooks.onPaymentCreationFailure;
    }
    if (hooks.onPaymentResponse) {
      handles.onPaymentResponse = hooks.onPaymentResponse;
    }

    if (Object.keys(handles).length > 0) {
      adaptersByScheme.set(client.scheme, handles);
    } else {
      adaptersByScheme.delete(client.scheme);
    }
  }

  /**
   * Returns manual hooks followed by the selected scheme hook and declared extension hooks.
   *
   * @param phase - Hook slot to collect
   * @param version - Protocol version for the selected requirement
   * @param requirements - Selected payment requirement
   * @param declaredExtensions - Extension declarations that scope extension hooks
   * @returns Hooks in invocation order
   */
  private getLabeledHooks<P extends ClientHookPhase>(
    phase: P,
    version: X402Version,
    requirements: Pick<PaymentRequirements, "scheme" | "network">,
    declaredExtensions?: Record<string, unknown>,
  ): Array<NonNullable<ClientHookAdapterHandles[P]>> {
    let manual: Array<NonNullable<ClientHookAdapterHandles[P]>>;
    switch (phase) {
      case "beforePaymentCreation":
        manual = this.beforePaymentCreationHooks as Array<
          NonNullable<ClientHookAdapterHandles[P]>
        >;
        break;
      case "afterPaymentCreation":
        manual = this.afterPaymentCreationHooks as Array<
          NonNullable<ClientHookAdapterHandles[P]>
        >;
        break;
      case "onPaymentCreationFailure":
        manual = this.onPaymentCreationFailureHooks as Array<
          NonNullable<ClientHookAdapterHandles[P]>
        >;
        break;
      case "onPaymentResponse":
        manual = this.paymentResponseHooks as Array<NonNullable<ClientHookAdapterHandles[P]>>;
        break;
      /* v8 ignore start */
      default: {
        const _exhaustive: never = phase;
        return _exhaustive;
      }
      /* v8 ignore stop */
    }

    const out: Array<NonNullable<ClientHookAdapterHandles[P]>> = [...manual];
    const adaptersByNetwork = this.schemeClientHookAdapters.get(version);
    const schemeAdapter = adaptersByNetwork
      ? findByNetworkAndScheme(adaptersByNetwork, requirements.scheme, requirements.network)
      : undefined;
    const hook = schemeAdapter?.[phase];
    if (hook !== undefined) {
      out.push(hook);
    }
    if (!declaredExtensions) {
      return out;
    }

    const extensionHookKey = this.getClientExtensionHookKey(phase);
    for (const [extensionKey, extension] of this.registeredExtensions) {
      if (!(extensionKey in declaredExtensions)) continue;

      const extensionHook = extension.hooks?.[extensionHookKey];
      if (!extensionHook) continue;

      type HookFn = NonNullable<ClientHookAdapterHandles[P]>;
      type HookContext = Parameters<HookFn>[0];
      out.push((async (ctx: HookContext) => {
        return (
          extensionHook as (declaration: unknown, context: HookContext) => ReturnType<HookFn>
        )(declaredExtensions[extensionKey], ctx);
      }) as HookFn);
    }
    return out;
  }

  /**
   * Maps internal hook phases to extension hook names.
   *
   * @param phase - Internal hook phase
   * @returns Extension hook key for the phase
   */
  private getClientExtensionHookKey<P extends ClientHookPhase>(
    phase: P,
  ): keyof ClientExtensionHooks {
    switch (phase) {
      case "beforePaymentCreation":
        return "onBeforePaymentCreation";
      case "afterPaymentCreation":
        return "onAfterPaymentCreation";
      case "onPaymentCreationFailure":
        return "onPaymentCreationFailure";
      case "onPaymentResponse":
        return "onPaymentResponse";
      /* v8 ignore start */
      default: {
        const _exhaustive: never = phase;
        return _exhaustive;
      }
      /* v8 ignore stop */
    }
  }
}

/**
 * Concatenates two arrays, keeping client entries first (so a downstream length
 * cap trims server entries rather than the client's) and dropping duplicates
 * (deep equality) wherever they occur, including within either input array.
 *
 * @param client - Client-provided array values
 * @param server - Server-declared array values
 * @returns Deduplicated concatenation
 */
function mergeArraysUnique(client: unknown[], server: unknown[]): unknown[] {
  const merged: unknown[] = [];
  for (const item of [...client, ...server]) {
    if (!merged.some(existing => deepEqual(existing, item))) {
      merged.push(item);
    }
  }
  return merged;
}
