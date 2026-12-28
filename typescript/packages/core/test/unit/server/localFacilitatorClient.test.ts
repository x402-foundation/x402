import { beforeEach, describe, expect, it } from "vitest";
import { x402Facilitator } from "../../../src/facilitator";
import { LocalFacilitatorClient, x402ResourceServer } from "../../../src/server";
import { PaymentPayload, PaymentRequirements } from "../../../src/types";
import {
  buildCashPaymentRequirements,
  CashSchemeNetworkFacilitator,
  CashSchemeNetworkServer,
  createCashX402Client,
} from "../../mocks";

describe("LocalFacilitatorClient", () => {
  let facilitator: x402Facilitator;
  let server: x402ResourceServer;
  let paymentPayload: PaymentPayload;
  let accepted: PaymentRequirements;

  beforeEach(async () => {
    facilitator = new x402Facilitator()
      .register("x402:cash", new CashSchemeNetworkFacilitator())
      .registerExtension({ key: "test-extension" });

    server = new x402ResourceServer(new LocalFacilitatorClient(facilitator)).register(
      "x402:cash",
      new CashSchemeNetworkServer(),
    );
    await server.initialize();

    const accepts = [buildCashPaymentRequirements("Company Co.", "USD", "1")];
    const paymentRequired = await server.createPaymentRequiredResponse(accepts, {
      url: "https://company.co",
    });
    paymentPayload = await createCashX402Client("John").createPaymentPayload(paymentRequired);
    accepted = server.findMatchingRequirements(accepts, paymentPayload)!;
  });

  it("verifies and settles through the in-process facilitator", async () => {
    expect(server.getSupportedKind(2, "x402:cash", "cash")).toEqual({
      x402Version: 2,
      scheme: "cash",
      network: "x402:cash",
      extra: {},
    });
    expect(server.getFacilitatorExtensions(2, "x402:cash", "cash")).toEqual(["test-extension"]);

    let settleHookCalls = 0;
    facilitator.onAfterSettle(async () => {
      settleHookCalls++;
    });

    await expect(server.verifyPayment(paymentPayload, accepted)).resolves.toMatchObject({
      isValid: true,
      payer: "~John",
    });
    await expect(server.settlePayment(paymentPayload, accepted)).resolves.toMatchObject({
      success: true,
      transaction: "John transferred 1 USD to Company Co.",
      network: "x402:cash",
    });
    expect(settleHookCalls).toBe(1);
  });

  it("surfaces errors thrown by the facilitator", async () => {
    facilitator.onBeforeVerify(async () => {
      throw new Error("facilitator unavailable");
    });

    await expect(server.verifyPayment(paymentPayload, accepted)).rejects.toThrow(
      "facilitator unavailable",
    );
  });
});
