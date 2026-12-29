import { describe, expect, it, vi } from "vitest";
import { ResponseBodyTooLargeError, readLimitedText } from "../../../src/http/responseBody";

/**
 * Builds a response whose body arrives in chunks, so the reader cannot rely on
 * Content-Length.
 *
 * @param chunks - Byte chunks delivered in order
 * @returns A response streaming those chunks
 */
function streamed(chunks: Uint8Array[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(stream);
}

describe("readLimitedText", () => {
  it("returns a body under the limit", async () => {
    await expect(readLimitedText(new Response("payload"), 32)).resolves.toBe("payload");
  });

  it("returns a body exactly at the limit", async () => {
    const body = "a".repeat(64);
    await expect(readLimitedText(new Response(body), 64)).resolves.toBe(body);
  });

  it("rejects a body one byte over the limit", async () => {
    await expect(readLimitedText(new Response("a".repeat(65)), 64)).rejects.toThrow(
      ResponseBodyTooLargeError,
    );
  });

  it("rejects an oversized chunked body that declares no Content-Length", async () => {
    const chunk = new Uint8Array(32).fill(97);
    const response = streamed([chunk, chunk, chunk]);
    expect(response.headers.get("content-length")).toBeNull();
    await expect(readLimitedText(response, 64)).rejects.toThrow(ResponseBodyTooLargeError);
  });

  it("preserves the size error when cancelling the stream fails", async () => {
    const cancel = vi.fn().mockRejectedValue(new Error("cleanup failed"));
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(65));
        },
        cancel,
      }),
    );
    await expect(readLimitedText(response, 64)).rejects.toThrow(ResponseBodyTooLargeError);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reports the size error while another stream branch is still open", async () => {
    const [body, other] = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(65));
      },
    }).tee();
    try {
      await expect(readLimitedText(new Response(body), 64)).rejects.toThrow(
        ResponseBodyTooLargeError,
      );
    } finally {
      await other.cancel();
    }
  });

  it("decodes a multi-byte character split across chunks", async () => {
    const euro = new TextEncoder().encode("€");
    const response = streamed([euro.slice(0, 1), euro.slice(1)]);
    await expect(readLimitedText(response, 64)).resolves.toBe("€");
  });

  it("returns an empty string for a bodyless response", async () => {
    const response = new Response(null, { status: 204 });
    expect(response.body).toBeNull();
    await expect(readLimitedText(response, 64)).resolves.toBe("");
  });
});
