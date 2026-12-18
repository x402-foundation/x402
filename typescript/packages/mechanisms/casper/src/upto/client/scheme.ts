import type {
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeNetworkClient,
} from "@x402/core/types";
import { SCHEME_UPTO } from "../../constants";
import { findDefaultAsset } from "../../defaultAssets";
import { buildUptoPermit2Digest } from "../../permit2";
import {
  getUptoContracts,
  type ClientCasperSigner,
  type UptoCasperPayload,
  type UptoPermit2Authorization,
} from "../../types";
import {
  bytesToHex,
  chainNameFromNetwork,
  isValidCasperAddress,
  isValidContractPackageHash,
} from "../../utils";
import {
  ErrFailedToHash,
  ErrFailedToSign,
  ErrInvalidAmount,
  ErrInvalidAsset,
  ErrInvalidFacilitatorAddress,
  ErrInvalidPayTo,
  ErrMissingFacilitatorAddress,
  ErrSelfPayment,
  ErrUnsupportedNetwork,
  ErrUptoNotDeployed,
} from "./errors";

/** Backdates validAfter to tolerate clock skew with the facilitator. */
const VALID_AFTER_SKEW_SECONDS = 60;

const AMOUNT_REGEX = /^[1-9]\d*$/;

/**
 * Returns the message of an unknown thrown value.
 *
 * @param error - Thrown value
 * @returns Error message
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Casper client implementation for the upto payment scheme.
 */
export class UptoCasperScheme implements SchemeNetworkClient {
  readonly scheme = SCHEME_UPTO;
  findDefaultAsset = findDefaultAsset;

  /**
   * Create a new upto Casper client scheme.
   *
   * @param signer - Casper client signer.
   */
  constructor(private readonly signer: ClientCasperSigner) {}

  /**
   * Create an upto Casper payment payload: a signed Permit2 witness authorization.
   * permitted.amount is the maximum the payer authorizes.
   *
   * @param x402Version - x402 protocol version.
   * @param paymentRequirements - Selected payment requirements.
   * @returns Payment payload result.
   */
  async createPaymentPayload(
    x402Version: number,
    paymentRequirements: PaymentRequirements,
  ): Promise<PaymentPayloadResult> {
    const { network, asset, payTo, amount } = paymentRequirements;

    let supported = network.startsWith("casper:");
    if (supported) {
      try {
        supported = chainNameFromNetwork(network) !== "";
      } catch {
        supported = false;
      }
    }
    if (!supported) {
      throw new Error(`${ErrUnsupportedNetwork}: ${network}`);
    }

    let contracts;
    try {
      contracts = getUptoContracts(network);
    } catch (error) {
      throw new Error(`${ErrUptoNotDeployed}: ${messageOf(error)}`);
    }
    if (!isValidContractPackageHash(asset)) {
      throw new Error(`${ErrInvalidAsset}: ${asset}`);
    }
    if (!isValidCasperAddress(payTo)) {
      throw new Error(`${ErrInvalidPayTo}: ${payTo}`);
    }
    if (!AMOUNT_REGEX.test(amount)) {
      throw new Error(`${ErrInvalidAmount}: ${amount}`);
    }

    const rawFacilitator = paymentRequirements.extra?.facilitatorAddress;
    if (typeof rawFacilitator !== "string" || rawFacilitator === "") {
      throw new Error(ErrMissingFacilitatorAddress);
    }
    const facilitator = rawFacilitator.toLowerCase();
    if (!isValidCasperAddress(facilitator) || !facilitator.startsWith("00")) {
      throw new Error(`${ErrInvalidFacilitatorAddress}: ${facilitator}`);
    }

    const from = this.signer.accountAddress().toLowerCase();
    const to = payTo.toLowerCase();
    if (to === from) {
      throw new Error(ErrSelfPayment);
    }

    const nonceBytes = crypto.getRandomValues(new Uint8Array(32));
    const nonce = BigInt(`0x${bytesToHex(nonceBytes)}`).toString();

    const now = Math.floor(Date.now() / 1000);
    const validAfter = Math.max(now - VALID_AFTER_SKEW_SECONDS, 0);
    const deadline = now + paymentRequirements.maxTimeoutSeconds;

    const permit2Authorization: UptoPermit2Authorization = {
      from,
      permitted: { token: `01${asset.toLowerCase()}`, amount },
      spender: `01${contracts.proxyPackage.toLowerCase()}`,
      nonce,
      deadline: String(deadline),
      witness: { to, facilitator, validAfter: String(validAfter) },
    };

    let digest: Uint8Array;
    try {
      digest = buildUptoPermit2Digest(network, contracts.permit2Package, permit2Authorization);
    } catch (error) {
      throw new Error(`${ErrFailedToHash}: ${messageOf(error)}`);
    }

    let signature: Uint8Array;
    try {
      signature = await this.signer.signEIP712(digest);
    } catch (error) {
      throw new Error(`${ErrFailedToSign}: ${messageOf(error)}`);
    }

    const payload: UptoCasperPayload = {
      permit2Authorization,
      publicKey: this.signer.publicKey(),
      signature: bytesToHex(signature),
    };
    return { x402Version, payload };
  }
}
