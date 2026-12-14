import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import {
  x402HTTPResourceServer,
  x402ResourceServer,
  type FacilitatorClient,
  type HTTPAdapter,
} from "@x402/core/server";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from "@x402/core/types";
import { toClientEvmSigner, type ClientEvmSigner } from "@x402/evm";

import { ClearingEvmScheme as ClearingClientScheme } from "../../src/clearing/client/scheme";
import { ClearingEvmScheme as ClearingServerScheme } from "../../src/clearing/server/scheme";
import {
  ClearingOperatorClient,
  ClearingOperatorError,
  fetchClearingDeployment,
} from "../../src/clearing/operator";
import { nextStateForRequest } from "../../src/clearing/receipt";
import { deploymentId, recoverStateSigner } from "../../src/clearing/signature";
import {
  decodePayRequestPayload,
  type ClearingPayRequest,
  type ResolvedClearingDeployment,
} from "../../src/clearing/types";
import { sepoliaRule } from "../unit/clearing/fixtures/sepoliaRule";
import {
  FEE_ACCOUNT,
  FakeClearingOperator,
  NETWORK,
  PAYER_KEY,
  SALT,
  SELLER,
  SETTLEMENT,
  USDC,
} from "../helpers/fakeOperator";

const ROUTE = "/data";
const PRICE = "$0.001"; // 1000 atomic USDC
const PRICE_ATOMIC = 1000n;

/**
 * In-process facilitator that forwards clearing payments to a {@link FakeClearingOperator}
 * and relays its countersigned receipt, mirroring what a hosted clearing facilitator does.
 */
class OperatorBackedFacilitator implements FacilitatorClient {
  settleCount = 0;
  /** When set, mutates the settle response before it is returned to the resource server. */
  tamper?: (settle: SettleResponse) => void;

  /**
   * @param operator - Fake operator that countersigns accepted payments.
   */
  constructor(private readonly operator: FakeClearingOperator) {}

  /**
   * @param paymentPayload - Payload to verify.
   * @returns A valid response carrying the payer recovered from the signed request.
   */
  async verify(paymentPayload: PaymentPayload): Promise<VerifyResponse> {
    const req = decodePayRequestPayload(paymentPayload.payload);
    return { isValid: true, payer: req.payerState.account };
  }

  /**
   * @param paymentPayload - Payload to settle.
   * @param paymentRequirements - Requirements identifying the seller credit.
   * @returns The operator receipt wrapped as an x402 settle response.
   */
  async settle(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    this.settleCount += 1;
    const req: ClearingPayRequest = decodePayRequestPayload(paymentPayload.payload);
    const response = await this.operator.accept(req);
    const settle = this.operator.successSettle(
      response,
      paymentRequirements.payTo as `0x${string}`,
    );
    this.tamper?.(settle);
    return settle;
  }

  /**
   * @returns The clearing kind pinned to the fake operator's deployment.
   */
  async getSupported(): Promise<SupportedResponse> {
    return {
      kinds: [
        {
          x402Version: 2,
          scheme: "clearing",
          network: NETWORK,
          extra: {
            operator: this.operator.deployment.operator,
            feeAccount: this.operator.deployment.feeAccount,
          },
        },
      ],
      extensions: [],
      signers: {},
    };
  }
}

/**
 * Creates an HTTP adapter for the protected route with the given request headers.
 *
 * @param headers - Request headers.
 * @returns Adapter used by `x402HTTPResourceServer`.
 */
function adapterWith(headers: Record<string, string> = {}): HTTPAdapter {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    getHeader: name => lower.get(name.toLowerCase()),
    getMethod: () => "GET",
    getPath: () => ROUTE,
    getUrl: () => `https://seller.example${ROUTE}`,
    getAcceptHeader: () => "application/json",
    getUserAgent: () => "clearing-integration-test",
  };
}

/**
 * Wires a payer client, resource server, facilitator, and operator through the real x402 core.
 *
 * @param operator - Fake operator backing the facilitator and the client's operator calls.
 * @returns Pipeline handles plus a `request` helper performing one paid HTTP round trip.
 */
