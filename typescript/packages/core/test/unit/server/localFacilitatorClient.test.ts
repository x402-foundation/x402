import { beforeEach, describe, expect, it } from "vitest";
import { x402Client } from "../../../src/client";
import { x402Facilitator } from "../../../src/facilitator";
import { LocalFacilitatorClient, x402ResourceServer } from "../../../src/server";
import { Network, SettleResponse } from "../../../src/types";
import {
  buildCashPaymentRequirements,
  CashSchemeNetworkFacilitator,
  CashSchemeNetworkServer,
  createCashX402Client,
} from "../../mocks";

/**
 * Cash facilitator that also reports a CAIP family and signer, as real mechanisms do.
 */
class SignedCashFacilitator extends CashSchemeNetworkFacilitator {
  readonly caipFamily = "x402:*";

  /**
   * @returns The facilitator's signer addresses
   */
  getSigners(): string[] {
    return ["cash-facilitator"];
  }
}

describe("LocalFacilitatorClient", () => {
  let facilitator: x402Facilitator;
  let server: x402ResourceServer;
  let client: x402Client;

  beforeEach(async () => {
    facilitator = new x402Facilitator()
      .register("x402:cash", new SignedCashFacilitator())
      .registerExtension({ key: "test-extension" });

    server = new x402ResourceServer(new LocalFacilitatorClient(facilitator)).register(
      "x402:cash",
      new CashSchemeNetworkServer(),
    );
    await server.initialize();

    client = createCashX402Client("John");
  });

  it("initializes the resource server from the facilitator's registrations", async () => {
    await expect(new LocalFacilitatorClient(facilitator).getSupported()).resolves.toEqual({
      kinds: [{ x402Version: 2, scheme: "cash", network: "x402:cash", extra: {} }],
      extensions: ["test-extension"],
      signers: { "x402:*": ["cash-facilitator"] },
    });

    expect(server.getSupportedKind(2, "x402:cash", "cash")).toEqual({
      x402Version: 2,
      scheme: "cash",
      network: "x402:cash",
      extra: {},
    });
    expect(server.getFacilitatorExtensions(2, "x402:cash", "cash")).toEqual(["test-extension"]);
    expect(server.getSupportedKind(2, "x402:other" as Network, "cash")).toBeUndefined();
  });

  it("verifies and settles payments with the in-process facilitator", async () => {
    const settled: SettleResponse[] = [];
    facilitator.onAfterSettle(async ({ result }) => {
      settled.push(result);
    });

    const accepts = [buildCashPaymentRequirements("Company Co.", "USD", "1")];
    const paymentRequired = await server.createPaymentRequiredResponse(accepts, {
      url: "https://company.co",
    });
    const paymentPayload = await client.createPaymentPayload(paymentRequired);
    const accepted = server.findMatchingRequirements(accepts, paymentPayload)!;

    const verifyResponse = await server.verifyPayment(paymentPayload, accepted);
    expect(verifyResponse).toMatchObject({ isValid: true, payer: "~John" });

    const settleResponse = await server.settlePayment(paymentPayload, accepted);
    expect(settleResponse).toMatchObject({
      success: true,
      transaction: "John transferred 1 USD to Company Co.",
      network: "x402:cash",
    });
    expect(settled).toEqual([settleResponse]);
  });

  it("returns the facilitator's verify rejection", async () => {
    facilitator.onBeforeVerify(async () => ({ abort: true, reason: "payer_blocked" }));

    const accepts = [buildCashPaymentRequirements("Company Co.", "USD", "1")];
    const paymentRequired = await server.createPaymentRequiredResponse(accepts, {
      url: "https://company.co",
    });
    const paymentPayload = await client.createPaymentPayload(paymentRequired);

    const verifyResponse = await server.verifyPayment(paymentPayload, accepts[0]);
    expect(verifyResponse).toMatchObject({ isValid: false, invalidReason: "payer_blocked" });
  });
});
