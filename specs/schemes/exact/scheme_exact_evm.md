# Scheme: `exact` on `EVM`

## Summary

The `exact` scheme on EVM executes a transfer where the Client (user) controls the exact flow of funds via cryptographic signatures. With the facilitator-submitted methods (1 to 3), the Facilitator (server) broadcasts the transfer and pays the gas. With `transaction-proof` (4), the Client broadcasts the transfer and pays the gas itself.

This is implemented via one of four asset transfer methods, depending on the token's capabilities:

| AssetTransferMethod | Use Case                                                     | Recommendation                                 | Usage Semantics                     |
| :------------------ | :----------------------------------------------------------- | :--------------------------------------------- | :---------------------------------- |
| **1. EIP-3009**     | Tokens with native `transferWithAuthorization` (e.g., USDC). | **Recommended** (Simplest, truly gasless).     | One-time use                        |
| **2. Permit2**      | Tokens without EIP-3009. Uses a Proxy + Permit2.             | **Universal Fallback** (Works for any ERC-20). | One-time use                        |
| **3. ERC-7710**      | Smart accounts with delegation support.                              | **Smart Account Option** (Paid from ERC-7710 compatible account). | One-time use and multi-use |
| **4. transaction-proof** | Any ERC-20 or native ETH. The client broadcasts the transfer. | **Client-submitted** (`upfront` only, client pays gas). | One-time use |

If no `assetTransferMethod` is specified in `PaymentRequired.extra`, clients should default to `"eip3009"`. Payment payloads that use a non-default transfer method should echo the selected `assetTransferMethod` in `accepted.extra`.

In all cases, the Facilitator cannot modify the amount or destination. Under methods 1 to 3 it serves only as the transaction broadcaster; under `transaction-proof` it submits no transaction.

---

## 1. AssetTransferMethod: `EIP-3009`

The `eip3009` asset transfer method uses the `transferWithAuthorization` function directly on token contracts that support it.

### Phase 1: `PAYMENT-SIGNATURE` Header Payload

The `payload` field must contain:

- `signature`: The 65-byte signature of the `transferWithAuthorization` operation.
- `authorization`: The parameters required to reconstruct the signed message.

