# Scheme: `clearing`

## Summary

`clearing` settles payments through an offchain clearing operator that countersigns payment states drawn from pre-funded client balances, nets obligations across counterparties offchain, and periodically anchors netted closes on a backing network ledger. The client signs a payment state, attaches the signed `PaymentPayload` to its request, and the resource server forwards it to a facilitator. The facilitator validates the payload, submits it to the operator, verifies the operator's countersigned receipt, and returns preconfirmation in `SettlementResponse` before the resource server delivers the resource.

This scheme targets high-frequency, low-value payments where per-payment ledger transactions are too slow or expensive, while avoiding per-merchant payment channels: one deposit into a clearing deployment funds payments to any recipient on that deployment, and netting combines obligations so fewer total ledger transfers occur.

The cryptographic state format, operator protocol, account funding and withdrawal lifecycle, netting cadence, and ledger anchoring mechanics are defined by each network binding.

## Payment Flow

`clearing` uses the `"upfront"` payment flow ([core spec §6.1](../../x402-specification-v2.md#61-asset-transfer-methods-and-payment-flow-models)): the resource server settles before invoking the resource handler.

- Resource servers MUST advertise `extra.paymentFlow: "upfront"` and MUST NOT advertise `"authorization"` or `"escrow"`.
- Clients MUST require `extra.paymentFlow` to be `"upfront"` and MUST refuse any `clearing` requirement where `extra.paymentFlow` is omitted or any other value.
- Whether a network binding defines an on-wire `extra.assetTransferMethod` is specified by that binding.
- Rationale: under `"authorization"`, a read-only `/verify` cannot lock a payer's sequential state or reserve spendable balance on the operator before `/settle`, so serving before operator acceptance exposes the resource server to refused, stale, or underfunded payments. Under `"upfront"`, the operator's countersigned receipt establishes payment commitment before resource execution.

## Core Properties (MUST)

Every network binding of `clearing` MUST enforce the following properties:

### 1. Deployment Binding

Every clearing deployment MUST have a unique deployment identity, including fresh domain separation on every reset. Every client and operator signature MUST bind that deployment identity so a payment signed for one deployment cannot verify on another, even if a settlement address is reused after a reset with a fresh salt.

### 2. Single-Use Settlement

A facilitator MUST return `success: true` for a given payment digest at most once.

- The deduplication key MUST be a canonical digest of the decoded payment payload, independent of JSON formatting or address casing.
- Replaying an already-settled digest MUST be rejected with `duplicate_settlement`, never answered from a stored success.
- When a submission outcome is indeterminate (transport failure, timeout, or active lock contention while another settle for the same digest is in flight), the facilitator MUST return `settlement_pending` with `transaction` set to the payment digest so the caller retries with the same signed payload instead of signing a new payment.
- Because `clearing` settles offchain per payment with no per-payment ledger transaction hash, `transaction` carries the offchain payment digest commitment identifier on both `success` and `settlement_pending` (following the offchain commitment-identifier pattern used by `batch-settlement`). Callers MUST NOT treat `transaction` as an onchain transaction hash, MUST NOT query an RPC or block explorer to reconcile it, and MUST reconcile `settlement_pending` solely by retrying the identical signed payload against the facilitator.

### 3. Client Spend Protection and Pinning

Clients and facilitators MUST pin trusted deployment parameters out of band and MUST NOT connect to, sign for, or deposit into an unpinned operator endpoint advertised in `PaymentRequirements`.

Before signing any payment state, a client MUST independently verify:

- The deployment identity, signing format, and payer match the pinned deployment and signing key.
- The payment target, amount, and any protocol fee match the requested payment and the pinned fee recipient.
- The total spend (`amount + fee`) does not exceed the client's configured per-payment cap.
- State continuity against the client's prior countersigned state.

### 4. Preconfirmation vs. Finality

A verified operator receipt is an offchain preconfirmation, not ledger finality. Ledger finality occurs when the operator posts the netted close covering the countersigned payment to the backing ledger. Under `upfront`, a resource handler failure after `success: true` does not reverse the operator's payment. Resource servers delivering high-value responses MAY wait for the posted close before releasing the resource.

### 5. Custody, Funding, and Exit Guarantees

Each network binding MUST specify how client funds are deposited, custodied, and withdrawn (whether out of band or via standalone in-protocol operations), what prevents the operator from stealing or double-applying signed payments, how clients exit unilaterally if the operator halts, and how recipients prove omission if a valid receipt is left out of a posted close.

## Trust Model and Operator Coupling

`clearing` couples payment execution to the clearing operator identified by the deployment:

- Facilitators remain interchangeable for fresh payments against a given deployment: any facilitator configured with that deployment verifies the same signatures and submits to the same operator.
- Retrying an indeterminate (`settlement_pending`) payment digest MUST go to the same facilitator or a replica sharing its deduplication state so the original submission is reconciled rather than duplicated.
- The operator is trusted not to omit a payment for which it issued a valid countersigned receipt; each network binding defines how omission is proved against the posted close.
- Where a binding's operator receipt commits to a cumulative period total rather than per-request increments, stateless resource servers trust the facilitator for per-request attribution and single-use deduplication; local cumulative tracking keyed per deployment, payer, period, and recipient can account for previously unused aggregate credit, while facilitator trust remains explicit wherever per-request attribution is required.

## Error Codes

Facilitators MUST return these canonical error codes in `VerifyResponse.invalidReason` and `SettlementResponse.errorReason`:

| Code | Meaning | `transaction` on Settle |
| :--- | :--- | :--- |
| `clearing_invalid_payload` | Malformed payload, mismatched requirements or deployment, invalid signature, or invalid payment allocations | empty |
| `clearing_insufficient_funds` | Operator rejected the payment for insufficient spendable balance | empty |
| `clearing_payment_refused` | Operator terminally rejected the payment as signed (for example expired window or fee mismatch) | empty |
| `clearing_operator_error` | Operator unavailable, unexpected status or code, or facilitator has no loaded deployment | empty |
| `clearing_invalid_receipt` | Operator response failed digest, signature, amount, or inclusion proof verification | empty |
| `clearing_store_unavailable` | Facilitator deduplication store unavailable before submission | empty |
| `duplicate_settlement` | Digest already settled or operator reported a submission key mismatch | empty |
| `settlement_pending` | Settlement in progress, timed out before a final answer, or marker persistence failed | payment digest |

## Network Implementations

- [Base (`eip155:8453`, `eip155:84532`)](./scheme_clearing_base.md)

---

## Version History

| Version | Date       | Changes | Authors |
| ------- | ---------- | ------- | ------- |
| v1.0    | 2026-12-11 | Initial draft ([#4619](https://github.com/x402-foundation/x402/pull/4619)) | @patnir |