async function buildPipeline(operator: FakeClearingOperator) {
  const signer: ClientEvmSigner = (() => {
    const account = privateKeyToAccount(PAYER_KEY);
    return {
      address: account.address,
      signTypedData: msg =>
        account.signTypedData(msg as Parameters<typeof account.signTypedData>[0]),
    };
  })();

  const clientScheme = new ClearingClientScheme({
    signer,
    deployments: { [NETWORK]: operator.deployment },
    maxPerPayment: 10_000n,
    fetch: operator.fetchFn,
  });
  const httpClient = new x402HTTPClient(new x402Client().register(NETWORK, clientScheme));

  const facilitator = new OperatorBackedFacilitator(operator);
  const resourceServer = new x402ResourceServer(facilitator).register(
    NETWORK,
    new ClearingServerScheme(operator.deployment),
  );
  const httpServer = new x402HTTPResourceServer(resourceServer, {
    [`GET ${ROUTE}`]: {
      accepts: { scheme: "clearing", network: NETWORK, payTo: SELLER, price: PRICE },
      description: "paid data",
      mimeType: "application/json",
    },
  });
  await httpServer.initialize();

  /**
   * Performs the 402 challenge, signs, retries with payment, and feeds the settle result back to
   * the client so its state machine advances exactly as it would behind a real HTTP transport.
   *
   * @returns Whether the protected handler was reached, plus the signed request.
   */
  async function request() {
    const challenge = await httpServer.processHTTPRequest({
      adapter: adapterWith(),
      path: ROUTE,
      method: "GET",
    });
    if (challenge.type !== "payment-error") {
      throw new Error(`expected a 402 challenge, got ${challenge.type}`);
    }
    const challengeHeaders = new Map(
      Object.entries(challenge.response.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const paymentRequired = httpClient.getPaymentRequiredResponse(name =>
      challengeHeaders.get(name.toLowerCase()),
    );

    const paymentPayload = await httpClient.createPaymentPayload(paymentRequired);
    const signedRequest = decodePayRequestPayload(paymentPayload.payload);
    const signatureHeaders = httpClient.encodePaymentSignatureHeader(paymentPayload);

    const result = await httpServer.processHTTPRequest({
      adapter: adapterWith(signatureHeaders),
      path: ROUTE,
      method: "GET",
      paymentHeader: signatureHeaders["PAYMENT-SIGNATURE"],
    });

    let responseHeaders: Record<string, string>;
    let status: number;
    if (result.type === "payment-verified") {
      const settlement = await httpServer.processSettlement(
        result.paymentPayload,
        result.paymentRequirements,
        result.declaredExtensions,
        undefined,
        undefined,
        result.beforeHandlerSettlement,
      );
      responseHeaders = settlement.headers;
      status = 200;
    } else if (result.type === "payment-error") {
      responseHeaders = result.response.headers;
      status = result.response.status;
    } else {
      throw new Error("route unexpectedly requires no payment");
    }
    const lowered = new Map(Object.entries(responseHeaders).map(([k, v]) => [k.toLowerCase(), v]));
    await httpClient.processPaymentResult(
      paymentPayload,
      name => lowered.get(name.toLowerCase()),
      status,
    );

    return {
      handlerReached: result.type === "payment-verified",
      signedRequest,
      status,
    };
  }

  return { clientScheme, facilitator, resourceServer, request };
}

/**
 * Builds a fake operator that serves `/v1/epochs/current` with the Base Sepolia fee rule so the
 * client can sign steady-state payments locally.
 *
 * @returns Operator in local-signing mode.
 */
function makeSyncedOperator(): FakeClearingOperator {
  const operator = new FakeClearingOperator();
  operator.serveCurrentEpoch = true;
  operator.feeRule = { ...sepoliaRule };
  return operator;
}

/**
 * Builds the payment requirement a seller would advertise for the given live deployment.
 *
 * @param deployment - Deployment fetched from the operator.
 * @returns The first `clearing` requirement for {@link PRICE} payable to {@link SELLER}.
 */
async function buildLiveRequirement(
  deployment: ResolvedClearingDeployment,
): Promise<PaymentRequirements> {
  const extra = { operator: deployment.operator, feeAccount: deployment.feeAccount };
  const resourceServer = new x402ResourceServer({
    verify: () => Promise.reject(new Error("unused")),
    settle: () => Promise.reject(new Error("unused")),
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: "clearing", network: NETWORK, extra }],
      extensions: [],
      signers: {},
    }),
  }).register(NETWORK, new ClearingServerScheme(deployment));
  await resourceServer.initialize();
  const [requirement] = await resourceServer.buildPaymentRequirements({
    scheme: "clearing",
    network: NETWORK,
    payTo: SELLER,
    price: PRICE,
  });
  return requirement;
}

