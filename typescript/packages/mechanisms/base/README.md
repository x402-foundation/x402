# @x402/base

Base implementation for the x402 Payment Protocol. `@x402/base` provides Base-specific payment schemes, starting with the `clearing` scheme (`client` and `server` roles).

## Installation

```bash
npm install @x402/base
```

## Clearing Scheme (`@x402/base/clearing/*`)

The `clearing` scheme settles payments offchain through Base's clearing operator (dual-epoch EIP-712 states) and posts netted epoch closes onchain every 60 seconds. It uses the `upfront` payment flow (`client` and `server` roles).

### Testnet Setup (Base Sepolia)

Before paying through `clearing`, the buyer wallet must hold a positive spendable balance in the deployment's settlement contract:

1. Fund the wallet with Base Sepolia ETH for gas ([Base network faucets](https://docs.base.org/chain/network-faucets)) and Base Sepolia USDC ([Circle testnet faucet](https://faucet.circle.com)).
2. Deposit USDC into the settlement contract using `scheme.deposit("eip155:84532", "$5")` (or manually approve and call `deposit(uint64 amount)`, minimum 1 USDC, on the settlement contract; see the [Base Micropayments quickstart](https://sepolia.micropayments.base.org/docs/quickstart.md)).
3. Wait until `scheme.getAccount("eip155:84532")` reports a positive `spendable` balance (`deposit` waits automatically by default).

### Client

```typescript
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";
import { ClearingEvmScheme } from "@x402/base/clearing/client";

const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
// Lazily resolves GET /v1/deployment from CLEARING_CANONICAL_OPERATOR_URLS by default; pass `{ deployment }` or `{ operatorUrl }` for dev/staging.
const clearing = new ClearingEvmScheme(account);

// Optional ledger helpers:
// await clearing.deposit("eip155:84532", "$5");
// const open = await clearing.getAccount("eip155:84532");
// await clearing.withdraw("eip155:84532", "all");

const client = new x402Client()
  .setSpendControls({ maxAmountPerPayment: "$1" })
  .register("eip155:*", clearing);

// When a seller advertises both exact (authorization) and clearing (upfront),
// use a policy to prefer clearing before x402Client filters to authorization.
client.registerPolicy((_version, accepts) => {
  const clearingAccepts = accepts.filter(a => a.scheme === "clearing");
  return clearingAccepts.length > 0 ? clearingAccepts : accepts;
});

const fetchWithPayment = wrapFetchWithPayment(fetch, client);
const res = await fetchWithPayment("https://api.example.com/quote");
```

### Resource Server

```typescript
import { x402ResourceServer } from "@x402/core/server";
import { ClearingEvmScheme } from "@x402/base/clearing/server";

// Lazily resolves GET /v1/deployment from CLEARING_CANONICAL_OPERATOR_URLS by default; pass `{ deployment }` or `{ operatorUrl }` for dev/staging.
const server = new x402ResourceServer(facilitatorClient).register(
  "eip155:84532",
  new ClearingEvmScheme(),
);
```

Notes:
- Per-payment spend limits are enforced via `x402Client`'s native `setSpendControls({ maxAmountPerPayment })` (default `"$1"`), which is checked against `amount + fee` in both local signing and `prepare` verification. When spend controls are explicitly disabled (`setSpendControls(false)`), only the protocol `uint64` ceiling applies.
- Both client and server schemes lazily fetch and pin `GET /v1/deployment` from `CLEARING_CANONICAL_OPERATOR_URLS` (`eip155:84532` Base Sepolia) on first async use. For custom/devnet operators, pass `{ operatorUrl }` for single-network dynamic discovery, or call `fetchClearingDeployment(network, { operatorUrl })` and pass `{ deployment }` / `{ deployments }`. Remote `operatorUrl` endpoints must use `https://` (`http://` is permitted only for local loopback development: `localhost`, `127.0.0.1`, `[::1]`).
- After a confirmed testnet reset (new settlement address or salt), stop new payments and reconcile outstanding requests against the old deployment. Recreate both client and server schemes so they discover the new deployment. If you supplied `deployment` or `deployments`, update those values first. Check the new balance before paying; do not replay old signed payments. An implementation upgrade that preserves the proxy address, salt, and other pinned parameters does not require this reset.
- When `deployment.epochSeconds` is known (populated by `GET /v1/deployment` / `fetchClearingDeployment`), the client signs steady-state payments locally using TLS-verified operator state and fee rules. It refreshes via `POST /v1/payments:prepare` and `GET /v1/epochs/current` on cold start, when cached state expires, or when the cached balance or limits would prevent payment. Pass `localSigning: false` to `ClearingEvmScheme` to prepare every payment with no automatic retries.
- If a locally signed payment fails with `clearing_payment_refused`, `clearing_operator_error`, `invalid_payload`, or `unknown_error`, the client refreshes state from the pinned operator. It requests an automatic retry only if the payment could not have settled or the payment is still open and a fresh quote for its original epoch shows a different fee. It never retries an ambiguous outcome automatically. A receipt for the next epoch does not establish that epoch's fee rule. Refresh the cached state before signing locally for that epoch.
- `ClearingEvmScheme` on the resource server pins the deployment and verifies the signed credits, payer signature, and operator countersigned `entryReceipt` (`cumulative >= amount`) in `onAfterSettle` before the resource handler executes, failing closed on missing or invalid receipts. Because `entryReceipt` commits to the payer's cumulative epoch total rather than a single-request increment, stateless resource servers trust the facilitator for per-request attribution and single-use deduplication; servers tracking the highest accounted cumulative total per `(deployment, payer, epoch, payTo)` can account for previously unused aggregate credit to `payTo` without proving which request caused the increase, so facilitator trust remains explicit wherever per-request attribution is required. Manual `onAfterSettle` hooks registered on `x402ResourceServer` execute before scheme hooks, so side-effecting hooks (such as granting reusable access) should run in the handler or after scheme validation.
- Each buyer key signs sequential cumulative states and runs one payment in flight at a time. Non-success responses (including `settlement_pending`) fail closed to unresolved so a retry payload is never attached to a different concurrent request, the client refuses to issue a new payment whose prepared state matches any still-open unresolved authorization, and once 16 open unresolved authorizations exist it pauses signing without evicting live records until reconciliation or epoch expiry frees a slot.

## Development

```bash
pnpm --filter @x402/base build
pnpm --filter @x402/base test
pnpm --filter @x402/base lint:check
pnpm --filter @x402/base format:check
```
