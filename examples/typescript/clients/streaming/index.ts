import { parseArgs } from "node:util";
import { ClearingEvmScheme } from "@x402/base/clearing/client";
import { toClientEvmSigner } from "@x402/evm";
import { BatchSettlementEvmScheme } from "@x402/evm/batch-settlement/client";
import { PaymentStreamAbortError, wrapFetchWithPaymentStream, x402Client } from "@x402/fetch";
import { config } from "dotenv";
import { createPublicClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";

config();

// Must match the server's network: testnet is Base Sepolia, mainnet is Base (batch-settlement only).
const NETWORK_TIER = process.env.X402_NETWORK_TIER?.trim().toLowerCase() || "testnet";
if (NETWORK_TIER !== "testnet" && NETWORK_TIER !== "mainnet") {
  console.error(`X402_NETWORK_TIER must be testnet or mainnet, got "${NETWORK_TIER}"`);
  process.exit(1);
}
const IS_MAINNET = NETWORK_TIER === "mainnet";
const NETWORK = IS_MAINNET ? ("eip155:8453" as const) : ("eip155:84532" as const);
const CHAIN = IS_MAINNET ? base : baseSepolia;
const SCHEME_NAMES = ["batch-settlement", "clearing"] as const;
type SchemeName = (typeof SCHEME_NAMES)[number];

const { values: args } = parseArgs({
  options: {
    scheme: { type: "string" },
    prompt: { type: "string", default: "Tell me a fun fact about payments." },
    url: { type: "string" },
    "max-chunks": { type: "string" },
    "max-total": { type: "string" },
    verbose: { type: "boolean", default: false },
  },
});
const requestUrl =
  args.url ?? `${process.env.RESOURCE_SERVER_URL || "http://localhost:4021"}/chat`;

const evmPrivateKey = (process.env.EVM_PRIVATE_KEY?.trim() ?? "") as `0x${string}`;
const clearingOperatorUrl = process.env.CLEARING_OPERATOR_URL?.trim();
const depositMultiplier = Number(process.env.DEPOSIT_MULTIPLIER ?? "20");
// Same payer + salt resolves to the same batch-settlement channel. Set a new salt to open a fresh
// channel, for example when the previous channel is still busy after an aborted stream.
const channelSaltRaw = (
  process.env.CHANNEL_SALT ?? "0x0000000000000000000000000000000000000000000000000000000000000000"
).trim();
const channelSalt = /^\d+$/.test(channelSaltRaw)
  ? Number(channelSaltRaw)
  : (channelSaltRaw as `0x${string}`);
const maxChunks = args["max-chunks"] === undefined ? undefined : Number(args["max-chunks"]);

if (!evmPrivateKey) {
  console.error("Missing required EVM_PRIVATE_KEY environment variable");
  process.exit(1);
}
if (args.scheme !== undefined && !SCHEME_NAMES.includes(args.scheme as SchemeName)) {
  console.error(`--scheme must be one of: ${SCHEME_NAMES.join(", ")}`);
  process.exit(1);
}
if (maxChunks !== undefined && (!Number.isInteger(maxChunks) || maxChunks <= 0)) {
  console.error("--max-chunks must be a positive integer");
  process.exit(1);
}
if (IS_MAINNET && args.scheme === "clearing") {
  console.error("clearing is available on Base Sepolia only; use --scheme batch-settlement");
  process.exit(1);
}
// Without --scheme, every scheme available on the network is registered and the client pays with
// the first one the server offers.
const schemes = args.scheme
  ? [args.scheme as SchemeName]
  : SCHEME_NAMES.filter(name => !IS_MAINNET || name === "batch-settlement");

/**
 * Opens a metered chat stream, prints tokens as they arrive, and prints the stream summary.
 */
async function main(): Promise<void> {
  const account = privateKeyToAccount(evmPrivateKey);
  const client = new x402Client();

  for (const name of schemes) {
    switch (name) {
      case "batch-settlement": {
        const publicClient = createPublicClient({ chain: CHAIN, transport: http() });
        client.register(
          NETWORK,
          new BatchSettlementEvmScheme(toClientEvmSigner(account, publicClient), {
            depositPolicy: { depositMultiplier },
            salt: channelSalt,
          }),
        );
        break;
      }
      case "clearing":
        client.register(
          NETWORK,
          new ClearingEvmScheme(
            account,
            clearingOperatorUrl ? { operatorUrl: clearingOperatorUrl } : undefined,
          ),
        );
        break;
      default: {
        const unreachable: never = name;
        throw new Error(`Unsupported scheme: ${unreachable}`);
      }
    }
  }

  // Payment events are collected and printed after the reply, so the streamed text stays
  // uninterrupted on stdout.
  const paymentEvents: string[] = [];
  const startedAt = performance.now();
  const record = (message: string): void => {
    const elapsed = ((performance.now() - startedAt) / 1000).toFixed(2).padStart(6);
    paymentEvents.push(`  +${elapsed}s  ${message}`);
  };
  if (args.verbose) {
    client.onAfterPaymentCreation(async ({ paymentPayload }) => {
      const { scheme, amount } = paymentPayload.accepted;
      record(`Signed ${scheme} payment of ${amount} atomic units`);
    });
    client.onPaymentResponse(async ({ settleResponse }) => {
      if (settleResponse) {
        const tx = settleResponse.transaction ? ` (tx: ${settleResponse.transaction})` : "";
        record(`Settlement ${settleResponse.success ? "succeeded" : "failed"}${tx}`);
      }
    });
  }

  console.error(`Payer: ${account.address}`);
  console.error(`Schemes: ${schemes.join(", ")}`);
  console.error(`POST ${requestUrl}\n`);

  const fetchStream = wrapFetchWithPaymentStream(fetch, client, {
    maxChunks,
    maxTotal: args["max-total"],
  });
  const stream = await fetchStream(requestUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: args.prompt }),
  });

  try {
    for await (const event of stream) {
      const { delta } = JSON.parse(event.data) as { delta?: string };
      if (delta) {
        process.stdout.write(delta);
      }
    }
  } catch (error) {
    if (!(error instanceof PaymentStreamAbortError)) {
      throw error;
    }
    record(`Stopped by client limit: ${error.reason}`);
  }

  process.stdout.write("\n");
  if (paymentEvents.length > 0) {
    console.error(`\nPayment events:\n${paymentEvents.join("\n")}`);
  }
  console.log("\nStream summary:", stream.summary ?? "none (no x402-stream-end received)");
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
