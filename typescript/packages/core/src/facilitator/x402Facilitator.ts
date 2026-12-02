import { x402Version } from "..";
import {
  SettleResponse,
  SupportedKind,
  SupportedResponse,
  VerifyResponse,
} from "../types/facilitator";
import { FacilitatorExtension } from "../types/extensions";
import {
  SchemeNetworkFacilitator,
  SchemeNetworkFacilitatorV1,
  FacilitatorContext,
} from "../types/mechanisms";
import {
  PaymentPayload,
  PaymentRequirements,
  PaymentPayloadV2,
  PaymentRequirementsV2,
  X402Version,
} from "../types/payments";
import type { PaymentPayloadV1, PaymentRequirementsV1 } from "../types/v1";
import { Network } from "../types";
import { networkMatchesPattern, type SchemeData } from "../utils";

/** One network, or a tuple of one or more networks. */
export type NetworkInput = Network | readonly [Network, ...Network[]];

/**
 * Facilitator Hook Context Types
 */

export type FacilitatorVerifyContext =
  | {
      x402Version: 2;
      paymentPayload: PaymentPayloadV2;
      requirements: PaymentRequirementsV2;
    }
  | {
      x402Version: 1;
      paymentPayload: PaymentPayloadV1;
      requirements: PaymentRequirementsV1;
    };

export type FacilitatorVerifyResultContext = FacilitatorVerifyContext & {
  result: VerifyResponse;
};

export type FacilitatorVerifyFailureContext = FacilitatorVerifyContext & {
  error: Error;
};

export type FacilitatorSettleContext =
  | {
      x402Version: 2;
      paymentPayload: PaymentPayloadV2;
      requirements: PaymentRequirementsV2;
    }
  | {
      x402Version: 1;
      paymentPayload: PaymentPayloadV1;
      requirements: PaymentRequirementsV1;
    };

export type FacilitatorSettleResultContext = FacilitatorSettleContext & {
  result: SettleResponse;
};

export type FacilitatorSettleFailureContext = FacilitatorSettleContext & {
  error: Error;
};

/**
 * Facilitator Hook Type Definitions
 */

export type FacilitatorBeforeVerifyHook = (
  context: FacilitatorVerifyContext,
) => Promise<void | { abort: true; reason: string; message?: string }>;

export type FacilitatorAfterVerifyHook = (context: FacilitatorVerifyResultContext) => Promise<void>;

export type FacilitatorOnVerifyFailureHook = (
  context: FacilitatorVerifyFailureContext,
) => Promise<void | { recovered: true; result: VerifyResponse }>;

export type FacilitatorBeforeSettleHook = (
  context: FacilitatorSettleContext,
) => Promise<void | { abort: true; reason: string; message?: string }>;

export type FacilitatorAfterSettleHook = (context: FacilitatorSettleResultContext) => Promise<void>;

export type FacilitatorOnSettleFailureHook = (
  context: FacilitatorSettleFailureContext,
) => Promise<void | { recovered: true; result: SettleResponse }>;

/**
 * Facilitator client for the x402 payment protocol.
 * Manages payment scheme registration, verification, and settlement.
 */
export class x402Facilitator {
  private readonly registeredFacilitatorSchemesV2: SchemeData<SchemeNetworkFacilitator>[] = [];
  private readonly registeredFacilitatorSchemesV1: SchemeData<SchemeNetworkFacilitatorV1>[] = [];
  private readonly extensions: Map<string, FacilitatorExtension> = new Map();

  private beforeVerifyHooks: FacilitatorBeforeVerifyHook[] = [];
  private afterVerifyHooks: FacilitatorAfterVerifyHook[] = [];
  private onVerifyFailureHooks: FacilitatorOnVerifyFailureHook[] = [];
  private beforeSettleHooks: FacilitatorBeforeSettleHook[] = [];
  private afterSettleHooks: FacilitatorAfterSettleHook[] = [];
  private onSettleFailureHooks: FacilitatorOnSettleFailureHook[] = [];

  /**
   * Registers a scheme facilitator for the current x402 version.
   * Networks are stored and used for getSupported() - no need to specify them later.
   *
   * @param networks - Single network or non-empty array of networks this facilitator supports
   * @param facilitator - The scheme network facilitator to register
   * @returns The x402Facilitator instance for chaining
   */
  register(networks: NetworkInput, facilitator: SchemeNetworkFacilitator): x402Facilitator {
    const networksArray = this.normalizeNetworks(networks);
    this._registerScheme(this.registeredFacilitatorSchemesV2, networksArray, facilitator);
    return this;
  }

