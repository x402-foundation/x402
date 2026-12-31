import { describe, it, expect, vi, beforeEach } from "vitest";
import { x402Client, x402HTTPClient, type PaymentResponseContext } from "@x402/core/client";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
  formatSSEEvent,
} from "@x402/core/http";
import type { StreamEndEvent, StreamPaymentResponseEvent } from "@x402/core/server";
import type {
  PaymentRequired,
  PaymentRequirements,
  SchemeNetworkClient,
  SettleResponse,
} from "@x402/core/types";
import {
  PaymentStreamAbortError,
  PaymentStreamOpenError,
  wrapFetchWithPaymentStream,
  type SSEEvent,
} from "./index";

const URL_OPEN = "https://api.example.com/chat?session=1";
const RESOURCE_URL = "https://resource.example.com/elsewhere";
const NETWORK = "eip155:84532" as const;
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const STREAM_ID = "ms_0123456789abcdef0123456789abcdef";

const baseRequirements: PaymentRequirements = {
  scheme: "exact",
  network: NETWORK,
  amount: "1000",
  asset: ASSET,
  payTo: "0x1234567890123456789012345678901234567890",
  maxTimeoutSeconds: 300,
  extra: {},
};

const offer = (stream?: Record<string, unknown>, error?: string): PaymentRequired => ({
  x402Version: 2,
  ...(error ? { error } : {}),
  resource: { url: RESOURCE_URL, description: "chat", mimeType: "text/event-stream" },
  accepts: [{ ...baseRequirements, extra: stream ? { ...baseRequirements.extra, stream } : {} }],
});

const meteredOffer = offer({ chunk: 1, unit: "token", unitsPerChunk: 2 });
const refillOffer = (chunk: number) => offer({ id: STREAM_ID, chunk });

const settled = (amount: string): SettleResponse => ({
  success: true,
  transaction: `0xtx${amount}`,
  network: NETWORK,
  payer: "0xpayer",
  amount,
});

const summary: StreamEndEvent = {
  chunksPurchased: 2,
  unitsDelivered: 3,
  totalCharged: "2000",
  reason: "complete",
};

const appFrame = (data: string) => formatSSEEvent("message", data);
const controlFrame = (event: string, payload: unknown) =>
  formatSSEEvent(event, JSON.stringify(payload), { allowControlEvent: true });
const paymentRequiredFrame = (chunk: number) =>
  controlFrame("x402-payment-required", refillOffer(chunk));
const paymentResponseFrame = (event: StreamPaymentResponseEvent) =>
  controlFrame("x402-payment-response", event);
const streamEndFrame = controlFrame("x402-stream-end", summary);

/**
 * Builds a pull-driven SSE body that only produces a frame when the reader asks for one.
 *
 * @param frames - SSE frames, one per chunk
 * @param onCancel - Called when the client cancels the body
 * @returns The body stream
 */
function sseBody(frames: string[], onCancel?: () => void): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const queue = [...frames];
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const frame = queue.shift();
        if (frame === undefined) {
          controller.close();
        } else {
          controller.enqueue(encoder.encode(frame));
        }
      },
      cancel: onCancel,
    },
    { highWaterMark: 0 },
  );
}

const sseResponse = (
  frames: string[],
  headers: Record<string, string> = {},
  onCancel?: () => void,
) =>
  new Response(sseBody(frames, onCancel), {
    status: 200,
    headers: { "Content-Type": "text/event-stream", ...headers },
  });

const paymentRequiredResponse = (paymentRequired: PaymentRequired) =>
  new Response(JSON.stringify({}), {
    status: 402,
    headers: {
      "Content-Type": "application/json",
      "PAYMENT-REQUIRED": encodePaymentRequiredHeader(paymentRequired),
    },
  });

/**
 * Collects every event a stream yields.
 *
 * @param stream - Stream to drain
 * @returns The yielded events
 */
async function collect(stream: AsyncIterable<SSEEvent>): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

const signatureOf = (request: Request) => {
  const header = request.headers.get("PAYMENT-SIGNATURE");
  return header ? decodePaymentSignatureHeader(header) : undefined;
};

