import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  x402HTTPResourceServer,
  x402ResourceServer,
  type FacilitatorClient,
} from "@x402/core/server";
import type { Network, PaymentPayload, Price, SupportedResponse } from "@x402/core/types";

import { ClearingEvmScheme } from "../../../src/clearing/server/scheme";
import type { ClearingDeployment, ClearingPayRequest } from "../../../src/clearing/types";
import { encodeState, payRequestDigest } from "../../../src/clearing/encoding";
import {
  buildStateTypedData,
  deploymentId,
  operatorAckDigest,
} from "../../../src/clearing/signature";
import { creditsRoot, paymentsRoot } from "../../../src/clearing/tree";
import {
  CLEARING_CANONICAL_OPERATOR_URLS,
  CLEARING_EMPTY_ROOT,
} from "../../../src/clearing/constants";

const NETWORK: Network = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
const OP_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
const PAYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const OP_ACCOUNT = privateKeyToAccount(OP_KEY);
const PAYER_ACCOUNT = privateKeyToAccount(PAYER_KEY);

const BASE_DEPLOYMENT: ClearingDeployment = {
  network: NETWORK,
  asset: USDC,
  operatorUrl: "https://operator.example",
  operator: OP_ACCOUNT.address,
  feeAccount: "0xdAe9B270DE0B9101De8f4d59Dd06F95f954B5d2D",
  settlement: "0x8De03F800104B52a9105475d1213E2e614f8C561",
  salt: "0x5f9c788a171080bf102b13f5570772a9dc22a6cb941d1f92314b39824eb0dcca",
};

const SUPPORTED_EXTRA = {
  operator: BASE_DEPLOYMENT.operator,
  feeAccount: BASE_DEPLOYMENT.feeAccount,
};

const makeServer = (overrides: Partial<ClearingDeployment> & { decimals?: number } = {}) =>
  new ClearingEvmScheme({ ...BASE_DEPLOYMENT, ...overrides });

const fakeFacilitator = (
  extra: Record<string, unknown> | undefined,
  settleImpl?: FacilitatorClient["settle"],
): FacilitatorClient => ({
  verify: () => Promise.reject(new Error("unused")),
  settle: settleImpl ?? (() => Promise.reject(new Error("unused"))),
  getSupported: async (): Promise<SupportedResponse> => ({
    kinds: [{ x402Version: 2, scheme: "clearing", network: NETWORK, extra }],
    extensions: [],
    signers: {},
  }),
});

/** Builds a valid signed clearing payment request and operator receipt for `payTo` and `amount`. */
async function buildSignedPaymentAndReceipt(
  payTo: `0x${string}`,
  amount: string,
  options?: {
    cumulative?: string;
    signerAccount?: ReturnType<typeof privateKeyToAccount>;
    operatorAccount?: ReturnType<typeof privateKeyToAccount>;
    useNextState?: boolean;
  },
) {
  const payerAcct = options?.signerAccount ?? PAYER_ACCOUNT;
  const opAcct = options?.operatorAccount ?? OP_ACCOUNT;
  const cumulative = options?.cumulative ?? amount;
  const credits = [{ recipient: payTo, amount }];
  const entries = [{ recipient: payTo, cumulative }];
  const payerState = {
    epoch: "10",
    account: payerAcct.address,
    payments: paymentsRoot(entries),
    previous: CLEARING_EMPTY_ROOT,
  };
  const nextState = {
    epoch: "11",
    account: payerAcct.address,
    payments: creditsRoot(credits),
    previous: CLEARING_EMPTY_ROOT,
  };
  const signature = await payerAcct.signTypedData(buildStateTypedData(BASE_DEPLOYMENT, payerState));
  const nextSignature = await payerAcct.signTypedData(
    buildStateTypedData(BASE_DEPLOYMENT, nextState),
  );
  const payRequest: ClearingPayRequest = {
    payerState,
    signature,
    credits,
    nextSignature,
    latest: CLEARING_EMPTY_ROOT,
  };
  const digest = payRequestDigest(payRequest);
  const ackedState = options?.useNextState ? nextState : payerState;
  const ackedPayerSig = options?.useNextState ? nextSignature : signature;
  const ackedCumulative = options?.useNextState ? amount : cumulative;
  const opSig = await opAcct.sign({
    hash: operatorAckDigest(BASE_DEPLOYMENT, ackedState),
  });
  const opening = { position: 0, leafCount: 1, siblings: [] as `0x${string}`[] };
  const recip32 = new Uint8Array(32);
  recip32.set(hexToBytes(payTo), 12);
  const amountBuf = new Uint8Array(8);
  new DataView(amountBuf.buffer).setBigUint64(0, BigInt(ackedCumulative), false);
  const posCountBuf = new Uint8Array(8);
  const dv = new DataView(posCountBuf.buffer);
  dv.setUint32(0, opening.position, false);
  dv.setUint32(4, opening.leafCount, false);
  const rawReceipt = Uint8Array.from([
    ...encodeState(ackedState),
    ...hexToBytes(ackedPayerSig),
    ...hexToBytes(opSig),
    ...recip32,
    ...amountBuf,
    ...posCountBuf,
    0,
  ]);
  const entryReceipt = bytesToHex(rawReceipt);
  const receipt = {
    recipient: payTo,
    cumulative: ackedCumulative,
    opening,
    entryReceipt,
  };
  return { payRequest, digest, receipt };
}

