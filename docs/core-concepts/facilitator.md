---
title: "Facilitator"
description: "This page explains the role of the **facilitator** in the x402 protocol."
---

The facilitator is an optional but recommended service that simplifies the process of verifying and settling payments between clients (buyers) and servers (sellers).

### What is a Facilitator?

The facilitator is a service that:

* Verifies payment payloads submitted by clients.
* Settles payments on the blockchain on behalf of servers.

By using a facilitator, servers do not need to maintain direct blockchain connectivity or implement payment verification logic themselves. This reduces operational complexity and ensures accurate, real-time validation of transactions.

### Facilitator Responsibilities

* **Verify payments:** Confirm that the client's payment payload meets the server's declared payment requirements.
* **Settle payments:** Submit validated payments to the blockchain and monitor for confirmation.
* **Provide responses:** Return verification and settlement results to the server, allowing the server to decide whether to fulfill the client's request.

The facilitator does not hold funds or act as a custodian - it performs verification and execution of onchain transactions based on signed payloads provided by clients.

### Choosing a Facilitator Path

There is no single facilitator deployment model for every x402 integration. In practice, most teams should choose one of three paths:

| Goal | Recommended path |
| ---- | ---------------- |
| Fastest testnet or local quickstart | Use the public `x402.org` facilitator |
| Managed production deployment | Use a production facilitator provider that supports your target network |
| Full operational control | Run your own facilitator or self-facilitate in-process using `LocalFacilitatorClient` (TypeScript) — see the [self-facilitation example](https://github.com/x402-foundation/x402/tree/main/examples/typescript/servers/self-facilitation) |

**Important:** the public `x402.org` facilitator is intended for development and testnet workflows. Do not assume it is the default path for production mainnet routes. For mainnet deployments, use a production facilitator that supports your network, run your own facilitator, or self-facilitate.

### Self-Facilitation with LocalFacilitatorClient

If you want full control without running a separate facilitator process, you can run the facilitator in-process alongside your resource server. The TypeScript SDK provides `LocalFacilitatorClient` for this purpose — it wraps an `x402Facilitator` instance and implements the same `FacilitatorClient` interface as `HTTPFacilitatorClient`, so no other server code changes are needed.

```typescript
import { x402Facilitator } from "@x402/core/facilitator";
import { LocalFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { registerExactEvmScheme } from "@x402/evm/exact/facilitator";

const facilitator = new x402Facilitator();
registerExactEvmScheme(facilitator, { signer: evmSigner, networks: "eip155:84532" });

const resourceServer = new x402ResourceServer(new LocalFacilitatorClient(facilitator));
```

See the [self-facilitation example](https://github.com/x402-foundation/x402/tree/main/examples/typescript/servers/self-facilitation) for a complete working server.

### Why Use a Facilitator?

Using a facilitator provides:

* **Reduced operational complexity:** Servers do not need to interact directly with blockchain nodes.
* **Protocol consistency:** Standardized verification and settlement flows across services.
* **Faster integration:** Services can start accepting payments with minimal blockchain-specific development.

While it is possible to implement verification and settlement locally, using a facilitator accelerates adoption and ensures correct protocol behavior.

### Live Facilitators

Multiple facilitators are live in production, supporting various networks including Base, Solana, Polygon, Avalanche, and more. See [Facilitators](/dev-tools/facilitators) for production options.

### Interaction Flow

1. `Client` makes an HTTP request to a `resource server`
2. `Resource server` responds with a `402 Payment Required` status and a `PAYMENT-REQUIRED` header containing the Base64-encoded payment requirements.
3. `Client` selects one of the `paymentDetails` returned by the `accepts` field of the server response and creates a `Payment Payload` based on the `scheme` of the `paymentDetails` they have selected.
4. `Client` sends the HTTP request with the `PAYMENT-SIGNATURE` header containing the `Payment Payload` (Base64-encoded) to the `resource server`
5. `Resource server` verifies the `Payment Payload` is valid either via local verification or by POSTing the `Payment Payload` and `Payment Details` to the `/verify` endpoint of the `facilitator server`.
6. `Facilitator server` performs verification of the object based on the `scheme` and `networkId` of the `Payment Payload` and returns a `Verification Response`
7. If the `Verification Response` is valid, the resource server performs the work to fulfill the request. If the `Verification Response` is invalid, the resource server returns a `402 Payment Required` status with the `PAYMENT-REQUIRED` header.
8. `Resource server` either settles the payment by interacting with a blockchain directly, or by POSTing the `Payment Payload` and `Payment Details` to the `/settle` endpoint of the `facilitator server`.
9. `Facilitator server` submits the payment to the blockchain based on the `scheme` and `networkId` of the `Payment Payload`.
10. `Facilitator server` waits for the payment to be confirmed on the blockchain.
11. `Facilitator server` returns a `Payment Execution Response` to the resource server.
12. `Resource server` returns a response to the `Client` with a `PAYMENT-RESPONSE` header containing the `Settlement Response` as Base64-encoded JSON. On success, this is a `200 OK` with the requested resource. On failure, this is a `402 Payment Required` with error details.

### Facilitator insufficient balance

When the facilitator's own native balance (e.g. ETH on EVM networks) is too low to cover the gas cost of a settlement transaction, the facilitator can return `invalid_exact_evm_facilitator_insufficient_balance` in the `errorReason` field of the `SettleResponse`. This means the **payment itself passed verification**, but the facilitator cannot pay for the transaction. Not every facilitator detects this case; others report a generic settlement failure.

Clients **should not re-sign the payment** when they receive this error. Retrying later (once the facilitator has been topped up) or switching to a different facilitator may succeed.

#### Detecting a shortfall behind an ambiguous failure

A node does not always say that the relayer ran out of gas. The broadcast can fail with a generic error, or with a revert that looks like an invalid signature. After such a failure on the EIP-3009 settle path of the `exact` scheme, the facilitator can check for itself: it compares the relayer's native balance with a gas estimate for the transfer that sets no fee cap, priced at the current `maxFeePerGas`. If the balance is too low, it reports `invalid_exact_evm_facilitator_insufficient_balance` and keeps the node's original error in `errorMessage`.

The check needs three optional reads on the facilitator signer. Without them, only the node's explicit `insufficient funds for gas` message is reported as a facilitator shortfall.

In TypeScript, provide `estimateCallGas`, `getBalance` and `estimateFeesPerGas` on the `FacilitatorEvmSigner`. `toFacilitatorEvmSigner` does not add them; it forwards the methods of the client you pass in. `estimateCallGas` must run `eth_estimateGas` with no gas price and no fee cap, which with viem means calling `estimateGas` with `prepare: false`.

In Go, implement `FacilitatorEvmSignerWithGasReads` in addition to `FacilitatorEvmSigner`:

```go
type FacilitatorEvmSignerWithGasReads interface {
    FacilitatorEvmSigner

    // EstimateCallGas runs eth_estimateGas with no fee cap, so the node
    // does not cap the gas it tries against the relayer balance.
    EstimateCallGas(ctx context.Context, from string, to string, data []byte) (uint64, error)

    // GetNativeBalance returns the relayer's native balance in wei.
    GetNativeBalance(ctx context.Context, address string) (*big.Int, error)

    // EstimateFeesPerGas returns the maxFeePerGas the signer attaches to
    // the next settlement transaction.
    EstimateFeesPerGas(ctx context.Context) (maxFeePerGas, maxPriorityFeePerGas *big.Int, err error)
}
```

In Python, `FacilitatorWeb3Signer` provides the three reads, so the check runs without further setup. A custom signer opts in by adding the methods of `FacilitatorEvmSignerWithGasReads` to its `FacilitatorEvmSigner`:

```python
class FacilitatorEvmSignerWithGasReads(Protocol):
    def estimate_call_gas(self, from_address: str, to: str, data: bytes) -> int:
        """Run eth_estimateGas with no gas price and no fee cap."""

    def get_native_balance(self, address: str) -> int:
        """Return the relayer's native balance in wei."""

    def estimate_fees_per_gas(self) -> tuple[int, int]:
        """Return (maxFeePerGas, maxPriorityFeePerGas) for the next settlement transaction."""
```

With web3.py, send the `eth_estimateGas` request with only `from`, `to` and `data`, as `FacilitatorWeb3Signer` does, so that no gas price strategy or middleware adds a fee. `FacilitatorWeb3Signer` sends with a fixed gas limit (500,000 by default) that the balance must cover, so the Python check compares the balance with the larger of the estimate and that limit. A custom signer that sends with a fixed limit can expose it as an int `gas_limit` attribute.

The check runs only when the signer reports exactly one address. With several, the address that sent the failed broadcast is unknown, so the check is skipped.

### Settlement pending and auto-recovery

When a settlement transaction is broadcast but its confirmation cannot be established — for example, due to an RPC error or a timeout while waiting for the receipt — the facilitator returns `settlement_pending` instead of a terminal failure. This is a **non-terminal** error: the transaction may still confirm on chain. The `SettlementResponse` carries the broadcast transaction hash in `transaction` and the network in `network`, so callers can reconcile on chain before deciding whether to retry.

This applies to the `exact`, `upto`, and `batch-settlement` schemes on both EVM and SVM (v2 only).

#### Automatic retry and reconciliation

The resource server automatically retries settlement exactly once when it receives a `settlement_pending` response. On the retry, the facilitator mechanism checks a `PendingSettlementStore` for the broadcast transaction hash keyed to the payment payload. When a match is found, the mechanism reconciles against the already-broadcast transaction instead of verifying and broadcasting a second one. This prevents double-spend and avoids redundant on-chain submissions.

The `PendingSettlementStore` is an interface, not a concrete type, so multi-instance facilitators (running several replicas with no session affinity) can supply a shared, network-backed implementation such as Redis instead of the default in-memory store. The in-memory default only works when the retry lands on the same process.

**Facilitators deployed behind a platform request deadline** (serverless functions, gateway timeouts) should bound the receipt wait below that deadline. If the process is killed mid-wait, the caller receives a 5xx with no transaction hash instead of `settlement_pending` with a hash to reconcile against.

In TypeScript, pass `confirmationTimeoutMs` to `toFacilitatorEvmSigner` to set this bound:

```typescript
import { toFacilitatorEvmSigner } from "@x402/evm";

// The wallet client has a configured account and is extended with public actions.
const evmSigner = toFacilitatorEvmSigner(
  { ...walletClient, address: walletClient.account.address },
  { confirmationTimeoutMs: 25_000 }, // set a few seconds below your platform deadline
);
```

The default is `180_000` ms (3 minutes), matching viem's own default. In Python, pass `confirmation_timeout_seconds` to `FacilitatorWeb3Signer` (default `120`).

### Facilitator HTTP request timeout (resource server side)

When a resource server calls the facilitator over HTTP, each request — `verify`, `settle`, and `getSupported` — is subject to a per-request deadline. If the facilitator does not respond within that deadline, the call rejects with a `FacilitatorTimeoutError`.

The default timeout is **90 seconds**. You can override it by passing `timeoutMs` to `HTTPFacilitatorClient`:

```typescript
import { HTTPFacilitatorClient } from "@x402/core/http";

const facilitatorClient = new HTTPFacilitatorClient({
  url: "https://your-facilitator.com",
  timeoutMs: 30_000, // 30 seconds
});
```

`timeoutMs` must be a positive integer no greater than `2_147_483_647` (about 24.8 days). Values outside this range throw a `RangeError` at construction time.

**Note:** a timeout during `settle` is an indeterminate outcome — the facilitator may have completed the settlement even though the resource server did not receive a response. Handle `FacilitatorTimeoutError` from `settle` accordingly.

### Duplicate Settlement (Solana)

On Solana, a race condition can occur when the same payment transaction is submitted to a facilitator's `/settle` endpoint multiple times before the first submission is confirmed onchain. Because Solana's RPC returns "success" for duplicate submissions (the network deduplicates at the consensus level), the facilitator may return a successful settlement response for each call. A malicious client could exploit this to access multiple resources while only paying once.

To mitigate this, the x402 SVM mechanism packages include a built-in `SettlementCache` — a short-lived, in-memory cache that detects and rejects duplicate settlement attempts for the same transaction payload. The cache requires no external storage and entries are automatically evicted after 120 seconds (approximately twice the Solana blockhash lifetime).

This protection is enabled by default when using the standard SVM facilitator registration helpers in TypeScript and Python. In Go, a shared `SettlementCache` instance should be passed to both V1 and V2 SVM facilitator schemes during registration.

**If you are a merchant settling payments directly (without a facilitator), you must implement equivalent duplicate detection yourself.** See the [Exact SVM Scheme Specification](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_svm.md) for the full specification.

### Summary

The facilitator acts as an independent verification and settlement layer within the x402 protocol. It helps servers confirm payments and submit transactions onchain without requiring direct blockchain infrastructure.

Next, explore:

* [Client / Server](/core-concepts/client-server) — understand the roles and responsibilities of clients and servers
* [HTTP 402](/core-concepts/http-402) — understand how payment requirements are communicated to clients
