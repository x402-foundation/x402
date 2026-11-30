import { describe, it, expect } from "vitest";
import { FetchRequestAdapter } from "../../../src/http/fetchRequestAdapter";
import { x402HTTPResourceServer } from "../../../src/http/x402HTTPResourceServer";
import { x402HTTPClient } from "../../../src/http/x402HTTPClient";
import { x402ResourceServer } from "../../../src/server/x402ResourceServer";
import { x402Facilitator } from "../../../src/facilitator/x402Facilitator";
import {
  CashFacilitatorClient,
  CashSchemeNetworkFacilitator,
  CashSchemeNetworkServer,
  createCashX402Client,
} from "../../mocks";
import { Network } from "../../../src/types";

describe("FetchRequestAdapter", () => {
  it("runs the payment flow on Fetch API requests", async () => {
    const resourceServer = new x402ResourceServer(
      new CashFacilitatorClient(
        new x402Facilitator().register("x402:cash", new CashSchemeNetworkFacilitator()),
      ),
    ).register("x402:cash", new CashSchemeNetworkServer());
    await resourceServer.initialize();
    const httpServer = new x402HTTPResourceServer(resourceServer, {
      "GET /api/protected": {
        accepts: {
          scheme: "cash",
          payTo: "merchant@example.com",
          price: "$0.10",
          network: "x402:cash" as Network,
        },
      },
    });
    const url = "https://example.com/api/protected";
    const process = (request: Request) => {
      const adapter = new FetchRequestAdapter(request);
      return httpServer.processHTTPRequest({
        adapter,
        path: adapter.getPath(),
        method: adapter.getMethod(),
      });
    };

    const unpaid = await process(new Request(url));
    if (unpaid.type !== "payment-error") throw new Error(`unexpected ${unpaid.type}`);
    expect(unpaid.response.status).toBe(402);

    const client = new x402HTTPClient(createCashX402Client("John"));
    const paymentRequired = client.getPaymentRequiredResponse(
      name => unpaid.response.headers[name],
      unpaid.response.body,
    );
    expect(paymentRequired.resource.url).toBe(url);
    const paymentPayload = await client.createPaymentPayload(paymentRequired);

    const paid = await process(
      new Request(url, { headers: client.encodePaymentSignatureHeader(paymentPayload) }),
    );
    if (paid.type !== "payment-verified") throw new Error(`unexpected ${paid.type}`);
    const settlement = await httpServer.processSettlement(
      paid.paymentPayload,
      paid.paymentRequirements,
    );
    expect(settlement.success).toBe(true);
  });

  it("returns a missing header as undefined and missing Accept/User-Agent as empty strings", () => {
    const adapter = new FetchRequestAdapter(new Request("https://example.com/"));

    expect(adapter.getHeader("PAYMENT-SIGNATURE")).toBeUndefined();
    expect(adapter.getAcceptHeader()).toBe("");
    expect(adapter.getUserAgent()).toBe("");
  });

  it("collects repeated query parameters into arrays", () => {
    const adapter = new FetchRequestAdapter(
      new Request("https://example.com/search?q=x402&tag=a&tag=b"),
    );

    expect(adapter.getQueryParams()).toEqual({ q: "x402", tag: ["a", "b"] });
    expect(adapter.getQueryParam("q")).toBe("x402");
    expect(adapter.getQueryParam("tag")).toEqual(["a", "b"]);
    expect(adapter.getQueryParam("missing")).toBeUndefined();
  });

  it("keeps a __proto__ query key as an own property", () => {
    const params = new FetchRequestAdapter(
      new Request("https://example.com/?__proto__=a&__proto__=b"),
    ).getQueryParams();

    expect(Object.getPrototypeOf(params)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(params, "__proto__")?.value).toEqual(["a", "b"]);
  });

  it("parses a JSON body without consuming the request", async () => {
    const request = new Request("https://example.com/", {
      method: "POST",
      body: JSON.stringify({ prompt: "hi" }),
    });

    expect(await new FetchRequestAdapter(request).getBody()).toEqual({ prompt: "hi" });
    expect(await request.json()).toEqual({ prompt: "hi" });
  });

  it("returns undefined for a body that is not JSON", async () => {
    const request = new Request("https://example.com/", { method: "POST", body: "plain" });

    expect(await new FetchRequestAdapter(request).getBody()).toBeUndefined();
  });
});
