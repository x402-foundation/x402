# Metered Streaming Client Example

A fetch client that pays for a metered x402 stream chunk by chunk with `batch-settlement` (`@x402/evm`) or `clearing` (`@x402/base`), and prints tokens as they arrive.

## Prerequisites

- The [streaming server](../../servers/streaming/README.md) running on `http://localhost:4021`
- A Base Sepolia wallet with test USDC. For `clearing`, deposit into clearing first (see the [clearing client](../clearing/README.md)).

## Setup

```bash
cp .env-local .env
# Set EVM_PRIVATE_KEY in .env.

cd ../..
pnpm install && pnpm build
cd clients/streaming
pnpm dev --prompt "Explain x402 in one paragraph"
```

## How it works

```typescript
const fetchStream = wrapFetchWithPaymentStream(fetch, client, { maxChunks, maxTotal });
const stream = await fetchStream(url, { method: "POST", body: JSON.stringify({ prompt }) });
for await (const event of stream) {
  process.stdout.write(JSON.parse(event.data).delta);
}
console.log(stream.summary);
```

`wrapFetchWithPaymentStream` pays chunk 1 on the 402, then pays each in-stream refill offer until the server ends the stream or a client limit is hit. Tokens go to stdout. Logs go to stderr.

## CLI Flags

| Flag | Description |
| --- | --- |
| `--scheme batch-settlement\|clearing` | Pay with one scheme. Omit to register both and use the first one the server offers. |
| `--prompt "..."` | Prompt sent to the server (default: a fun fact about payments) |
| `--url <url>` | Stream endpoint (default `$RESOURCE_SERVER_URL/chat`) |
| `--max-chunks <n>` | Stop after paying for `n` chunks, including chunk 1 |
| `--max-total <amount>` | Stop before total spend exceeds `amount` (`$0.02`, or atomic units when digits only) |
| `--verbose` | Print each signed payment and settlement receipt after the reply, so the streamed text is not interrupted |

## Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `EVM_PRIVATE_KEY` | Yes | Payer private key (Base Sepolia by default, Base with `X402_NETWORK_TIER=mainnet`) |
| `X402_NETWORK_TIER` | No | `testnet` (Base Sepolia, default) or `mainnet` (Base, `batch-settlement` only). Must match the server. |
| `RESOURCE_SERVER_URL` | No | Server base URL (default `http://localhost:4021`) |
| `DEPOSIT_MULTIPLIER` | No | `batch-settlement` channel deposit in chunks (default `20`) |
| `CHANNEL_SALT` | No | `batch-settlement` channel salt, a number or 32-byte hex (default `0`). A new salt opens a fresh channel. |
| `CLEARING_OPERATOR_URL` | No | `clearing` operator override (default: canonical Base Sepolia operator) |
