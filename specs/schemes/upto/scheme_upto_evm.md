# Scheme: `upto` on `EVM`

## Summary

The `upto` scheme on EVM enables usage-based payments where the Client (user) authorizes a **maximum amount**, and the Facilitator (server) settles for the **actual amount used** at the end of the request. This is ideal for variable-cost resources like LLM token generation, bandwidth metering, or time-based access.

This scheme supports native **EIP-3009** authorization for compatible tokens and **Permit2** as the generic ERC-20 path.

| AssetTransferMethod | Use Case                                                    | Notes                                                                                  |
| :------------------ | :---------------------------------------------------------- | :------------------------------------------------------------------------------------- |
| **EIP-3009**        | Tokens with native `receiveWithAuthorization`, such as USDC. | Pulls the signed maximum into `x402UptoERC3009Proxy`, pays actual, and refunds unused. |
| **Permit2**         | All ERC-20 tokens.                                          | Uses `x402UptoPermit2Proxy` to transfer only the actual amount.                        |

`extra.assetTransferMethod` is optional for `permit2`: an omitted value means `"permit2"`, which keeps
existing integrations backward compatible. It is required for the EIP-3009 path: servers MUST
publish `assetTransferMethod: "eip3009"`, and clients MUST echo it in `accepted.extra`.

A facilitator MUST reject an unknown or unimplemented `assetTransferMethod` with
`invalid_upto_evm_unsupported_asset_transfer_method`. It MUST NOT fall back to another method.

Both methods use the `authorization` payment flow ([core spec §6.1](../../x402-specification-v2.md#61-asset-transfer-methods-and-payment-flow-models)):
the client signs before the resource executes, and settlement happens afterwards. `extra.paymentFlow`
MAY be omitted or set to `"authorization"`.

---

## Use Cases

- **LLM Token Generation**: Client authorizes up to $5, actual charge based on tokens generated
- **Bandwidth/Data Transfer**: Pay per byte transferred in a single request, up to a cap
- **Dynamic Compute**: Authorize max cost, charge based on actual compute resources consumed

---

## 1. AssetTransferMethod: `EIP-3009`

The `eip3009` asset transfer method uses `receiveWithAuthorization`. The client authorizes the
`x402UptoERC3009Proxy` to receive the maximum amount. At settlement, the proxy atomically:

1. receives the full maximum;
2. transfers the actual amount to `payTo`; and
3. refunds the remainder to the client.

`transferWithAuthorization` MUST NOT be used for this flow. A third party could submit it directly
to the token and transfer funds to the proxy without executing the payment and refund.

### Phase 1: `PAYMENT-SIGNATURE` Header Payload

**Example PaymentRequired (402 Response):**

```json
{
  "x402Version": 2,
  "error": "PAYMENT-SIGNATURE header is required",
  "resource": {
    "url": "https://api.example.com/llm/generate",
    "description": "LLM text generation endpoint",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "upto",
      "network": "eip155:84532",
      "amount": "5000000",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "maxTimeoutSeconds": 300,
      "extra": {
        "assetTransferMethod": "eip3009",
        "name": "USDC",
        "version": "2",
        "facilitatorAddress": "0x4f1d5c3a8e2b7f9061d3e5a7c9b2f4e6a8d0c1b3"
      }
    }
  ]
}
```

`extra` MUST contain `assetTransferMethod: "eip3009"`, the token's EIP-712 domain `name` and
`version`, and `facilitatorAddress`. `facilitatorAddress` is the only address that can settle the
payment. The facilitator advertises it in the `extra` field of its `/supported` response, as on the
Permit2 path. A server that settles directly uses an address it controls. The address MUST remain
able to submit transactions until `authorization.validBefore`.

The payload contains:

- `signature`: the client's `ReceiveWithAuthorization` signature. EOA signatures use the
  65-byte `r || s || v` encoding; deployed contract-wallet signatures use the token-specific bytes
  encoding. ERC-6492 envelopes, undeployed counterfactual wallets, and 64-byte EIP-2098 EOA
  signatures are not supported;
- `authorization`: the standard EIP-3009 authorization;
- `salt`: a fresh random 32-byte value committed through the nonce.

**Example PaymentPayload (Client Request):**

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/llm/generate",
    "description": "LLM text generation endpoint",
    "mimeType": "application/json"
  },
  "accepted": {
    "scheme": "upto",
    "network": "eip155:84532",
    "amount": "5000000",
    "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "maxTimeoutSeconds": 300,
    "extra": {
      "assetTransferMethod": "eip3009",
      "name": "USDC",
      "version": "2",
      "facilitatorAddress": "0x4f1d5c3a8e2b7f9061d3e5a7c9b2f4e6a8d0c1b3"
    }
  },
  "payload": {
    "signature": "0x...",
    "authorization": {
      "from": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
      "to": "0x4020ddd34dA855d0f7C1ab62f92C304015840006",
      "value": "5000000",
      "validAfter": "1740672089",
      "validBefore": "1740672154",
      "nonce": "0x..."
    },
    "salt": "0x9b2d6c1e4f7a0835d2c6e9f1a4b7c0d3e6f9a2b5c8d1e4f7a0b3c6d9e2f5a8b1"
  }
}
```

The authorization fields have the standard EIP-3009 meaning, with these additional requirements:

- `authorization.to` MUST equal the canonical `x402UptoERC3009Proxy`.
- `authorization.value` MUST equal the maximum `PaymentRequirements.amount`.
- `salt` MUST be a fresh random 32-byte value.
- `authorization.validAfter` and `authorization.validBefore` follow the same client conventions as
  the Permit2 path: clients MAY set `validAfter` slightly in the past to tolerate clock skew, and
  SHOULD set `validBefore` to the signing time plus `maxTimeoutSeconds`.
- `authorization.nonce` MUST equal:

```text
NONCE_TYPEHASH = keccak256(
  "x402UptoERC3009Nonce(uint256 chainId,address token,address payTo,address settler,bytes32 salt)"
)