**Example PaymentPayload:**

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/premium-data",
    "description": "Access to premium market data",
    "mimeType": "application/json"
  },
  "accepted": {
    "scheme": "exact",
    "network": "eip155:84532",
    "amount": "10000",
    "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "maxTimeoutSeconds": 60,
    "extra": {
      "assetTransferMethod": "eip3009",
      "name": "USDC",
      "version": "2"
    }
  },
  "payload": {
    "signature": "0x2d6a7588d6acca505cbf0d9a4a227e0c52c6c34008c8e8986a1283259764173608a2ce6496642e377d6da8dbbf5836e9bd15092f9ecab05ded3d6293af148b571c",
    "authorization": {
      "from": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
      "to": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "value": "10000",
      "validAfter": "1740672089",
      "validBefore": "1740672154",
      "nonce": "0xf3746613c2d920b5fdabc0856f2aeb2d4f88ee6037b8cc5d04a71a4462f13480"
    }
  }
}
```

`extra` **field definitions specific to** `eip3009`**:**

- `extra.assetTransferMethod` (optional in `PaymentRequired`, default `"eip3009"`): if present, MUST be `"eip3009"`.
- `extra.name` (required): The EIP-712 domain name of the token contract. Used for `transferWithAuthorization` signature construction.
- `extra.version` (required): The EIP-712 domain version of the token contract. Used for `transferWithAuthorization` signature construction.

### Phase 2: Verification Logic

1. **Verify** the signature is valid for `authorization.from` per [Verification Rules](#facilitator-verification-rules-must) 1–2: recovery for a payer without code, ERC-1271 for a payer with code.
2. **Verify** the `client` has sufficient balance of the `asset`.
3. **Verify** the authorization parameters satisfy the `PaymentRequirements`: `authorization.value` MUST exactly equal `amount` (see [Verification Rules](#facilitator-verification-rules-must) rule 4), and the validity window MUST be active (rule 3).
4. **Verify** the Token and Network match the requirement.
5. **Simulate** `token.transferWithAuthorization(...)` to ensure success.

### Facilitator Verification Rules (MUST)

A verifier of an `eip3009` payment MUST enforce all of the following before treating the payment as valid. On USDC v2.2 and later, rules 1–3 and the on-chain part of rule 5 mirror the preconditions `transferWithAuthorization` itself enforces; rule 4 is a protocol rule — the token executes whatever `value` the payer signed. On an EIP-3009 token whose checks differ (for example one that calls `ecrecover` without the low-s check), the rules still apply, as protocol rules rather than mirrors of the token. On a local-verification path, where no facilitator is invoked and no on-chain settlement follows the verify, these rules are the only check on the signature and the authorization: either one that the token contract would reject at settlement but a lax verifier accepts is a resource released for a payment that does not settle as submitted. The rules do not cover token state: the payer's balance is Phase 2 step 2, and USDC also reverts while it is paused or when the payer or the payee is blacklisted.

Let `digest` be the EIP-712 hash of the authorization over the token's canonical domain (`name`, `version`, `chainId`, `verifyingContract`). USDC v2.2 and later pick the signature check by the payer's code, not by the shape of the signature (`SignatureChecker`), and the rules below follow the same split. An EIP-3009 token that only runs `ecrecover` checks every payer by recovery, whatever its code; a verifier for such a token MUST apply the recovery check of rule 2 to every payer, since the ERC-1271 branch does not predict its settlement.

1. **Signature canonicality.** If `authorization.from` has no code and the signature carries no ERC-6492 wrapper, reject it unless it is a 65-byte ECDSA signature, and reject it when `s > secp256k1n/2` (the low-s rule, [EIP-2](https://eips.ethereum.org/EIPS/eip-2)). A high-s signature is a second valid encoding of the same authorization under `ecrecover`, and EIP-3009 token implementations that enforce canonical signatures (e.g. USDC's `ECRecover`) revert on it at settlement, so accepting it at verification predicts a settlement that reverts if the signature is submitted unchanged. USDC also requires `v` to be 27 or 28: reject any other value, except that a verifier MAY accept 0 or 1 when settlement submits it as 27 or 28, as the reference implementations do.
2. **Signer binding.** If `authorization.from` has no code, the signature MUST recover to `authorization.from` from `digest`, and `authorization.from` MUST NOT be the zero address, which a bare `ecrecover` returns for an invalid signature; no separate domain check is required, since a signature over a different chain or contract recovers to a different address and fails this check. If `authorization.from` has code (a contract account, or an EOA with an [EIP-7702](https://eips.ethereum.org/EIPS/eip-7702) delegation), the token asks the account instead of running `ecrecover`: `isValidSignature(digest, signature)` ([ERC-1271](https://eips.ethereum.org/EIPS/eip-1271)) on `authorization.from` MUST return the magic value.
3. **Validity window.** Reject any authorization where `now <= validAfter` (`invalid_exact_evm_payload_authorization_valid_after`) or `now >= validBefore` (`invalid_exact_evm_payload_authorization_valid_before`), evaluated at verification time. These are the token's own strict comparisons at settlement, so `now == validAfter` is not yet valid. A window that is open at verification can close before settlement; a verifier MAY therefore require `validBefore` to exceed verification time by a safety margin (the reference implementations require at least 6 seconds). `maxTimeoutSeconds` guides the `validBefore` a client signs; it is not an upper bound on `validBefore` at verification.
4. **Exact value.** Reject any authorization whose `value` does not exactly equal the required `amount` (`invalid_exact_evm_payload_authorization_value_mismatch`). Overpayment is a mismatch, not a margin.
5. **Replay.** Reject any authorization whose `nonce` is already used or canceled for `from` on the token contract (`authorizationState(from, nonce) == true`), or already present in the verifier's own pending set. EIP-3009 nonces are scoped per authorizer: the same 32 bytes seen from a different `from` is not a replay. On-chain state is the authoritative check; the verifier's local set is same-verifier defense-in-depth, and on a verify-only path — where nothing consumes the nonce on chain — it is the only replay protection.

Rules 3–4 need only the clock and the signed values. Rules 1–2 read the payer's code, and rule 2's ERC-1271 branch calls the payer, whose answer can change between verification and settlement. Rule 5 reads the token's nonce state and the verifier's own pending set.

A signature carrying an [ERC-6492](https://eips.ethereum.org/EIPS/eip-6492) wrapper for a smart wallet not yet deployed fits neither branch of rules 1–2: the payer has no code to call, and the wrapped bytes are not a signature the token accepts as submitted. If `authorization.from` has no code and the signature ends with the ERC-6492 magic suffix, a verifier MUST accept it only through the deployment path — the factory is allowlisted, and a simulation performs the deployment and the transfer together — and MUST NOT remove the wrapper and check the inner signature with `ecrecover`, whether or not the wrapper carries deployment data. This is ERC-6492's own requirement: the suffix check comes before `ecrecover`, precisely so a counterfactual contract signature is never verified as if it were an EOA's. A verifier MAY refuse without simulating a wrapper whose factory is the zero address or whose factory calldata is empty (`invalid_exact_evm_payload_undeployed_smart_wallet`). Consequently, the deployment path succeeds only if `authorization.from` has code after the factory call; otherwise the token would check the inner signature with `ecrecover`. A wrapper that ends with the magic suffix but cannot be decoded into a factory address, factory calldata, and inner signature supports neither branch, so a verifier MUST reject it without simulating (`invalid_exact_evm_payload_malformed_erc6492_wrapper`). If `authorization.from` already has code, the wallet is deployed: a verifier removes the wrapper and applies rule 2's ERC-1271 check to the inner signature, and settlement submits the inner signature. ERC-6492 also lets a deployed wallet that is not ready for ERC-1271 wrap a call that prepares it. This scheme does not support that use: the call is not executed, and the payment is rejected if the inner signature fails the check. The MUST NOT above applies only to a payer without code.

### Phase 3: Settlement Logic

Settlement is performed via the facilitator calling the `transferWithAuthorization` function on the `EIP-3009` compliant contract with the `payload.signature` and `payload.authorization` parameters from the `PAYMENT-SIGNATURE` header.

If the transaction broadcasts successfully but its confirmation cannot be established (e.g. a node/RPC error or timeout while waiting for the receipt), the facilitator MAY return `settlement_pending` (see [§9 Error Handling](../../x402-specification-v2.md#9-error-handling)) with the broadcast transaction hash in `transaction`, so the caller can reconcile on chain before retrying.

---

## 2. AssetTransferMethod: `Permit2`

This asset transfer method uses the `permitWitnessTransferFrom` from the [canonical **Permit2** contract](#canonical-permit2) combined with a [`x402ExactPermit2Proxy`](#reference-implementation-x402ExactPermit2Proxy) to enforce receiver address security via the "Witness" pattern.

### Phase 1: One-Time Gas Approval

Permit2 requires the user to approve the **[Permit2 Contract** (Canonical Address)](#canonical-permit2) to spend their tokens. This is a one-time setup. The specification supports three ways to handle this:

#### Option A: Direct User Approval (Standard)

The user submits a standard on-chain `approve(Permit2)` transaction paying their own gas.

- _Prerequisite:_ User must have Native Gas currency.

#### Option B: Sponsored ERC20 Approval (Extension: [`erc20ApprovalGasSponsoring`](../../extensions/erc20_gas_sponsoring.md))

The Facilitator pays the gas for the approval transaction on the user's behalf.

- _Prerequisite:_ Server supports this extension.
- _Flow:_ Facilitator batches the following transactions: `from.transfer(gas_amount)` -> `ERC20.approve(Permit2)` -> `settle`.

#### Option C: EIP2612 Permit (Extension: [`eip2612GasSponsoring`](../../extensions/eip2612_gas_sponsoring.md))

If the token supports EIP-2612, the user signs a permit authorizing Permit2.

- _Prerequisite:_ Token supports EIP-2612.
- _Flow:_ Facilitator calls `x402ExactPermit2Proxy.settleWithPermit()`

### Phase 2: `PAYMENT-SIGNATURE` Header Payload

The `payload` field must contain:

- `signature`: The signature for `permitWitnessTransferFrom`.
- `permit2Authorization`: Parameters to reconstruct the message.

**Important Logic:** The `spender` in the signature is the **[x402ExactPermit2Proxy](#reference-implementation-x402ExactPermit2Proxy)**, not the Facilitator. This Proxy enforces that funds are only sent to the `witness.to` address.

> **Requirement**: This contract will be deployed to the same address across all supported EVM chains using `CREATE2` to ensure consistent behavior and simpler integration.

**Example PaymentPayload:**

```json
{
  "x402Version": 2,
  "accepted": {
    "scheme": "exact",
    "network": "eip155:84532",
    "amount": "10000",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "maxTimeoutSeconds": 60,
    "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "extra": {
      "assetTransferMethod": "permit2",
      "name": "USDC",
      "version": "2"
    }
  }
  "payload": {
    "signature": "0x2d6a7588d6acca505cbf0d9a4a227e0c52c6c34008c8e8986a1283259764173608a2ce6496642e377d6da8dbbf5836e9bd15092f9ecab05ded3d6293af148b571c",
    "permit2Authorization": {
      "permitted": {
        "token": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        "amount": "10000"
      },
      "from": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
      "spender": "0x402085c248EeA27D92E8b30b2C58ed07f9E20001", // Canonical x402ExactPermit2Proxy address
      "nonce": "33247007178036348590600198031289925668252061821958005840077069883511451257277",
      "deadline": "1740672154",
      "witness": {
        "to": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
        "validAfter": "1740672089"
      }
    }
  },
}
```

`extra` **field definitions specific to** `permit2`**:**

- `extra.assetTransferMethod` (required): MUST be `"permit2"`.
- `extra.name` (conditional): The EIP-712 domain name of the token contract. Required when the token supports EIP-2612 for gasless Permit2 approval.
- `extra.version` (conditional): The EIP-712 domain version of the token contract. Required when the token supports EIP-2612 for gasless Permit2 approval.

### Phase 3: Verification Logic

The verifier must execute these checks in order:

1. **Verify** `payload.signature` is valid and recovers to the `permit2Authorization.from`.
2. **Verify** that the `client` has enabled the Permit2 approval.
   - if ERC20.allowance(from, Permit2_Address) < amount:
     - Check for **Sponsored ERC20 Approval** (Extension): Refers to [`erc20ApprovalGasSponsoring`](../../extensions/erc20_gas_sponsoring.md).
     - Check for **EIP2612 Permit** (Extension): Refers to [`eip2612GasSponsoring`](../../extensions/eip2612_gas_sponsoring.md).
     - **If neither exists:** Return `412 Precondition Failed` (Error Code: `PERMIT2_ALLOWANCE_REQUIRED`). This signals the client that a one-time Direct Approval transaction is required before retrying.
3. **Verify** the `client` has sufficient balance of the `asset`.
4. **Verify** the `permit2Authorization.permitted.amount` exactly equals the required `amount`. A mismatch in either direction — overpayment included — MUST be rejected.
5. **Verify** the `deadline` (not expired) and `witness.validAfter` (active).
6. **Verify** the Token and Network match the requirement.
7. **Simulation (Recommended):**

   Simulation is recommended but implementations may defer to re-verify-before-settle.
   - _Standard:_ Simulate `x402ExactPermit2Proxy.settle`.
   - _With "Sponsored ERC20 Approval" (Extension):_ Simulate batch `transfer` -> `approve` -> `settle`.
   - _With "EIP2612 Permit" (Extension):_ Simulate `x402ExactPermit2Proxy.settleWithPermit`.

### Phase 4: Settlement Logic

Settlement is performed by calling the `x402ExactPermit2Proxy`.

1. **Standard Settlement:**

   If the user has a sufficient direct allowance, call `x402ExactPermit2Proxy.settle`.
2. **With Sponsored ERC20 Approval (Extension):**

   If `erc20ApprovalGasSponsoring` is used, the facilitator must construct a batched transaction that executes the sponsored `ERC20.approve` call strictly before the `x402ExactPermit2Proxy.settle` call.
3. **With EIP-2612 Permit (Extension):**

   If `eip2612GasSponsoring` is used, call `x402ExactPermit2Proxy.settleWithPermit`.

If the settlement transaction broadcasts successfully but its confirmation cannot be established (e.g. a node/RPC error or timeout while waiting for the receipt), the facilitator MAY return `settlement_pending` (see [§9 Error Handling](../../x402-specification-v2.md#9-error-handling)) with the broadcast transaction hash in `transaction`, so the caller can reconcile on chain before retrying.

---

## 3. AssetTransferMethod: `ERC-7710`

This asset transfer method uses [ERC-7710](https://eips.ethereum.org/EIPS/eip-7710) smart contract delegation to authorize transfers from accounts that support the standard. It is particularly suited for smart contract accounts (e.g., ERC-4337 accounts, ERC-7579 modular accounts) that have enabled delegation capabilities.

### Prerequisites

For ERC-7710 to work, the following must be true:

1. **Delegator Account**: The payer's account must be a smart contract that supports ERC-7710 delegation (e.g., a modular smart account with delegation capabilities).
2. **Delegation Manager**: A `DelegationManager` contract implementing the `ERC7710Manager` interface must be deployed on the network.
3. **Active Delegation**: The payer must have created a delegation authorizing the delegate to execute token transfers on their behalf, with appropriate caveats (amount limits, recipient restrictions, etc.).

### Phase 1: Obtaining a Delegation

The process of obtaining a delegation is outside the scope of x402. Delegations may be obtained through:

- [ERC-7715](https://eips.ethereum.org/EIPS/eip-7715) permission requests
- Direct wallet interactions
- Pre-configured session keys
- Other delegation protocols

The key requirement is that the client is able to issue a delegation to the facilitator that permits the required token transfer.

### Phase 2: `PAYMENT-SIGNATURE` Header Payload

The `payload` field must contain:

- `delegationManager`: The address of the ERC-7710 Delegation Manager contract.
- `permissionContext`: The delegation proof/context required by the specific Delegation Manager implementation.
- `delegator`: The address of the account that created the delegation.

**Example PaymentPayload:**

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/premium-data",
    "description": "Access to premium market data",
    "mimeType": "application/json"
  },
  "accepted": {
    "scheme": "exact",
    "network": "eip155:84532",
    "amount": "10000",
    "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "maxTimeoutSeconds": 60,
    "extra": {
      "assetTransferMethod": "erc7710",
      "name": "USDC",
      "version": "2"
    }
  },
  "payload": {
    "delegationManager": "0xDelegationManagerAddress",
    "permissionContext": "0x...",
    "delegator": "0x857b06519E91e3A54538791bDbb0E22373e36b66"
  }
}
```

