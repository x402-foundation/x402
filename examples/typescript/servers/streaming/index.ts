import { setTimeout as sleep } from "node:timers/promises";
import { HTTPFacilitatorClient } from "@x402/core/server";
import type { Network } from "@x402/core/types";
import { BatchSettlementEvmScheme } from "@x402/evm/batch-settlement/server";
import {
  getPaymentStream,
  paymentMiddlewareFromHTTPServer,
  x402HTTPResourceServer,
  x402ResourceServer,
} from "@x402/express";
import { config } from "dotenv";
import express from "express";
import { privateKeyToAccount } from "viem/accounts";

config();

const NETWORK = "eip155:84532" as Network;

const evmAddress = (process.env.EVM_ADDRESS?.trim() ?? "") as `0x${string}`;
const facilitatorUrl = process.env.FACILITATOR_URL?.trim() ?? "";
const receiverAuthorizerPrivateKey = process.env.EVM_RECEIVER_AUTHORIZER_PRIVATE_KEY?.trim() as
  | `0x${string}`
  | undefined;
const openAiApiKey = process.env.OPENAI_API_KEY?.trim();
const openAiModel = process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini";
const port = Number(process.env.PORT ?? "4021");
const pricePerChunk = process.env.PRICE_PER_CHUNK?.trim() || "$0.001";
const unitsPerChunk = Number(process.env.UNITS_PER_CHUNK ?? "20");
const refillAtRaw = process.env.REFILL_AT?.trim().toLowerCase();
const refillAt =
  refillAtRaw === "off" ? undefined : Number(refillAtRaw || Math.ceil(unitsPerChunk / 2));
const streamConfig = {
  unit: "token",
  unitsPerChunk,
  ...(refillAt === undefined ? {} : { refillAt }),
  maxChunks: Number(process.env.MAX_CHUNKS ?? "50"),
  refillTimeoutSeconds: Number(process.env.REFILL_TIMEOUT_SECONDS ?? "60"),
  buffer: process.env.BUFFER === "true",
};

if (!/^0x[0-9a-fA-F]{40}$/.test(evmAddress)) {
  console.error("Missing or invalid EVM_ADDRESS environment variable");
  process.exit(1);
}
if (!facilitatorUrl) {
  console.error("Missing required FACILITATOR_URL environment variable");
  process.exit(1);
}

const SIMULATED_REPLY =
  "x402 streams are metered in chunks. The client pays for the first chunk when the stream " +
  "opens, and the server pauses at each chunk boundary until the next payment arrives. " +
  "Batch settlement bills only the tokens actually delivered. Set OPENAI_API_KEY to stream a " +
  "real model reply instead of this text.";

/**
 * Streams chat completion tokens from the OpenAI API.
 *
 * @param prompt - User prompt
 * @param apiKey - OpenAI API key
 * @param signal - Aborts the upstream request when the payment stream ends
 * @yields Content deltas
 */
async function* openAiTokens(
  prompt: string,
  apiKey: string,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: openAiModel,
      messages: [{ role: "user", content: prompt }],
      stream: true,
    }),
    signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`OpenAI request failed: HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const data = line.startsWith("data:") ? line.slice(5).trim() : "";
        if (!data || data === "[DONE]") {
          continue;
        }
        const delta = JSON.parse(data).choices?.[0]?.delta?.content;
        if (delta) {
          yield delta;
        }
      }
    }
  } finally {
    await reader.cancel();
  }
}

/**
 * Streams a canned reply one word at a time, standing in for a model without an API key.
 *
 * @param signal - Stops the generator when the payment stream ends
 * @yields Words with trailing whitespace
 */
async function* simulatedTokens(signal: AbortSignal): AsyncGenerator<string> {
  for (const word of SIMULATED_REPLY.split(" ")) {
    await sleep(40, undefined, { signal });
    yield `${word} `;
  }
}

/**
 * Registers the batch-settlement scheme and starts the metered chat server.
 */
async function main(): Promise<void> {
  const facilitatorClient = new HTTPFacilitatorClient({ url: facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitatorClient);

  const batchScheme = new BatchSettlementEvmScheme(evmAddress, {
    ...(receiverAuthorizerPrivateKey
      ? { receiverAuthorizerSigner: privateKeyToAccount(receiverAuthorizerPrivateKey) }
      : {}),
  });
  const channelManager = batchScheme.createChannelManager(facilitatorClient, NETWORK);
  channelManager.start({
    claimIntervalSecs: 60,
    settleIntervalSecs: 120,
    onClaim: r =>
      console.log(`[batch-settlement] Claimed ${r.vouchers} vouchers (tx: ${r.transaction})`),
    onSettle: r => console.log(`[batch-settlement] Settled (tx: ${r.transaction})`),
    onError: e => console.error("[batch-settlement] Settlement error:", e),
  });
  resourceServer.register(NETWORK, batchScheme);

  const httpServer = new x402HTTPResourceServer(resourceServer, {
    "POST /chat": {
      accepts: [
        {
          scheme: "batch-settlement",
          price: pricePerChunk,
          network: NETWORK,
          payTo: evmAddress,
        },
      ],
      description: "Metered LLM chat stream",
      mimeType: "text/event-stream",
      stream: streamConfig,
    },
  });
  await httpServer.initialize();

  const app = express();
  app.use(paymentMiddlewareFromHTTPServer(httpServer, undefined, undefined, false));

  app.post("/chat", express.json(), async (req, res) => {
    const stream = getPaymentStream(res);
    const prompt = typeof req.body?.prompt === "string" ? req.body.prompt : "Tell me about x402.";
    const tokens = openAiApiKey
      ? openAiTokens(prompt, openAiApiKey, stream.signal)
      : simulatedTokens(stream.signal);
    try {
      for await (const delta of tokens) {
        await stream.send({ delta }, { units: 1 });
      }
    } catch (error) {
      // Generators throw AbortError once the payment stream ends (client gone, refill timeout).
      if (!(error instanceof Error && error.name === "AbortError")) {
        console.error("[chat] Token generation failed:", error);
      }
    }
    const summary = await stream.end();
    console.log(
      `[chat] Stream ${stream.streamId} ended: ${summary.reason}, ${summary.unitsDelivered} tokens, ${summary.chunksPurchased} chunks, ${summary.totalCharged} atomic units charged`,
    );
  });

  process.on("SIGINT", async () => {
    console.log("Shutting down — flushing pending batch-settlement claims…");
    await channelManager.stop({ flush: true });
    process.exit(0);
  });

  app.listen(port, () => {
    console.log(`Streaming server listening at http://localhost:${port}`);
    console.log("  POST /chat (batch-settlement on Base Sepolia)");
    console.log(
      `  ${pricePerChunk} per chunk of ${streamConfig.unitsPerChunk} tokens, up to ${streamConfig.maxChunks} chunks`,
    );
    console.log(
      streamConfig.maxChunks === 1
        ? "  Single-payment stream (maxChunks: 1, no refills)"
        : refillAt === undefined
          ? "  Refill offered when a chunk is exhausted"
          : `  Refill offered after ${refillAt} of ${unitsPerChunk} tokens (disabled when buffer is on)`,
    );
    console.log(
      `  Refill timeout ${streamConfig.refillTimeoutSeconds}s, buffer ${streamConfig.buffer ? "on" : "off"}`,
    );
    console.log(`  Tokens: ${openAiApiKey ? `OpenAI ${openAiModel}` : "simulated"}`);
  });
}

main().catch(error => {
  console.error("Startup failed:", error);
  process.exit(1);
});
