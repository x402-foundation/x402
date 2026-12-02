import { describe, it, expectTypeOf } from "vitest";
import {
  VerifyResponse,
  VerifySuccessResponse,
  VerifyFailureResponse,
  SettleResponse,
  SettleSuccessResponse,
  SettleFailureResponse,
  SettleError,
  VerifyError,
  FacilitatorTimeoutError,
  PaymentPayloadV2,
  PaymentRequirementsV2,
  PaymentRequiredV2,
  SchemeNetworkClient,
  SchemeNetworkClientV1,
  SchemeNetworkFacilitator,
  SchemeNetworkFacilitatorV1,
  PaymentFlowConfig,
  Network,
} from "../../../src/types";
import type {
  PaymentPayloadV1,
  PaymentRequirementsV1,
  PaymentRequiredV1,
  SettleResponseV1,
} from "../../../src/types/v1";
import {
  x402Client,
  PaymentResponseContext,
  SpendControlAsset,
} from "../../../src/client/x402Client";
import { x402HTTPClient, HTTPResourceResponse } from "../../../src/http/x402HTTPClient";
import { x402Facilitator } from "../../../src/facilitator/x402Facilitator";
import {
  x402ResourceServer,
  InitializedResourceServer,
  VerifiedPaymentCancelOptions,
  BeforeVerifyHook,
  AfterVerifyHook,
  BeforeSettleHook,
  isAfterSettleAborted,
  AfterSettleAbortedSettleResponse,
  CompletedSettlement,
  CompletedBeforeHandlerSettlement,
  ResourceVerifyResponse,
  definePaymentFlowConfig,
} from "../../../src/server";
import {
  x402HTTPResourceServer,
  InitializedHTTPResourceServer,
  HTTPProcessResult,
  HTTPResponseInstructions,
  ProtectedRequestHook,
  prepareHttpServer,
} from "../../../src/http";