  /**
   * Registers a scheme facilitator for x402 version 1.
   * Networks are stored and used for getSupported() - no need to specify them later.
   *
   * @param networks - Single network or non-empty array of networks this facilitator supports
   * @param facilitator - The V1 scheme network facilitator to register
   * @returns The x402Facilitator instance for chaining
   */
  registerV1(networks: NetworkInput, facilitator: SchemeNetworkFacilitatorV1): x402Facilitator {
    const networksArray = this.normalizeNetworks(networks);
    this._registerScheme(this.registeredFacilitatorSchemesV1, networksArray, facilitator);
    return this;
  }

  /**
   * Registers a protocol extension.
   *
   * @param extension - The extension object to register
   * @returns The x402Facilitator instance for chaining
   */
  registerExtension(extension: FacilitatorExtension): x402Facilitator {
    this.extensions.set(extension.key, extension);
    return this;
  }

  /**
   * Gets the list of registered extension keys.
   *
   * @returns Array of extension key strings
   */
  getExtensions(): string[] {
    return Array.from(this.extensions.keys());
  }

  /**
   * Gets a registered extension by key.
   *
   * @param key - The extension key to look up
   * @returns The extension object, or undefined if not registered
   */
  getExtension<T extends FacilitatorExtension = FacilitatorExtension>(key: string): T | undefined {
    return this.extensions.get(key) as T | undefined;
  }