`extra` **field definitions specific to** `erc7710`**:**

- `extra.assetTransferMethod` (required): MUST be `"erc7710"`.
- `extra.name` (optional): The EIP-712 domain name of the token contract. Not required for ERC-7710 delegation-based transfers.
- `extra.version` (optional): The EIP-712 domain version of the token contract. Not required for ERC-7710 delegation-based transfers.

**Note:** The structure of `permissionContext` is determined by the specific Delegation Manager implementation. Common implementations (e.g., MetaMask Delegation Framework) use EIP-712 signed delegation chains.

### Phase 3: Verification Logic

Unlike EIP-3009 and Permit2, ERC-7710 verification is performed entirely through simulation. The `permissionContext` is opaque to the facilitator but verifiable by simulating the intended action.

The facilitator:

1. **Constructs** the `executionCallData` encoding an ERC-20 `transfer(payTo, amount)` call for the required payment.
2. **Constructs** the `mode` appropriate for the execution (typically `0x00...` for single call mode per ERC-7579).
3. **Simulates** `delegationManager.redeemDelegations([permissionContext], [mode], [executionCallData])` to verify:
   - The delegation is valid and authorizes the intended transfer.
   - The delegator has sufficient balance of the asset.
   - The transaction will succeed when executed.

If the simulation succeeds, the payment is considered valid. The simulation serves as the sole verification mechanism—no trusted list of Delegation Manager implementations is required.

