import type {
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeNetworkClient,
} from "@x402/core/types";
import { findDefaultAsset } from "../../defaultAssets";
import { NETWORKS } from "../../constants";
import type { ClientTronSigner, ExactTronPayload } from "../../types";
import { buildTypedData } from "../../typedData";
import { normalizeAddress, normalizeSignature } from "../../utils";
import { validateRequirements } from "../../validation";

/** TRON exact client. Initial Permit2 allowance is managed explicitly by the application. */
export class ExactTronScheme implements SchemeNetworkClient {
  readonly scheme = "exact";
  readonly findDefaultAsset = findDefaultAsset;
  /**
   * Bind an application-owned wallet to its canonical TRON network.
   *
   * @param signer - Typed-data wallet adapter.
   */
  constructor(private readonly signer: ClientTronSigner) {}
  /**
   * Create a fresh, recipient-bound authorization without broadcasting.
   *
   * @param x402Version - Protocol version (2).
   * @param requirements - Server-advertised payment terms.
   * @returns Canonical signed payment payload.
   */
  async createPaymentPayload(
    x402Version: number,
    requirements: PaymentRequirements,
  ): Promise<PaymentPayloadResult> {
    if (x402Version !== 2) throw new Error("invalid_x402_version");
    const terms = structuredClone(requirements);
    const method = validateRequirements(terms);
    if (this.signer.network !== terms.network)
      throw new Error("invalid_exact_tron_network_mismatch");
    const nonce =
      "0x" +
      Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), b =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    const expiry = (
      BigInt(Math.floor(Date.now() / 1000)) + BigInt(terms.maxTimeoutSeconds)
    ).toString();
    const from = normalizeAddress(this.signer.address, true);
    const to = normalizeAddress(terms.payTo, true);
    const payload: ExactTronPayload =
      method === "tip3009"
        ? {
            signature: "0x",
            authorization: {
              from,
              to,
              value: terms.amount,
              validAfter: "0",
              validBefore: expiry,
              nonce,
            },
          }
        : {
            signature: "0x",
            permit2Authorization: {
              from,
              permitted: { token: normalizeAddress(terms.asset, true), amount: terms.amount },
              spender: normalizeAddress(NETWORKS[terms.network].proxy),
              nonce: BigInt(nonce).toString(),
              deadline: expiry,
              witness: { to, validAfter: "0" },
            },
          };
    payload.signature = normalizeSignature(
      await this.signer.signTypedData(buildTypedData(payload, terms)),
    );
    return { x402Version, payload: { ...payload } };
  }
}
export type { ClientTronSigner } from "../../types";
