# @x402/atto

The x402 v2 `exact` scheme for native ATTO on `atto:live`, `atto:beta`,
`atto:dev`, and `atto:local`. The client signs a native `SEND` block and supplies
its proof-of-work. The facilitator verifies the sender frontier and relays the
signed transaction.

```ts
import { InMemoryAttoSettlementStore, toClientAttoSigner } from "@x402/atto";
import { ExactAttoScheme as AttoClient } from "@x402/atto/exact/client";
import { ExactAttoScheme as AttoServer } from "@x402/atto/exact/server";
import { ExactAttoScheme as AttoFacilitator } from "@x402/atto/exact/facilitator";

const signer = toClientAttoSigner({ privateKey, nodeUrl, workerUrl });
client.register("atto:*", new AttoClient(signer));
client.setSpendControls({
  allowedAssets: [{ network: "atto:*", asset: "ATTO", maxAmountPerPayment: "1000000" }],
});
server.register("atto:*", new AttoServer());
facilitator.register(
  "atto:beta",
  new AttoFacilitator({ nodeUrl, store: new InMemoryAttoSettlementStore() }),
);
```

Use a trusted Atto node for the selected network (or `nodeUrls` for multiple
networks, or a custom `AttoNodeClient`). The payer needs an opened, funded
account and a 32-byte Ed25519 seed. Fund beta accounts using the
[Atto beta faucet](https://atto.cash/faucet-beta). Configure `workerUrl` (an Atto
work server exposing `POST /works`) or `generateWork` for non-local networks; the
default CPU work search is used only on `atto:local`.

Use an explicit atomic resource price such as
`{ amount: "1000000", asset: "ATTO" }` for 0.001 ATTO, or register a custom money
parser to accept string prices.

## Settlement

Before dispatching `/verify` or `/settle`, the facilitator HTTP host must check
that both `x402Version` and `paymentPayload.x402Version` are `2`. Reject a
mismatch with `invalid_x402_version`.

Every facilitator requires an explicit `AttoSettlementStore`. Use the bounded
`InMemoryAttoSettlementStore` for tests and single-process development.
Production deployments must supply a shared durable store (for example Redis- or
Postgres-backed) that enforces atomic uniqueness on `(network, hash)` and retains
unresolved `in-flight`/`submitted` claims until canonical history resolves them.
Retries for a `submitted` claim observe the original transaction hash without
rebroadcasting.

## Integration tests

Run the live-node integration test with `pnpm test:integration` after setting
`ATTO_TEST_NODE_URL`, `ATTO_TEST_WORKER_URL`, `ATTO_TEST_PRIVATE_KEY`, and
`ATTO_TEST_PAY_TO` (defaults to `ATTO_TEST_NETWORK=atto:beta`; skips when unset).
It submits a real 0.001 ATTO payment on the configured non-live network.
