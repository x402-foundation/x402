import { config } from "dotenv";
import express, { Express, Request, Response, NextFunction } from "express";
import { pathToFileURL } from "node:url";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { x402ResourceServer, HTTPFacilitatorClient, ResourceConfig } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  ResourceInfo,
  SettleError,
  SettleResponse,
} from "@x402/core/types";

config();

/**
 * Custom x402 Server Implementation
 *
 * This example demonstrates how to implement x402 payment handling manually
 * without using the pre-built middleware packages like @x402/express.
 *
 * It shows you how the payment flow works under the hood:
 * 1. Check for payment in request headers
 * 2. If no payment, return 402 with payment requirements
 * 3. If payment provided, verify with facilitator. A failed verify returns 402
 *    with the same PAYMENT-REQUIRED header so the client can read the offer again
 * 4. Execute handler. The handler must answer with res.send or res.json
 * 5. Settle payment unless the handler returned 400 or above. On success, add
 *    settlement headers. A SettleError or success: false returns 402 with the
 *    reason code and a PAYMENT-RESPONSE header of only the fixed fields. Any
 *    other thrown settlement error returns 502, because the outcome is unknown
 *
 * Use this approach when you need:
 * - Complete control over the payment flow
 * - Integration with unsupported frameworks
 * - Custom error handling or logging
 * - Understanding of how x402 works internally
 */

/**
 * Methods of x402ResourceServer this example calls directly.
 */
