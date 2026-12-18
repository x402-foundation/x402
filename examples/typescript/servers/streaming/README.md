# Metered Streaming Server Example

An Express server that sells an LLM chat reply as a metered x402 stream over Server-Sent Events. `POST /chat` charges per chunk of tokens with `batch-settlement` (`@x402/evm`).

The client pays for chunk 1 when it opens the stream. The server pauses at each chunk boundary until the client pays the next chunk with a refill `POST` to the same URL, and bills only the tokens actually delivered in the final chunk.

## Setup

```bash
cp .env-local .env
# Set EVM_ADDRESS and FACILITATOR_URL in .env.

cd ../..
pnpm install && pnpm build
cd servers/streaming
pnpm dev
```

## How it works

The route declares `stream` next to `accepts`, and the middleware adds `extra.stream` to the 402 offer:

```typescript
"POST /chat": {
  accepts: [{ scheme: "batch-settlement", price: "$0.001", network, payTo }],
  mimeType: "text/event-stream",
  stream: { unit: "token", unitsPerChunk: 20, maxChunks: 50, refillTimeoutSeconds: 60 },
},
```

The handler sends one unit per token and ends the stream:

```typescript
const stream = getPaymentStream(res);
for await (const delta of tokens(prompt, stream.signal)) {
  await stream.send({ delta }, { units: 1 });
}
await stream.end();
```

`stream.signal` aborts when the stream ends early (client disconnect, refill timeout, `maxChunks`), which cancels the upstream model request.

With `OPENAI_API_KEY` set, tokens come from the OpenAI Chat Completions streaming API through native `fetch`. Without it, the server streams a simulated reply word by word.

## Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `EVM_ADDRESS` | Yes | Base Sepolia address that receives payments |
| `FACILITATOR_URL` | Yes | Facilitator that supports `batch-settlement` on Base Sepolia |
| `EVM_RECEIVER_AUTHORIZER_PRIVATE_KEY` | No | `batch-settlement` local receiver authorizer (default: facilitator's) |
| `OPENAI_API_KEY` | No | Streams real model tokens; omit for the simulated reply |
| `OPENAI_MODEL` | No | OpenAI model (default `gpt-4o-mini`) |
| `PORT` | No | Listen port (default `4021`) |
| `PRICE_PER_CHUNK` | No | Price of one chunk (default `$0.001`) |
| `UNITS_PER_CHUNK` | No | Tokens per chunk (default `20`) |
| `MAX_CHUNKS` | No | Chunks sold per stream (default `50`; set to `1` for a single-payment stream with in-stream receipts and no refills) |
| `REFILL_AT` | No | Offer the next chunk after this many tokens (`>= ceil(unitsPerChunk / 2)`, default half of `UNITS_PER_CHUNK`; `off` waits for exhaustion; ignored when `BUFFER=true` and omitted when `MAX_CHUNKS=1`) |
| `REFILL_TIMEOUT_SECONDS` | No | Wait for a refill before ending the stream (default `60`) |
| `BUFFER` | No | Hold each chunk until it settles (default `false`) |

## Try it

Run the [streaming client](../../clients/streaming/README.md):

```bash
cd ../../clients/streaming
pnpm dev --prompt "Explain x402 in one paragraph"
```

An unpaid request returns the 402 offer:

```bash
curl -i -X POST http://localhost:4021/chat -H "Content-Type: application/json" -d '{"prompt":"hi"}'
```