authorization.nonce = keccak256(
  abi.encode(
    NONCE_TYPEHASH,
    chainId,
    PaymentRequirements.asset,
    PaymentRequirements.payTo,
    PaymentRequirements.extra.facilitatorAddress,
    payload.salt
  )
)
```

The nonce is a hash commitment. EIP-3009 has no witness or arbitrary-data field, so the nonce
commits to the chain, token, recipient, and facilitator. All of those except `salt` are already in
`PaymentRequirements`, so the payload carries only `salt`. `authorization.to` separately binds the
proxy. This does not rely on optional EIP-712 domain fields to prevent cross-token or cross-chain
use.

The contract names the bound facilitator `settler`. The facilitator builds the contract's
`PaymentInfo` argument as `{ payTo: requirements.payTo, settler: requirements.extra.facilitatorAddress, salt: payload.salt }`,
and the proxy recomputes the nonce from it onchain.

### Phase 2: Verification Logic

The verifier MUST execute these checks in order:

1. validate the payload shape and that `accepted.extra.assetTransferMethod` is `"eip3009"`. Reject
   an ERC-6492 envelope or an undeployed payer. When the payer has no code, require a 65-byte
   `r || s || v` signature and reject a 64-byte EIP-2098 signature. A deployed contract wallet MAY
   use arbitrary signature bytes accepted by its ERC-1271 implementation;
2. verify that `extra.facilitatorAddress` is one of the facilitator's own submitter addresses.
   Otherwise `/verify` would pass and `/settle` would fail after the server delivered work. Reject
   with `invalid_upto_evm_eip3009_facilitator_mismatch`;
3. verify the network, and that `authorization.to` equals the canonical `x402UptoERC3009Proxy` and
   `authorization.value` equals `PaymentRequirements.amount`;
4. recompute the nonce commitment from the network chain ID, `PaymentRequirements.asset`,
   `PaymentRequirements.payTo`, `extra.facilitatorAddress`, and `payload.salt`, and require it to
   equal `authorization.nonce`. Reject with `invalid_upto_evm_eip3009_nonce_mismatch`;
5. validate the EIP-712 `ReceiveWithAuthorization` signature against the token domain built from
   `extra.name`, `extra.version`, the chain ID, and `PaymentRequirements.asset`;
6. verify `authorization.validAfter < now < authorization.validBefore` and that the authorization is
   unused. Both ERC-3009 bounds are exclusive, which differs from the inclusive Permit2 bounds;
7. verify the client balance covers the full signed maximum; and
8. simulate `x402UptoERC3009Proxy.settle` from `extra.facilitatorAddress` with `amount` equal to
   `authorization.value`.

Step 8 checks that the signed maximum can be pulled and paid in full. It does not execute the refund
transfer, because a full settlement leaves a zero refund. The client must still hold the entire
maximum, since every settlement pulls `authorization.value` before paying and refunding. When the
expected charge is already known and is below that maximum, the verifier SHOULD also simulate
`settle` with that charge so the refund transfer is included. Simulating only the full maximum is
not sufficient for a later partial settlement. Phase 3 requires that simulation before broadcast.

### Phase 3: Settlement Logic

At settlement, `PaymentRequirements.amount` carries the actual amount selected by the resource
server. `/settle` is stateless and its `paymentRequirements` are untrusted, so the facilitator MUST
NOT rely on an earlier `/verify` result.

The facilitator MUST first repeat Phase 2 steps 1–6 with two settle-time differences:

- verify the signature over the signed `authorization.value`, not the settle-time
  `PaymentRequirements.amount`; and
- instead of requiring `authorization.value == PaymentRequirements.amount`, require
  `PaymentRequirements.amount <= authorization.value`. Reject a larger amount with
  `invalid_upto_evm_payload_settlement_exceeds_amount`.

**Zero settlement.** When `PaymentRequirements.amount` is `0`, the facilitator MUST still complete
Phase 2 steps 1–5, which validate the payload, facilitator binding, nonce, and signature. It skips
the time-window, unused-authorization, and balance checks, because no funds move. On success it
submits no transaction and returns `success: true`, `transaction: ""`, and `amount: "0"`. The
onchain contract rejects zero-amount settlement. The authorization remains unconsumed and usable by
the bound facilitator until `authorization.validBefore`, unless the token supports and the payer
calls `cancelAuthorization`.

**Nonzero settlement.** When the amount is greater than zero, the facilitator MUST also:

1. re-check the client balance covers `authorization.value`;
2. simulate `x402UptoERC3009Proxy.settle` with `PaymentRequirements.amount` before broadcast. A
   verify-time simulation of the full maximum never refunds, so it cannot show that the unused
   amount can be transferred back to `authorization.from`. This simulation is required whenever the
   transaction will be broadcast, including when the charge equals the signed maximum;
3. send the following call from `extra.facilitatorAddress`:

```solidity
x402UptoERC3009Proxy.settle(
    requirements.asset,
    requirements.amount,
    authorization,
    PaymentInfo({
        payTo: requirements.payTo,
        settler: requirements.extra.facilitatorAddress,
        salt: payload.salt
    }),
    signature
);
```

4. wait for onchain confirmation, and return `success: true` only after the receipt shows the
   transaction succeeded. A reverted transaction MUST return `success: false` with
   `invalid_transaction_state`.

If the transaction broadcasts but its confirmation cannot be established (for example, a node or
RPC error or a timeout while waiting for the receipt), the facilitator MAY return
`settlement_pending` (see [§9 Error Handling](../../x402-specification-v2.md#9-error-handling))
with the broadcast transaction hash in `transaction`. The caller can then reconcile onchain before
retrying.

The proxy receives the full `authorization.value`, transfers `requirements.amount` to
`requirements.payTo`, and refunds `authorization.value - requirements.amount` to
`authorization.from`. Each of those three token movements must deliver the exact amount. Any failure
reverts the entire transaction, including token receipt and nonce consumption. A successful
settlement emits `Settled` with the token, payer, recipient, nonce, actual amount, and refund.

### Token Compatibility

The proxy supports both common `receiveWithAuthorization` interfaces. It first calls the
`bytes signature` overload used by modern tokens with contract-wallet support. When a 65-byte
signature's bytes-overload call reverts or returns without increasing the proxy's balance, the proxy
interprets the signature as `r || s || v`, normalizes `v` from `0/1` to `27/28` when necessary, and
retries the normative ERC-3009 `v, r, s` overload. This fallback supports standards-only and older
token implementations, including those with permissive fallbacks, without changing the payment
payload. Contract-wallet signatures require a token that implements the bytes overload and validates
the wallet through ERC-1271 or an equivalent mechanism.

The proxy does not execute ERC-6492 preparation calls, so the payer wallet must already be deployed.
The VRS fallback accepts only 65-byte `r || s || v`; it does not decode the 64-byte EIP-2098 compact
representation. Verifiers must reject these unsupported formats before a server delivers work.

The proxy reverts unless the pull, the merchant payment, and any refund each change the corresponding
balance by the exact amount. Tokens that charge transfer fees, rebase during settlement, or otherwise
fail to transfer exact requested amounts are unsupported. After a successful settlement, the proxy
balance MUST equal its balance before receiving the authorization, so a settlement cannot spend a
balance that was already on the proxy.

A supported token MUST enforce that a `receiveWithAuthorization` caller equals the authorization's
`to` address. Before supporting an asset, a facilitator MUST simulate a valid authorization from a
caller other than `authorization.to` and confirm that it reverts. The proxy cannot determine this
property generically from the token interface.

---

## 2. AssetTransferMethod: `Permit2`

This method uses `permitWitnessTransferFrom` from the [canonical **Permit2** contract](#canonical-permit2) combined with [`x402UptoPermit2Proxy`](#reference-implementation-x402uptopermit2proxy) to enforce receiver address security via the witness pattern.

The `permit.permitted.amount` represents the **maximum** authorized amount, while the actual settlement amount is determined by the server at settlement time.

### Phase 1: One-Time Gas Approval

Permit2 requires the user to approve the [**Permit2 Contract** (Canonical Address)](#canonical-permit2) to spend their tokens. This is a one-time setup. The specification supports three approval methods:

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
- _Flow:_ Facilitator calls `x402UptoPermit2Proxy.settleWithPermit()`

### Phase 2: `PAYMENT-SIGNATURE` Header Payload

The `payload` field must contain:

- `signature`: The signature for `permitWitnessTransferFrom`.
- `permit2Authorization`: Parameters to reconstruct the message.

**Important Logic:** The `permit2Authorization.permitted.amount` represents the **maximum** amount the client is willing to pay. The actual amount charged will be determined at settlement and will be less than or equal to this maximum.

> **Requirement**: The `x402UptoPermit2Proxy` contract is deployed to the same address across all supported EVM chains using `CREATE2`.

**Facilitator Address Discovery:** The facilitator announces its address via the `/supported` endpoint in the `extra` field of each supported scheme. The client MUST include this `facilitatorAddress` in the `permit2Authorization.witness.facilitator` field when constructing the payment signature. This binds the authorization to a specific facilitator, preventing unauthorized settlement by other parties.

**Example PaymentRequired (402 Response):**

```json
{
  "x402Version": 2,
  "error": "PAYMENT-SIGNATURE header is required",
  "resource": {
    "url": "https://api.example.com/llm/generate",
    "description": "LLM text generation endpoint",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "upto",
      "network": "eip155:84532",
      "amount": "5000000",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "maxTimeoutSeconds": 300,
      "extra": {
        "assetTransferMethod": "permit2",
        "name": "USDC",
        "version": "2",
        "facilitatorAddress": "0xFacilitatorAddress1234567890123456789012"
      }
    }
  ]
}
```

**Example PaymentPayload (Client Request):**

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/llm/generate",
    "description": "LLM text generation endpoint",
    "mimeType": "application/json"
  },
  "accepted": {
    "scheme": "upto",
    "network": "eip155:84532",
    "amount": "5000000",
    "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "maxTimeoutSeconds": 300,
    "extra": {
      "assetTransferMethod": "permit2",
      "name": "USDC",
      "version": "2"
    }
  },
  "payload": {
    "signature": "0x2d6a7588d6acca505cbf0d9a4a227e0c52c6c34008c8e8986a1283259764173608a2ce6496642e377d6da8dbbf5836e9bd15092f9ecab05ded3d6293af148b571c",
    "permit2Authorization": {
      "permitted": {
        "token": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        "amount": "5000000"
      },
      "from": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
      "spender": "0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002",
      "nonce": "0xf3746613c2d920b5fdabc0856f2aeb2d4f88ee6037b8cc5d04a71a4462f13480",
      "deadline": "1740672154",
      "witness": {
        "to": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
        "facilitator": "0xFacilitatorAddress1234567890123456789012",
        "validAfter": "1740672089"
      }
    }
  }
}
```

