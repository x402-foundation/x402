import { describe, expect, it } from "vitest";
import { x402Client } from "@x402/core/client";
import { x402Facilitator } from "@x402/core/facilitator";
import { type FacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { SettleError } from "@x402/core/types";
import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from "@x402/core/types";
import { CASPER_TESTNET_CAIP2 } from "../../src/constants";
import { getDefaultAsset } from "../../src/defaultAssets";
import { createClientCasperSigner, createFacilitatorCasperSigner } from "../../src/signer";
import { UptoCasperScheme as UptoCasperClient } from "../../src/upto/client";
import {
  ErrDuplicateSettlement,
  UptoCasperScheme as UptoCasperFacilitator,
} from "../../src/upto/facilitator";
import { UptoCasperScheme as UptoCasperServer } from "../../src/upto/server";

const CLIENT_PRIVATE_KEY = process.env.CASPER_CLIENT_PRIVATE_KEY;
const CLIENT_PRIVATE_KEY_ALGORITHM =
  process.env.CASPER_CLIENT_PRIVATE_KEY_ALGORITHM === "secp256k1" ? 2 : 1;
const FACILITATOR_PRIVATE_KEY = process.env.CASPER_FACILITATOR_PRIVATE_KEY;
const FACILITATOR_PRIVATE_KEY_ALGORITHM =
  process.env.CASPER_FACILITATOR_PRIVATE_KEY_ALGORITHM === "secp256k1" ? 2 : 1;
const PAY_TO = process.env.CASPER_PAY_TO;
const NETWORK = (process.env.CASPER_NETWORK || CASPER_TESTNET_CAIP2) as Network;
const ASSET = process.env.CASPER_ASSET || getDefaultAsset(NETWORK).asset;
const RPC_URL = process.env.CASPER_RPC_URL || "https://node.testnet.casper.network/rpc";
const SPECEXEC_RPC_URL = process.env.CASPER_SPECEXEC_RPC_URL;
const RUN_LIVE = process.env.CASPER_RUN_LIVE === "1";

const MAX_AMOUNT = "100000";
const SETTLE_AMOUNT = "1858";

const missingLiveEnv = !RUN_LIVE || !CLIENT_PRIVATE_KEY || !FACILITATOR_PRIVATE_KEY || !PAY_TO;

const describeLive = missingLiveEnv ? describe.skip : describe;

if (missingLiveEnv) {
  console.warn(
    "[upto-casper.live] skipped: set CASPER_RUN_LIVE=1, CASPER_CLIENT_PRIVATE_KEY, CASPER_FACILITATOR_PRIVATE_KEY, and CASPER_PAY_TO to run.",
  );
}

class CasperFacilitatorClient implements FacilitatorClient {
  readonly scheme = "upto";
  readonly network = NETWORK;
  readonly x402Version = 2;

  /**
   * Create a facilitator client wrapper.
   *
   * @param facilitator - x402 facilitator.
   */
  constructor(private readonly facilitator: x402Facilitator) {}

  /**
   * Verify payment.
   *
   * @param paymentPayload - Payment payload.
   * @param paymentRequirements - Payment requirements.
   * @returns Verify response.
   */
  verify(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    return this.facilitator.verify(paymentPayload, paymentRequirements);
  }

  /**
   * Settle payment.
   *
   * @param paymentPayload - Payment payload.
   * @param paymentRequirements - Payment requirements.
   * @returns Settle response.
   */
  settle(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    return this.facilitator.settle(paymentPayload, paymentRequirements);
  }

  /**
   * Get supported kinds.
   *
   * @returns Supported response.
   */
  getSupported(): Promise<SupportedResponse> {
    return Promise.resolve(this.facilitator.getSupported());
  }
}

describeLive(
  "Upto Casper live integration",
  () => {
    it("verifies, settles less than the maximum, and rejects a second settle on Casper testnet", async () => {
      const clientSigner = await createClientCasperSigner(
        CLIENT_PRIVATE_KEY!,
        CLIENT_PRIVATE_KEY_ALGORITHM,
      );
      const facilitatorSigner = await createFacilitatorCasperSigner(
        FACILITATOR_PRIVATE_KEY!,
        FACILITATOR_PRIVATE_KEY_ALGORITHM,
        {
          rpcUrlConfig: { [NETWORK]: RPC_URL },
          speculativeRpcUrlConfig: SPECEXEC_RPC_URL ? { [NETWORK]: SPECEXEC_RPC_URL } : undefined,
        },
      );

      const client = new x402Client().register(NETWORK, new UptoCasperClient(clientSigner));
      const facilitator = new x402Facilitator().register(
        NETWORK,
        new UptoCasperFacilitator(facilitatorSigner),
      );
      const server = new x402ResourceServer(new CasperFacilitatorClient(facilitator));
      server.register(NETWORK, new UptoCasperServer());
      await server.initialize();

      // The payer signs for the maximum; the server settles for less.
      const accepts = await server.buildPaymentRequirements({
        scheme: "upto",
        network: NETWORK,
        payTo: PAY_TO!,
        price: { amount: MAX_AMOUNT, asset: ASSET },
        maxTimeoutSeconds: 300,
      });
      const paymentRequired = await server.createPaymentRequiredResponse(accepts, {
        url: "https://example.com/casper-upto",
        description: "Casper upto integration resource",
        mimeType: "application/json",
      });

      expect(accepts).toEqual([
        expect.objectContaining({
          scheme: "upto",
          network: NETWORK,
          asset: ASSET,
          amount: MAX_AMOUNT,
          payTo: PAY_TO!,
          extra: expect.objectContaining({ facilitatorAddress: expect.any(String) }),
        }),
      ]);

      const paymentPayload = await client.createPaymentPayload(paymentRequired);
      expect(paymentPayload.accepted.scheme).toBe("upto");

      const accepted = server.findMatchingRequirements(accepts, paymentPayload);
      expect(accepted).toBeDefined();

      const verifyResponse = await server.verifyPayment(paymentPayload, accepted!);
      expect(verifyResponse.invalidReason).toBeUndefined();
      expect(verifyResponse.isValid).toBe(true);

      const settleRequirements = { ...accepted!, amount: SETTLE_AMOUNT };
      const settleResponse = await server.settlePayment(paymentPayload, settleRequirements);
      expect(settleResponse.errorReason).toBeUndefined();
      expect(settleResponse.success).toBe(true);
      expect(settleResponse.network).toBe(NETWORK);
      expect(settleResponse.transaction).toBeTruthy();
      expect(settleResponse.amount).toBe(SETTLE_AMOUNT);

      // The authorization is single-use: a second settle must fail as a duplicate.
      // The server may throw a SettleError or return the failed response; any other
      // error is unrelated to replay protection and fails the test.
      let secondSettle: SettleResponse;
      try {
        secondSettle = await server.settlePayment(paymentPayload, settleRequirements);
      } catch (error) {
        if (!(error instanceof SettleError)) throw error;
        secondSettle = {
          success: false,
          errorReason: error.errorReason,
          errorMessage: error.errorMessage,
          transaction: error.transaction,
          network: error.network,
        };
      }
      expect(secondSettle.success).toBe(false);
      expect(secondSettle.errorReason).toBe(ErrDuplicateSettlement);
    });
  },
  480_000 /* settlement waits for the transaction to execute on Casper testnet */,
);
