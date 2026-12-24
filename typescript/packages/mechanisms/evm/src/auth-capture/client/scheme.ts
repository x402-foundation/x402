/**
 * AuthCapture Scheme - Client
 * Builds payment payloads for auth-capture payments.
 *
 * Implements x402's SchemeNetworkClient interface so it can be registered
 * on an x402Client via client.register('eip155:84532', new AuthCaptureEvmScheme(signer)).
 */

import type {
  PaymentPayloadContext,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeNetworkClient,
} from "@x402/core/types";
import type { ClientEvmSigner } from "../../signer";
import { hexToBigInt } from "viem";
import {
  AUTH_CAPTURE_SCHEME,
  DEFAULT_MAX_CAPTURE_WINDOW_SECONDS,
  resolveAuthCaptureDeployment,
} from "../constants";
import {
  computePayerAgnosticPaymentInfoHash,
  deriveBoundSalt,
  extraAddress,
  generateSalt,
  isSaltBindingOn,
  signERC3009,
  signPermit2,
} from "../nonce";
import type { AuthCaptureExtra, Eip3009Payload, PaymentInfoStruct, Permit2Payload } from "../types";
import { findDefaultAsset } from "../../defaultAssets";
import { getEvmChainId } from "../../utils";

/**
 * Client-side policy for {@link AuthCaptureEvmScheme}.
 */
export interface AuthCaptureClientOptions {
  /**
   * Longest `extra.captureDeadline` window, in seconds from now, that the client will sign.
   * A longer window is rejected before signing. Must be a positive integer.
   *
   * @default DEFAULT_MAX_CAPTURE_WINDOW_SECONDS (7 days)
   */
  maxCaptureWindowSeconds?: number;
}

/**
 * Client-side implementation of the auth-capture scheme: derives the canonical
 * payer-agnostic PaymentInfo hash, signs an ERC-3009 ReceiveWithAuthorization
 * (default) or a Permit2 PermitTransferFrom against it, and returns a wire
 * payload the facilitator can settle. Implements `SchemeNetworkClient`.
 */
export class AuthCaptureEvmScheme implements SchemeNetworkClient {
  readonly scheme = AUTH_CAPTURE_SCHEME;
  findDefaultAsset = findDefaultAsset;

  private readonly maxCaptureWindowSeconds: number;

  /**
   * Construct a client-side auth-capture scheme bound to a specific signer.
   *
   * @param signer - Client-side signer that exposes `address` and `signTypedData`.
   * @param options - Optional client policy (see {@link AuthCaptureClientOptions}).
   * @throws If `options.maxCaptureWindowSeconds` is not a positive integer.
   */
  constructor(
    private readonly signer: ClientEvmSigner,
    options?: AuthCaptureClientOptions,
  ) {
    const maxWindow = options?.maxCaptureWindowSeconds ?? DEFAULT_MAX_CAPTURE_WINDOW_SECONDS;
    if (!Number.isSafeInteger(maxWindow) || maxWindow <= 0) {
      throw new Error(
        `maxCaptureWindowSeconds must be a positive integer number of seconds (got ${maxWindow})`,
      );
    }
    this.maxCaptureWindowSeconds = maxWindow;
  }

