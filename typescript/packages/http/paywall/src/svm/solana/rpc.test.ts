import { afterEach, describe, expect, it, vi } from "vitest";
import { SOLANA_DEVNET_CAIP2, SOLANA_MAINNET_CAIP2, SOLANA_TESTNET_CAIP2 } from "@x402/svm";
import { getRpcClient } from "./rpc";

/**
 * Sends one request through the client and returns the URL it was sent to.
 *
 * @param network - CAIP-2 Solana network
 * @returns The URL the RPC request was sent to
 */
async function requestUrl(network: string): Promise<string> {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 0, result: 1 }), {
      headers: { "content-type": "application/json" },
    });
  });
  await getRpcClient(network).getSlot().send();
  return urls[0];
}

describe("getRpcClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends each Solana cluster's requests to its own default RPC", async () => {
    expect(await requestUrl(SOLANA_MAINNET_CAIP2)).toBe("https://api.mainnet-beta.solana.com");
    expect(await requestUrl(SOLANA_DEVNET_CAIP2)).toBe("https://api.devnet.solana.com");
    expect(await requestUrl(SOLANA_TESTNET_CAIP2)).toBe("https://api.testnet.solana.com");
  });
});
