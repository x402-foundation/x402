import { describe, it, expect, vi } from "vitest";
import {
  x402ResourceServer,
  AfterSettleAbortError,
  isAfterSettleAborted,
  definePaymentFlowConfig,
} from "../../../src/server";
import { x402HTTPResourceServer, prepareHttpServer } from "../../../src/http";
import { x402Facilitator } from "../../../src/facilitator";
import { HTTPFacilitatorClient } from "../../../src/http/httpFacilitatorClient";
import { x402Client } from "../../../src/client/x402Client";
import { x402HTTPClient } from "../../../src/http/x402HTTPClient";
import { encodePaymentResponseHeader } from "../../../src/http";
import type { Network, SettleSuccessResponse } from "../../../src/types";
import {
  MockFacilitatorClient,
  MockSchemeNetworkServer,
  buildSupportedResponse,
  buildPaymentPayload,
  buildPaymentRequirements,
  buildVerifyResponse,
  buildSettleResponse,
} from "../../mocks";

describe("Type-level state machine runtime invariants", () => {
  describe("x402ResourceServer atomic initialization & isInitialized()", () => {
    it("reports isInitialized() false before initialize() and true after", async () => {
      const client = new MockFacilitatorClient(buildSupportedResponse());
      const server = new x402ResourceServer(client);

      expect(server.isInitialized()).toBe(false);
      const initialized = await server.initialize();
      expect(server.isInitialized()).toBe(true);
      expect(initialized.isInitialized()).toBe(true);
    });

    it("preserves prior supported mappings when a subsequent re-initialize fails", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const client = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
      );
      const server = new x402ResourceServer(client);
      const initialized = await server.initialize();
      expect(initialized.getSupportedKind(2, "eip155:8453" as Network, "exact")).toBeDefined();

      // Cause subsequent getSupported() to throw
      vi.spyOn(client, "getSupported").mockRejectedValueOnce(new Error("facilitator down"));
      await expect(initialized.initialize()).rejects.toThrow("Failed to initialize");

      // Prior mapping must remain intact (atomic swap)
      expect(initialized.getSupportedKind(2, "eip155:8453" as Network, "exact")).toBeDefined();
      warnSpy.mockRestore();
    });

    it("does not mutate the original SettleSuccessResponse when AfterSettleAbortError is thrown", async () => {
      const originalReceipt: SettleSuccessResponse = {
        success: true,
        transaction: "0xdeposit",
        network: "eip155:8453" as Network,
        payer: "0xpayer",
        amount: "1000",
      };
      const client = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        originalReceipt,
      );
      const server = await new x402ResourceServer(client)
        .register("test:network" as Network, new MockSchemeNetworkServer("test-scheme"))
        .onAfterSettle(async () => {
          throw new AfterSettleAbortError("store_down", "cannot persist");
        })
        .initialize();

      const result = await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements());

      expect(isAfterSettleAborted(result)).toBe(true);
      expect(result.success).toBe(false);
      // Original object remains unmutated
      expect(originalReceipt.success).toBe(true);
      expect(isAfterSettleAborted(originalReceipt)).toBe(false);
    });

    it("short-circuits beforeSettle skip when result.success is false without running afterSettle", async () => {
      const afterSettle = vi.fn(async () => {});
      const client = new MockFacilitatorClient(buildSupportedResponse());
      const server = await new x402ResourceServer(client)
        .register("test:network" as Network, new MockSchemeNetworkServer("test-scheme"))
        .onBeforeSettle(async () => ({
          skip: true,
          result: {
            success: false,
            errorReason: "pre_rejected",
            transaction: "",
            network: "test:network" as Network,
          },
        }))
        .onAfterSettle(afterSettle)
        .initialize();

      const result = await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements());
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorReason).toBe("pre_rejected");
      }
      expect(afterSettle).not.toHaveBeenCalled();
    });

    it("does not attach skipHandler when verify response has isValid: false", async () => {
      const client = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: false, invalidReason: "bad_sig" }),
      );
      const server = await new x402ResourceServer(client)
        .register("test:network" as Network, new MockSchemeNetworkServer("test-scheme"))
        .onAfterVerify(async () => ({ skipHandler: true, response: { body: { ignored: true } } }))
        .initialize();

      const result = await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());
      expect(result.isValid).toBe(false);
      expect("skipHandler" in result).toBe(false);
    });
  });

  describe("x402HTTPResourceServer & prepareHttpServer state machine", () => {
    it("reports isInitialized() and handles prepareHttpServer retry + concurrent init", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const client = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
      );
      const getSupportedSpy = vi.spyOn(client, "getSupported");
      getSupportedSpy.mockRejectedValueOnce(new Error("transient outage"));

      const resourceServer = new x402ResourceServer(client).register(
        "eip155:8453" as Network,
        new MockSchemeNetworkServer("exact"),
      );
      const httpServer = new x402HTTPResourceServer(resourceServer, {
        "GET /test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$0.01",
            network: "eip155:8453" as Network,
          },
        },
      });

      expect(httpServer.isInitialized()).toBe(false);

      const prepared = prepareHttpServer(httpServer, undefined, true);

      // First init fails due to transient error -> transitions back to idle
      await expect(prepared.init()).rejects.toThrow("Failed to initialize");
      expect(httpServer.isInitialized()).toBe(false);

      // Concurrent retry calls share the same initialization and resolve to ready
      const [ready1, ready2] = await Promise.all([prepared.init(), prepared.init()]);
      expect(ready1.isInitialized()).toBe(true);
      expect(ready2).toBe(ready1);

      // Subsequent init returns immediately from ready state
      const ready3 = await prepared.init();
      expect(ready3).toBe(ready1);

      // syncFacilitatorOnStart: false returns ready immediately for initialized server
      const preReady = prepareHttpServer(ready1, undefined, false);
      expect(await preReady.init()).toBe(ready1);
      warnSpy.mockRestore();
    });
  });

  describe("definePaymentFlowConfig helper", () => {
    it("returns the validated payment flow config object", () => {
      const cfg = definePaymentFlowConfig({
        supported: ["authorization", "escrow"],
        default: "authorization",
      });
      expect(cfg).toEqual({
        supported: ["authorization", "escrow"],
        default: "authorization",
      });
    });
  });

  describe("x402Facilitator empty network guard", () => {
    it("throws when register or registerV1 is given an empty network array at runtime", () => {
      const facilitator = new x402Facilitator();
      expect(() => facilitator.register([] as never, {} as never)).toThrow(
        "At least one network must be provided",
      );
      expect(() => facilitator.registerV1([] as never, {} as never)).toThrow(
        "At least one network must be provided",
      );
    });
  });

  describe("HTTPFacilitatorClient Zod boundary validation", () => {
    it("rejects isValid: true with non-null invalidReason and strips null error fields", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      try {
        const client = new HTTPFacilitatorClient({ url: "https://facilitator.test" });

        // Accepts null error fields on success and strips them
        fetchMock.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              isValid: true,
              invalidReason: null,
              invalidMessage: null,
              payer: "0x1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        const valid = await client.verify(buildPaymentPayload(), buildPaymentRequirements());
        expect(valid).toEqual({ isValid: true, payer: "0x1" });

        // Rejects non-null invalidReason on isValid: true
        fetchMock.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              isValid: true,
              invalidReason: "contradiction",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        await expect(
          client.verify(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow();

        // Rejects non-null errorReason on success: true
        fetchMock.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: true,
              errorReason: "contradiction",
              transaction: "0xtx",
              network: "eip155:8453",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        await expect(
          client.settle(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("x402HTTPClient discriminated HTTPResourceResponse", () => {
    it("emits settle_failed outcome when PAYMENT-RESPONSE has success: false", async () => {
      const receivedOutcomes: string[] = [];
      const coreClient = new x402Client().onPaymentResponse(async ctx => {
        receivedOutcomes.push(ctx.outcome);
        if (ctx.outcome === "settle_failed") {
          expect(ctx.settleResponse.success).toBe(false);
          expect(ctx.settleResponse.errorReason).toBe("reverted");
        }
      });
      const httpClient = new x402HTTPClient(coreClient);

      const failedHeader = encodePaymentResponseHeader(
        buildSettleResponse({
          success: false,
          errorReason: "reverted",
          transaction: "",
        }),
      );

      const getHeader = (name: string) =>
        name.toLowerCase() === "payment-response" ? failedHeader : null;
      const parsed = httpClient.parsePaymentResult({ status: 402, getHeader, body: {} });
      expect(parsed.paymentStatus).toBe("settle_failed");

      await httpClient.processPaymentResult(buildPaymentPayload(), getHeader, 402);
      expect(receivedOutcomes).toEqual(["settle_failed"]);
    });

    it("emits payment_required outcome on 402 with PAYMENT-REQUIRED header and parses non-JSON response", async () => {
      const receivedOutcomes: string[] = [];
      const coreClient = new x402Client().onPaymentResponse(async ctx => {
        receivedOutcomes.push(ctx.outcome);
      });
      const httpClient = new x402HTTPClient(coreClient);
      const prHeader = Buffer.from(
        JSON.stringify({
          x402Version: 2,
          resource: { url: "https://example.com", description: "d", mimeType: "text/plain" },
          accepts: [buildPaymentRequirements()],
        }),
      ).toString("base64");

      await httpClient.processPaymentResult(
        buildPaymentPayload(),
        name => (name.toLowerCase() === "payment-required" ? prHeader : null),
        402,
      );
      expect(receivedOutcomes).toEqual(["payment_required"]);

      const textResponse = new Response("plain body", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
      const parsedText = await httpClient.processResponse(textResponse);
      expect(parsedText.paymentStatus).toBe("none");
      expect(parsedText.body).toBe("plain body");

      const jsonResponse = new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
      const parsedJson = await httpClient.processResponse(jsonResponse);
      expect(parsedJson.body).toEqual({ ok: true });

      const noCtResponse = new Response("raw", { status: 200 });
      noCtResponse.headers.delete("content-type");
      const parsedNoCt = await httpClient.processResponse(noCtResponse);
      expect(parsedNoCt.body).toBe("raw");

      // handlePaymentRequired on V1 skips v2 extension hooks
      const v1Handle = await httpClient.handlePaymentRequired({
        x402Version: 1,
        accepts: [],
      });
      expect(v1Handle).toBeNull();

      // processPaymentResult on V1 payload returns without firing v2 hooks
      const v1Res = await httpClient.processPaymentResult(
        {
          x402Version: 1,
          scheme: "exact",
          network: "eip155:8453" as Network,
          payload: {},
        },
        () => null,
        200,
      );
      expect(v1Res.recovered).toBe(false);

      // processPaymentResult on 402 with V1 PAYMENT-REQUIRED header falls back to no_payment_header
      const v1PrHeader = Buffer.from(JSON.stringify({ x402Version: 1, accepts: [] })).toString(
        "base64",
      );
      await httpClient.processPaymentResult(
        buildPaymentPayload(),
        name => (name.toLowerCase() === "payment-required" ? v1PrHeader : null),
        402,
      );
      expect(receivedOutcomes).toEqual(["payment_required", "no_payment_header"]);
    });
  });

  describe("x402Client V1/V2 registration and spendControls decimal edge cases", () => {
    it("supports V1 scheme registration via fromConfig and creates V1 payloads", async () => {
      const client = x402Client.fromConfig({
        schemes: [
          {
            network: "eip155:8453" as Network,
            x402Version: 1,
            client: {
              scheme: "exact",
              createPaymentPayload: async (x402Version, req) => ({
                x402Version,
                scheme: req.scheme,
                network: req.network,
                payload: { sig: "0xv1" },
              }),
            },
          },
        ],
        spendControls: false,
      });

      const v1Payload = await client.createPaymentPayload({
        x402Version: 1,
        accepts: [
          {
            scheme: "exact",
            network: "eip155:8453" as Network,
            maxAmountRequired: "100",
            resource: "https://example.com",
            description: "test",
            mimeType: "application/json",
            payTo: "0xabc",
            maxTimeoutSeconds: 60,
            asset: "0xusdc",
          },
        ],
      });

      expect(v1Payload.x402Version).toBe(1);
      expect(v1Payload.scheme).toBe("exact");
    });

    it("handles non-atomic decimal ledger amounts under spendControls", async () => {
      const client = x402Client.fromConfig({
        schemes: [
          {
            network: "xrpl:0" as Network,
            client: {
              scheme: "exact",
              createPaymentPayload: async () => ({ x402Version: 2, payload: {} }),
            },
          },
        ],
        spendControls: {
          maxAmountPerPayment: "$1.00",
          allowedAssets: [
            { network: "xrpl:0" as Network, asset: "RLUSD", maxAmountPerPayment: "100" },
          ],
        },
      });

      // Decimal amount rejected when per-asset atomic cap is configured
      await expect(
        client.createPaymentPayload({
          x402Version: 2,
          resource: { url: "https://example.com", description: "d", mimeType: "application/json" },
          accepts: [
            buildPaymentRequirements({
              scheme: "exact",
              network: "xrpl:0" as Network,
              asset: "RLUSD",
              amount: "0.5",
            }),
          ],
        }),
      ).rejects.toThrow("spendControls.allowedAssets maxAmountPerPayment");

      // Decimal amount allowed when maxAmountPerPayment is disabled and no per-asset cap
      const uncapped = x402Client.fromConfig({
        schemes: [
          {
            network: "xrpl:0" as Network,
            client: {
              scheme: "exact",
              createPaymentPayload: async () => ({ x402Version: 2, payload: {} }),
            },
          },
        ],
        spendControls: {
          maxAmountPerPayment: false,
          allowedAssets: true,
        },
      });

      const okPayload = await uncapped.createPaymentPayload({
        x402Version: 2,
        resource: { url: "https://example.com", description: "d", mimeType: "application/json" },
        accepts: [
          buildPaymentRequirements({
            scheme: "exact",
            network: "xrpl:0" as Network,
            asset: "RLUSD",
            amount: "0.5",
          }),
        ],
      });
      expect(okPayload.x402Version).toBe(2);

      // Decimal amount exceeding USD cap triggers usd_cap rejection with default asset symbol
      const usdCapped = x402Client.fromConfig({
        schemes: [
          {
            network: "eip155:8453" as Network,
            x402Version: 2,
            client: {
              scheme: "exact",
              findDefaultAsset: () => ({
                asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
                decimals: 6,
                symbol: "USDC",
              }),
              createPaymentPayload: async () => ({ x402Version: 2, payload: {} }),
            },
          },
        ],
        spendControls: {
          maxAmountPerPayment: "$0.10",
        },
      });
      await expect(
        usdCapped.createPaymentPayload({
          x402Version: 2,
          resource: { url: "https://example.com", description: "d", mimeType: "application/json" },
          accepts: [
            buildPaymentRequirements({
              scheme: "exact",
              network: "eip155:8453" as Network,
              asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              amount: "0.5",
            }),
          ],
        }),
      ).rejects.toThrow("spendControls.maxAmountPerPayment");

      // Decimal amount within USD cap passes
      const withinUsdCap = await usdCapped.createPaymentPayload({
        x402Version: 2,
        resource: { url: "https://example.com", description: "d", mimeType: "application/json" },
        accepts: [
          buildPaymentRequirements({
            scheme: "exact",
            network: "eip155:8453" as Network,
            asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
            amount: "0.05",
          }),
        ],
      });
      expect(withinUsdCap.x402Version).toBe(2);

      // Default asset with decimal amount and USD cap disabled passes
      const uncappedDefault = x402Client.fromConfig({
        schemes: [
          {
            network: "eip155:8453" as Network,
            x402Version: 2,
            client: {
              scheme: "exact",
              findDefaultAsset: () => ({
                asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
                decimals: 6,
                symbol: "USDC",
              }),
              createPaymentPayload: async () => ({ x402Version: 2, payload: {} }),
            },
          },
        ],
        spendControls: {
          maxAmountPerPayment: false,
        },
      });
      const okUncappedDefault = await uncappedDefault.createPaymentPayload({
        x402Version: 2,
        resource: { url: "https://example.com", description: "d", mimeType: "application/json" },
        accepts: [
          buildPaymentRequirements({
            scheme: "exact",
            network: "eip155:8453" as Network,
            asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
            amount: "99.5",
          }),
        ],
      });
      expect(okUncappedDefault.x402Version).toBe(2);
    });
  });

  describe("x402Facilitator V1 verify & settle dispatch", () => {
    it("verifies and settles V1 payloads via registerV1", async () => {
      const facilitator = new x402Facilitator().registerV1("eip155:8453" as Network, {
        scheme: "exact",
        caipFamily: "eip155:*",
        getExtra: () => undefined,
        getSigners: () => ["0xsigner"],
        verify: async () => ({ isValid: true, payer: "0xv1payer" }),
        settle: async () => ({
          success: true,
          transaction: "0xv1tx",
          network: "eip155:8453" as Network,
          payer: "0xv1payer",
        }),
      });

      const v1Payload = {
        x402Version: 1 as const,
        scheme: "exact",
        network: "eip155:8453" as Network,
        payload: { sig: "0x1" },
      };
      const v1Req = {
        scheme: "exact",
        network: "eip155:8453" as Network,
        maxAmountRequired: "100",
        resource: "https://example.com",
        description: "v1",
        mimeType: "application/json",
        payTo: "0xabc",
        maxTimeoutSeconds: 60,
        asset: "0xusdc",
      };

      const verified = await facilitator.verify(v1Payload, v1Req);
      expect(verified.isValid).toBe(true);
      const settled = await facilitator.settle(v1Payload, v1Req);
      expect(settled.success).toBe(true);
    });
  });

  describe("x402HTTPResourceServer HTML response instructions & paywall state machine", () => {
    it("builds HTML instructions for skipHandler and settlement failure responses and caches paywall load", async () => {
      const client = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({ success: true, network: "eip155:8453" as Network }),
      );
      const resourceServer = new x402ResourceServer(client)
        .register("eip155:8453" as Network, new MockSchemeNetworkServer("exact"))
        .onAfterVerify(async () => ({
          skipHandler: true,
          response: { contentType: "text/html", body: 42 },
        }));

      const httpServer = await new x402HTTPResourceServer(resourceServer, {
        "GET /html": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$0.01",
            network: "eip155:8453" as Network,
          },
          settlementFailedResponseBody: () => ({
            contentType: "text/html",
            body: "<h1>Settlement failed</h1>",
          }),
        },
      }).initialize();

      const browserAdapter = {
        getHeader: () => undefined,
        getMethod: () => "GET",
        getPath: () => "/html",
        getUrl: () => "https://example.com/html",
        getAcceptHeader: () => "text/html",
        getUserAgent: () => "Mozilla/5.0",
      };

      // Concurrent browser requests exercise loading + unavailable/loaded paywall state transitions
      const [unpaid1, unpaid2] = await Promise.all([
        httpServer.processHTTPRequest({ adapter: browserAdapter, path: "/html", method: "GET" }),
        httpServer.processHTTPRequest({ adapter: browserAdapter, path: "/html", method: "GET" }),
      ]);
      expect(unpaid1.type).toBe("payment-error");
      expect(unpaid2.type).toBe("payment-error");

      // Third browser request hits cached loaded/unavailable state
      const unpaid3 = await httpServer.processHTTPRequest({
        adapter: browserAdapter,
        path: "/html",
        method: "GET",
      });
      expect(unpaid3.type).toBe("payment-error");

      // Skip-handler with HTML content-type coerces body to string with isHtml: true
      const reqs = await resourceServer.initialize().then(s =>
        s.buildPaymentRequirements({
          scheme: "exact",
          payTo: "0xabc",
          price: "$0.01",
          network: "eip155:8453" as Network,
        }),
      );
      const sigHeader = Buffer.from(
        JSON.stringify(buildPaymentPayload({ accepted: reqs[0] })),
      ).toString("base64");
      const paidResult = await httpServer.processHTTPRequest({
        adapter: {
          ...browserAdapter,
          getHeader: name => (name.toLowerCase() === "payment-signature" ? sigHeader : undefined),
        },
        path: "/html",
        method: "GET",
      });
      expect(paidResult.type).toBe("payment-handled");
      if (paidResult.type === "payment-handled") {
        expect(paidResult.response.isHtml).toBe(true);
        expect(paidResult.response.body).toBe("42");
      }

      // Settlement failure with HTML settlementFailedResponseBody
      client.setSettleResponse(
        buildSettleResponse({
          success: false,
          errorReason: "insufficient_funds",
          network: "eip155:8453" as Network,
        }),
      );
      const failedSettle = await httpServer.processSettlement(
        buildPaymentPayload({ accepted: reqs[0] }),
        reqs[0],
        undefined,
        { request: { adapter: browserAdapter, path: "/html", method: "GET" } },
      );
      expect(failedSettle.success).toBe(false);
      if (!failedSettle.success) {
        expect(failedSettle.response.isHtml).toBe(true);
        expect(failedSettle.response.body).toBe("<h1>Settlement failed</h1>");
      }

      // Skip-handler settlement failure returns payment-error with 402 response
      const failedSkipResult = await httpServer.processHTTPRequest({
        adapter: {
          ...browserAdapter,
          getHeader: name => (name.toLowerCase() === "payment-signature" ? sigHeader : undefined),
        },
        path: "/html",
        method: "GET",
      });
      expect(failedSkipResult.type).toBe("payment-error");
    });

    it("dispatches all four VerifiedPaymentCancelOptions reasons with typed context", async () => {
      const seenReasons: string[] = [];
      const client = new MockFacilitatorClient(buildSupportedResponse());
      const server = await new x402ResourceServer(client)
        .register("test:network" as Network, new MockSchemeNetworkServer("test-scheme"))
        .onVerifiedPaymentCanceled(async ctx => {
          seenReasons.push(ctx.reason);
        })
        .initialize();

      const payload = buildPaymentPayload();
      const reqs = buildPaymentRequirements();
      await server
        .createPaymentCancellationDispatcher(payload, reqs)
        .cancel({ reason: "handler_threw", error: new Error("boom") });
      await server
        .createPaymentCancellationDispatcher(payload, reqs)
        .cancel({ reason: "handler_failed", responseStatus: 500 });
      await server
        .createPaymentCancellationDispatcher(payload, reqs)
        .cancel({ reason: "after_verify_aborted", verifyResult: { isValid: true } });
      await server
        .createPaymentCancellationDispatcher(payload, reqs)
        .cancel({ reason: "settlement_preflight_failed", error: new Error("preflight") });

      expect(seenReasons).toEqual([
        "handler_threw",
        "handler_failed",
        "after_verify_aborted",
        "settlement_preflight_failed",
      ]);
    });
  });

  describe("HTTPFacilitatorClient non-200 contradictory status payloads", () => {
    it("throws generic Error instead of VerifyError/SettleError when non-200 returns isValid:true or success:true", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      try {
        const client = new HTTPFacilitatorClient({ url: "https://facilitator.test" });

        fetchMock.mockResolvedValueOnce(
          new Response(JSON.stringify({ isValid: true }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          }),
        );
        await expect(
          client.verify(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow("Facilitator verify failed (500)");

        fetchMock.mockResolvedValueOnce(
          new Response(
            JSON.stringify({ success: true, transaction: "0x1", network: "eip155:8453" }),
            {
              status: 500,
              headers: { "Content-Type": "application/json" },
            },
          ),
        );
        await expect(
          client.settle(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow("Facilitator settle failed (500)");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("strips null optional fields on valid verify/settle responses and rejects non-null error fields on success", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      try {
        const client = new HTTPFacilitatorClient({ url: "https://facilitator.test" });

        fetchMock.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              isValid: true,
              invalidReason: null,
              invalidMessage: null,
              payer: null,
              extensions: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        const verifyOk = await client.verify(buildPaymentPayload(), buildPaymentRequirements());
        expect(verifyOk).toEqual({ isValid: true });

        fetchMock.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              isValid: false,
              invalidReason: "bad_sig",
              invalidMessage: null,
              payer: null,
              extensions: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        const verifyFail = await client.verify(buildPaymentPayload(), buildPaymentRequirements());
        expect(verifyFail).toEqual({ isValid: false, invalidReason: "bad_sig" });

        fetchMock.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: true,
              transaction: "0xabc",
              network: "eip155:8453",
              errorReason: null,
              errorMessage: null,
              payer: null,
              extensions: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        const settleOk = await client.settle(buildPaymentPayload(), buildPaymentRequirements());
        expect(settleOk).toEqual({
          success: true,
          transaction: "0xabc",
          network: "eip155:8453",
        });

        fetchMock.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: false,
              errorReason: "insufficient_funds",
              errorMessage: null,
              payer: null,
              transaction: "",
              network: "eip155:8453",
              extensions: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        const settleFail = await client.settle(buildPaymentPayload(), buildPaymentRequirements());
        expect(settleFail).toEqual({
          success: false,
          errorReason: "insufficient_funds",
          transaction: "",
          network: "eip155:8453",
        });

        fetchMock.mockResolvedValueOnce(
          new Response(JSON.stringify({ isValid: true, invalidReason: "contradictory" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        await expect(
          client.verify(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow("Facilitator verify returned invalid data");

        fetchMock.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: true,
              transaction: "0x1",
              network: "eip155:8453",
              errorReason: "contradictory",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        await expect(
          client.settle(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow("Facilitator settle returned invalid data");
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("x402HTTPResourceServer.isInitialized() and isAfterSettleAborted guards", () => {
    it("tracks initialization state on x402HTTPResourceServer and handles non-aborted values in isAfterSettleAborted", async () => {
      const facilitator = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
      );
      const resourceServer = new x402ResourceServer(facilitator).register(
        "eip155:8453",
        new MockSchemeNetworkServer("exact"),
      );
      const httpServer = new x402HTTPResourceServer(resourceServer, {
        "GET /test": {
          accepts: {
            scheme: "exact",
            network: "eip155:8453",
            payTo: "0x123",
            price: "$0.01",
          },
        },
      });

      expect(httpServer.isInitialized()).toBe(false);
      const initializedHttp = await httpServer.initialize();
      expect(httpServer.isInitialized()).toBe(true);
      expect(initializedHttp.isInitialized()).toBe(true);

      const preparedAlready = prepareHttpServer(initializedHttp, false);
      expect(await preparedAlready.init()).toBe(initializedHttp);

      const plainSettle: SettleSuccessResponse = {
        success: true,
        transaction: "0xabc",
        network: "eip155:8453",
      };
      expect(isAfterSettleAborted(plainSettle)).toBe(false);
    });
  });
});