describe("Clearing Base Integration Tests", () => {
  describe("x402Client / x402HTTPResourceServer / facilitator / operator - in-process", () => {
    it("settles repeated payments end to end and signs locally after the first", async () => {
      const operator = makeSyncedOperator();
      const { clientScheme, facilitator, request } = await buildPipeline(operator);

      const first = await request();
      const second = await request();
      const third = await request();

      for (const outcome of [first, second, third]) {
        expect(outcome.handlerReached).toBe(true);
        expect(outcome.status).toBe(200);
      }

      // Each signed request chains onto the previous one and is credited to the seller
      expect(second.signedRequest.latest).toBe(first.signedRequest.payerState.payments);
      expect(third.signedRequest.latest).toBe(second.signedRequest.payerState.payments);
      for (const { signedRequest } of [first, second, third]) {
        const sellerCredit = signedRequest.credits.find(
          c => c.recipient.toLowerCase() === SELLER.toLowerCase(),
        );
        expect(BigInt(sellerCredit!.amount)).toBe(PRICE_ATOMIC);
      }

      // Cold start syncs with the operator once; steady state needs no operator round trips
      expect(operator.prepareCount).toBe(1);
      expect(operator.currentEpochCount).toBe(1);
      expect(facilitator.settleCount).toBe(3);
      expect(clientScheme.stats()).toEqual({
        paid: 3,
        chargedNotServed: 0,
        unknown: 0,
        receiptErrors: 0,
      });
    });

    it("accepts a payment settled in the next epoch via the fallback signature, then resyncs", async () => {
      const operator = makeSyncedOperator();
      const { clientScheme, request } = await buildPipeline(operator);

      expect((await request()).handlerReached).toBe(true);

      // Epoch closes after the client cached state but before the next payment settles
      operator.cut();
      expect((await request()).handlerReached).toBe(true);

      // The fallback receipt advanced the epoch, so the client must resync before signing again
      const prepareCountBefore = operator.prepareCount;
      expect((await request()).handlerReached).toBe(true);
      expect(operator.prepareCount).toBe(prepareCountBefore + 1);
      expect(clientScheme.stats()).toEqual({
        paid: 3,
        chargedNotServed: 0,
        unknown: 0,
        receiptErrors: 0,
      });
    });

    it("withholds the resource on a forged receipt and accounts for the charge on the next payment", async () => {
      const operator = makeSyncedOperator();
      const { clientScheme, facilitator, request } = await buildPipeline(operator);

      facilitator.tamper = settle => {
        const receipt = settle.extra!.receipt as { cumulative: string };
        receipt.cumulative = (BigInt(receipt.cumulative) + 1n).toString();
      };
      const forged = await request();
      expect(forged.handlerReached).toBe(false);
      expect(clientScheme.stats().paid).toBe(0);

      // The operator did take the payment; the client must detect that on its next sync
      facilitator.tamper = undefined;
      const recovered = await request();
      expect(recovered.handlerReached).toBe(true);
      expect(operator.prepareCount).toBe(2);
      expect(clientScheme.stats()).toEqual({
        paid: 1,
        chargedNotServed: 1,
        unknown: 0,
        receiptErrors: 0,
      });
    });
  });

  // Checks against the public Base Sepolia operator; no keys required.
  const accessKey = process.env.MICROPAYMENTS_KEY || undefined;

  describe("canonical Base Sepolia operator - read-only", () => {
    it("serves deployment and epoch metadata the SDK accepts", { timeout: 30000 }, async () => {
      const deployment = await fetchClearingDeployment(NETWORK, { accessKey });

      expect(deployment.network).toBe(NETWORK);
      expect(deployment.asset.toLowerCase()).toBe(USDC.toLowerCase());
      expect(deployment.settlement.toLowerCase()).toBe(SETTLEMENT.toLowerCase());
      expect(deployment.salt.toLowerCase()).toBe(SALT.toLowerCase());
      expect(deployment.feeAccount.toLowerCase()).toBe(FEE_ACCOUNT.toLowerCase());
      expect(deployment.epochSeconds).toBeGreaterThan(0);

      const current = await new ClearingOperatorClient(
        deployment.operatorUrl,
        accessKey,
      ).currentEpoch();
      expect(BigInt(current.epoch)).toBeGreaterThan(0n);
      expect(current.operator?.toLowerCase()).toBe(deployment.operator.toLowerCase());
      expect(current.deploymentId?.toLowerCase()).toBe(deploymentId(deployment).toLowerCase());
      expect(current.fee?.account.toLowerCase()).toBe(deployment.feeAccount.toLowerCase());
      expect(current.fee?.rule?.version).toBe(1);
    });

    it(
      "builds server payment requirements pinned to the live deployment",
      { timeout: 30000 },
      async () => {
        const deployment = await fetchClearingDeployment(NETWORK, { accessKey });
        const requirement = await buildLiveRequirement(deployment);

        expect(requirement.amount).toBe(PRICE_ATOMIC.toString());
        expect(requirement.asset.toLowerCase()).toBe(USDC.toLowerCase());
        expect(requirement.extra).toMatchObject({
          operator: deployment.operator,
          feeAccount: deployment.feeAccount,
          paymentFlow: "upfront",
        });
      },
    );
  });

  describe("canonical Base Sepolia operator - unfunded payer", () => {
    it(
      "refuses a fresh payer with a structured insufficient_spendable error before signing",
      { timeout: 30000 },
      async () => {
        const deployment = await fetchClearingDeployment(NETWORK, { accessKey });
        const requirement = await buildLiveRequirement(deployment);
        let signCount = 0;
        const account = privateKeyToAccount(generatePrivateKey());
        const scheme = new ClearingClientScheme({
          signer: {
            address: account.address,
            signTypedData: msg => {
              signCount += 1;
              return account.signTypedData(msg as Parameters<typeof account.signTypedData>[0]);
            },
          },
          deployment,
          maxPerPayment: 100_000n,
          accessKey,
        });

        await expect(scheme.createPaymentPayload(2, requirement)).rejects.toMatchObject({
          name: "ClearingOperatorError",
          code: "insufficient_spendable",
        });
        await expect(scheme.createPaymentPayload(2, requirement)).rejects.toBeInstanceOf(
          ClearingOperatorError,
        );
        expect(signCount).toBe(0);
      },
    );
  });

  // Signs against the live operator's prepare response. Needs a payer funded in the clearing
  // deployment (CLIENT_PRIVATE_KEY). Never settles, so no funds move.
  const clientKey = process.env.CLIENT_PRIVATE_KEY as `0x${string}` | undefined;
  const describeLiveSigning = clientKey ? describe : describe.skip;
  if (!clientKey) {
    console.warn(
      "[clearing-base.test.ts] Skipping client signing test: CLIENT_PRIVATE_KEY env var is required.",
    );
  }

  describeLiveSigning("canonical Base Sepolia operator - client signing", () => {
    it(
      "validates the live prepare response and signs both epoch states as the payer",
      { timeout: 60000 },
      async () => {
        const deployment = await fetchClearingDeployment(NETWORK, { accessKey });
        const requirement = await buildLiveRequirement(deployment);
        const account = privateKeyToAccount(clientKey!);
        const scheme = new ClearingClientScheme({
          signer: toClientEvmSigner(account),
          deployment,
          maxPerPayment: 100_000n,
          accessKey,
        });

        const { x402Version, payload } = await scheme.createPaymentPayload(2, requirement);
        expect(x402Version).toBe(2);

        const req = decodePayRequestPayload(payload);
        expect(req.payerState.account.toLowerCase()).toBe(account.address.toLowerCase());
        const sellerCredit = req.credits.find(
          c => c.recipient.toLowerCase() === SELLER.toLowerCase(),
        );
        expect(sellerCredit?.amount).toBe(PRICE_ATOMIC.toString());

        // Both the current-epoch and fallback next-epoch states recover to the payer
        for (const [state, signature] of [
          [req.payerState, req.signature],
          [nextStateForRequest(req), req.nextSignature],
        ] as const) {
          const recovered = await recoverStateSigner(deployment, state, signature);
          expect(recovered.toLowerCase()).toBe(account.address.toLowerCase());
        }
      },
    );
  });
});
