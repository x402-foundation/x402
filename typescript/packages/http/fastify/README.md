# `@x402/fastify` [![npm version](https://img.shields.io/npm/v/%40x402%2Ffastify.svg)](https://www.npmjs.com/package/@x402/fastify)

Fastify middleware integration for the x402 Payment Protocol. This package provides payment middleware for adding x402 payment requirements to your Fastify applications.

## Installation

```bash
pnpm install @x402/core @x402/fastify @x402/evm @x402/svm
```

## Quick Start

```typescript
import Fastify from "fastify";
import { paymentMiddleware, x402ResourceServer } from "@x402/fastify";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const app = Fastify();

const facilitatorClient = new HTTPFacilitatorClient({ url: "https://x402.org/facilitator" });
const resourceServer = new x402ResourceServer(facilitatorClient)
  .register("eip155:84532", new ExactEvmScheme())
  .register("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", new ExactSvmScheme());

// Apply the payment middleware with your configuration
paymentMiddleware(
  app,
  {
    "GET /protected-route": {
      accepts: [
        {
          scheme: "exact",
          price: "$0.10",
          network: "eip155:84532",
          payTo: "0xYourEvmAddress",
        },
        {
          scheme: "exact",
          price: "$0.10",
          network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
          payTo: "YourSolanaAddress",
        },
      ],
      description: "Access to premium content",
    },
  },
  resourceServer,
);

// Implement your protected route
app.get("/protected-route", async () => {
  return { message: "This content is behind a paywall" };
});

app.listen({ port: 3000 });
```

## Configuration

### Raw responses

On protected routes, `reply.raw.write()` and `reply.raw.end()` are buffered until
the payment middleware completes the response lifecycle. Async handlers must
return or await `reply` after ending a raw response to prevent Fastify from
automatically sending another response while settlement is pending:

```typescript
app.get("/protected-route", async (_request, reply) => {
  reply.raw.end("Premium content");
  return reply;
});
```

### Middleware configuration

The `paymentMiddleware` function accepts the following parameters:

```typescript
paymentMiddleware(
  app: FastifyInstance,
  routes: RoutesConfig,
  server: x402ResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
  options?: PaymentMiddlewareOptions
)
```

### Parameters

1. **`app`** (required): The Fastify instance to register hooks on
2. **`routes`** (required): Route configurations for protected endpoints
3. **`server`** (required): Pre-configured x402ResourceServer instance
4. **`paywallConfig`** (optional): Configuration for the built-in paywall UI
5. **`paywall`** (optional): Custom paywall provider
6. **`syncFacilitatorOnStart`** (optional): Whether to sync with facilitator on startup (defaults to true)
7. **`options`** (optional): Set `paymentHook` to `"preValidation"` to read parsed bodies during payment processing. Defaults to `"onRequest"`.

## API Reference

### FastifyAdapter

The `FastifyAdapter` class implements the `HTTPAdapter` interface from `@x402/core`, providing Fastify-specific request handling:

```typescript
class FastifyAdapter implements HTTPAdapter {
  getHeader(name: string): string | undefined;
  getMethod(): string;
  getPath(): string;
  getUrl(): string;
  getAcceptHeader(): string;
  getUserAgent(): string;
}
```

### Middleware Function

```typescript
function paymentMiddleware(
  app: FastifyInstance,
  routes: RoutesConfig,
  server: x402ResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
  options?: PaymentMiddlewareOptions,
): void;
```

Registers Fastify hooks (`onRequest`, optionally `preValidation`, `onSend`, and `onError`) that:

1. Use the provided x402ResourceServer for payment processing
2. Check if the incoming request matches a protected route
3. Validate payment headers if required
4. Return payment instructions (402 status) if payment is missing or invalid
5. Process the request if payment is valid
6. Handle settlement after successful response

Payment processing defaults to `onRequest`, before body parsing. Existing calls keep
this earlier payment gate. To read parsed bodies in protected-request hooks or
dynamic pricing callbacks, opt into `preValidation`:

```typescript
paymentMiddleware(app, routes, resourceServer, undefined, undefined, true, {
  paymentHook: "preValidation",
});
```

The same final options argument is available on `paymentMiddlewareFromHTTPServer`
and `paymentMiddlewareFromConfig`. The exported `PaymentMiddlewareOptions` type
accepts `paymentHook?: "onRequest" | "preValidation"`.

In the opt-in mode, `context.adapter.getBody()` reads the parsed body without
consuming the route handler's body. Custom content-type parsers have run, but
schema validation and coercion have not. Validate body fields used for payment
decisions. Malformed JSON and body-limit errors return Fastify's normal errors
before payment processing, rather than a payment challenge. Unpaid requests may
therefore be parsed up to the configured `bodyLimit`.

