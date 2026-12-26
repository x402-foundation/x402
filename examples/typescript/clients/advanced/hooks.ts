import { privateKeyToAccount } from "viem/accounts";
import { createHash } from "node:crypto";
import { x402Client, wrapFetchWithPayment, type PaymentRequirements } from "@x402/fetch";
import type { ClientEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { UptoEvmScheme } from "@x402/evm/upto/client";

/**
 * Hooks Example
 *
 * This demonstrates how to register hooks for payment creation lifecycle events.
 * Hooks allow you to add custom logic at different stages:
 * - onBeforePaymentCreation: Called before payment creation starts, can abort
 * - onAfterPaymentCreation: Called after successful payment creation
 * - onPaymentCreationFailure: Called when payment creation fails, can recover
 *
 * This is an advanced feature useful for:
 * - Logging payment events for debugging and monitoring
 * - Custom validation before allowing payments
 * - Error recovery strategies
 * - Metrics and analytics collection
 *
 * @param evmPrivateKey - The EVM private key for signing
 * @param url - The URL to make the request to
 */
export async function runHooksExample(evmPrivateKey: `0x${string}`, url: string): Promise<void> {
  console.log("🔧 Creating client with payment lifecycle hooks...\n");

  const evmSigner = privateKeyToAccount(evmPrivateKey);

  const client = new x402Client()
    .register("eip155:*", new ExactEvmScheme(evmSigner))
    .register("eip155:*", new UptoEvmScheme(evmSigner))
    .onBeforePaymentCreation(async context => {
      console.log("🔍 [BeforePaymentCreation] Creating payment for:");
      console.log(`   Network: ${context.selectedRequirements.network}`);
      console.log(`   Scheme: ${context.selectedRequirements.scheme}`);
      console.log();

      // You can abort payment creation by returning:
      // return { abort: true, reason: "Payment not allowed for this resource" };
    })
    .onAfterPaymentCreation(async context => {
      console.log("✅ [AfterPaymentCreation] Payment created successfully");
      console.log(`   Version: ${context.paymentPayload.x402Version}`);
      console.log();

      // Perform side effects like logging to database, sending metrics, etc.
      // Errors here are logged but don't fail the payment
    })
    .onPaymentCreationFailure(async context => {
      console.log(`❌ [OnPaymentCreationFailure] Payment creation failed: ${context.error}`);
      console.log();

      // You could attempt to recover by providing an alternative payload:
      // return { recovered: true, payload: alternativePayload };
    });

  const fetchWithPayment = wrapFetchWithPayment(fetch, client);

  console.log(`🌐 Making request to: ${url}\n`);
  const response = await fetchWithPayment(url, { method: "GET" });
  const body = await response.json();

  console.log("✅ Request completed successfully with hooks\n");
  console.log("Response body:", body);

  // Extract payment response from headers
  const { x402HTTPClient } = await import("@x402/fetch");
  const paymentResponse = new x402HTTPClient(client).getPaymentSettleResponse(name =>
    response.headers.get(name),
  );
  if (paymentResponse) {
    console.log("\n💰 Payment Details:", paymentResponse);
  }
}

type ApprovedQuote = Pick<PaymentRequirements, "network" | "asset" | "amount" | "payTo"> & {
  url: string;
  method: string;
  bodySha256: string;
};

/**
 * Scope the hooks to one caller-approved exact payment.
 *
 * @param quote - Request and payment terms approved independently of the incoming 402
 * @param signer - Signer for the exact EVM scheme
 * @param transport - Fetch implementation for the two HTTP requests
 * @returns A request function and the local status of this approval
 */
export function createApprovedFetch(
  quote: ApprovedQuote,
  signer: ClientEvmSigner,
  transport = fetch,
) {
  const approved = { ...quote };
  let status: "ready" | "claimed" | "pending" | "reported" = "ready";

  const matchesQuote = (option: PaymentRequirements) =>
    option.network === approved.network &&
    option.asset === approved.asset &&
    option.amount === approved.amount &&
    option.payTo === approved.payTo &&
    // Permit2 can also sign a token approval that is not part of the quote.
    (option.extra?.assetTransferMethod ?? "eip3009") === "eip3009";

  // Pick the approved option wherever the server lists it. Without one, the hook below aborts.
  const client = new x402Client((_version, accepts) => accepts.find(matchesQuote) ?? accepts[0])
    .register("eip155:*", new ExactEvmScheme(signer))
    // The hook requires the exact approved asset and amount, which can exceed the default cap.
    .setSpendControls(false)
    .onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
      if (paymentRequired.resource?.url !== approved.url || !matchesQuote(selectedRequirements)) {
        return { abort: true, reason: "Payment does not match the approved quote" };
      }
      // Claim the approval before signing, even if two requests reached the hook.
      if (status !== "ready") {
        return { abort: true, reason: "Approval already used" };
      }
      status = "claimed";
    })
    .onAfterPaymentCreation(async () => {
      // The paid request can lose its response before onPaymentResponse runs.
      status = "pending";
    })
    .onPaymentResponse(async ({ settleResponse }) => {
      if (
        settleResponse?.success &&
        settleResponse.network === approved.network &&
        settleResponse.transaction
      ) {
        status = "reported";
      }
    });

  const fetchWithPayment = wrapFetchWithPayment(transport, client);
  const send = async (request: Request) => {
    if (status !== "ready") {
      throw new Error("Approval already used");
    }
    const body = await request.clone().arrayBuffer();
    if (
      request.url !== approved.url ||
      request.method !== approved.method ||
      createHash("sha256").update(new Uint8Array(body)).digest("hex") !== approved.bodySha256
    ) {
      throw new Error("Request does not match the approved quote");
    }
    return fetchWithPayment(request, { redirect: "error" });
  };
  return { send, status: () => status };
}