**Security Considerations**:

1. **Race Condition Risk**: A facilitator may be vulnerable to a race condition where the client invalidates their delegation between simulation and transaction execution, causing the facilitator to pay gas for a failed transaction. This risk can be mitigated by:
   - Submitting transactions via a private mempool to reduce the window for front-running.
   - Building trust signals for client accounts (e.g., reputation systems) that can be used to flag or ban abusive behavior.
2. **Malicious Delegation Manager Gas Consumption**: A malicious or poorly implemented Delegation Manager could attempt to consume excessive gas during execution. To mitigate this risk:
   - Facilitators should always set an explicit gas limit on their `redeemDelegations` call, as is standard practice for all Ethereum transactions.
   - Pre-execution simulation helps identify whether a transaction is likely to use a reasonable amount of gas.
   - If simulation reveals unexpectedly high gas consumption, this may indicate a "trap door" implementation designed to drain facilitator funds, and the transaction should be rejected.

### Phase 4: Settlement Logic

Settlement is performed by calling `redeemDelegations` on the Delegation Manager:

```solidity
delegationManager.redeemDelegations(
    [permissionContext],  // bytes[] - delegation proof
    [mode],               // bytes32[] - execution mode
    [executionCallData]   // bytes[] - encoded transfer call
);
```

The Delegation Manager validates the delegation authority and calls the delegator account to execute the token transfer. The delegator account then performs `token.transfer(payTo, amount)`.