  /**
   * Register a hook to execute before facilitator payment verification.
   * Can abort verification by returning { abort: true, reason: string, message?: string }
   *
   * @param hook - The hook function to register
   * @returns The x402Facilitator instance for chaining
   */
  onBeforeVerify(hook: FacilitatorBeforeVerifyHook): x402Facilitator {
    this.beforeVerifyHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute after verification returns a result, including
   * `isValid: false`. A thrown verification error uses `onVerifyFailure` instead.
   *
   * @param hook - The hook function to register
   * @returns The x402Facilitator instance for chaining
   */
  onAfterVerify(hook: FacilitatorAfterVerifyHook): x402Facilitator {
    this.afterVerifyHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute when verification throws.
   * It does not run for a result with `isValid: false`. Use `onAfterVerify` for that rejection.
   * Can recover from failure by returning { recovered: true, result: VerifyResponse }
   *
   * @param hook - The hook function to register
   * @returns The x402Facilitator instance for chaining
   */
  onVerifyFailure(hook: FacilitatorOnVerifyFailureHook): x402Facilitator {
    this.onVerifyFailureHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute before facilitator payment settlement.
   * Can abort settlement by returning { abort: true, reason: string, message?: string }
   *
   * @param hook - The hook function to register
   * @returns The x402Facilitator instance for chaining
   */
  onBeforeSettle(hook: FacilitatorBeforeSettleHook): x402Facilitator {
    this.beforeSettleHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute after successful facilitator payment settlement.
   *
   * @param hook - The hook function to register
   * @returns The x402Facilitator instance for chaining
   */
  onAfterSettle(hook: FacilitatorAfterSettleHook): x402Facilitator {
    this.afterSettleHooks.push(hook);
    return this;
  }

  /**
   * Register a hook to execute when facilitator payment settlement fails.
   * Can recover from failure by returning { recovered: true, result: SettleResponse }
   *
   * @param hook - The hook function to register
   * @returns The x402Facilitator instance for chaining
   */
  onSettleFailure(hook: FacilitatorOnSettleFailureHook): x402Facilitator {
    this.onSettleFailureHooks.push(hook);
    return this;
  }

  /**
   * Gets supported payment kinds, extensions, and signers.
   * Uses networks registered during register() calls - no parameters needed.
   * Returns flat array format for backward compatibility with V1 clients.
   *
   * @returns Supported response with kinds as array (with version in each element), extensions, and signers
   */
  getSupported(): SupportedResponse {
    const kinds: SupportedKind[] = [];
    const signersByFamily: Record<string, Set<string>> = {};

    const collectVersion = (
      version: X402Version,
      schemeDataArray: readonly SchemeData<SchemeNetworkFacilitator | SchemeNetworkFacilitatorV1>[],
    ): void => {
      for (const schemeData of schemeDataArray) {
        const { facilitator, networks } = schemeData;
        const scheme = facilitator.scheme;

        for (const network of networks) {
          const extra = facilitator.getExtra(network);
          kinds.push({
            x402Version: version,
            scheme,
            network,
            ...(extra && { extra }),
          });

          const family = facilitator.caipFamily;
          if (!signersByFamily[family]) {
            signersByFamily[family] = new Set();
          }
          facilitator.getSigners(network).forEach(signer => signersByFamily[family].add(signer));
        }
      }
    };

    collectVersion(x402Version, this.registeredFacilitatorSchemesV2);
    collectVersion(1, this.registeredFacilitatorSchemesV1);

    const signers: Record<string, string[]> = {};
    for (const [family, signerSet] of Object.entries(signersByFamily)) {
      signers[family] = Array.from(signerSet);
    }

    return {
      kinds,
      extensions: this.getExtensions(),
      signers,
    };
  }

  /**
   * Verifies a V2 payment payload against V2 requirements.
   *
   * @param paymentPayload - The V2 payment payload to verify
   * @param paymentRequirements - The V2 payment requirements to verify against
   * @returns Promise resolving to the verification response
   */
  verify(
    paymentPayload: PaymentPayloadV2,
    paymentRequirements: PaymentRequirementsV2,
  ): Promise<VerifyResponse>;
  /**
   * Verifies a V1 payment payload against V1 requirements.
   *
   * @param paymentPayload - The V1 payment payload to verify
   * @param paymentRequirements - The V1 payment requirements to verify against
   * @returns Promise resolving to the verification response
   */
  verify(
    paymentPayload: PaymentPayloadV1,
    paymentRequirements: PaymentRequirementsV1,
  ): Promise<VerifyResponse>;
  /**
   * Verifies a payment payload against matching-version requirements.
   *
   * @param paymentPayload - The payment payload to verify
   * @param paymentRequirements - The payment requirements to verify against
   * @returns Promise resolving to the verification response
   */
  async verify(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    const context = this.buildVersionedContext(paymentPayload, paymentRequirements);

    // This is a gate phase, so a throwing hook is deliberately not isolated:
    // verification fails closed instead of skipping the check.
    for (const hook of this.beforeVerifyHooks) {
      const result = await hook(context);
      if (result && "abort" in result && result.abort) {
        return {
          isValid: false,
          invalidReason: result.reason,
          invalidMessage: result.message,
        };
      }
    }

    try {
      const facilitatorContext = this.buildFacilitatorContext();
      let verifyResult: VerifyResponse;
      switch (context.x402Version) {
        case 2: {
          const schemeNetworkFacilitator = this.resolveSchemeNetworkFacilitator(
            this.registeredFacilitatorSchemesV2,
            2,
            context.requirements,
          );
          verifyResult = await schemeNetworkFacilitator.verify(
            context.paymentPayload,
            context.requirements,
            facilitatorContext,
          );
          break;
        }
        case 1: {
          const schemeNetworkFacilitator = this.resolveSchemeNetworkFacilitator(
            this.registeredFacilitatorSchemesV1,
            1,
            context.requirements,
          );
          verifyResult = await schemeNetworkFacilitator.verify(
            context.paymentPayload,
            context.requirements,
            facilitatorContext,
          );
          break;
        }
        /* v8 ignore start */
        default: {
          const _exhaustive: never = context;
          throw new Error(
            `Unsupported x402 version: ${String((_exhaustive as { x402Version: unknown }).x402Version)}`,
          );
        }
        /* v8 ignore stop */
      }

      const resultContext: FacilitatorVerifyResultContext = {
        ...context,
        result: verifyResult,
      };

      for (const hook of this.afterVerifyHooks) {
        try {
          await hook(resultContext);
        } catch (error) {
          this.warnFacilitatorHookFailure("afterVerify", error);
        }
      }

      return verifyResult;
    } catch (error) {
      const failureContext: FacilitatorVerifyFailureContext = {
        ...context,
        error: error as Error,
      };

      for (const hook of this.onVerifyFailureHooks) {
        try {
          const result = await hook(failureContext);
          if (result && "recovered" in result && result.recovered) {
            return result.result;
          }
        } catch (hookError) {
          this.warnFacilitatorHookFailure("onVerifyFailure", hookError);
        }
      }

      throw error;
    }
  }

  /**
   * Settles a V2 payment based on the payload and requirements.
   *
   * @param paymentPayload - The V2 payment payload to settle
   * @param paymentRequirements - The V2 payment requirements for settlement
   * @returns Promise resolving to the settlement response
   */
  settle(
    paymentPayload: PaymentPayloadV2,
    paymentRequirements: PaymentRequirementsV2,
  ): Promise<SettleResponse>;
  /**
   * Settles a V1 payment based on the payload and requirements.
   *
   * @param paymentPayload - The V1 payment payload to settle
   * @param paymentRequirements - The V1 payment requirements for settlement
   * @returns Promise resolving to the settlement response
   */
  settle(
    paymentPayload: PaymentPayloadV1,
    paymentRequirements: PaymentRequirementsV1,
  ): Promise<SettleResponse>;
  /**
   * Settles a payment based on the payload and matching-version requirements.
   *
   * @param paymentPayload - The payment payload to settle
   * @param paymentRequirements - The payment requirements for settlement
   * @returns Promise resolving to the settlement response. A before-hook abort resolves with
   * `success: false`.
   */
  async settle(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    const context = this.buildVersionedContext(paymentPayload, paymentRequirements);

    for (const hook of this.beforeSettleHooks) {
      const result = await hook(context);
      if (result && "abort" in result && result.abort) {
        return {
          success: false,
          errorReason: result.reason,
          errorMessage: result.message,
          transaction: "",
          network: paymentRequirements.network,
        };
      }
    }

    try {
      const facilitatorContext = this.buildFacilitatorContext();
      let settleResult: SettleResponse;
      switch (context.x402Version) {
        case 2: {
          const schemeNetworkFacilitator = this.resolveSchemeNetworkFacilitator(
            this.registeredFacilitatorSchemesV2,
            2,
            context.requirements,
          );
          settleResult = await schemeNetworkFacilitator.settle(
            context.paymentPayload,
            context.requirements,
            facilitatorContext,
          );
          break;
        }
        case 1: {
          const schemeNetworkFacilitator = this.resolveSchemeNetworkFacilitator(
            this.registeredFacilitatorSchemesV1,
            1,
            context.requirements,
          );
          settleResult = await schemeNetworkFacilitator.settle(
            context.paymentPayload,
            context.requirements,
            facilitatorContext,
          );
          break;
        }
        /* v8 ignore start */
        default: {
          const _exhaustive: never = context;
          throw new Error(
            `Unsupported x402 version: ${String((_exhaustive as { x402Version: unknown }).x402Version)}`,
          );
        }
        /* v8 ignore stop */
      }

      const resultContext: FacilitatorSettleResultContext = {
        ...context,
        result: settleResult,
      };

      // Isolate afterSettle hook failures: settlement has already executed
      // onchain, so a throwing observer must not convert a successful settle
      // into an error response (or trigger onSettleFailure hooks).
      for (const hook of this.afterSettleHooks) {
        try {
          await hook(resultContext);
        } catch (error) {
          this.warnFacilitatorHookFailure("afterSettle", error);
        }
      }

      return settleResult;
    } catch (error) {
      const failureContext: FacilitatorSettleFailureContext = {
        ...context,
        error: error as Error,
      };

      for (const hook of this.onSettleFailureHooks) {
        try {
          const result = await hook(failureContext);
          if (result && "recovered" in result && result.recovered) {
            return result.result;
          }
        } catch (hookError) {
          this.warnFacilitatorHookFailure("onSettleFailure", hookError);
        }
      }

      throw error;
    }
  }

  /**
   * Pairs a payload and requirements into a version-correlated hook context.
   *
   * @param paymentPayload - Payment payload (V1 or V2)
   * @param paymentRequirements - Requirements matching the payload version
   * @returns Correlated context union
   */
  private buildVersionedContext(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): FacilitatorVerifyContext {
    switch (paymentPayload.x402Version) {
      case 2:
        return {
          x402Version: 2,
          paymentPayload,
          requirements: paymentRequirements as PaymentRequirementsV2,
        };
      case 1:
        return {
          x402Version: 1,
          paymentPayload,
          requirements: paymentRequirements as PaymentRequirementsV1,
        };
      default: {
        const _exhaustive: never = paymentPayload;
        throw new Error(
          `No facilitator registered for x402 version: ${String((_exhaustive as { x402Version: unknown }).x402Version)}`,
        );
      }
    }
  }

  /**
   * Returns the first facilitator for this version whose scheme matches and whose
   * network is listed or matches that registration's pattern.
   *
   * @param schemeDataArray - Registered schemes for this protocol version
   * @param version - Payment payload version
   * @param requirements - Scheme and network to match
   * @returns The registered facilitator
   */
  private resolveSchemeNetworkFacilitator<
    TFacilitator extends SchemeNetworkFacilitator | SchemeNetworkFacilitatorV1,
  >(
    schemeDataArray: readonly SchemeData<TFacilitator>[],
    version: X402Version,
    requirements: Pick<PaymentRequirements, "scheme" | "network">,
  ): TFacilitator {
    if (schemeDataArray.length === 0) {
      throw new Error(`No facilitator registered for x402 version: ${version}`);
    }

    for (const schemeData of schemeDataArray) {
      if (schemeData.facilitator.scheme !== requirements.scheme) {
        continue;
      }
      if (
        schemeData.networks.has(requirements.network) ||
        networkMatchesPattern(schemeData.pattern, requirements.network)
      ) {
        return schemeData.facilitator;
      }
    }

    throw new Error(
      `No facilitator registered for scheme: ${requirements.scheme} and network: ${requirements.network}`,
    );
  }

  /**
   * Normalizes single or non-empty array network input and guards against empty runtime arrays.
   *
   * @param networks - Single network or non-empty tuple of networks
   * @returns Non-empty tuple of networks
   */
  private normalizeNetworks(networks: NetworkInput): readonly [Network, ...Network[]] {
    const arr = Array.isArray(networks) ? networks : [networks];
    if (arr.length === 0) {
      throw new Error("At least one network must be provided when registering a facilitator");
    }
    return arr as [Network, ...Network[]];
  }

  /**
   * Logs a warning when an advisory lifecycle hook (after* or on*Failure) throws.
   *
   * @param phase - Lifecycle phase whose hook threw
   * @param error - Thrown value or rejection reason
   */
  private warnFacilitatorHookFailure(phase: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[x402] Facilitator ${phase} hook threw: ${detail}`);
  }

  /**
   * Builds a FacilitatorContext from the registered extensions map.
   * Passed to mechanism verify/settle so they can access extension capabilities.
   *
   * @returns A FacilitatorContext backed by this facilitator's registered extensions
   */
  private buildFacilitatorContext(): FacilitatorContext {
    const extensionsMap = this.extensions;
    return {
      getExtension<T extends FacilitatorExtension = FacilitatorExtension>(
        key: string,
      ): T | undefined {
        return extensionsMap.get(key) as T | undefined;
      },
    };
  }

  /**
   * Internal method to register a scheme facilitator.
   *
   * @param schemeDataArray - Target versioned storage array
   * @param networks - Non-empty array of concrete networks this facilitator supports
   * @param facilitator - The scheme network facilitator to register
   */
  private _registerScheme<
    TFacilitator extends SchemeNetworkFacilitator | SchemeNetworkFacilitatorV1,
  >(
    schemeDataArray: SchemeData<TFacilitator>[],
    networks: readonly [Network, ...Network[]],
    facilitator: TFacilitator,
  ): void {
    // One SchemeData entry per CAIP-2 namespace present in `networks`, not
    // one entry for the whole (possibly mixed-namespace) list: a single
    // `pattern` can only ever be a wildcard for ONE namespace at a time
    // (derivePattern's own contract), so a mixed-namespace registration
    // (e.g. ["stellar:testnet", "eip155:8453"]) needs one wildcard per
    // namespace it actually covers, not a single pattern collapsed onto
    // the first network's namespace, which previously provided no
    // wildcard coverage in ANY namespace involved: it just duplicated the
    // exact-match Set's own coverage of that one network. Each entry's
    // `networks` is scoped to its OWN namespace's networks (not the full,
    // possibly mixed-namespace set): every network is still found in its
    // own namespace's entry, so exact matching (checked first in
    // resolveSchemeNetworkFacilitator, before pattern matching) stays
    // correct, and getSupported() no longer walks the same network once
    // per namespace entry and advertises duplicate kinds for it.
    const networksByNamespace = new Map<string, [Network, ...Network[]]>();
    for (const network of networks) {
      const namespace = network.split(":")[0];
      const existing = networksByNamespace.get(namespace);
      if (existing) {
        existing.push(network);
      } else {
        networksByNamespace.set(namespace, [network]);
      }
    }

    for (const namespaceNetworks of networksByNamespace.values()) {
      schemeDataArray.push({
        facilitator,
        networks: new Set(namespaceNetworks),
        pattern: this.derivePattern(namespaceNetworks),
      });
    }
  }

  /**
   * Derives a wildcard pattern from a non-empty array of networks.
   * If all networks share the same namespace, returns wildcard pattern.
   * Otherwise returns the first network for exact matching.
   *
   * @param networks - Non-empty array of networks
   * @returns Derived pattern for matching
   */
  private derivePattern(networks: readonly [Network, ...Network[]]): Network {
    if (networks.length === 1) return networks[0];

    const namespaces = networks.map(n => n.split(":")[0]);
    const uniqueNamespaces = new Set(namespaces);

    if (uniqueNamespaces.size === 1) {
      return `${namespaces[0]}:*` as Network;
    }

    return networks[0];
  }
}
