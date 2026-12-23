# @x402/casper

TypeScript implementation of the x402 v2 `exact` scheme for Casper CEP-18 tokens with CEP-3009 `transfer_with_authorization`, and the `upto` scheme (testnet) settled through a Permit2 proxy. See [Upto Payment Scheme](#upto-payment-scheme).

## Install

```bash
pnpm add @x402/casper
```

## Network Identifiers

- `casper:casper` - Casper Mainnet
- `casper:casper-test` - Casper Testnet

## Address And Asset Formats

- `asset`: 32-byte contract package hash as 64 hex characters. Do not include `0x` or `hash-`.
- `payTo`: 33-byte Casper address as 66 hex characters. Use the `00` account-hash prefix or `01` package-hash prefix.
- `extra.name`: required CEP-18 token name for the CEP-3009 EIP-712 domain.
- `extra.version`: required CEP-3009 EIP-712 domain version.

## Client

```ts
import { x402Client } from "@x402/core/client";
import { createClientCasperSigner } from "@x402/casper";
import { ExactCasperScheme } from "@x402/casper/exact/client";

const signer = await createClientCasperSigner(process.env.CASPER_CLIENT_PRIVATE_KEY!);
const client = new x402Client().register("casper:*", new ExactCasperScheme(signer));
```

## Server

```ts
import { x402ResourceServer } from "@x402/core/server";
import { ExactCasperScheme } from "@x402/casper/exact/server";

const server = new x402ResourceServer(facilitatorClient);
server.register("casper:*", new ExactCasperScheme());
```

Payment requirements must include the Casper EIP-712 domain fields:

```ts
{
  scheme: "exact",
  network: "casper:casper-test",
  payTo: "00...",
  price: {
    amount: "1",
    asset: "0cb6f94834c60510d532b0ae077b18b4100874a4c867396d61c2b13c790ead52",
    extra: {
      name: "csprUSD",
      version: "1",
    },
  },
}
```

The csprUSD testnet asset above is registered as the Casper testnet default asset. If you use a different asset in payment requirements, or a payment amount above the default client spend cap, configure client spend controls with `allowedAssets` or disable spend controls explicitly.

## Facilitator

```ts
import { x402Facilitator } from "@x402/core/facilitator";
import { createFacilitatorCasperSigner } from "@x402/casper";
import { ExactCasperScheme } from "@x402/casper/exact/facilitator";
import { KeyAlgorithm } from "casper-js-sdk";

const signer = await createFacilitatorCasperSigner(
  process.env.CASPER_FACILITATOR_PRIVATE_KEY!,
  KeyAlgorithm.ED25519,
  {
    rpcUrlConfig: { "casper:casper-test": "https://node.testnet.casper.network/rpc" },
    speculativeRpcUrlConfig: process.env.CASPER_SPECULATIVE_RPC_URL
      ? { "casper:casper-test": process.env.CASPER_SPECULATIVE_RPC_URL }
      : undefined,
  },
);

const facilitator = new x402Facilitator().register("casper:*", new ExactCasperScheme(signer));
```

Facilitator `verify()` always performs live preflight checks after validating the payment shape and signature. If `speculativeRpcUrlConfig` contains a URL for the payment network, `verify()` runs Casper speculative execution against that endpoint and skips preflight checks; the simulation covers balance, nonce reuse, and contract entry-point failures. The speculative endpoint is network-specific and is often exposed separately from standard node JSON-RPC, commonly on port `7778`.

When no speculative RPC URL is configured for the payment network, `verify()` uses `rpcUrlConfig` or the default network RPC URL. Targeted checks cover `transfer_with_authorization`, the `balances` and `used_nonces` dictionaries, the payer balance, and the CEP-3009 nonce entry keyed by `hex(blake2b(Key::to_bytes() || Bytes::to_bytes()))`. A missing nonce entry means unused; a missing dictionary fails the preflight.

## Upto Payment Scheme

The `upto` scheme lets a client authorize a maximum amount while the resource server settles whatever was actually used (including zero). The client signs an EIP-712 `PermitWitnessTransferFrom` over a Permit2 contract; the facilitator submits it through the `x402UptoPermit2Proxy`, which pulls the settled amount with `transfer_from` and pays the gas. Upto is deployed on `casper:casper-test` only (`UPTO_CONTRACTS_BY_NETWORK`); every role fails on `casper:casper` because upto is not deployed there. Permit2 and proxy addresses always come from the SDK's built-in table, never from the payload or `extra`.

### Export Paths

| Role        | Import path                     | Constructor                             |
| ----------- | ------------------------------- | --------------------------------------- |
| Client      | `@x402/casper/upto/client`      | `new UptoCasperScheme(signer)`          |
| Server      | `@x402/casper/upto/server`      | `new UptoCasperScheme()`                |
| Facilitator | `@x402/casper/upto/facilitator` | `new UptoCasperScheme(signer, config?)` |

The scheme id is `"upto"`. The facilitator announces its own `00`-tagged `facilitatorAddress` in `getExtra`; the client binds it into the signed witness. `getSigners` returns the signer's addresses unchanged, like exact.

```ts
import { x402Client } from "@x402/core/client";
import { x402ResourceServer } from "@x402/core/server";
import { x402Facilitator } from "@x402/core/facilitator";
import { UptoCasperScheme as UptoCasperClientScheme } from "@x402/casper/upto/client";
import { UptoCasperScheme as UptoCasperServerScheme } from "@x402/casper/upto/server";
import { UptoCasperScheme as UptoCasperFacilitatorScheme } from "@x402/casper/upto/facilitator";

const client = new x402Client().register(
  "casper:casper-test",
  new UptoCasperClientScheme(clientSigner),
);
const server = new x402ResourceServer(facilitatorClient).register(
  "casper:casper-test",
  new UptoCasperServerScheme(),
);
const facilitator = new x402Facilitator().register(
  "casper:casper-test",
  new UptoCasperFacilitatorScheme(facilitatorSigner, {}),
);
```

### Facilitator Configuration

`UptoCasperSchemeConfig` fields (all optional):

| Field | Type | Purpose |
| --- | --- | --- |
| `limitedPaymentMotes` | `number` | Gas payment for the proxy settlement transaction in motes (default `5_500_000_000`, 5.5 CSPR) |
| `settlementCache` | `SettlementCache` | Duplicate-settlement cache; share one instance across upto scheme instances |
| `deadlineSkewSeconds` | `number` | Clock skew allowed beyond `maxTimeoutSeconds` when bounding `deadline` (default `60`; `0`, unset, negative or non-finite uses the default) |
| `pendingSettlementStore` | `PendingSettlementStore` | Settlement-pending store (default in-memory `InMemoryPendingSettlementStore`); use a shared one for multi-replica facilitators |

The speculative execution URL is not part of this config. It comes from the facilitator signer's `speculativeRpcUrlConfig` (see [Facilitator](#facilitator)).

### One-Time Permit2 Approval

The payer must approve Permit2 on the CEP-18 token once, before the first upto payment: `token.approve(Permit2, amount)`. The SDK does not send this transaction. Verification fails with `permit2_allowance_required` when the allowance does not cover the authorized maximum; a balance below the maximum returns `insufficient_funds`.

### Verification and Settlement

- **Verification**: uses chain time from the latest block; checks the signature, payer, recipient, facilitator binding, validity window, the Permit2 nonce, that Permit2 is not paused (`invalid_upto_casper_permit2_paused`), and the CEP-18 allowance to Permit2 and balance at one block. When the signer has a speculative RPC URL for the network, it also runs a `speculative_exec` simulation (`permit2_simulation_failed` on failure).
- **Trusted speculative endpoint**: the simulation sends the speculative RPC endpoint (signer `speculativeRpcUrlConfig`) a settle deploy signed by the facilitator, for the full permitted amount at verify and for the settlement amount at settle, with a 16-second TTL. The endpoint could broadcast it within that window: the payer would be charged, and the facilitator's own settle transaction would then revert with `permit2_invalid_nonce`. Configure only your own node or an endpoint you trust.
- **Settlement**: the resource server may settle any amount from 0 up to the authorized maximum; a larger amount is rejected (`invalid_upto_casper_payload_settlement_exceeds_amount`).
- **Access control**: expose `/settle` only to trusted resource servers. Anyone holding a copied `PAYMENT-SIGNATURE` header could settle for 0 (locking the authorization until its deadline) or for a tiny amount.
- **Zero settlement**: submits no transaction and checks only the payload, bindings, signature and `amount <= permitted.amount`; the validity window, nonce, pause, allowance and balance are not checked, and no RPC call is made. The authorization is blocked from replay until its `deadline`.
- **Deduplication**: keyed on (network, payer, nonce); a concurrent second settle returns `duplicate_settlement`.
- **Confirmation**: a confirmation timeout returns `settlement_pending` with the transaction hash; the resource server's retry reconciles instead of broadcasting again.

Custom facilitator signers should throw `CasperTransactionExecutionError` (on-chain execution failure) or `CasperTransactionRejectedError` (submission rejected) so settlement can tell a definitive failure from an unknown outcome. A custom signer that throws anything else gets `settlement_pending` for every wait/put failure. Both errors are recognised by a global brand, so instances from another copy of the package (for example the CommonJS root entry point used with `@x402/casper/upto/facilitator`) still match; `isCasperTransactionExecutionError` and `isCasperTransactionRejectedError` expose the same check.

Error codes follow the [Upto Casper scheme specification](https://github.com/x402-foundation/x402/blob/main/specs/schemes/upto/scheme_upto_casper.md); on-chain reverts map to the Casper-specific codes (e.g. `permit2_invalid_nonce`, `insufficient_funds`).

## Integration Tests

Live integration tests require a funded Casper testnet account and a CEP-3009-enabled CEP-18 token:

Create or reuse a dedicated Casper testnet account or wallet key, then fund any account that submits Casper transactions with testnet CSPR from the [CSPR.live testnet faucet](https://testnet.cspr.live/tools/faucet). CSPR is required for gas on Casper Testnet.

Use [testnet.cspr.trade](https://testnet.cspr.trade) to get wrapped CSPR (WCSPR) or csprUSD for the client payments.

```bash
CASPER_RUN_LIVE=1 \
CASPER_CLIENT_PRIVATE_KEY=... \
CASPER_CLIENT_PRIVATE_KEY_ALGORITHM=secp256k1 \
CASPER_FACILITATOR_PRIVATE_KEY=... \
CASPER_FACILITATOR_PRIVATE_KEY_ALGORITHM=secp256k1 \
CASPER_PAY_TO=00... \
CASPER_ASSET=0cb6f94834c60510d532b0ae077b18b4100874a4c867396d61c2b13c790ead52 \
CASPER_TOKEN_NAME="csprUSD" \
CASPER_TOKEN_VERSION=1 \
CASPER_NETWORK=casper:casper-test \
CASPER_RPC_URL=https://node.testnet.casper.network/rpc \
pnpm --filter @x402/casper test:integration
```

`CASPER_CLIENT_PRIVATE_KEY_ALGORITHM` and `CASPER_FACILITATOR_PRIVATE_KEY_ALGORITHM` are optional for ED25519 keys; set them to `secp256k1` for secp256k1 keys. `CASPER_SPECEXEC_RPC_URL` is optional and enables speculative execution during live verification when a Casper speculative execution endpoint is available.
