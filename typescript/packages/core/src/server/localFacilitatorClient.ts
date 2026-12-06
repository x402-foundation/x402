import type { FacilitatorClient } from "../http/httpFacilitatorClient";
import type { SettleResponse, SupportedResponse, VerifyResponse } from "../types/facilitator";
import type { PaymentPayload, PaymentRequirements } from "../types/payments";
import type { x402Facilitator } from "../facilitator/x402Facilitator";

/**
 * Facilitator client backed by an in-process {@link x402Facilitator}.
 * Lets a resource server verify and settle payments itself instead of calling a facilitator over HTTP.
 */
export class LocalFacilitatorClient implements FacilitatorClient {
  /**
   * Creates a client that forwards to the given facilitator.
   *
   * @param facilitator - The facilitator with the schemes and networks to serve
   */
  constructor(private readonly facilitator: x402Facilitator) {}

  /**
   * Verifies a payment with the local facilitator.
   *
   * @param paymentPayload - The payment to verify
   * @param paymentRequirements - The requirements to verify against
   * @returns Verification response
   */
  verify(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    return this.facilitator.verify(paymentPayload, paymentRequirements);
  }

  /**
   * Settles a payment with the local facilitator.
   *
   * @param paymentPayload - The payment to settle
   * @param paymentRequirements - The requirements for settlement
   * @returns Settlement response
   */
  settle(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    return this.facilitator.settle(paymentPayload, paymentRequirements);
  }

  /**
   * Gets the payment kinds, extensions, and signers registered on the local facilitator.
   *
   * @returns Supported payment kinds and extensions
   */
  async getSupported(): Promise<SupportedResponse> {
    return this.facilitator.getSupported();
  }
}