describe("ClearingEvmScheme server", () => {
  it("supports zero-argument lazy deployment discovery and { deployment } / { deployments } options", async () => {
    let deploymentFetches = 0;
    const deploymentBody = {
      deploymentId: deploymentId(BASE_DEPLOYMENT),
      chainId: "84532",
      settlement: BASE_DEPLOYMENT.settlement,
      salt: BASE_DEPLOYMENT.salt,
      operator: BASE_DEPLOYMENT.operator,
      feeAccount: BASE_DEPLOYMENT.feeAccount,
      asset: BASE_DEPLOYMENT.asset,
      epochSeconds: 60,
    };
    const mockFetch: typeof fetch = async input => {
      deploymentFetches += 1;
      expect(String(input)).toBe(`${CLEARING_CANONICAL_OPERATOR_URLS[NETWORK]}/v1/deployment`);
      return new Response(JSON.stringify(deploymentBody), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const canonical = new ClearingEvmScheme({ fetch: mockFetch });
    expect(deploymentFetches).toBe(0);
    expect(canonical.getAssetDecimals(USDC, NETWORK)).toBe(6);
    expect(canonical.getAssetDecimals(USDC, "eip155:1")).toBeUndefined();
    expect(
      canonical.validateFacilitatorSupport(
        NETWORK,
        {
          x402Version: 2,
          scheme: "clearing",
          network: NETWORK,
          extra: SUPPORTED_EXTRA,
        },
        [],
      ),
    ).toBeUndefined();
    expect(
      canonical.validateFacilitatorSupport(
        "eip155:1",
        { x402Version: 2, scheme: "clearing", network: "eip155:1", extra: SUPPORTED_EXTRA },
        [],
      ),
    ).toMatch(/not configured/);

    // Concurrent first async calls share a single GET /v1/deployment request and pin the result
    const [p1, p2] = await Promise.all([
      canonical.parsePrice("$0.01", NETWORK),
      canonical.parsePrice("$0.02", NETWORK),
    ]);
    expect(deploymentFetches).toBe(1);
    expect(p1).toEqual({ asset: USDC, amount: "10000" });
    expect(p2).toEqual({ asset: USDC, amount: "20000" });
    await expect(canonical.parsePrice("$0.01", "eip155:1")).rejects.toThrow(
      /not a pinned deployment/,
    );
    // Subsequent calls reuse the pinned deployment with no extra fetch
    await canonical.parsePrice("$0.03", NETWORK);
    expect(deploymentFetches).toBe(1);

    // Zero-arg constructor succeeds without touching network
    expect(new ClearingEvmScheme().getAssetDecimals(USDC, NETWORK)).toBe(6);
    expect(new ClearingEvmScheme({}).getAssetDecimals(USDC, NETWORK)).toBe(6);

    const viaSingleOption = new ClearingEvmScheme({ deployment: BASE_DEPLOYMENT });
    expect(viaSingleOption.getAssetDecimals(USDC, NETWORK)).toBe(6);
    const viaMapOption = new ClearingEvmScheme({ deployments: { [NETWORK]: BASE_DEPLOYMENT } });
    expect(viaMapOption.getAssetDecimals(USDC, NETWORK)).toBe(6);

    expect(() => new ClearingEvmScheme({ deployments: {} })).toThrow(/no deployments/);
    expect(
      () => new ClearingEvmScheme({ deployments: { "eip155:8453": BASE_DEPLOYMENT } }),
    ).toThrow(/keyed by another network/);
    expect(
      () =>
        new ClearingEvmScheme({
          deployment: BASE_DEPLOYMENT,
          deployments: { [NETWORK]: BASE_DEPLOYMENT },
        }),
    ).toThrow(/duplicate deployment/);
  });

  it("validates constructor deployment parameters and rejects disagreeing decimals overrides", () => {
    expect(() => makeServer({ network: "solana:mainnet" })).toThrow();
    expect(() => makeServer({ asset: "0x0000000000000000000000000000000000000000" })).toThrow();
    // Known Base Sepolia USDC is 6 decimals; overriding to 2 must be rejected
    expect(() => makeServer({ decimals: 2 })).toThrow(/disagrees with known asset/);
    // Matching explicit decimals (6) for known USDC is accepted
    expect(makeServer({ decimals: 6 }).getAssetDecimals(USDC, NETWORK)).toBe(6);
    // Non-default asset requires explicit decimals
    expect(() => makeServer({ asset: "0x1111111111111111111111111111111111111111" })).toThrow(
      /decimals/,
    );
    expect(
      makeServer({
        asset: "0x1111111111111111111111111111111111111111",
        decimals: 8,
      }).getAssetDecimals("0x1111111111111111111111111111111111111111", NETWORK),
    ).toBe(8);
  });

  it("declares only the upfront payment flow and returns 6 decimals for configured USDC", () => {
    const s = makeServer();
    expect(s.paymentFlows).toEqual({
      default: { supported: ["upfront"], default: "upfront" },
    });
    expect(s.getAssetDecimals(USDC, NETWORK)).toBe(6);
    expect(s.getAssetDecimals(USDC.toLowerCase(), NETWORK)).toBe(6);
    expect(s.getAssetDecimals(USDC, "eip155:8453")).toBeUndefined();
    expect(
      s.getAssetDecimals("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", NETWORK),
    ).toBeUndefined();
  });

  it("parses all valid price forms", async () => {
    const s = makeServer();
    const cases: Array<[Price, string]> = [
      ["$0.001", "1000"],
      ["0.01", "10000"],
      ["0.002 USDC", "2000"],
      ["1.5 USD", "1500000"],
      [0.001, "1000"],
      [2, "2000000"],
      ["$0.000001", "1"],
      [{ amount: "1000", asset: USDC }, "1000"],
      [{ amount: "7", asset: USDC.toLowerCase() }, "7"],
    ];
    for (const [price, expected] of cases) {
      expect(await s.parsePrice(price, NETWORK)).toEqual({ asset: USDC, amount: expected });
    }

    const withExtra = await s.parsePrice(
      { amount: "1000", asset: USDC, extra: { tier: "gold" } },
      NETWORK,
    );
    expect(withExtra.extra).toEqual({ tier: "gold" });
  });

  it("refuses invalid networks, assets, tickers, and amounts", async () => {
    const s = makeServer();
    const cases: Array<[Price, Network, RegExp]> = [
      ["$0.001", "eip155:8453", /network/],
      ["$0.001", "eip155:*", /network/],
      [{ amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, NETWORK, /asset/],
      [{ amount: "1000", asset: "USDC" }, NETWORK, /asset/],
      ["0.001 USDT", NETWORK, /USD or USDC/],
      ["$0", NETWORK, /positive/],
      [0, NETWORK, /positive/],
      [{ amount: "0", asset: USDC }, NETWORK, /positive/],
      [{ amount: "-1", asset: USDC }, NETWORK, /whole number/],
      [{ amount: "0.5", asset: USDC }, NETWORK, /whole number/],
      [{ amount: "18446744073709551616", asset: USDC }, NETWORK, /whole number/],
      ["$0.0000001", NETWORK, /decimal places/],
      [-0.001, NETWORK, /Invalid money/],
      ["free", NETWORK, /Invalid money/],
    ];
    for (const [price, net, pattern] of cases) {
      await expect(s.parsePrice(price, net)).rejects.toThrow(pattern);
    }
  });

  it("validates facilitator /supported extra matches pinned deployment on initialize()", async () => {
    const s = makeServer();
    expect(
      s.validateFacilitatorSupport(
        NETWORK,
        { x402Version: 2, scheme: "clearing", network: NETWORK, extra: SUPPORTED_EXTRA },
        [],
      ),
    ).toBeUndefined();
    expect(
      s.validateFacilitatorSupport(
        NETWORK,
        { x402Version: 2, scheme: "clearing", network: NETWORK },
        [],
      ),
    ).toMatch(/missing extra/);
    expect(
      s.validateFacilitatorSupport(
        NETWORK,
        {
          x402Version: 2,
          scheme: "clearing",
          network: NETWORK,
          extra: { ...SUPPORTED_EXTRA, operator: "0x0000000000000000000000000000000000000000" },
        },
        [],
      ),
    ).toMatch(/non-zero/);
    expect(
      s.validateFacilitatorSupport(
        NETWORK,
        {
          x402Version: 2,
          scheme: "clearing",
          network: NETWORK,
          extra: { ...SUPPORTED_EXTRA, operator: "0x1111111111111111111111111111111111111111" },
        },
        [],
      ),
    ).toMatch(/pinned deployment/);
    expect(
      s.validateFacilitatorSupport(
        "eip155:8453",
        { x402Version: 2, scheme: "clearing", network: "eip155:8453", extra: SUPPORTED_EXTRA },
        [],
      ),
    ).toMatch(/configured for/);
    expect(
      s.validateFacilitatorSupport(
        NETWORK,
        {
          x402Version: 2,
          scheme: "clearing",
          network: NETWORK,
          extra: { ...SUPPORTED_EXTRA, feeAccount: "not-an-address" },
        },
        [],
      ),
    ).toMatch(/valid EVM addresses/);
    await expect(
      s.parsePrice({ amount: 1000 as unknown as string, asset: USDC }, NETWORK),
    ).rejects.toThrow(/must be a string/);
  });

  it("overwrites spoofed route extra.operator and strips reserved extra.operatorUrl while keeping route metadata", async () => {
    const resourceServer = new x402ResourceServer(fakeFacilitator(SUPPORTED_EXTRA)).register(
      NETWORK,
      makeServer(),
    );
    await resourceServer.initialize();
    const [requirement] = await resourceServer.buildPaymentRequirements({
      scheme: "clearing",
      network: NETWORK,
      payTo: "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c",
      price: {
        amount: "1000",
        asset: USDC,
        extra: {
          operator: "0x0000000000000000000000000000000000000001",
          operatorUrl: "https://spoofed.example",
          tier: "gold",
        },
      },
    });
    expect(requirement.extra).toEqual({
      tier: "gold",
      ...SUPPORTED_EXTRA,
      paymentFlow: "upfront",
    });
    expect("operatorUrl" in (requirement.extra ?? {})).toBe(false);
  });

  it("matches the cross-language ts_server_requirements.json fixture through x402ResourceServer", async () => {
    const fixtureOperator = "0xBCa9eDcB7a1929006CFD80AacDDF8bd1f8965A5c" as const;
    const fixtureExtra = {
      operator: fixtureOperator,
      feeAccount: SUPPORTED_EXTRA.feeAccount,
    };
    const resourceServer = new x402ResourceServer(fakeFacilitator(fixtureExtra)).register(
      NETWORK,
      makeServer({ operator: fixtureOperator }),
    );
    await resourceServer.initialize();
    const [requirement, ...rest] = await resourceServer.buildPaymentRequirements({
      scheme: "clearing",
      network: NETWORK,
      payTo: "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c",
      price: { amount: "1000", asset: USDC, extra: { tier: "gold" } },
    });
    expect(rest).toHaveLength(0);
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/ts_server_requirements.json", import.meta.url), "utf8"),
    );
    expect(requirement).toEqual(fixture);
  });

  it("rejects null prices and defaults operatorUrl to the canonical network URL", async () => {
    const server = makeServer({ operatorUrl: undefined });
    await expect(server.parsePrice(null as unknown as string, NETWORK)).rejects.toThrow(
      /price is required/,
    );
    expect(
      server.validateFacilitatorSupport(
        NETWORK,
        {
          x402Version: 2,
          scheme: "clearing",
          network: NETWORK,
          extra: SUPPORTED_EXTRA,
        },
        [],
      ),
    ).toBeUndefined();
  });

  it("canonicalizes supportedKind extra, drops extraneous keys including operatorUrl, and validates without initialize()", async () => {
    const server = makeServer();
    const enhanced = await server.enhancePaymentRequirements(
      {
        scheme: "clearing",
        network: NETWORK,
        asset: USDC.toLowerCase(),
        amount: "1000",
        payTo: "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c",
        maxTimeoutSeconds: 300,
        extra: { tier: "gold" },
      },
      {
        x402Version: 2,
        scheme: "clearing",
        network: NETWORK,
        extra: {
          operatorUrl: "https://spoofed.example/",
          operator: SUPPORTED_EXTRA.operator.toLowerCase(),
          feeAccount: SUPPORTED_EXTRA.feeAccount.toLowerCase(),
          paymentFlow: "authorization",
          assetTransferMethod: "default",
          rogueKey: "ignored",
        },
      },
      [],
    );
    expect(enhanced.extra).toEqual({
      tier: "gold",
      ...SUPPORTED_EXTRA,
    });

    await expect(
      server.enhancePaymentRequirements(
        {
          scheme: "clearing",
          network: NETWORK,
          asset: USDC,
          amount: "1000",
          payTo: "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c",
          maxTimeoutSeconds: 300,
          extra: {},
        },
        { x402Version: 2, scheme: "clearing", network: NETWORK },
        [],
      ),
    ).rejects.toThrow(/missing extra/);
  });

  it("verifies operator receipt before handler runs and fails closed on missing or invalid receipts", async () => {
    const payTo = "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c" as const;
    const { payRequest, digest, receipt } = await buildSignedPaymentAndReceipt(payTo, "1000");

    const runUpfrontGate = async (
      settleExtra: Record<string, unknown> | undefined,
      overrides?: {
        payRequest?: ClearingPayRequest;
        tx?: string;
        network?: Network;
        payer?: string;
      },
    ) => {
      const reqToUse = overrides?.payRequest ?? payRequest;
      const txToUse = overrides?.tx ?? payRequestDigest(reqToUse);
      const facilitator = fakeFacilitator(SUPPORTED_EXTRA, async () => ({
        success: true,
        payer: overrides?.payer ?? PAYER_ACCOUNT.address,
        transaction: txToUse,
        network: overrides?.network ?? NETWORK,
        extra: settleExtra,
      }));
      const rs = new x402ResourceServer(facilitator).register(NETWORK, makeServer());
      const httpServer = new x402HTTPResourceServer(rs, {
        "GET /data": {
          accepts: { scheme: "clearing", network: NETWORK, payTo, price: "$0.001" },
          description: "paid data",
          mimeType: "application/json",
        },
      });
      await httpServer.initialize();
      const [reqs] = await rs.buildPaymentRequirements({
        scheme: "clearing",
        network: NETWORK,
        payTo,
        price: "$0.001",
      });
      const paymentPayload: PaymentPayload = {
        x402Version: 2,
        accepted: reqs,
        payload: { payRequest: reqToUse },
      };
      const encodedHeader = Buffer.from(JSON.stringify(paymentPayload)).toString("base64");
      let handlerCalled = false;
      const result = await httpServer.processHTTPRequest({
        adapter: {
          getHeader: name =>
            name.toLowerCase() === "payment-signature" ? encodedHeader : undefined,
          getMethod: () => "GET",
          getPath: () => "/data",
          getUrl: () => "https://seller.example/data",
          getAcceptHeader: () => "application/json",
          getUserAgent: () => "test",
        },
        path: "/data",
        method: "GET",
        paymentHeader: encodedHeader,
      });
      if (result.type === "payment-verified") {
        handlerCalled = true;
      }
      const responseHeader =
        result.type === "payment-error" ? result.response.headers["PAYMENT-RESPONSE"] : undefined;
      const parsedError = responseHeader
        ? (JSON.parse(Buffer.from(responseHeader, "base64").toString("utf8")) as {
            errorReason?: string;
          })
        : undefined;
      return { result, handlerCalled, errorReason: parsedError?.errorReason };
    };

    // Valid current-epoch (without redundant extra.requestDigest) and next-epoch receipts allow handler execution
    const ok = await runUpfrontGate({ receipt });
    expect(ok.result.type).toBe("payment-verified");
    expect(ok.handlerCalled).toBe(true);

    // Mismatched optional extra.requestDigest still fails closed
    const badExtraDigest = await runUpfrontGate({
      receipt,
      requestDigest: CLEARING_EMPTY_ROOT,
    });
    expect(badExtraDigest.result.type).toBe("payment-error");
    expect(badExtraDigest.handlerCalled).toBe(false);
    expect(badExtraDigest.errorReason).toBe("clearing_invalid_receipt");

    const nextEpoch = await buildSignedPaymentAndReceipt(payTo, "1000", { useNextState: true });
    const okNext = await runUpfrontGate(
      { receipt: nextEpoch.receipt, requestDigest: nextEpoch.digest },
      { payRequest: nextEpoch.payRequest, tx: nextEpoch.digest },
    );
    expect(okNext.result.type).toBe("payment-verified");
    expect(okNext.handlerCalled).toBe(true);

    // Underpaid repeat buyer (credit=1 while cumulative=1001 >= 1000) fails closed
    const underpaid = await buildSignedPaymentAndReceipt(payTo, "1", { cumulative: "1001" });
    const underpaidRes = await runUpfrontGate(
      { receipt: underpaid.receipt, requestDigest: underpaid.digest },
      { payRequest: underpaid.payRequest, tx: underpaid.digest },
    );
    expect(underpaidRes.result.type).toBe("payment-error");
    expect(underpaidRes.handlerCalled).toBe(false);
    expect(underpaidRes.errorReason).toBe("clearing_invalid_receipt");

    // Wrong operator signature fails closed
    const wrongOp = await buildSignedPaymentAndReceipt(payTo, "1000", {
      operatorAccount: PAYER_ACCOUNT,
    });
    const wrongOpRes = await runUpfrontGate(
      { receipt: wrongOp.receipt, requestDigest: wrongOp.digest },
      { payRequest: wrongOp.payRequest, tx: wrongOp.digest },
    );
    expect(wrongOpRes.result.type).toBe("payment-error");
    expect(wrongOpRes.handlerCalled).toBe(false);
    expect(wrongOpRes.errorReason).toBe("clearing_invalid_receipt");

    // Receipt paying another payTo fails closed
    const otherPayTo = "0x1111111111111111111111111111111111111111" as const;
    const wrongPayTo = await buildSignedPaymentAndReceipt(otherPayTo, "1000");
    const wrongPayToRes = await runUpfrontGate(
      { receipt: wrongPayTo.receipt, requestDigest: wrongPayTo.digest },
      { payRequest: wrongPayTo.payRequest, tx: wrongPayTo.digest },
    );
    expect(wrongPayToRes.result.type).toBe("payment-error");
    expect(wrongPayToRes.handlerCalled).toBe(false);
    expect(wrongPayToRes.errorReason).toBe("clearing_invalid_receipt");

    // Mismatched result.network or result.payer fails closed
    const wrongNet = await runUpfrontGate(
      { receipt, requestDigest: digest },
      { network: "eip155:8453" },
    );
    expect(wrongNet.result.type).toBe("payment-error");
    expect(wrongNet.handlerCalled).toBe(false);
    expect(wrongNet.errorReason).toBe("clearing_invalid_receipt");

    const wrongPayer = await runUpfrontGate(
      { receipt, requestDigest: digest },
      { payer: otherPayTo },
    );
    expect(wrongPayer.result.type).toBe("payment-error");
    expect(wrongPayer.handlerCalled).toBe(false);
    expect(wrongPayer.errorReason).toBe("clearing_invalid_receipt");

    // Missing receipt extra fails closed before handler executes
    const missing = await runUpfrontGate(undefined);
    expect(missing.result.type).toBe("payment-error");
    expect(missing.handlerCalled).toBe(false);
    expect(missing.errorReason).toBe("clearing_invalid_receipt");

    // Tampered cumulative in receipt fails closed before handler executes
    const tampered = await runUpfrontGate({
      receipt: { ...receipt, cumulative: "999999" },
      requestDigest: digest,
    });
    expect(tampered.result.type).toBe("payment-error");
    expect(tampered.handlerCalled).toBe(false);
    expect(tampered.errorReason).toBe("clearing_invalid_receipt");

    // Mismatched transaction digest fails closed before handler executes
    const wrongTx = await runUpfrontGate(
      { receipt, requestDigest: digest },
      { tx: CLEARING_EMPTY_ROOT },
    );
    expect(wrongTx.result.type).toBe("payment-error");
    expect(wrongTx.handlerCalled).toBe(false);
    expect(wrongTx.errorReason).toBe("clearing_invalid_receipt");
  });
});
