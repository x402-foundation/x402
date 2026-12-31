# @x402/tron

TypeScript reference implementation of the [TRON exact binding](../../../../specs/schemes/exact/scheme_exact_tron.md), using the official `@x402/core` interfaces.

Supports `permit2` and `tip3009` with client, resource-server and facilitator entry points. The wire format uses decimal CAIP-2 networks, Base58Check public addresses and normalized 20-byte addresses inside TIP-712 messages. Existing USDT deployments use **Permit2**, with a separate prior TRC-20 allowance to Permit2. Signing a payment never creates or broadcasts an approval transaction.

## Resource server

Register the mechanism with any official HTTP integration. The facilitator URL must serve TRON exact; this package does not enable TRON on an existing hosted facilitator.

```typescript
import { TronWeb } from "tronweb";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { TRON_NILE, MemoryDeliveryStore } from "@x402/tron";
import { ExactTronScheme } from "@x402/tron/exact/server";

// Use an independent chain-time reader; a resource server needs no signing key.
const node = new TronWeb({ fullHost: "https://nile.trongrid.io" });
const getChainTime = async () => {
  const block = await node.trx.getCurrentBlock();
  return { timestamp: block.block_header.raw_data.timestamp / 1000, observedAt: Date.now() };
};
const server = new x402ResourceServer(
  new HTTPFacilitatorClient({ url: "http://localhost:4022" }),
).register(
  TRON_NILE,
  new ExactTronScheme({
    resourceProcessingSeconds: 20, // Bound this route's processing AND handoff time.
    deliveryStore: new MemoryDeliveryStore(), // DEVELOPMENT ONLY; use a shared durable store.
    getChainTime,
  }),
);
await server.initialize();
const accepts = await server.buildPaymentRequirements({
  scheme: "exact",
  network: TRON_NILE,
  price: "$0.001",
  payTo: process.env.TRON_PAY_TO!,
  maxTimeoutSeconds: 60,
});
// Supply `server` and this route configuration to @x402/express, @x402/hono, etc.
// On verification failure, do not execute the paid operation.
```

Dollar/decimal money strings select USDT/Permit2 on Mainnet and Nile and reject more than six decimal places. Shasta requires an explicit asset. For a custom TIP-3009 token configure an atomic `price: { asset, amount, extra: { assetTransferMethod: "tip3009", name, version } }`. The facilitator must explicitly allow that token and method. TIP-3009 is Draft; USDT does not acquire it merely because the specification exists.

## Client

```typescript
import { TronWeb } from "tronweb";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { TRON_NILE, createClientTronSigner } from "@x402/tron";
import { ExactTronScheme } from "@x402/tron/exact/client";

// Caller owns the wallet/key. For a hosted/hardware wallet implement ClientTronSigner.
const wallet = new TronWeb({
  fullHost: "https://nile.trongrid.io",
  privateKey: process.env.TRON_PRIVATE_KEY!,
});
const client = new x402Client().register(
  TRON_NILE,
  new ExactTronScheme(createClientTronSigner(wallet, TRON_NILE)),
);
const paidFetch = wrapFetchWithPayment(fetch, client);
const response = await paidFetch("http://localhost:4021/weather");
if (!response.ok) throw new Error(`Payment/resource request failed: ${response.status}`);
console.log(await response.json());
```

Only configured Mainnet/Nile USDT is recognized as a USD default by core's spend controls. Custom assets require explicit core `spendControls.allowedAssets` policy; do not disable spend controls to accept arbitrary tokens. Initial Permit2 allowance and account activation must be arranged separately by the application.

## Facilitator

```typescript
import { TronWeb } from "tronweb";
import { x402Facilitator } from "@x402/core/facilitator";
import { TRON_NILE, createFacilitatorTronSigner, MemorySettlementStore } from "@x402/tron";
import { ExactTronScheme } from "@x402/tron/exact/facilitator";

const wallet = new TronWeb({
  fullHost: "https://nile.trongrid.io",
  privateKey: process.env.FACILITATOR_PRIVATE_KEY!,
});
const mechanism = new ExactTronScheme(createFacilitatorTronSigner(wallet, TRON_NILE), {
  store: new MemorySettlementStore(), // DEVELOPMENT ONLY; see durable storage below.
  confirmationPolicy: "solidified",
  receiptTimeoutMs: 90_000,
  broadcastTimeoutMs: 10_000,
});
const facilitator = new x402Facilitator().register(TRON_NILE, mechanism);
// Mount official /supported, /verify and /settle handlers using this facilitator.
// Handle thrown infrastructure/recovery errors separately from normal settlement responses.
```

The caller-provided RPC and wallet must actually belong to the configured network. Configure a separate signer per network. The default supported token is USDT with Permit2 on Mainnet/Nile; other exact-safe tokens require explicit `assets: [{ address, methods: ["tip3009"] }]` or `permit2`. An allowlist entry is an operator assertion about a token's transfer semantics, not an audit performed by this SDK.

Verification rejects a payer who is also a configured submitting account before preparing or broadcasting, because settlement evidence forbids token debits from submitting accounts.