  /**
   * Build and sign an auth-capture payment payload for the given requirements.
   * Validates all spec-mandated `extra` fields and the asset-transfer method
   * (default `eip3009`, alternative `permit2`), reconstructs the on-chain
   * PaymentInfo struct, computes its payer-agnostic hash, and returns the
   * signed wire payload.
   *
   * @param x402Version - Wire protocol version; only `2` is supported.
   * @param requirements - Resource server's payment requirements (includes scheme `extra`).
   * @param _ - Unused FacilitatorContext (interface compatibility).
   * @returns The signed wire payload tagged with the x402 protocol version.
   * @throws If `x402Version !== 2` or any required `extra` field is missing.
   */
  async createPaymentPayload(
    x402Version: number,
    requirements: PaymentRequirements,
    _?: PaymentPayloadContext,
  ): Promise<PaymentPayloadResult> {
    if (x402Version !== 2) {
      throw new Error(`Unsupported x402Version: ${x402Version}. Only version 2 is supported.`);
    }

    const extra = requirements.extra as unknown as AuthCaptureExtra;

    const assetTransferMethod = extra.assetTransferMethod ?? "eip3009";

    // Only the EIP-3009 signature is bound to the token's EIP-712 domain.
    if (assetTransferMethod !== "permit2") {
      if (!extra.name) {
        throw new Error(
          `EIP-712 domain parameter 'name' is required in payment requirements for asset ${requirements.asset}`,
        );
      }
      if (!extra.version) {
        throw new Error(
          `EIP-712 domain parameter 'version' is required in payment requirements for asset ${requirements.asset}`,
        );
      }
    }
    if (!extra.captureAuthorizer) {
      throw new Error(`'captureAuthorizer' is required in payment requirements extra`);
    }
    if (!extra.feeRecipient) {
      throw new Error(`'feeRecipient' is required in payment requirements extra`);
    }
    if (!Number.isSafeInteger(extra.captureDeadline)) {
      throw new Error(`'captureDeadline' is required in payment requirements extra`);
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    const captureWindowSeconds = extra.captureDeadline - nowSeconds;
    if (captureWindowSeconds > this.maxCaptureWindowSeconds) {
      throw new Error(
        `'captureDeadline' is ${captureWindowSeconds}s from now, exceeding the ` +
          `maximum capture window of ${this.maxCaptureWindowSeconds}s; funds could not be reclaimed ` +
          `until then. Raise maxCaptureWindowSeconds on AuthCaptureEvmScheme to allow it.`,
      );
    }
    if (typeof extra.refundDeadline !== "number") {
      throw new Error(`'refundDeadline' is required in payment requirements extra`);
    }
    if (typeof extra.minFeeBps !== "number") {
      throw new Error(`'minFeeBps' is required in payment requirements extra`);
    }
    if (typeof extra.maxFeeBps !== "number") {
      throw new Error(`'maxFeeBps' is required in payment requirements extra`);
    }
    if (typeof requirements.maxTimeoutSeconds !== "number") {
      throw new Error(
        `'maxTimeoutSeconds' is required in PaymentRequirements (used to derive preApprovalExpiry)`,
      );
    }

    const chainId = getEvmChainId(requirements.network);
    const deployment = resolveAuthCaptureDeployment(extra.authCaptureEscrow);
    if (!deployment) {
      throw new Error(`Invalid authCaptureEscrow in payment requirements extra`);
    }
    const maxAmount = requirements.amount;
    const preApprovalExpiry = nowSeconds + requirements.maxTimeoutSeconds;

    const bindOn = isSaltBindingOn(extra);
    const saltNonce = generateSalt();
    const salt = bindOn
      ? deriveBoundSalt(
          extraAddress(extra.receiverAuthorizer),
          extraAddress(extra.policy),
          saltNonce,
        )
      : saltNonce;

    // Build the canonical PaymentInfo struct (Solidity field names — do not rename).
    const paymentInfo: PaymentInfoStruct = {
      operator: extra.captureAuthorizer,
      payer: this.signer.address,
      receiver: requirements.payTo as `0x${string}`,
      token: requirements.asset as `0x${string}`,
      maxAmount,
      preApprovalExpiry,
      authorizationExpiry: extra.captureDeadline,
      refundExpiry: extra.refundDeadline,
      minFeeBps: extra.minFeeBps,
      maxFeeBps: extra.maxFeeBps,
      feeReceiver: extra.feeRecipient,
      salt,
    };

    // Payer-agnostic PaymentInfo hash — used as ERC-3009 nonce or Permit2 nonce.
    const nonce = computePayerAgnosticPaymentInfoHash(chainId, paymentInfo, deployment.escrow);

    if (assetTransferMethod === "permit2") {
      const permit2Authorization: Permit2Payload["permit2Authorization"] = {
        from: this.signer.address,
        permitted: {
          token: requirements.asset as `0x${string}`,
          amount: maxAmount,
        },
        spender: deployment.permit2Collector,
        nonce: hexToBigInt(nonce).toString(),
        deadline: String(preApprovalExpiry),
      };
      const signature = await signPermit2(this.signer, permit2Authorization, chainId);
      const payload: Permit2Payload = bindOn
        ? { permit2Authorization, signature, salt, saltNonce }
        : { permit2Authorization, signature, salt };
      return { x402Version, payload: payload as unknown as Record<string, unknown> };
    }

    // Default: EIP-3009 ReceiveWithAuthorization to the canonical EIP-3009 token collector.
    const authorization: Eip3009Payload["authorization"] = {
      from: this.signer.address,
      to: deployment.eip3009Collector,
      value: maxAmount,
      validAfter: "0",
      validBefore: String(preApprovalExpiry),
      nonce,
    };
    const signature = await signERC3009(
      this.signer,
      authorization,
      extra,
      requirements.asset as `0x${string}`,
      chainId,
    );
    const payload: Eip3009Payload = bindOn
      ? { authorization, signature, salt, saltNonce }
      : { authorization, signature, salt };
    return { x402Version, payload: payload as unknown as Record<string, unknown> };
  }
}