describe("Type-level state machines", () => {
  describe("Facilitator response unions", () => {
    it("prevents invalid error fields on valid/successful responses", () => {
      const validVerify: VerifyResponse = { isValid: true, payer: "0xabc" };
      expectTypeOf(validVerify).toMatchTypeOf<VerifySuccessResponse>();

      // @ts-expect-error invalidReason is forbidden when isValid is true
      const invalidValidVerify: VerifyResponse = { isValid: true, invalidReason: "bad" };
      void invalidValidVerify;

      // @ts-expect-error invalidMessage is forbidden when isValid is true
      const invalidValidMsg: VerifyResponse = { isValid: true, invalidMessage: "bad" };
      void invalidValidMsg;

      const failedVerify: VerifyResponse = { isValid: false, invalidReason: "expired" };
      expectTypeOf(failedVerify).toMatchTypeOf<VerifyFailureResponse>();

      const validSettle: SettleResponse = {
        success: true,
        transaction: "0xtx",
        network: "eip155:8453",
      };
      expectTypeOf(validSettle).toMatchTypeOf<SettleSuccessResponse>();

      // @ts-expect-error errorReason is forbidden when success is true
      const badSettle: SettleResponse = {
        success: true,
        errorReason: "nope",
        transaction: "0xtx",
        network: "eip155:8453",
      };
      void badSettle;

      const failedSettle: SettleResponse = {
        success: false,
        errorReason: "insufficient_funds",
        transaction: "",
        network: "eip155:8453",
      };
      expectTypeOf(failedSettle).toMatchTypeOf<SettleFailureResponse>();

      // V1 settle response union
      const validV1: SettleResponseV1 = {
        success: true,
        transaction: "0xtx",
        network: "eip155:8453",
        payer: "0xpayer",
      };
      void validV1;

      // @ts-expect-error errorReason is forbidden when V1 success is true
      const badV1: SettleResponseV1 = {
        success: true,
        errorReason: "nope",
        transaction: "0xtx",
        network: "eip155:8453",
        payer: "0xpayer",
      };
      void badV1;
    });

    it("restricts VerifyError, SettleError, and FacilitatorTimeoutError to failure shapes", () => {
      const successVerify: VerifySuccessResponse = { isValid: true };
      const failureVerify: VerifyFailureResponse = { isValid: false, invalidReason: "bad" };
      new VerifyError(400, failureVerify);
      // @ts-expect-error VerifyError rejects VerifySuccessResponse
      new VerifyError(400, successVerify);

      const successSettle: SettleSuccessResponse = {
        success: true,
        transaction: "0xtx",
        network: "eip155:8453",
      };
      const failureSettle: SettleFailureResponse = {
        success: false,
        errorReason: "reverted",
        transaction: "",
        network: "eip155:8453",
      };
      new SettleError(400, failureSettle);
      // @ts-expect-error SettleError rejects SettleSuccessResponse
      new SettleError(400, successSettle);

      new FacilitatorTimeoutError("verify", 5000);
      new FacilitatorTimeoutError("settle", 5000);
      new FacilitatorTimeoutError("supported", 5000);
      // @ts-expect-error unknown operation is rejected
      new FacilitatorTimeoutError("refund", 5000);
    });

    it("narrows AfterSettleAbortedSettleResponse via isAfterSettleAborted type guard", () => {
      const response = {} as SettleResponse;
      if (isAfterSettleAborted(response)) {
        expectTypeOf(response).toEqualTypeOf<AfterSettleAbortedSettleResponse>();
        expectTypeOf(response.success).toEqualTypeOf<false>();
      }
    });

    it("forbids skipHandler on failed ResourceVerifyResponse", () => {
      const ok: ResourceVerifyResponse = { isValid: true, skipHandler: { body: { ok: true } } };
      void ok;

      const bad: ResourceVerifyResponse = {
        isValid: false,
        invalidReason: "bad",
        // @ts-expect-error skipHandler cannot exist when isValid is false
        skipHandler: { body: { ok: true } },
      };
      void bad;
    });
  });

  describe("Server initialization typestate", () => {
    it("blocks request/requirement/verify/settle methods on uninitialized x402ResourceServer", async () => {
      const uninit = new x402ResourceServer();
      const payload = {} as PaymentPayloadV2;
      const requirements = {} as PaymentRequirementsV2;

      // @ts-expect-error cannot call getSupportedKind before initialize()
      uninit.getSupportedKind(2, "eip155:8453", "exact");
      // @ts-expect-error cannot call getFacilitatorExtensions before initialize()
      uninit.getFacilitatorExtensions(2, "eip155:8453", "exact");
      // @ts-expect-error cannot call buildPaymentRequirements before initialize()
      void uninit.buildPaymentRequirements({
        scheme: "exact",
        payTo: "0x1",
        price: "$0.01",
        network: "eip155:8453",
      });
      // @ts-expect-error cannot call verifyPayment before initialize()
      void uninit.verifyPayment(payload, requirements);
      // @ts-expect-error cannot call settlePayment before initialize()
      void uninit.settlePayment(payload, requirements);

      const init = await uninit.initialize();
      expectTypeOf(init).toEqualTypeOf<InitializedResourceServer>();

      // Allowed once initialized
      init.getSupportedKind(2, "eip155:8453", "exact");
      init.getFacilitatorExtensions(2, "eip155:8453", "exact");
      void init.verifyPayment(payload, requirements);
      void init.settlePayment(payload, requirements);

      // @ts-expect-error cannot call register() after initialize()
      init.register("eip155:8453", {} as never);
    });

    it("blocks processHTTPRequest / processSettlement and prepareHttpServer(..., false) on uninitialized x402HTTPResourceServer", async () => {
      const rawServer = new x402ResourceServer();
      const uninitHttp = new x402HTTPResourceServer(rawServer, {});

      // @ts-expect-error cannot call processHTTPRequest before initialize()
      void uninitHttp.processHTTPRequest({} as never);
      // @ts-expect-error cannot call processSettlement before initialize()
      void uninitHttp.processSettlement({} as PaymentPayloadV2, {} as PaymentRequirementsV2);
      // @ts-expect-error cannot skip facilitator sync with an uninitialized HTTP server
      prepareHttpServer(uninitHttp, undefined, false);

      // Allowed with syncFacilitatorOnStart: true (default)
      const prepared = prepareHttpServer(uninitHttp);
      const readyFromPrepared = await prepared.init();
      expectTypeOf(readyFromPrepared).toEqualTypeOf<InitializedHTTPResourceServer>();

      const initHttp = await uninitHttp.initialize();
      expectTypeOf(initHttp).toEqualTypeOf<InitializedHTTPResourceServer>();
      expectTypeOf(initHttp.server).toEqualTypeOf<InitializedResourceServer>();

      // Allowed once initialized
      prepareHttpServer(initHttp, undefined, false);
      void initHttp.processHTTPRequest({} as never);
    });
  });

  describe("V1 vs V2 protocol version separation", () => {
    it("prevents cross-version mixing in x402Facilitator and enforces non-empty networks", () => {
      const facilitator = new x402Facilitator();
      const v2Payload = {} as PaymentPayloadV2;
      const v2Reqs = {} as PaymentRequirementsV2;
      const v1Payload = {} as PaymentPayloadV1;
      const v1Reqs = {} as PaymentRequirementsV1;
      const v2Scheme = {} as SchemeNetworkFacilitator;
      const v1Scheme = {} as SchemeNetworkFacilitatorV1;

      void facilitator.verify(v2Payload, v2Reqs);
      void facilitator.verify(v1Payload, v1Reqs);
      void facilitator.settle(v2Payload, v2Reqs);
      void facilitator.settle(v1Payload, v1Reqs);

      // @ts-expect-error cannot mix V2 payload with V1 requirements
      void facilitator.verify(v2Payload, v1Reqs);
      // @ts-expect-error cannot mix V1 payload with V2 requirements
      void facilitator.settle(v1Payload, v2Reqs);

      facilitator.register("eip155:8453", v2Scheme);
      facilitator.register(["eip155:8453"], v2Scheme);
      facilitator.registerV1("base" as Network, v1Scheme);
      // @ts-expect-error empty network array is forbidden
      facilitator.register([], v2Scheme);
      // @ts-expect-error empty network array is forbidden in registerV1
      facilitator.registerV1([], v1Scheme);
      // @ts-expect-error V1 scheme cannot be registered with V2 register()
      facilitator.register("eip155:8453", v1Scheme);
    });

    it("correlates V1/V2 return types in x402Client and x402HTTPClient", () => {
      const client = new x402Client();
      const httpClient = new x402HTTPClient(client);
      const v2Required = {} as PaymentRequiredV2;
      const v1Required = {} as PaymentRequiredV1;
      const v2Client = {} as SchemeNetworkClient;
      const v1Client = {} as SchemeNetworkClientV1;

      expectTypeOf(client.createPaymentPayload(v2Required)).toEqualTypeOf<
        Promise<PaymentPayloadV2>
      >();
      expectTypeOf(client.createPaymentPayload(v1Required)).toEqualTypeOf<
        Promise<PaymentPayloadV1>
      >();
      expectTypeOf(httpClient.createPaymentPayload(v2Required)).toEqualTypeOf<
        Promise<PaymentPayloadV2>
      >();
      expectTypeOf(httpClient.createPaymentPayload(v1Required)).toEqualTypeOf<
        Promise<PaymentPayloadV1>
      >();

      client.register("eip155:8453", v2Client);
      client.registerV1("base" as Network, v1Client);
      // @ts-expect-error V1 client cannot be registered with V2 register()
      client.register("eip155:8453", v1Client);
    });
  });

  describe("PaymentResponseContext, HTTPResourceResponse, and SpendControls", () => {
    it("prevents impossible PaymentResponseContext combinations", () => {
      const payload = {} as PaymentPayloadV2;
      const requirements = {} as PaymentRequirementsV2;
      const settleOk: SettleSuccessResponse = {
        success: true,
        transaction: "0xtx",
        network: "eip155:8453",
      };
      const settleFail: SettleFailureResponse = {
        success: false,
        errorReason: "reverted",
        transaction: "",
        network: "eip155:8453",
      };

      const okCtx: PaymentResponseContext = {
        outcome: "settled",
        paymentPayload: payload,
        requirements,
        settleResponse: settleOk,
      };
      void okCtx;

      // @ts-expect-error outcome: "settled" cannot carry SettleFailureResponse
      const badSettled: PaymentResponseContext = {
        outcome: "settled",
        paymentPayload: payload,
        requirements,
        settleResponse: settleFail,
      };
      void badSettled;

      // @ts-expect-error outcome: "payment_required" cannot carry settleResponse
      const badPr: PaymentResponseContext = {
        outcome: "payment_required",
        paymentPayload: payload,
        requirements,
        paymentRequired: {} as PaymentRequiredV2,
        settleResponse: settleOk,
      };
      void badPr;

      // @ts-expect-error outcome: "transport_error" requires error and forbids settleResponse
      const badTransport: PaymentResponseContext = {
        outcome: "transport_error",
        paymentPayload: payload,
        requirements,
        settleResponse: settleOk,
      };
      void badTransport;
    });

    it("prevents mismatched HTTPResourceResponse status and header combinations", () => {
      const settled: HTTPResourceResponse = {
        status: 200,
        body: {},
        paymentStatus: "settled",
        header: { success: true, transaction: "0xtx", network: "eip155:8453" },
      };
      void settled;

      // @ts-expect-error paymentStatus: "settled" requires header with success: true
      const badHttpSettled: HTTPResourceResponse = {
        status: 200,
        body: {},
        paymentStatus: "settled",
        header: {
          success: false,
          errorReason: "bad",
          transaction: "",
          network: "eip155:8453",
        },
      };
      void badHttpSettled;

      const badHttpNone: HTTPResourceResponse = {
        status: 200,
        body: {},
        paymentStatus: "none",
        // @ts-expect-error paymentStatus: "none" forbids header
        header: { success: true, transaction: "0xtx", network: "eip155:8453" },
      };
      void badHttpNone;
    });

    it("enforces AtomicAmount on SpendControlAsset.maxAmountPerPayment", () => {
      const validAsset: SpendControlAsset = {
        network: "eip155:8453",
        asset: "0xusdc",
        maxAmountPerPayment: "1000000",
      };
      void validAsset;

      const invalidAsset: SpendControlAsset = {
        network: "eip155:8453",
        asset: "0xusdc",
        // @ts-expect-error dollar string is forbidden for atomic maxAmountPerPayment
        maxAmountPerPayment: "$1.00",
      };
      void invalidAsset;
    });
  });

  describe("PaymentFlowConfig, Cancellation, HTTPProcessResult, and Hook Directives", () => {
    it("enforces PaymentFlowConfig default in supported and non-empty supported", () => {
      const validCfg = definePaymentFlowConfig({
        supported: ["authorization", "escrow"],
        default: "authorization",
      });
      void validCfg;

      definePaymentFlowConfig({
        supported: ["authorization"],
        // @ts-expect-error default must be a member of supported
        default: "escrow",
      });

      // @ts-expect-error supported cannot be empty
      const emptyCfg: PaymentFlowConfig = { supported: [], default: "authorization" };
      void emptyCfg;
    });

    it("prevents invalid VerifiedPaymentCancelOptions field mixes", () => {
      const ok1: VerifiedPaymentCancelOptions = { reason: "handler_threw", error: new Error("x") };
      const ok2: VerifiedPaymentCancelOptions = { reason: "handler_failed", responseStatus: 500 };
      const ok3: VerifiedPaymentCancelOptions = {
        reason: "after_verify_aborted",
        verifyResult: { isValid: true },
      };
      void ok1;
      void ok2;
      void ok3;

      // @ts-expect-error responseStatus is invalid on handler_threw
      const bad1: VerifiedPaymentCancelOptions = { reason: "handler_threw", responseStatus: 500 };
      void bad1;

      // @ts-expect-error verifyResult is invalid on handler_failed
      const bad2: VerifiedPaymentCancelOptions = {
        reason: "handler_failed",
        verifyResult: { isValid: true },
      };
      void bad2;
    });

    it("constrains CompletedSettlement phase-flow pairs and HTTPResponseInstructions HTML body", () => {
      const beforeOk: CompletedBeforeHandlerSettlement = {
        phase: "before-handler",
        flow: "upfront",
        result: { success: true, transaction: "0xtx", network: "eip155:8453" },
        requirements: {} as PaymentRequirementsV2,
      };
      void beforeOk;

      // @ts-expect-error authorization cannot be settled before-handler
      const badCompleted: CompletedSettlement = {
        phase: "before-handler",
        flow: "authorization",
        result: { success: true, transaction: "0xtx", network: "eip155:8453" },
        requirements: {} as PaymentRequirementsV2,
      };
      void badCompleted;

      const htmlOk: HTTPResponseInstructions = {
        status: 402,
        headers: {},
        isHtml: true,
        body: "<html></html>",
      };
      void htmlOk;

      // @ts-expect-error isHtml: true requires string body
      const htmlBad: HTTPResponseInstructions = {
        status: 402,
        headers: {},
        isHtml: true,
        body: { notHtml: true },
      };
      void htmlBad;

      const processResult = {} as HTTPProcessResult;
      if (processResult.type === "payment-verified" && processResult.paymentFlow === "upfront") {
        expectTypeOf(
          processResult.beforeHandlerSettlement,
        ).toEqualTypeOf<CompletedBeforeHandlerSettlement>();
      }
      if (
        processResult.type === "payment-verified" &&
        processResult.paymentFlow === "authorization"
      ) {
        expectTypeOf(processResult.beforeHandlerSettlement).toEqualTypeOf<undefined>();
      }
    });

    it("forbids conflicting hook directives", () => {
      // @ts-expect-error abort and skip cannot both be returned from BeforeVerifyHook
      const badBeforeVerify: BeforeVerifyHook = async () => ({
        abort: true,
        reason: "x",
        skip: true,
        result: { isValid: true },
      });
      void badBeforeVerify;

      // @ts-expect-error skipHandler and abort cannot both be returned from AfterVerifyHook
      const badAfterVerify: AfterVerifyHook = async () => ({
        skipHandler: true,
        abort: true,
        reason: "x",
      });
      void badAfterVerify;

      // @ts-expect-error abort and skip cannot both be returned from BeforeSettleHook
      const badBeforeSettle: BeforeSettleHook = async () => ({
        abort: true,
        reason: "x",
        skip: true,
        result: { success: true, transaction: "0xtx", network: "eip155:8453" },
      });
      void badBeforeSettle;

      // @ts-expect-error grantAccess and abort cannot both be returned from ProtectedRequestHook
      const badProtected: ProtectedRequestHook = async () => ({
        grantAccess: true,
        abort: true,
        reason: "x",
      });
      void badProtected;
    });
  });
});