---

## 4. AssetTransferMethod: `transaction-proof`

The `transaction-proof` asset transfer method lets the client pay with any ERC-20 token or native ETH by broadcasting the transfer itself. It is defined network-agnostically in [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md), which specifies the binding modes, payload shapes, binding objects, request binding, settle ordering, replay and retention, and error codes. This section defines only the EVM binding.

The method is client-submitted and MUST use the `upfront` payment flow. The facilitator submits no transaction and needs no funds.

### Canonical Encodings

| Value | Encoding |
|---|---|
| `transactionId` | 32-byte transaction hash as `0x`-prefixed lowercase hex. |
| `payer`, `payTo`, `asset` | 20-byte address as `0x`-prefixed lowercase hex. |
| Native ETH | `asset` is the [ERC-7528](https://eips.ethereum.org/EIPS/eip-7528) address `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE`. |

Wire values MAY use EIP-55 checksum casing. Implementations MUST lowercase them for binding objects and consumption keys.

### Supported Binding Modes

This EVM binding supports **`signature`** (default) and **`instrument`**. Facilitators advertise the modes they support in `/supported` as `kinds[].extra["transaction-proof"].bindingModes` (a non-empty subset of `["signature", "instrument"]`).

- **`signature`** (default when `extra.bindingMode` is omitted): usable with static `402` responses and a shared `payTo`. Uses EIP-191 `personal_sign` as defined in [Signature](#signature).
- **`instrument`**: **single-use `payTo` addresses only** (such as a per-challenge deposit address). Shared `payTo` with `extra.depositMemo` is not supported on EVM. This document defines no `payTo`-allocation or off-chain credential format, so `instrument` on EVM is usable only with a specification that defines them. The client broadcasts a plain ERC-20 or native ETH transfer to `payTo` and presents `{ "transactionId": "0x..." }`.
- **`commitment`** is not defined for EVM. EVM has no native transaction memo field, and calldata suffixes break native ETH transfers to contracts without `fallback()`, strict ERC-20 contracts, and ERC-4337 smart accounts.

### Signature

In `signature` mode, the payer signs the binding bytes with [EIP-191](https://eips.ethereum.org/EIPS/eip-191) `personal_sign`, and `signature` is the `0x`-prefixed hex signature. The facilitator accepts it when either:

- `ecrecover` over the EIP-191 message hash returns `payer`, or
- `payer` has code and [ERC-1271](https://eips.ethereum.org/EIPS/eip-1271) `isValidSignature(hash, signature)` returns `0x1626ba7e`.

This covers EOAs, EIP-7702 accounts and smart contract accounts such as ERC-4337 accounts and Safes. ERC-6492 is not needed: the account has already sent the transfer, so it is deployed.

### Transfer Identification

The transaction receipt `status` MUST be `1`. Let `expectedPayTo` and `expectedAmount` be `paymentRequirements.payTo` and `paymentRequirements.amount` in `signature` mode, or `accepted.payTo` and `accepted.amount` in `instrument` mode. Then:

- **ERC-20**: the receipt MUST contain a `Transfer(address indexed from, address indexed to, uint256 value)` log emitted by `asset` with `to == expectedPayTo` and `value >= expectedAmount`. In `signature` mode, the log's `from` MUST equal `payload.payer`; in `instrument` mode, the log's `from` is reported as `payer` in `SettlementResponse`. Using the log's `from` rather than `tx.from` ensures transfers executed by smart accounts through bundlers or relayers qualify.
- **Native ETH**:
  - **Top-level transfer** (always accepted): `tx.to == expectedPayTo` and `tx.value >= expectedAmount`. In `signature` mode, `tx.from` MUST equal `payload.payer`; in `instrument` mode, `tx.from` is reported as `payer`. Covers EOAs and EIP-7702 accounts that send the top-level transaction themselves, using only `eth_getTransactionByHash` and `eth_getTransactionReceipt`.
  - **Internal transfer** (accepted only when `paymentRequirements.extra.internalNativeTransfers` is `true`): when the top-level check does not match, the facilitator inspects the transaction's execution call trace (e.g. `debug_traceTransaction` with `callTracer`, or `trace_transaction`). The trace MUST contain a `CALL` frame (`DELEGATECALL` and `CALLCODE` MUST NOT match) with `to == expectedPayTo` and `value >= expectedAmount` (and `from == payload.payer` in `signature` mode), such that neither that frame nor any ancestor call frame reverted. In `instrument` mode, the matching frame's `from` is reported as `payer`. Requiring the full ancestor path to succeed handles contracts such as ERC-4337 `EntryPoint`, where `receipt.status` can be `1` even though an inner `UserOperation` reverted.

### `extra.internalNativeTransfers`

Internal ETH transfers leave no log in `eth_getTransactionReceipt`, so verifying them requires call tracing on the facilitator's RPC. Because `transaction-proof` uses `upfront`, a smart contract account that broadcasts an internal ETH transfer to a facilitator without trace support would lose its payment on `/settle`. Support is therefore advertised explicitly:

- **Facilitator (`/supported`)**: advertises `"internalNativeTransfers": true` in `kinds[].extra["transaction-proof"]` for `network` when it supports call tracing on that network. Absence or `false` means top-level native transfers only. A facilitator that does not support internal native transfers on `network` MUST reject `paymentRequirements` carrying `extra.internalNativeTransfers: true` with `invalid_payment_requirements`.
- **Resource server (`PaymentRequirements.extra`)**: MAY set `"internalNativeTransfers": true` on a native ETH `accepts[]` entry only when its facilitator advertises `"internalNativeTransfers": true` in `/supported` for `network`.
- **Client**: an account that moves native ETH via an internal call (such as an ERC-4337 account or Safe, as opposed to an EOA or top-level EIP-7702 sender) MUST NOT select a native ETH `transaction-proof` entry unless `extra.internalNativeTransfers` is `true`.

`extra.internalNativeTransfers` is optional (boolean, default `false`). As defined in [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#binding-modes), the signed binding object covers `extra.requestHash` but no other `extra` field. Top-level transfers remain trace-free even when `extra.internalNativeTransfers` is `true`.

### Finality

A transaction is final when its block is at least the facilitator's configured confirmation depth below the chain head, or when the facilitator uses the `safe` or `finalized` block tag and the block is at or below it. The facilitator chooses the policy per network. `blockTime` is the including block's `timestamp`.

Facilitators MUST set `kinds[].extra["transaction-proof"].maxTimeoutSeconds` well above the time their policy takes to reach finality on the network.

### Account Requirements

- **Payer**: holds at least `amount` of `asset`, and native ETH for gas unless a paymaster or relayer sponsors it.
- **`payTo`**: in `signature` mode, receives `asset` only through `transaction-proof`, unless the facilitator prevents other methods' settlements to it from being accepted here (see [Resource Server](./scheme_exact_transaction_proof.md#resource-server)). For EVM facilitator-submitted methods (`eip3009`, `permit2`, `erc7710`), rejecting transactions whose `tx.from` is one of the facilitator's dedicated submitter addresses satisfies this rule without writing those settlements to the consumption store. In `instrument` mode, MUST be a fresh single-use address per challenge. A native transfer to a contract that rejects ETH reverts and moves no funds.
- **Facilitator**: an RPC endpoint for the network, plus call-tracing support (`debug_traceTransaction` with `callTracer`, or `trace_transaction`) over blocks within its `maxTimeoutSeconds` window when advertising `internalNativeTransfers: true`. It holds and spends no funds.

### Example (`signature` mode)

`extra.bindingMode` is omitted and defaults to `"signature"`.

`/supported` `kinds[]` entry:

```json
{
  "x402Version": 2,
  "scheme": "exact",
  "network": "eip155:8453",
  "extra": {
    "transaction-proof": {
      "bindingModes": ["signature", "instrument"],
      "maxTimeoutSeconds": 300,
      "internalNativeTransfers": true
    }
  }
}
```

`PaymentPayload`:

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/premium-data",
    "description": "Access to premium market data",
    "mimeType": "application/json"
  },
  "accepted": {
    "scheme": "exact",
    "network": "eip155:8453",
    "amount": "10000",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "maxTimeoutSeconds": 300,
    "extra": {
      "assetTransferMethod": "transaction-proof",
      "paymentFlow": "upfront",
      "requestBindingProfile": "http:1",
      "requestBindingParams": { "headers": [] },
      "requestHash": "0728d95cc572f28747725dbbb951cb49139051c4599e6e7dd3ddcd5d98488fa1"
    }
  },
  "payload": {
    "transactionId": "0x260fedcc6061979671aac8f3542d87e11cc9f666acc9de4e529d63a49fc3c1a2",
    "payer": "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf",
    "signature": "0xc889fd082e05463d6e184e38790196230877389153b2d37eb8f52fde07c6fa3a40161fa4a3e4f884a35a16737e91c9c3fc52c2057d143bbdedfe1b325b49fde31b"
  }
}
```

`SettlementResponse`:

```json
{
  "success": true,
  "transaction": "0x260fedcc6061979671aac8f3542d87e11cc9f666acc9de4e529d63a49fc3c1a2",
  "network": "eip155:8453",
  "payer": "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf"
}
```

### Test Vector

The example above is for `GET https://api.example.com/premium-data` with an empty body and no bound headers. The request binding object, with the `x402:exact:transaction-proof:http:1` domain tag, is this single line, encoded as UTF-8 without a trailing newline:

```json
{"bodyHash":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","domain":"x402:exact:transaction-proof:http:1","headers":[],"method":"GET","url":"https://api.example.com/premium-data"}
```

Its SHA-256 digest is the `extra.requestHash` above:

```text
0728d95cc572f28747725dbbb951cb49139051c4599e6e7dd3ddcd5d98488fa1
```

Changing only the URL to `https://api.example.com/other-data` produces this digest:

```text
f2ddfb087d8bbc95f0a3e29af93e4f44628ac956a5d5819591619611a5b0ed9e
```

The example is signed with the test-only private key `0x0000000000000000000000000000000000000000000000000000000000000001`. Its binding bytes are this single line, encoded as UTF-8 without a trailing newline:

```json
{"amount":"10000","asset":"0x833589fcd6edb6e08f4c7c32d4f71b54bda02913","domain":"x402:exact:transaction-proof:1","network":"eip155:8453","payTo":"0x209693bc6afc0c5328ba36faf03c514ef312287c","payer":"0x7e5f4552091a69125d5dfcb7b8c2659029395bdf","requestHash":"0728d95cc572f28747725dbbb951cb49139051c4599e6e7dd3ddcd5d98488fa1","transactionId":"0x260fedcc6061979671aac8f3542d87e11cc9f666acc9de4e529d63a49fc3c1a2"}
```

| Value | Result |
|---|---|
| EIP-191 message hash | `0x105958a42bd6ede82d1114fc410cafcc734fb9089431b039871935c22ca6293d` |
| `signature` | `0xc889fd082e05463d6e184e38790196230877389153b2d37eb8f52fde07c6fa3a40161fa4a3e4f884a35a16737e91c9c3fc52c2057d143bbdedfe1b325b49fde31b` |
| `ecrecover` | `0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf` |

Changing any member, for example the request hash to that of another URL, recovers a different address and fails with `invalid_exact_transaction_proof_signature`. A payment signed for `/premium-data` therefore cannot be presented for `/other-data`: the server computes the other request's hash and the facilitator rebuilds the binding with it.

---

## Implementer Notes

- **Permit2 Dependency:** Both the Permit2 contract and the x402ExactPermit2Proxy are audited, battle-tested contracts. However, integrators inherit their security properties and any future vulnerabilities discovered in either dependency.

---

## Annex

### ERC-7710 Delegation Managers

ERC-7710 does not define a canonical Delegation Manager. Implementations may vary in their delegation structure, caveat enforcement, and permission context format. Notable implementations include:

- **MetaMask Delegation Framework**: A full-featured implementation supporting EIP-712 signed delegation chains, caveat enforcement, and batch processing. See [gator.metamask.io](https://gator.metamask.io/) for documentation.

Since verification is performed entirely through simulation, facilitators do not need to maintain a trusted list of Delegation Manager implementations.

### Canonical Permit2

The Canonical Permit2 contract address can be found at [https://docs.uniswap.org/contracts/v4/deployments](https://docs.uniswap.org/contracts/v4/deployments).

### Reference Implementation: `x402ExactPermit2Proxy`

This contract acts as the authorized Spender. It validates the Witness data to ensure the destination cannot be altered by the Facilitator.

> **Requirement**: This contract will be deployed to the same address across all supported EVM chains using `CREATE2` to ensure consistent behavior and simpler integration.

**Canonical Address:** `0x402085c248EeA27D92E8b30b2C58ed07f9E20001`

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";

// Interface for EIP-2612 Support
interface IERC20Permit {
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external;
}

contract x402ExactPermit2Proxy {
    ISignatureTransfer public immutable PERMIT2;

    event x402PermitTransfer(address from, address to, uint256 amount, address asset);

    // EIP-712 Type Definition (post-audit: extra removed from Witness)
    string public constant WITNESS_TYPE_STRING =
        "Witness witness)TokenPermissions(address token,uint256 amount)Witness(address to,uint256 validAfter)";

    bytes32 public constant WITNESS_TYPEHASH =
        keccak256("Witness(address to,uint256 validAfter)");

    struct Witness {
        address to;
        uint256 validAfter;
    }

    struct EIP2612Permit {
        uint256 value;
        uint256 deadline;
        bytes32 r;
        bytes32 s;
        uint8 v;
    }

    constructor(address _permit2) {
        PERMIT2 = ISignatureTransfer(_permit2);
    }

    /**
     * @notice Settles a transfer using a standard Permit2 signature
     */
    function settle(
        ISignatureTransfer.PermitTransferFrom calldata permit,
        address owner,
        Witness calldata witness,
        bytes calldata signature
    ) external {
        _settleInternal(permit, owner, witness, signature);
    }

    /**
     * @notice Extension: Settles a transfer using an EIP-2612 Permit for the allowance
     */
    function settleWithPermit(
        EIP2612Permit calldata permit2612,
        ISignatureTransfer.PermitTransferFrom calldata permit,
        address owner,
        Witness calldata witness,
        bytes calldata signature
    ) external {
        // 1. Submit the EIP-2612 Permit to the Token
        IERC20Permit(permit.permitted.token).permit(
            owner,
            address(PERMIT2),
            permit2612.value,
            permit2612.deadline,
            permit2612.v, permit2612.r, permit2612.s
        );

        // 2. Execute Permit2 Settlement
        _settleInternal(permit, owner, witness, signature);
    }

    function _settleInternal(
        ISignatureTransfer.PermitTransferFrom calldata permit,
        address owner,
        Witness calldata witness,
        bytes calldata signature
    ) internal {
        require(block.timestamp >= witness.validAfter, "Too early");

        ISignatureTransfer.SignatureTransferDetails memory transferDetails =
            ISignatureTransfer.SignatureTransferDetails({
                to: witness.to,
                requestedAmount: permit.permitted.amount
            });

        bytes32 witnessHash = keccak256(abi.encode(
            WITNESS_TYPEHASH,
            witness.to,
            witness.validAfter
        ));

        PERMIT2.permitWitnessTransferFrom(
            permit,
            transferDetails,
            owner,
            witnessHash,
            WITNESS_TYPE_STRING,
            signature
        );

        emit x402PermitTransfer(owner, transferDetails.to, transferDetails.requestedAmount, permit.permitted.token);
    }
}
```

## Version History

| Version | Date       | Changes                                                                                   | Authors                  |
| ------- | ---------- | ----------------------------------------------------------------------------------------- | ------------------------ |
| v1.3    | 2026-12-01 | `transaction-proof` asset transfer method                                                 | @alftom @phdargen @IkerAlus    |
| v1.2    | 2026-03-13 | `erc7710` asset transfer method ([#732](https://github.com/x402-foundation/x402/pull/732)) | @danfinlay               |
| v1.1    | 2026-01-08 | `permit2` asset transfer method ([#769](https://github.com/x402-foundation/x402/pull/769)) | @fabrice-cheng  |
| v1.0    | 2025-12-11 | Initial v2 spec ([#705](https://github.com/x402-foundation/x402/pull/705))                 | @CarsonRoscoe            |