### Phase 3: Verification Logic

The verifier must execute these checks in order:

1.  **Verify** `permit2Authorization.spender` equals the canonical `x402UptoPermit2Proxy`. Reject
    with `invalid_permit2_spender`.

2.  **Verify** `permit2Authorization.witness.to` equals `payTo`, compared as addresses
    (case-insensitive). Reject with `invalid_permit2_recipient_mismatch`.

3.  **Verify** `permit2Authorization.witness.facilitator` is one of the facilitator's own submitter
    addresses. The proxy reverts when `msg.sender` is not `witness.facilitator`, so without this check
    `/verify` passes and the failure appears only at settlement, after the resource has been
    delivered. Reject with `upto_facilitator_mismatch`.

4.  **Verify** `payload.signature` is valid and recovers to the `permit2Authorization.from`.

    - Note that `extra` must be converted to its ABI encoded version.

5.  **Verify** that the `client` has enabled the Permit2 approval.

    - if ERC20.allowance(from, Permit2_Address) < amount:
      - Check for **Sponsored ERC20 Approval** (Extension): Refers to [`erc20ApprovalGasSponsoring`](../../extensions/erc20_gas_sponsoring.md).
      - Check for **EIP2612 Permit** (Extension): Refers to [`eip2612GasSponsoring`](../../extensions/eip2612_gas_sponsoring.md).
      - **If neither exists:** Return `412 Precondition Failed` (Error Code: `PERMIT2_ALLOWANCE_REQUIRED`). This signals the client that a one-time Direct Approval transaction is required before retrying.