interface CustomResourceServer {
  buildPaymentRequirements(config: ResourceConfig): Promise<PaymentRequirements[]>;
  createPaymentRequiredResponse(
    requirements: PaymentRequirements[],
    resource: ResourceInfo,
    error?: string,
  ): Promise<PaymentRequired>;
  verifyPayment(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<{ isValid: boolean; invalidReason?: string }>;
  settlePayment(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse>;
}

// Define route configurations (will be converted to PaymentRequirements at runtime)
interface RoutePaymentConfig extends ResourceConfig {
  description: string;
  mimeType: string;
}

/**
 * Reason code safe to return when settlement throws.
 *
 * The thrown error can carry a facilitator message. That stays in the server log.
 *
 * @param error - Error thrown by settlement
 * @returns Reason code for the client
 */
function settlementFailureReason(error: unknown): string {
  if (error instanceof SettleError && error.errorReason) {
    return error.errorReason;
  }
  return "settlement_failed";
}

/**
 * Express app that protects configured routes with the manual x402 flow.
 *
 * @param resourceServer - Server used to build, verify, and settle payments
 * @param routeConfigs - Payment configuration keyed by "METHOD /path"
 * @returns Express application
 */
export function createCustomApp(
  resourceServer: CustomResourceServer,
  routeConfigs: Record<string, RoutePaymentConfig>,
): Express {
  const routeRequirements: Record<string, PaymentRequirements> = {};

  /**
   * Custom payment middleware implementation
   *
   * @param req - Express request object
   * @param res - Express response object
   * @param next - Express next function
   * @returns Promise that resolves when middleware completes
   */
  async function customPaymentMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const routeKey = `${req.method} ${req.path}`;
    const routeConfig = routeConfigs[routeKey];

    // If route doesn't require payment, continue
    if (!routeConfig) {
      return next();
    }

    console.log(`📥 Request received: ${routeKey}`);

    // Build PaymentRequirements from config (cached for efficiency)
    if (!routeRequirements[routeKey]) {
      const builtRequirements = await resourceServer.buildPaymentRequirements(routeConfig);
      if (builtRequirements.length === 0) {
        console.error("❌ Failed to build payment requirements");
        res.status(500).json({ error: "Server configuration error" });
        return;
      }
      routeRequirements[routeKey] = builtRequirements[0];
    }
    const requirements = routeRequirements[routeKey];

    const sendPaymentRequired = async (error?: string): Promise<void> => {
      const paymentRequired = await resourceServer.createPaymentRequiredResponse(
        [requirements],
        {
          url: `${req.protocol}://${req.get("host")}${req.originalUrl}`,
          description: routeConfig.description,
          mimeType: routeConfig.mimeType,
        },
        error,
      );

      res.status(402);
      res.set("PAYMENT-REQUIRED", encodePaymentRequiredHeader(paymentRequired));
      if (error) {
        res.json({
          error: "Invalid Payment",
          reason: error,
        });
        return;
      }
      res.json({
        error: "Payment Required",
        message: "This endpoint requires payment",
      });
    };

    // Step 1: Check for payment in headers (v2: PAYMENT-SIGNATURE, v1: X-PAYMENT)
    const paymentHeader = (req.headers["payment-signature"] || req.headers["x-payment"]) as
      | string
      | undefined;

    if (!paymentHeader) {
      console.log("💳 No payment provided, returning 402 Payment Required");

      // Step 2: Return 402 with payment requirements
      await sendPaymentRequired();
      return;
    }

    try {
      // Step 3: Verify payment
      console.log("🔐 Payment provided, verifying with facilitator...");

      const paymentPayload = JSON.parse(
        Buffer.from(paymentHeader, "base64").toString("utf-8"),
      ) as PaymentPayload;
      const verifyResult = await resourceServer.verifyPayment(paymentPayload, requirements);

      if (!verifyResult.isValid) {
        console.log(`❌ Payment verification failed: ${verifyResult.invalidReason}`);
        await sendPaymentRequired(verifyResult.invalidReason);
        return;
      }

      console.log("✅ Payment verified successfully");

      // Store the original send. Express's res.json also ends in res.send, so
      // intercepting res.send covers both. res.end, res.write and res.sendFile are
      // not intercepted: the protected handler must answer with res.send or res.json.
      const originalSend = res.send.bind(res);
      let settlementDone = false;
      let committing = false;

      const commit = (send: () => void): void => {
        committing = true;
        send();
      };

      // Only fixed fields go to the client; error details stay in the server log.
      const sendSettlementFailure = (
        reason: string,
        failure?: Pick<SettleResponse, "transaction" | "network" | "payer">,
      ): void => {
        res.status(402);
        res.set(
          "PAYMENT-RESPONSE",
          encodePaymentResponseHeader({
            success: false,
            errorReason: reason,
            transaction: failure?.transaction ?? "",
            network: failure?.network ?? requirements.network,
            payer: failure?.payer,
          }),
        );
        commit(() => res.json({ error: reason }));
      };

      // Step 4: Intercept response to settle before the protected body is sent
      const respondWithSettlement = async (body: unknown): Promise<void> => {
        if (settlementDone) return;
        settlementDone = true;

        // A handler error is not charged.
        if (res.statusCode >= 400) {
          commit(() => originalSend(body));
          return;
        }

        console.log("💰 Settling payment on-chain...");

        try {
          const settleResult = await resourceServer.settlePayment(paymentPayload, requirements);

          if (!settleResult.success) {
            console.error("❌ Settlement failed:", settleResult);
            sendSettlementFailure(settleResult.errorReason || "settlement_failed", settleResult);
            return;
          }

          console.log(`✅ Payment settled: ${settleResult.transaction}`);

          // Step 5: Add settlement headers (v2 protocol uses PAYMENT-RESPONSE)
          res.set("PAYMENT-RESPONSE", encodePaymentResponseHeader(settleResult));
          commit(() => originalSend(body));
        } catch (error) {
          // A failed settle must not deliver the protected response. The full
          // error stays in the server log.
          console.error("❌ Settlement failed:", error);
          // SettleError is a definite facilitator response. Any other throw,
          // including a timeout, can mean the payment already settled.
          if (error instanceof SettleError) {
            sendSettlementFailure(settlementFailureReason(error), error);
            return;
          }
          res.status(502);
          commit(() => res.json({ error: "Settlement Error" }));
        }
      };

      res.send = function (this: Response, body?: unknown): Response {
        if (committing) return originalSend(body);
        void respondWithSettlement(body);
        return this;
      };

      // Continue to handler
      next();
    } catch (error) {
      console.error("❌ Payment processing error:", error);
      res.status(500).json({
        error: "Payment Processing Error",
      });
    }
  }

  const app = express();
  app.use(customPaymentMiddleware);

  // Protected endpoint
  app.get("/weather", (req, res) => {
    console.log("🌤️  Executing weather endpoint handler");

    const city = (req.query.city as string) || "San Francisco";

    const weatherData: Record<string, { weather: string; temperature: number }> = {
      "San Francisco": { weather: "foggy", temperature: 60 },
      "New York": { weather: "cloudy", temperature: 55 },
      London: { weather: "rainy", temperature: 50 },
      Tokyo: { weather: "clear", temperature: 65 },
    };

    const data = weatherData[city] || { weather: "sunny", temperature: 70 };

    res.json({
      city,
      weather: data.weather,
      temperature: data.temperature,
      timestamp: new Date().toISOString(),
    });
  });

  // Health check endpoint (no payment required)
  app.get("/health", (req, res) => {
    res.json({ status: "ok", version: "2.0.0" });
  });

  return app;
}

/**
 * True when this file is the process entry point, so tests can import the app.
 *
 * @returns Whether to read the environment and listen
 */
function runningAsCli(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return import.meta.url === pathToFileURL(entry).href;
}

if (runningAsCli()) {
  const evmAddress = process.env.EVM_ADDRESS as `0x${string}`;
  const facilitatorUrl = process.env.FACILITATOR_URL;

  if (!evmAddress) {
    console.error("❌ EVM_ADDRESS environment variable is required");
    process.exit(1);
  }

  if (!facilitatorUrl) {
    console.error("❌ FACILITATOR_URL environment variable is required");
    process.exit(1);
  }

  console.log("\n🔧 Custom x402 Server Implementation");
  console.log("This example demonstrates manual payment handling without middleware.\n");
  console.log(`✅ Payment address: ${evmAddress}`);
  console.log(`✅ Facilitator: ${facilitatorUrl}\n`);

  const facilitatorClient = new HTTPFacilitatorClient({ url: facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitatorClient).register(
    "eip155:84532",
    new ExactEvmScheme(),
  );

  const routeConfigs: Record<string, RoutePaymentConfig> = {
    "GET /weather": {
      scheme: "exact",
      price: "$0.001",
      network: "eip155:84532",
      payTo: evmAddress,
      description: "Weather data",
      mimeType: "application/json",
    },
  };

  const app = createCustomApp(resourceServer, routeConfigs);
  const PORT = 4021;

  // Initialize the resource server (sync with facilitator) before starting
  resourceServer.initialize().then(() => {
    app.listen(PORT, () => {
      console.log(`🚀 Custom server listening at http://localhost:${PORT}\n`);
      console.log("Key implementation steps:");
      console.log("  1. ✅ Check for payment headers in requests");
      console.log("  2. ✅ Return 402 with requirements if no payment");
      console.log("  3. ✅ Verify payments with facilitator");
      console.log("  4. ✅ Execute handler on successful verification");
      console.log("  5. ✅ Settle payment and add response headers\n");
      console.log("Test with: curl http://localhost:4021/weather");
      console.log("Or use a client from: ../../clients/\n");
    });
  });
}
