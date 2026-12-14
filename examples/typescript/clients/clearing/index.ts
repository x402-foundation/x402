import { ClearingEvmScheme } from "@x402/base/clearing/client";
import { x402Client, wrapFetchWithPayment, x402HTTPClient } from "@x402/fetch";
import { config } from "dotenv";
import { privateKeyToAccount } from "viem/accounts";

config();

const NETWORK = "eip155:84532" as const;

const evmPrivateKey = process.env.EVM_PRIVATE_KEY?.trim() as `0x${string}` | undefined;
const baseURL = process.env.RESOURCE_SERVER_URL || "http://localhost:4021";
const endpointPath = process.env.ENDPOINT_PATH || "/weather";
const url = `${baseURL}${endpointPath}`;
const numberOfRequests = Number(process.env.NUMBER_OF_REQUESTS ?? "3");
const operatorUrl = process.env.CLEARING_OPERATOR_URL?.trim();
const accessKey = process.env.CLEARING_ACCESS_KEY?.trim();

/**
 * Example demonstrating how to use @x402/base and @x402/fetch to pay via the clearing scheme.
 *
 * Required environment variables:
 * - EVM_PRIVATE_KEY: Base Sepolia payer private key
 *
 * Optional environment variables:
 * - RESOURCE_SERVER_URL: Resource server base URL (default: http://localhost:4021)
 * - ENDPOINT_PATH: Protected endpoint path (default: /weather)
 * - MAX_PER_PAYMENT: Per-payment spend cap (default: $1)
 * - NUMBER_OF_REQUESTS: Sequential request count (default: 3)
 * - CLEARING_OPERATOR_URL: Custom clearing operator URL override
 * - CLEARING_ACCESS_KEY: Optional operator access key
 */
async function main(): Promise<void> {
  if (!evmPrivateKey) {
    console.error("Missing required EVM_PRIVATE_KEY environment variable");
    process.exit(1);
  }

  const signer = privateKeyToAccount(evmPrivateKey);
  const scheme = new ClearingEvmScheme(signer, {
    ...(operatorUrl ? { operatorUrl } : {}),
    ...(accessKey ? { accessKey } : {}),
  });

  const client = new x402Client()
    .setSpendControls({
      maxAmountPerPayment: process.env.MAX_PER_PAYMENT?.trim() || "$1",
    })
    .register(NETWORK, scheme);

  // Prefer clearing when a resource server advertises multiple schemes (e.g. exact and clearing).
  client.registerPolicy((_version, accepts) => {
    const clearingAccepts = accepts.filter(a => a.scheme === "clearing");
    return clearingAccepts.length > 0 ? clearingAccepts : accepts;
  });

  const fetchWithPayment = wrapFetchWithPayment(fetch, client);
  const httpClient = new x402HTTPClient(client);

  console.log(`Payer: ${signer.address}`);
  console.log(`Making ${numberOfRequests} request(s) to: ${url}\n`);

  for (let i = 0; i < numberOfRequests; i++) {
    const t0 = performance.now();
    const response = await fetchWithPayment(url, { method: "GET" });
    const result = await httpClient.processResponse(response);

    console.log(
      `Request ${i + 1} — HTTP ${response.status} — ${result.paymentStatus ?? "unsettled"}`,
    );
    console.dir(result.body, { depth: null });
    console.log(`Completed in ${((performance.now() - t0) / 1000).toFixed(3)}s\n`);
  }

  console.log("Clearing client stats:", scheme.stats());
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