The TronWeb adapter checks submitting-account activation and conservatively requires liquid balance covering `feeLimit` (default 100 TRX) plus 1 TRX for bandwidth. Operators using staked/delegated Energy and Bandwidth can provide `checkResources` to establish their own sufficient-resource policy. The adapter verifies node-built contract address, owner, exact call data, zero attached value, fee limit and raw transaction identity before signing. Custom signer adapters must provide the same guarantees and must never broadcast inside `prepareContract`.

### Timing and confirmation

- Default clock uncertainty `S = 5` seconds, inclusion margin `M = 6` seconds, maximum observation age 30 seconds. All bounds are configurable; `M` cannot be less than six. Verification fails closed when fresh block time cannot establish these bounds.
- Resource-server hooks additionally require the configured remaining processing/handoff budget `B`. Settlement rechecks with `B = 0`; it never refreshes signed expiry.
- `solidified` uses TronWeb's `getTransactionInfo` (SolidityNode `walletsolidity/gettransactioninfobyid`). Optional `included` uses `getUnconfirmedTransactionInfo` (FullNode `wallet/gettransactioninfobyid`) and establishes inclusion only.
- Success requires block inclusion, explicit `receipt.result = SUCCESS` and exactly one unambiguous transfer of the configured token, exact amount, payer and recipient. Complete contradictory evidence is terminal after the confirmation policy is met. Missing/incomplete evidence remains pending.

### Delivery claims, durable storage and recovery

**Production requires operator-provided durable `DeliveryStore` and `SettlementStore` implementations.** A resource server must explicitly receive a delivery store, shared across every worker and paid route. After successful remote verification, it rechecks its remaining processing budget and atomically claims the network/contract/payer/nonce before allowing the handler. A second request returns `payment_already_used`, even while the first transaction is pending. Storage failures return `delivery_store_unavailable`; neither condition permits business execution. The gate also rechecks time after waiting for the durable claim. Claims are not released automatically after timeouts, handler failures or an uncertain handoff; reconcile business effects before any operator recovery. Do not expire a claim while its authorization or a previous delivery could still be acted upon.

**A delivery claim does not replace settlement tracking.** `/settle` reconciliation remains available without invoking another resource handler. The bundled `MemoryDeliveryStore` is only for single-process development.

**Production settlement storage must be durable and atomic.** The bundled `MemorySettlementStore` loses replay/recovery records on restart and is only suitable for tests and development. Do not run multiple workers with independent in-memory stores.

A store must implement atomic `create` across all workers, detached `get`, durable `update`, and `delete`. Claims are keyed by network, method, authorization contract, payer and nonce; updates retain the original terms, complete signed transaction and original submitting accounts. Cached terminal results record the observed confirmation level; an inclusion result never satisfies a later solidification request without observing SolidityNode. Writes must be durable before resolving. Do not expire a preparing or pending claim, and do not delete one after possible submission. Restrict access to stored signed transactions, which are broadcastable authorizations.

A signed transaction and its locally derived txID are saved before the first broadcast. On timeout/lost response the facilitator returns `settlement_pending` with that original 64-character lowercase txID. Repeated `/settle` calls with the same authorization and terms only reconcile that transaction; they do not build or broadcast a replacement. Terminal outcomes remain associated with the same transaction. Receipt and broadcast waiting budgets include hanging transport calls.

If a process stops with a `preparing` claim or storage cannot establish the original record, an infrastructure error is thrown. Recover that claim before another attempt; never turn this into an empty-ID pending response or blindly clear the claim. A crash after storing a signed transaction but before sending it also requires reconciliation/operator recovery; this SDK deliberately never auto-rebroadcasts stored transactions. The resource-server delivery gate prevents reconciliation of an earlier payment from authorizing another delivery. Once a prepared transaction has been exposed through durable storage, its identity is never released or replaced, including if the final pre-broadcast check fails; that failure preserves the known original txID.

### Validation

From `typescript/`:

```sh
pnpm --filter @x402/core build
pnpm --filter @x402/tron build
pnpm --filter @x402/tron test
pnpm --filter @x402/tron lint:check
pnpm --filter @x402/tron format:check
pnpm --filter @x402/tron test:consumer
```

Tests include real TIP-712 signatures and the official client/server/facilitator registries against deterministic RPC adapters. These are not live Nile settlement evidence. Use dedicated testnet accounts, explicit allowance, a funded submitting account and a durable store for a live test; inspect the original transaction in the required node view and retain the exact Transfer receipt.

Exact ABI/type/deployment definitions were adapted from BofAI/x402 TRON SDK 2.1.6 (`69bde582`) under Apache-2.0. Runtime behavior follows the merged specification; other Boa schemes/extensions are not included.

Live test configuration, the fixed-supply TIP-3009 fixture and official e2e instructions are documented in [test/integrations](test/integrations/README.md).

The [specification coverage matrix](test/SPEC_CONFORMANCE.md) maps the merged binding to implementation and tests. The default TronWeb adapter uses one ordinary owner signature (permission id zero); unsupported owner weights or a wallet signature from another account fail before broadcasting.