describe("wrapFetchWithPaymentStream()", () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
  let client: x402Client;
  let paymentResponses: PaymentResponseContext[];
  let signatures: number;

  const requests = () => fetchMock.mock.calls.map(([request]) => request as Request);

  beforeEach(() => {
    signatures = 0;
    paymentResponses = [];
    const scheme: SchemeNetworkClient = {
      scheme: "exact",
      findDefaultAsset: asset =>
        asset === ASSET ? { asset: ASSET, decimals: 6, symbol: "USDC" } : undefined,
      createPaymentPayload: async x402Version => ({
        x402Version,
        payload: { signature: `sig-${++signatures}` },
      }),
    };
    client = new x402Client().register(NETWORK, scheme).onPaymentResponse(async ctx => {
      paymentResponses.push(ctx);
    });
    fetchMock = vi.fn<typeof globalThis.fetch>();
  });

  it("pays a 402 metered offer, opens with PAYMENT-STREAM, yields events, and records the summary", async () => {
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(
        sseResponse([
          appFrame('{"delta":"Hello"}'),
          formatSSEEvent("token", "world"),
          streamEndFrame,
        ]),
      );

    const stream = await wrapFetchWithPaymentStream(fetchMock, client)(URL_OPEN, {
      method: "POST",
      body: '{"prompt":"hi"}',
    });
    expect(stream.response.status).toBe(200);
    expect(stream.summary).toBeUndefined();

    expect(await collect(stream)).toEqual([
      { event: "message", data: '{"delta":"Hello"}' },
      { event: "token", data: "world" },
    ]);
    expect(stream.summary).toEqual(summary);

    const [unpaid, paid] = requests();
    expect(unpaid.headers.get("Accept")).toBe("text/event-stream");
    expect(unpaid.headers.has("PAYMENT-STREAM")).toBe(false);
    expect(paid.url).toBe(URL_OPEN);
    expect(paid.method).toBe("POST");
    expect(await paid.text()).toBe('{"prompt":"hi"}');
    expect(paid.headers.get("Accept")).toBe("text/event-stream");
    expect(paid.headers.get("PAYMENT-STREAM")).toBe("v1");
    expect(signatureOf(paid)?.payload).toEqual({ signature: "sig-1" });
  });

  it("keeps a caller-supplied Accept header", async () => {
    fetchMock.mockResolvedValueOnce(sseResponse([appFrame("a")]));

    await wrapFetchWithPaymentStream(fetchMock, client)(URL_OPEN, {
      headers: { Accept: "text/event-stream, application/json" },
    });

    expect(requests()[0].headers.get("Accept")).toBe("text/event-stream, application/json");
  });

  it("pays refills with a bodyless POST to the original URL carrying only PAYMENT-SIGNATURE", async () => {
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(
        sseResponse([
          appFrame("1"),
          appFrame("2"),
          paymentRequiredFrame(2),
          appFrame("3"),
          paymentRequiredFrame(3),
          appFrame("4"),
          streamEndFrame,
        ]),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "conflict" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
      );

    const stream = await wrapFetchWithPaymentStream(fetchMock, client)(URL_OPEN, {
      method: "PUT",
      headers: { Authorization: "Bearer secret", "Content-Type": "application/json" },
      body: "{}",
    });

    expect((await collect(stream)).map(event => event.data)).toEqual(["1", "2", "3", "4"]);
    const refills = requests().slice(2);
    expect(refills).toHaveLength(2);
    for (const [index, refill] of refills.entries()) {
      expect(refill.url).toBe(URL_OPEN);
      expect(refill.method).toBe("POST");
      expect(refill.redirect).toBe("error");
      expect(refill.body).toBeNull();
      const headerNames: string[] = [];
      refill.headers.forEach((_, name) => headerNames.push(name));
      expect(headerNames).toEqual(["payment-signature"]);
      expect(signatureOf(refill)?.accepted.extra.stream).toEqual({
        id: STREAM_ID,
        chunk: index + 2,
      });
    }
  });

  it("recovers once from a corrective 402 on open and keeps PAYMENT-STREAM on the retry", async () => {
    let recoveries = 0;
    client.onPaymentResponse(async ctx => {
      if (ctx.paymentRequired && recoveries++ === 0) {
        return { recovered: true };
      }
    });
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(paymentRequiredResponse({ ...meteredOffer, error: "nonce_too_low" }))
      .mockResolvedValueOnce(sseResponse([appFrame("ok")]));

    const stream = await wrapFetchWithPaymentStream(fetchMock, client)(URL_OPEN);

    expect((await collect(stream)).map(event => event.data)).toEqual(["ok"]);
    const [, firstPaid, retry] = requests();
    expect(requests()).toHaveLength(3);
    expect(firstPaid.headers.get("PAYMENT-STREAM")).toBe("v1");
    expect(retry.headers.get("PAYMENT-STREAM")).toBe("v1");
    expect(signatureOf(firstPaid)?.payload).toEqual({ signature: "sig-1" });
    expect(signatureOf(retry)?.payload).toEqual({ signature: "sig-2" });
  });

  it("rejects when the corrective retry still answers 402", async () => {
    client.onPaymentResponse(async ctx => (ctx.paymentRequired ? { recovered: true } : undefined));
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(paymentRequiredResponse(offer(undefined, "invalid_payment")))
      .mockResolvedValueOnce(paymentRequiredResponse(offer(undefined, "invalid_payment")));

    await expect(wrapFetchWithPaymentStream(fetchMock, client)(URL_OPEN)).rejects.toBeInstanceOf(
      PaymentStreamOpenError,
    );
    expect(requests()).toHaveLength(3);
  });

  it("stops before paying past maxChunks and closes the connection", async () => {
    const onCancel = vi.fn();
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(
        sseResponse([appFrame("1"), paymentRequiredFrame(2), appFrame("2")], {}, onCancel),
      );

    const stream = await wrapFetchWithPaymentStream(fetchMock, client, { maxChunks: 1 })(URL_OPEN);
    const seen: string[] = [];
    const error = await (async () => {
      for await (const event of stream) {
        seen.push(event.data);
      }
    })().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PaymentStreamAbortError);
    expect((error as PaymentStreamAbortError).reason).toBe("max_chunks");
    expect(seen).toEqual(["1"]);
    expect(requests()).toHaveLength(2);
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("stops before a refill would exceed a money maxTotal", async () => {
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(sseResponse([appFrame("1"), paymentRequiredFrame(2), appFrame("2")]));

    const stream = await wrapFetchWithPaymentStream(fetchMock, client, { maxTotal: "$0.0015" })(
      URL_OPEN,
    );

    await expect(collect(stream)).rejects.toMatchObject({
      name: "PaymentStreamAbortError",
      reason: "max_total",
    });
    expect(requests()).toHaveLength(2);
  });

  it("pays refills within an atomic maxTotal", async () => {
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(sseResponse([appFrame("1"), paymentRequiredFrame(2), appFrame("2")]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const stream = await wrapFetchWithPaymentStream(fetchMock, client, { maxTotal: "2000" })(
      URL_OPEN,
    );

    expect((await collect(stream)).map(event => event.data)).toEqual(["1", "2"]);
    expect(requests()).toHaveLength(3);
  });

  it("fires onPaymentResponse for in-stream receipts and not for the open response headers", async () => {
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(
        sseResponse(
          [
            appFrame("1"),
            paymentResponseFrame({
              chunk: 1,
              unitsCharged: 2,
              settlementResponse: settled("1000"),
            }),
            paymentRequiredFrame(2),
            appFrame("2"),
            paymentResponseFrame({ chunk: 2, unitsCharged: 1, settlementResponse: settled("500") }),
            streamEndFrame,
          ],
          { "PAYMENT-RESPONSE": encodePaymentResponseHeader(settled("1000")) },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await collect(await wrapFetchWithPaymentStream(fetchMock, client)(URL_OPEN));

    expect(paymentResponses.map(ctx => [ctx.settleResponse, ctx.paymentPayload.payload])).toEqual([
      [settled("1000"), { signature: "sig-1" }],
      [settled("500"), { signature: "sig-2" }],
    ]);
  });

  it("pays a single-payment SSE offer without PAYMENT-STREAM and fires hooks from its headers", async () => {
    fetchMock.mockResolvedValueOnce(paymentRequiredResponse(offer())).mockResolvedValueOnce(
      sseResponse([appFrame("a"), appFrame("b")], {
        "PAYMENT-RESPONSE": encodePaymentResponseHeader(settled("1000")),
      }),
    );

    const stream = await wrapFetchWithPaymentStream(fetchMock, client)(URL_OPEN);

    expect((await collect(stream)).map(event => event.data)).toEqual(["a", "b"]);
    const paid = requests()[1];
    expect(paid.headers.has("PAYMENT-SIGNATURE")).toBe(true);
    expect(paid.headers.has("PAYMENT-STREAM")).toBe(false);
    expect(paymentResponses.map(ctx => ctx.settleResponse)).toEqual([settled("1000")]);
  });

  it("streams a free SSE response without paying", async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse([appFrame("free"), controlFrame("x402-future-event", {}), appFrame("again")]),
    );

    const stream = await wrapFetchWithPaymentStream(fetchMock, client)(URL_OPEN);

    expect((await collect(stream)).map(event => event.data)).toEqual(["free", "again"]);
    expect(requests()).toHaveLength(1);
    expect(signatures).toBe(0);
  });

  it.each([
    ["a 500", () => new Response("boom", { status: 500 }), 500],
    ["a 200 that is not an event stream", () => Response.json({ ok: true }), 200],
  ])("rejects %s instead of yielding nothing", async (_, makeResponse, status) => {
    fetchMock.mockResolvedValueOnce(makeResponse());

    const error = await wrapFetchWithPaymentStream(
      fetchMock,
      client,
    )(URL_OPEN).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PaymentStreamOpenError);
    expect((error as PaymentStreamOpenError).response.status).toBe(status);
  });

  it("rejects a final 402 on the paid open with a readable response", async () => {
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(paymentRequiredResponse(offer(undefined, "streaming_not_supported")));

    const error = await wrapFetchWithPaymentStream(
      fetchMock,
      client,
    )(URL_OPEN).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PaymentStreamOpenError);
    const { response } = error as PaymentStreamOpenError;
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({});
    expect(
      new x402HTTPClient(client).getPaymentRequiredResponse(name => response.headers.get(name))
        .error,
    ).toBe("streaming_not_supported");
  });

  it("streams the response of a payment-required hook that unlocks access", async () => {
    const httpClient = new x402HTTPClient(client).onPaymentRequired(async ({ requestUrl }) => ({
      headers: { "SIGN-IN-WITH-X": requestUrl },
    }));
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(sseResponse([appFrame("signed-in")]));

    const stream = await wrapFetchWithPaymentStream(fetchMock, httpClient)(URL_OPEN);

    expect((await collect(stream)).map(event => event.data)).toEqual(["signed-in"]);
    expect(requests()[1].headers.get("SIGN-IN-WITH-X")).toBe(URL_OPEN);
    expect(signatures).toBe(0);
  });

  it("pays when a payment-required hook's retry still answers 402", async () => {
    const httpClient = new x402HTTPClient(client).onPaymentRequired(async () => ({
      headers: { "SIGN-IN-WITH-X": "token" },
    }));
    fetchMock
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(paymentRequiredResponse(meteredOffer))
      .mockResolvedValueOnce(sseResponse([appFrame("paid")]));

    const stream = await wrapFetchWithPaymentStream(fetchMock, httpClient)(URL_OPEN);

    expect((await collect(stream)).map(event => event.data)).toEqual(["paid"]);
    expect(requests()[2].headers.get("PAYMENT-STREAM")).toBe("v1");
  });

  it("refuses to pay again for a request that already carries a payment", async () => {
    fetchMock.mockResolvedValueOnce(paymentRequiredResponse(meteredOffer));

    await expect(
      wrapFetchWithPaymentStream(fetchMock, client)(URL_OPEN, {
        headers: { "PAYMENT-SIGNATURE": "already-present" },
      }),
    ).rejects.toThrow("Payment already attempted");
    expect(signatures).toBe(0);
  });
});