6.  **Verify** the `client` has sufficient balance of the `asset` to cover `amount`.

7.  **Verify** the `permit2Authorization.permitted.amount` equals the `amount` from requirements.

    > **Note**: This check applies at **verification** time, where `requirements.amount` represents the authorized maximum. At **settlement** time, `requirements.amount` carries the actual settlement amount, which may be less than `permitted.amount`. See [Phase 4 — Settle-Time Verification](#settle-time-verification) for the required handling.

8.  **Verify** `witness.validAfter <= now <= deadline`. The Permit2 lower bound and signature
    deadline are both inclusive.

9.  **Verify** the Token and Network match the requirement.

10. **Simulation:**

    - _Standard:_ Simulate `x402UptoPermit2Proxy.settle` with the full `amount` (worst case). At settle time this is the actual settlement amount, see [Settle-Time Verification](#settle-time-verification).
    - _With "Sponsored ERC20 Approval" (Extension):_ Simulate batch `transfer` -> `approve` -> `settle`.
    - _With "EIP2612 Permit" (Extension):_ Simulate `x402UptoPermit2Proxy.settleWithPermit`.

### Phase 4: Settlement Logic

Settlement is performed by calling `x402UptoPermit2Proxy` with the **actual amount** to charge.

The server determines the actual amount based on resource consumption during the request (tokens generated, bytes transferred, time elapsed, etc.).

**Settlement Amount Rules:**

- The settled `amount` MUST be `<=` the authorized maximum
- The settled `amount` MAY be `0` (no charge if no usage occurred)
- The settled `amount` is determined by the resource server, not the client

#### Settle-Time Verification

Before executing an on-chain settlement, the facilitator MUST re-verify the client's signature. Because the `upto` scheme uses phase-dependent `amount` semantics (see [§3 PaymentRequirements Schema](#3-paymentrequirements-schema)), the `/settle` request will carry `paymentRequirements.amount` set to the **actual settlement amount** (as communicated by the resource server via `setSettlementOverrides`), which may be less than `paymentPayload.payload.permit2Authorization.permitted.amount` (the **authorized maximum** the client signed).

The facilitator MUST handle this case as follows:

1.  **Verify the signature against `permitted.amount`** — When re-verifying the client's signature at settle time, use `permit2Authorization.permitted.amount` (the ceiling from the signed payload), NOT `paymentRequirements.amount` (the actual settlement amount). The client signed for the ceiling; comparing against the metered amount would always fail for partial settlements.

2.  **Validate** `paymentRequirements.amount <= permit2Authorization.permitted.amount` — The actual settlement amount must not exceed the authorized maximum.

3.  **Execute the on-chain transfer for `paymentRequirements.amount`** — The `x402UptoPermit2Proxy.settle` call uses the actual settlement amount, not the ceiling.

If the facilitator repeats the Phase 3 simulation and balance checks (steps 6 and 10) at settle time, it MUST run them with `paymentRequirements.amount` (the actual settlement amount), not the ceiling: the payer only needs to cover what is settled. A settlement amount of `0` needs no simulation and no on-chain transfer.

> **Conformance note**: A facilitator that enforces `paymentRequirements.amount === permit2Authorization.permitted.amount` at settle time will reject all partial settlements, breaking the core `upto` value proposition. The Phase 3 step 7 equality check (`permitted.amount === requirements.amount`) applies only to the `/verify` endpoint, where `requirements.amount` carries the ceiling.

**Example settle request wire shape** (partial settlement):

```json
{
  "x402Version": 2,
  "paymentPayload": {
    "x402Version": 2,
    "accepted": { "scheme": "upto", "network": "eip155:84532", "amount": "20000", ... },
    "payload": {
      "signature": "0x...",
      "permit2Authorization": {
        "permitted": { "token": "0x036CbD53...", "amount": "20000" },
        "from": "<buyer>", "spender": "0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002",
        "nonce": "...", "deadline": "...",
        "witness": { "to": "<payTo>", "facilitator": "<facilitatorAddress>", "validAfter": "0" }
      }
    }
  },
  "paymentRequirements": {
    "scheme": "upto", "network": "eip155:84532",
    "asset": "0x036CbD53...", "payTo": "<payTo>",
    "amount": "1858"
  }
}
```

In this example, the buyer signed for up to `20000` atomic units. The resource server consumed `1858` units of work. The facilitator verifies the signature against `permitted.amount` (`20000`), confirms `1858 <= 20000`, then transfers `1858` on-chain.

**Settlement Process:**

1.  **Standard Settlement:**
    Call `x402UptoPermit2Proxy.settle(permit, actualAmount, owner, witness, signature)` where `actualAmount <= permit.permitted.amount`.

2.  **With Sponsored ERC20 Approval (Extension):**
    If `erc20ApprovalGasSponsoring` is used, the facilitator must construct a batched transaction that executes the sponsored `ERC20.approve` call strictly before the `x402UptoPermit2Proxy.settle` call.

3.  **With EIP-2612 Permit (Extension):**
    If `eip2612GasSponsoring` is used, call `x402UptoPermit2Proxy.settleWithPermit`.

4.  **Zero Settlement:**
    If the settled `amount = 0`, no onchain transaction is required. The authorization remains
    unconsumed until its deadline.

If the settlement transaction broadcasts successfully but its confirmation cannot be established (e.g. a node/RPC error or timeout while waiting for the receipt), the facilitator MAY return `settlement_pending` (see [§9 Error Handling](../../x402-specification-v2.md#9-error-handling)) with the broadcast transaction hash in `transaction`, so the caller can reconcile on chain before retrying.

**Example SettlementResponse:**

```json
{
  "success": true,
  "transaction": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
  "network": "eip155:84532",
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
  "amount": "2350000"
}
```

---

## 3. PaymentRequirements Schema

The `upto` scheme uses the following `PaymentRequirements` schema:

| Field Name          | Type     | Required | Description                                                                   |
| ------------------- | -------- | -------- | ----------------------------------------------------------------------------- |
| `scheme`            | `string` | Required | Must be `"upto"`                                                              |
| `network`           | `string` | Required | Blockchain network identifier in CAIP-2 format (e.g., "eip155:84532")         |
| `amount`            | `string` | Required | Phase-dependent: maximum amount at verification, actual amount at settlement  |
| `asset`             | `string` | Required | Token contract address                                                        |
| `payTo`             | `string` | Required | Recipient wallet address                                                      |
| `maxTimeoutSeconds` | `number` | Required | Maximum time allowed for payment completion                                   |
| `extra`             | `object` | Required | Method-specific fields, including `facilitatorAddress`                         |

Both methods require `extra.facilitatorAddress`.

- **`eip3009`**: `extra` MUST contain `assetTransferMethod: "eip3009"` and the token-domain `name`
  and `version`.
- **`permit2`**: `assetTransferMethod` is optional and defaults to `"permit2"` when omitted. `name`
  and `version` are required when the EIP-2612 gas-sponsoring extension is used.
- **`paymentFlow`**: MAY be omitted or set to `"authorization"` for either method.

> **Note**: In the `upto` scheme, the `amount` field of `PaymentRequirements` is phase-dependent for server-to-facilitator communication:
>
> - At _verification_ time, `amount` represents the **maximum** amount the client authorizes.
> - At _settlement_ time, `amount` represents the **actual amount to settle**, which MUST be less than or equal to the previously authorized maximum.
>
> The actual settled amount is communicated by the resource server to the facilitator via the `amount` field in the settlement-time payment requirements. This allows the server to determine the final charge based on actual resource consumption without requiring additional fields or a separate settlement type.

---

## 4. SettlementResponse Schema Extension

The `upto` scheme extends the base [`SettlementResponse`](../../x402-specification-v2.md#53-settlementresponse-schema) with the actual settled amount:

| Field Name      | Type      | Required | Description                                                           |
| --------------- | --------- | -------- | --------------------------------------------------------------------- |
| `success`       | `boolean` | Required | Indicates whether the payment settlement was successful               |
| `errorReason`   | `string`  | Optional | Error reason if settlement failed (omitted if successful)             |
| `payer`         | `string`  | Optional | Address of the payer's wallet                                         |
| `transaction`   | `string`  | Required | Blockchain transaction hash (empty string if $0 settlement)           |
| `network`       | `string`  | Required | Blockchain network identifier in CAIP-2 format                        |
| `amount`        | `string`  | Required | Actual amount charged in atomic token units (may be 0)                |

---

## 5. Error Codes

The `upto` scheme uses the standard x402 error codes defined in the [x402 specification](../../x402-specification-v2.md#9-error-handling).

### Scheme-Specific Error Code

The `upto` scheme defines these additional error codes:

- **`invalid_upto_evm_payload_settlement_exceeds_amount`**: Attempted to settle for more than the authorized `amount`
- **`invalid_upto_evm_unsupported_asset_transfer_method`**: `extra.assetTransferMethod` is unknown or not implemented by the facilitator
- **`invalid_upto_evm_eip3009_nonce_mismatch`**: EIP-3009 nonce does not commit to the requirements' `payTo`, `facilitatorAddress`, and the payload `salt`
- **`invalid_upto_evm_eip3009_facilitator_mismatch`**: `extra.facilitatorAddress` is not one of the facilitator's own submitter addresses
- **`invalid_upto_evm_eip3009_erc6492_unsupported`**: EIP-3009 signature is an unsupported ERC-6492 envelope
- **`invalid_upto_evm_eip3009_compact_signature_unsupported`**: EIP-3009 EOA signature uses the unsupported 64-byte EIP-2098 representation

---

## Annex

### Canonical Permit2

The Canonical Permit2 contract address can be found at [https://docs.uniswap.org/contracts/v4/deployments](https://docs.uniswap.org/contracts/v4/deployments).

### Reference Implementation: `x402UptoERC3009Proxy`

The EIP-3009 path uses `x402UptoERC3009Proxy` at
`0x4020ddd34dA855d0f7C1ab62f92C304015840006`. The contract is deterministically
deployable at this address with CREATE2 on supported EVM chains (`forge build` at the
same git commit yields identical init/runtime bytecode; see `contracts/evm/foundry.toml`).

### Reference Implementation: `x402UptoPermit2Proxy`

The `upto` scheme uses its own `x402UptoPermit2Proxy` contract (deployed at `0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002`), which is structurally similar to the `x402ExactPermit2Proxy` used by the [exact scheme](../exact/scheme_exact_evm.md#reference-implementation-x402exactpermit2proxy) but includes a `facilitator` field in the witness struct for access control. The contract's `settle` function accepts an `amount` parameter that can be less than or equal to `permit.permitted.amount`, which enables the variable settlement amounts required by the `upto` scheme.

---

## Security Considerations

1. **Maximum Amount Authorization**: Clients should carefully consider the `amount` they authorize. While servers can only charge up to this amount, clients bear the risk of the full amount being charged.

2. **Server Trust**: The `upto` scheme requires clients to trust that servers will charge fair amounts based on actual usage. Malicious servers could charge up to `amount` regardless of actual usage.

3. **Signature Reuse Prevention**: Permit2 and EIP-3009 consume their signed nonces. Each authorization can only be settled once.

4. **Time Constraints**: Authorizations have explicit validity bounds to limit their lifetime and reduce exposure.

5. **Zero Settlement**: A zero-charge EIP-3009 outcome sends no transaction and leaves the
   authorization usable by the bound facilitator until `validBefore`, unless the payer cancels it
   through a token-supported `cancelAuthorization` path. Clients bound that exposure by setting
   `validBefore` to the signing time plus `maxTimeoutSeconds`.

6. **EIP-3009 Full-Balance Requirement**: EIP-3009 settlement temporarily pulls the maximum and
   refunds the unused amount. The client must retain the full maximum until settlement, and both
   outgoing transfers must succeed atomically. Concurrent outstanding authorizations therefore
   require enough available balance to cover their aggregate maxima even when the expected charges
   are much smaller. Servers should use the shortest `maxTimeoutSeconds` that accommodates request
   execution, confirmation, and bounded retries, and should settle promptly after each request
   instead of delaying for long batching windows. Clients that need to reuse the unused maximum
   immediately should prefer the Permit2 path, which transfers only the actual charge.

7. **Bound Settlement Authority**: The EIP-3009 path is not an arbitrary-relayer design. Only the
   `extra.facilitatorAddress` committed through the nonce may select the actual charge. That address
   has the same ability as the Permit2 facilitator to charge any amount up to the signed maximum.

8. **Signing-Surface Disclosure**: The standard EIP-3009 typed-data message displays the proxy
   address and opaque nonce, not the committed `payTo` or `facilitatorAddress`. A client or wallet
   MUST recompute the nonce from the requirements and `salt` before displaying or relying on those
   values.

9. **Token Caller Check**: A token that does not require the
   `receiveWithAuthorization` caller to equal `authorization.to` can have an authorization consumed
   outside the proxy, leaving tokens locked there. Facilitators must enforce the compatibility check
   above before supporting an asset.

10. **Delivery-Before-Settlement Risk**: Both EVM methods use the `authorization` payment flow, so
    verification does not reserve the payer's balance, allowance, or authorization. Before
    settlement, a payer can move funds, revoke the Permit2 allowance, cancel the EIP-3009
    authorization, or consume its nonce, causing settlement to revert after the server delivered
    work. Servers should bound unpaid exposure, recheck balance and authorization state immediately
    before expensive work, and settle promptly. These checks narrow but do not eliminate the race.

11. **Signature Format Limits**: ERC-6492 envelopes, undeployed counterfactual wallets, and 64-byte
    EIP-2098 EOA signatures are unsupported. Verifiers must reject them before serving work.
    Deployed ERC-1271 wallets may use arbitrary signature bytes accepted by the token.

12. **Settlement Observability**: The proxy's `Settled` event records the token, payer, recipient,
    nonce, actual charge, and refund. Monitoring should reconcile these values with the metered amount
    and signed maximum to detect incorrect settlement behavior.

13. **Issuer-Controlled Availability**: A token issuer that can blacklist addresses, pause transfers,
    or apply similar administrative restrictions can prevent the canonical proxy from receiving,
    paying, or refunding that token. Facilitators should monitor supported assets for restrictions on
    the proxy when the token exposes such state, retain the mandatory verification and settle-time
    simulations as the generic compatibility check, and stop accepting new authorizations while
    settlement is disabled. A failed settlement reverts atomically, but a replacement proxy cannot
    rescue an existing authorization because `authorization.to` commits to the original address.