Register the middleware before other hooks in its payment phase that serve paid
content. In `preValidation` mode, responses sent from `onRequest`, `preParsing`,
or earlier-registered `preValidation` hooks do not reach the payment gate; do not
serve paid content from those hooks. Both modes check payment before schema
validation can remove payment headers. Non-origin-form request targets are
rejected in `onRequest` in both modes, before body parsing.

### Route Configuration

Routes are passed as the second parameter to `paymentMiddleware`:

```typescript
const routes: RoutesConfig = {
  "GET /api/protected": {
    accepts: [
      {
        scheme: "exact",
        price: "$0.10",
        network: "eip155:84532",
        payTo: "0xYourEvmAddress",
        maxTimeoutSeconds: 60,
      },
      {
        scheme: "exact",
        price: "$0.10",
        network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
        payTo: "YourSolanaAddress",
        maxTimeoutSeconds: 60,
      },
    ],
    description: "Premium API access",
  },
};

paymentMiddleware(app, routes, resourceServer);
```

### Paywall Configuration

The middleware automatically displays a paywall UI when browsers request protected endpoints.

**Option 1: Full Paywall UI (Recommended)**

Install the optional `@x402/paywall` package for a complete wallet connection and payment UI:

```bash
pnpm add @x402/paywall
```

Then configure it:

```typescript
const paywallConfig: PaywallConfig = {
  appName: "Your App Name",
  appLogo: "/path/to/logo.svg",
  testnet: true,
};

paymentMiddleware(app, routes, resourceServer, paywallConfig);
```

**Option 2: Basic Paywall (No Installation)**

Without `@x402/paywall` installed, the middleware returns a basic HTML page with payment instructions.

**Option 3: Custom Paywall Provider**

Provide your own paywall provider:

```typescript
paymentMiddleware(app, routes, resourceServer, paywallConfig, customPaywallProvider);
```

## Advanced Usage

### Multiple Protected Routes

Set `facilitatorUrl` to a facilitator whose `/supported` response includes all four networks used below. The default `https://x402.org/facilitator` supports testnets only.

```typescript
const multiNetworkFacilitator = new HTTPFacilitatorClient({
  url: facilitatorUrl,
});
const multiNetworkServer = new x402ResourceServer(multiNetworkFacilitator)
  .register("eip155:8453", new ExactEvmScheme())
  .register("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", new ExactSvmScheme())
  .register("eip155:84532", new ExactEvmScheme())
  .register("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", new ExactSvmScheme());

paymentMiddleware(
  app,
  {
    "GET /api/premium/*": {
      accepts: [
        {
          scheme: "exact",
          price: "$1.00",
          network: "eip155:8453",
          payTo: "0xYourEvmAddress",
        },
        {
          scheme: "exact",
          price: "$1.00",
          network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
          payTo: "YourSolanaAddress",
        },
      ],
      description: "Premium API access",
    },
    "GET /api/data": {
      accepts: [
        {
          scheme: "exact",
          price: "$0.50",
          network: "eip155:84532",
          payTo: "0xYourEvmAddress",
          maxTimeoutSeconds: 120,
        },
        {
          scheme: "exact",
          price: "$0.50",
          network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
          payTo: "YourSolanaAddress",
          maxTimeoutSeconds: 120,
        },
      ],
      description: "Data endpoint access",
    },
  },
  multiNetworkServer,
);
```

### Reading the Verified Payment

On a paid request, `getVerifiedPayment` returns the payment the middleware accepted: `paymentPayload`, the matched `paymentRequirements`, and the `payer` reported by the facilitator (if it returned one). It returns `undefined` when the request carried no verified payment. With the default `authorization` flow, the payment is settled only after the handler responds, so settlement can still fail.

```typescript
import { getVerifiedPayment } from "@x402/fastify";

app.get("/api/premium/report", async request => {
  const payment = getVerifiedPayment(request);
  return { payer: payment?.payer, network: payment?.paymentRequirements.network };
});
```

### Custom Facilitator Client

If you need to use a custom facilitator server, configure it when creating the x402ResourceServer:

```typescript
import { HTTPFacilitatorClient } from "@x402/core/server";
import { x402ResourceServer } from "@x402/fastify";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { ExactSvmScheme } from "@x402/svm/exact/server";

const customFacilitator = new HTTPFacilitatorClient({
  url: "https://your-facilitator.com",
  createAuthHeaders: async () => ({
    verify: { Authorization: "Bearer your-token" },
    settle: { Authorization: "Bearer your-token" },
  }),
});

const resourceServer = new x402ResourceServer(customFacilitator)
  .register("eip155:84532", new ExactEvmScheme())
  .register("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", new ExactSvmScheme());

paymentMiddleware(app, routes, resourceServer, paywallConfig);
```
