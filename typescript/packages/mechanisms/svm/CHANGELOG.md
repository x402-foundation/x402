# @x402/svm Changelog

## 2.35.0

### Minor Changes

- Updated dependencies [f3145f7](https://github.com/x402-foundation/x402/commit/f3145f7)
- Updated dependencies [0bab090](https://github.com/x402-foundation/x402/commit/0bab090)
- Updated dependencies [0f25b57](https://github.com/x402-foundation/x402/commit/0f25b57)
- Updated dependencies [3b64a24](https://github.com/x402-foundation/x402/commit/3b64a24)
- Updated dependencies [4732af1](https://github.com/x402-foundation/x402/commit/4732af1)
- Updated dependencies [7741e7f](https://github.com/x402-foundation/x402/commit/7741e7f)
  - @x402/core@2.35.0

### Patch Changes

- [3b64a24](https://github.com/x402-foundation/x402/commit/3b64a24): Fixed TypeScript projects using `moduleResolution` `"node"` so current packages expose declarations at their public entrypoints. HTTP package `types` fields now point to shipped CJS declarations, and `typesVersions` maps every current public subpath to its shipped CJS declaration. Modern `exports` resolution is unchanged; frozen legacy packages are not modified. ([#4192](https://github.com/x402-foundation/x402/pull/4192)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [2ad1122](https://github.com/x402-foundation/x402/commit/2ad1122): Batch-settlement client: channel discovery only adopts an open channel whose distribution pays the route's `payTo`, so a payer with channels to several payees under one facilitator no longer reuses another payee's channel. ([#4714](https://github.com/x402-foundation/x402/pull/4714)) - Thanks [@Zenidp](https://github.com/Zenidp)!
- [7741e7f](https://github.com/x402-foundation/x402/commit/7741e7f): Accept prices and percents (`"10%"`) for SVM exact split receiver amounts, resolved to base units on the server. ([#4732](https://github.com/x402-foundation/x402/pull/4732)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.34.0

### Minor Changes

- [19b059c](https://github.com/x402-foundation/x402/commit/19b059c): SVM batch-settlement facilitator `BatchSvmFacilitatorConfig.computeUnitPriceMicroLamports` sets the compute-unit price of the claim, settle, seal, refund, and rent-cleanup transactions the facilitator builds itself, as the upto facilitator does: the total priority fee on version 1 and `SetComputeUnitPrice` on version 0. `createRentCleanupManager` inherits it, and `BatchSvmRentCleanupManagerConfig` accepts it. `0` omits the price. Unset keeps `DEFAULT_COMPUTE_UNIT_PRICE_MICROLAMPORTS` and does not throw when that default is above `maxPriorityFeeMicroLamports`. An explicit price must be a safe integer in `[0, ceiling]`. The ceiling is `maxPriorityFeeMicroLamports` when that is set and below 5,000,000, and 5,000,000 otherwise. A set `maxPriorityFeeMicroLamports` must be a safe integer >= 0. Unchanged on the wire. ([#4645](https://github.com/x402-foundation/x402/pull/4645)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [66483ed](https://github.com/x402-foundation/x402/commit/66483ed): Enforce `delegatedReceiverAuth` caller-identity binding checks in `BatchSvmScheme` during `verify` (`deposit`, `voucher`, `authorization`, and `refund`) and `settle` (top-up `deposit`, open replay, and `claim`), adding `"verify"` and `"claim"` to `BatchDelegatedSettleStep` and exporting `BatchDelegatedSettleStep` from `@x402/svm/batch-settlement/facilitator`. Self-managed channels without an existing binding continue to work while conflicting bindings and unbound delegated channels fail closed with `invalid_batch_settlement_svm_delegated_unauthenticated`. Wire format is unchanged. ([#4636](https://github.com/x402-foundation/x402/pull/4636)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- [eed25a0](https://github.com/x402-foundation/x402/commit/eed25a0): SVM clients take a compute-unit price. `ClientSvmConfig.computeUnitPriceMicroLamports` sets it on exact payments and upto channel opens, and `BatchSvmClientConfig` uses the same option for `open` and `top_up` (`request_close` carries no price). `registerExactSvmScheme` forwards that price, along with `rpcUrl` and `transactionVersions`, and `buildBatchTopUpPayload` accepts the same price. Unset keeps 1 microlamport per compute unit. `0` pays no priority fee. An exact version-0 payment still includes `SetComputeUnitPrice(0)`; an upto open and a batch open or top_up omit it. ([#4646](https://github.com/x402-foundation/x402/pull/4646)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- Updated dependencies [d3b0ef0](https://github.com/x402-foundation/x402/commit/d3b0ef0)
  - @x402/core@2.34.0

### Patch Changes

- [66483ed](https://github.com/x402-foundation/x402/commit/66483ed): Verify the channel's `channelStorage` caller-identity binding before reconciling a cached pending deposit or claim in `UptoSvmScheme`, and include `channelId` in the pending deposit store key. Unauthorized callers (including mismatched delegated identities, non-delegated downgrade requests, and unbound or forged `voucherSignature` claims on delegated channels) now fail closed with `invalid_upto_svm_delegated_settle_unauthenticated` without evicting the owner's pending entry, while bound owners can still reconcile an already-broadcast pending claim past `expiresAt`. ([#4636](https://github.com/x402-foundation/x402/pull/4636)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!

## 2.33.0

### Minor Changes

- [1302e4f](https://github.com/x402-foundation/x402/commit/1302e4f): SVM `createChannelManager` is now `createChannelManager(facilitator, network, options?)`, the same call as EVM. **Breaking:** the `requirements` argument and `BatchChannelManagerConfig.requirements` are removed; pass the network instead. The worker builds each claim, settle and seal request from the stored `ChannelState` (`feePayer`, `receiver`, `mint`, `tokenProgram`, `withdrawDelay`, `channelConfig.receiverAuthorizer`) and groups batches by those terms, so channels opened under different facilitator fee payers redeem in one pass. Batch capacity comes from the `maxClaimChannels` and `maxSettleChannels` the scheme records in `validateFacilitatorSupport` (four when the server has not initialized, still clamped to the protocol maximum and `maxChannelsPerBatch`). Redemption requests use `maxTimeoutSeconds` 300, which is also the seal `CloseAuthorization` `validBefore` window. `BatchChannelManagerConfig` takes `network` and an optional `capacity` reader. Wire format and facilitator behavior are unchanged. ([#4430](https://github.com/x402-foundation/x402/pull/4430)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen), [@cursoragent](https://github.com/cursoragent)!
- [45076bc](https://github.com/x402-foundation/x402/commit/45076bc): SVM batch-settlement no longer resubmits a claim, distribute or seal forever when the transaction confirmed but its response was lost. The facilitator attaches `extra.channelStates[]` to a claim or distribute rejected with `cumulative_amount_mismatch` because it is already applied, to a seal rejected with `close_state` because the channel is no longer `Closing` or the voucher is below `settled`, and to a successful distribute. `BatchChannelManager` adopts those states when they name exactly the submitted channels, resyncing claimed channels, re-claiming the rest once, and recording paid-out or sealed channels without counting them as new claims or seals. A missing or unusable snapshot falls back to a configured settled reader, payout reader, or `rpcUrl`. A refund of a channel that is already `Closing` stays a plain `close_state` error. `BatchChannelManager` no longer reads watermarks from a network's public Solana RPC when `rpcUrl` is omitted; it reads only through `rpcUrl`, `readSettledWatermark` or `readPayoutWatermark`. A confirmed claim without `extra.accepts` is recorded at the voucher amount unless `readSettledWatermark` or `rpcUrl` is set, and a distribute leaves the channel payable unless `readPayoutWatermark` or `rpcUrl` is set. A configured read that fails is reported and left for the next pass. A replayed `settle` result refreshes `extra.channelStates` from the channels' current state. When a channel PDA is absent onchain after a recovered `settle` or on a fresh `claim`, `seal`, or `settle` past `open_slot + OPEN_SLOT_WINDOW`, the facilitator reports `status: "closed"` (with zeroed amounts and `withdrawRequestedAt: 0`) in `extra.channelStates[]`, and `BatchChannelManager` retires closed channels without inflating `settled`, reports any lost unclaimed voucher delta, and retries remaining live channels in a mixed batch once. Migration: if your facilitator does not return `extra.channelStates`, set `rpcUrl` or `readPayoutWatermark`; otherwise distributed channels stay payable. ([#4354](https://github.com/x402-foundation/x402/pull/4354)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen), [@cursoragent](https://github.com/cursoragent)!
- [5f1a2ac](https://github.com/x402-foundation/x402/commit/5f1a2ac): Add multi-payee splits to the exact scheme (scheme_exact_svm.md §5): clients build one transfer per leg plus fee-payer-funded ATA creation for marked recipients, accepted by default without a split-specific approval hook (the quoted total can pay multiple recipients; applications can screen recipients through `onBeforePaymentCreation`); servers check splits against the facilitator's advertised `maxSplits` / `ataCreationSponsored`; facilitators verify splits on Path 1, Path 2 and post-settlement, and advertise the capabilities when `maxSplits` / `ataCreationSponsored` are set. Split charges work on transaction versions 0 and 1. ([#3968](https://github.com/x402-foundation/x402/pull/3968)) - Thanks [@lgalabru](https://github.com/lgalabru)!
- [c100695](https://github.com/x402-foundation/x402/commit/c100695): SVM batch-settlement now attributes the payout, refund and closed deposit of a seal or cooperative refund from the confirmed close transaction instead of the channel read taken before it was sent. A sweep or top-up that lands before the close no longer overstates the merchant payout or the refund in the response, the stored result or `onDistributionConfirmed`. A close whose transaction metadata is not yet visible answers `settlement_pending` and is attributed on retry, and one that cannot be attributed fails with `payout_attribution_ambiguous`. `BatchSvmScheme` now requires `getConfirmedTransaction` on the facilitator signer and throws at construction without it; `toFacilitatorSvmSigner` already provides it. ([#4440](https://github.com/x402-foundation/x402/pull/4440)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [866e399](https://github.com/x402-foundation/x402/commit/866e399): SVM batch-settlement treats `extra.lastValidBlockHeight` as a per-`PaymentRequired` transaction-construction hint, as `exact` and `upto` do. The batch client already read it next to `extra.recentBlockhash`, but the server's requirements matching and the facilitator's `paymentPayload.accepted` check compared it, so a server that refreshed the pair for each challenge was refused. `BatchExtra` and `isBatchExtra` now include the field as a decimal string. ([#4355](https://github.com/x402-foundation/x402/pull/4355)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [0574534](https://github.com/x402-foundation/x402/commit/0574534): SVM batch-settlement leaves `extra.maxClaimChannels` and `extra.maxSettleChannels` out of requirements matching, as it already does `recentBlockhash` and `recentSlot`. The server copies the two fields from the facilitator's `/supported` kind. They size only the server's own claim and settle batches: no message the payer signs includes them, and the facilitator checks requests against its own capacity. Previously, when a facilitator changed the capacity it advertised, a server running several processes refused a batch payment whose 402 came from a process holding the other value. The resource server answered "No matching payment requirements", and the facilitator's `/verify` answered `invalid_payment_requirements`, until every process had read `/supported` again. Both checks now ignore the two fields. ([#4409](https://github.com/x402-foundation/x402/pull/4409)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [57ac79b](https://github.com/x402-foundation/x402/commit/57ac79b): Fixed exact SVM verification accepting transactions that list the facilitator fee payer in a protocol instruction. A compiled Solana message gives every instruction that lists the fee payer its signer privilege, so the v2 static path now rejects the fee payer in any ComputeBudget, `TransferChecked` or Memo instruction (for example as an extra multisig signer on the transfer), and the x402 v1 scheme rejects it in every instruction, including its optional Lighthouse and Memo instructions. Both return `invalid_exact_svm_payload_transaction_fee_payer_transferring_funds`. ([#4550](https://github.com/x402-foundation/x402/pull/4550)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- Updated dependencies [e014e31](https://github.com/x402-foundation/x402/commit/e014e31)
  - @x402/core@2.33.0

## 2.32.0

### Minor Changes

- [85ba7be](https://github.com/x402-foundation/x402/commit/85ba7be): Added an optional `beforeCloseOrDistribute` hook to the SVM payment-channel `RentCleanupOptions`, shared by the `upto` and batch-settlement rent cleanup managers. It runs with the channel's `channelId`, `payer`, `payTo` and `action` after the `maxClosesPerRun` and stored-`payTo` checks and before anything is signed; throwing skips the channel, reports the error through `onError`, and leaves the close slot unused so the channel is retried on the next pass. Reclaim never calls it, and omitting the hook leaves every due channel eligible. This matches the Go SDK's `BeforeCloseOrDistribute`. ([#4257](https://github.com/x402-foundation/x402/pull/4257)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- Updated dependencies [4e12019](https://github.com/x402-foundation/x402/commit/4e12019)
  - @x402/core@2.32.0

## 2.31.0

### Minor Changes

- [4f64aba](https://github.com/x402-foundation/x402/commit/4f64aba): Added an optional preflight/postflight instruction-tuple allowlist to the exact SVM facilitator's Path 1 (static layout) verification. `ExactSvmSchemeOptions.preflightInstructionAllowlist`/`postflightInstructionAllowlist` each accept a list of instruction tuples (program address + discriminator identities) that may match as a contiguous block immediately before/after the required protocol instructions - e.g. atomically channeling funds from an out-of-band mechanism into the same transaction as the merchant transfer. Guard (Lighthouse) instructions may be interspersed within a matched block. A matched block is fee-payer-isolation-checked before being accepted, reusing the same isolation check as Path 2 smart-wallet verification. An empty tuple or empty discriminator never matches (fail closed). Both allowlists default to empty, which is a strict no-op: existing behavior is unchanged unless explicitly configured. ([#3615](https://github.com/x402-foundation/x402/pull/3615)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe) and [@cursoragent](https://github.com/cursoragent)!
- Updated dependencies [d3eb19d](https://github.com/x402-foundation/x402/commit/d3eb19d)
- Updated dependencies [cfbfe65](https://github.com/x402-foundation/x402/commit/cfbfe65)
  - @x402/core@2.31.0

### Patch Changes

- [4f64aba](https://github.com/x402-foundation/x402/commit/4f64aba): Fixed exact SVM Path 1 rejecting wallet-injected Lighthouse assertion guards before the compute-budget/`TransferChecked` sequence or beyond the old instruction-count cap. Instructions are classified by program ID and discriminator, preserving protocol relative order while allowing assertions anywhere without a count cap. Only Lighthouse assertion discriminators `2..=17` are accepted, and every guard must isolate the facilitator fee payer. MemoryWrite, MemoryClose, empty data, and unknown variants are rejected without smart-wallet fallback. Previously accepted unsafe Lighthouse instructions are intentionally no longer accepted. Configured preflight/postflight blocks cannot hide top-level `TransferChecked` instructions; their CPI effects remain operator-trusted. Existing error constants remain exported, but Path 1 no longer emits `invalid_exact_svm_payload_transaction_instructions_length` or `invalid_exact_svm_payload_unknown_{fourth,fifth,sixth,seventh}_instruction`. Callers branching on those strings must handle the new `invalid_exact_svm_payload_unknown_instruction` and `invalid_exact_svm_payload_transaction_instructions_order` reasons instead. ([#3615](https://github.com/x402-foundation/x402/pull/3615)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe) and [@cursoragent](https://github.com/cursoragent)!

## 2.30.0

### Minor Changes

- [6f1a533](https://github.com/x402-foundation/x402/commit/6f1a533): The SVM batch-settlement facilitator builds its redemption transactions (claim, settle, seal, refund, idle close, rent cleanup) as transaction v1, with a compute budget sized for the batch and a 4 MiB loaded-account-data budget, and advertises the capacity that gives in `/supported` as `extra.maxClaimChannels` (18) and `extra.maxSettleChannels` (13). Add `facilitatorTransactionVersion` (0 or 1) to `BatchSvmFacilitatorConfig` and `BatchSvmRentCleanupManagerConfig` to choose the message version of the transactions the facilitator builds itself; `0` keeps version 0, which advertises four of each. Client-built versions are unaffected. Unset keeps v1; any other value throws. A claim or settle request longer than the advertised capacity is rejected with `invalid_batch_settlement_svm_payload_type`, and a batch that does not fit one transaction fails before anything is sent. The server copies both fields into its requirements and sizes its claim and settle batches by them (four when absent); `maxChannelsPerBatch` still narrows them. ([#3971](https://github.com/x402-foundation/x402/pull/3971)) - Thanks [@lgalabru](https://github.com/lgalabru)!
- [6f1a533](https://github.com/x402-foundation/x402/commit/6f1a533): SVM exact, upto and batch-settlement clients now build Solana transaction v1 (SIMD-0385) when the facilitator advertises it, and facilitators advertise and accept `extra.transactionVersions` `[0, 1]`. Pass `transactionVersions: [0]` in the client config to keep a signer that cannot sign version 1 on version 0. A client-built version-1 transaction carries no ComputeBudget instructions: its message config sets the compute unit limit, a 4 MiB loaded-account-data budget (`DEFAULT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT`) and the total priority fee in lamports, and it may be up to 4096 bytes. Verifiers check the version-1 exact layout (TransferChecked first, then up to four Lighthouse/Memo instructions) and the open, top-up and `request_close` layouts. They require the compute unit and loaded-account-data limits, cap the priority fee as `priorityFee * 1000000 <= capMicroLamports * computeUnitLimit` in arbitrary precision, and reject a heap-size request or any ComputeBudget instruction. New exact reasons: `invalid_exact_svm_payload_transaction_loaded_accounts_data_size_limit_missing`, `invalid_exact_svm_payload_transaction_v1_compute_budget_instruction` and `invalid_exact_svm_payload_transaction_v1_heap_size`. Verifiers now enforce the serialized size limit of the message version on every client transaction they co-sign (1232 bytes for legacy and version 0, 4096 bytes for version 1): exact rejects an oversized payment with the new `invalid_exact_svm_payload_transaction_size_exceeded` reason, and the open, top-up and `request_close` verifiers reject one before checking its layout. The upto open + settle + distribute readiness simulation now runs in the open's own message version: a version-1 open is simulated as version 1, with no ComputeBudget instructions, rather than re-wrapped as version 0. ([#3971](https://github.com/x402-foundation/x402/pull/3971)) - Thanks [@lgalabru](https://github.com/lgalabru)!
- [6f1a533](https://github.com/x402-foundation/x402/commit/6f1a533): SVM facilitators take their accepted transaction-version set, apply the spec's sponsor defaults, and close several `upto` and `batch-settlement` verify gaps; the batch scheme gains single-shot entry points. - The `exact`, `upto` and `batch-settlement` facilitators take a `transactionVersions` option (default `[0, 1]`), advertise it as `extra.transactionVersions`, and reject a client transaction of any other version with `unsupported_transaction_version` before inspecting its instructions. A legacy message is accepted exactly when version 0 is. An empty list or an entry other than `0`/`1` throws at construction. `isAcceptedTransactionVersion` takes the accepted set as an optional second argument; `normalizeAcceptedTransactionVersions` validates it. - **Behaviour change:** the `exact` facilitator now defaults `maxRequiredSignatures` to 2 (scheme_exact_svm.md §2.1.4: no required signer beyond the client and the sponsor) and `maxComputeUnits` to 400,000 (the §2.2.1 reference default, applied to a version-0 `SetComputeUnitLimit` and a version-1 header `computeUnitLimit` alike). Operators whose wallets need more set them explicitly. While `maxComputeUnits` is unset, a smart-wallet transaction above 400,000 CU still reaches Path 2 and is judged against `smartWalletMaxComputeUnits` (a transaction invoking no allowlisted wallet program keeps `compute_limit_instruction_too_high`); an explicit `maxComputeUnits` is a hard ceiling for both paths. `maxRequiredSignatures` is checked before path dispatch, so it bounds smart-wallet transactions too: a threshold multisig whose members co-sign the payment transaction is refused with `excessive_signers` until it is raised to the client signers plus the sponsor. - `upto`: the read-only `verify` refuses an open whose channel already exists (`invalid_upto_svm_channel_already_open`), as the deposit settle does; `isUptoSvmPayload` accepts `openSlot` as the JSON number the scheme types it as as well as the decimal string; `verifyOpenTransaction` refuses bytes after the open args. - `batch-settlement` facilitator: verify checks each settlement ATA (payer return, receiver, treasury) is an initialized, unfrozen token account of the declared program for the mint and owner with no extension beyond ImmutableOwner, checks the payer's ATA holds the deposit or top-up, and, without `extra.recentSlot`, judges `channelConfig.openSlot` against the cluster slot. Failures are `invalid_batch_settlement_svm_settlement_simulation` and `invalid_batch_settlement_svm_setup_transaction`. A version-1 `request_close` to a version-0-only facilitator keeps `unsupported_transaction_version`. - `batch-settlement` client refuses a challenge whose `extra.feePayer` is its own key (`invalid_batch_settlement_svm_fee_payer_mismatch`), and rejects a corrective `voucherState` with a nonzero `expiresAt`. - `batch-settlement` resource server refuses a voucher or authorization on a channel it holds as closing with `invalid_batch_settlement_svm_channel_closing`, and a client-mode refund whose voucher is not the accepted cumulative with `invalid_batch_settlement_svm_close_state` (was `cumulative_amount_mismatch`). - New exports: `findPaymentChannelPda`, `getChannelDistributionHash`, `encodeVoucherMessageBytes`; `encodeBatchVoucherMessage`, `deriveBatchChannelId`, `encodeReceiverBindingMemo`, `parseReceiverBindingMemo`; the wire guards `isBatchRequirements`, `isBatchExtra`, `isBatchPaymentPayloadEnvelope`, `isBatchSettlementResponse`, `isBatchPaymentRequired`, `isBatchChannelState`, `isBatchVoucherState`, `isTransactionVersionList`; `checkCorrectiveState`, the single-shot check a client runs before adopting a corrective 402; and `buildBatchVoucherPayload`, `buildBatchTopUpPayload`, `buildBatchRefundPayload`, which build one operation for a channel the caller tracks without the client's channel storage. `BatchExtra` gains `transactionVersions`, `maxClaimChannels` and `maxSettleChannels`. ([#3971](https://github.com/x402-foundation/x402/pull/3971)) - Thanks [@lgalabru](https://github.com/lgalabru)!
- Updated dependencies [0f41a8d](https://github.com/x402-foundation/x402/commit/0f41a8d)
- Updated dependencies [c349511](https://github.com/x402-foundation/x402/commit/c349511)
- Updated dependencies [7074943](https://github.com/x402-foundation/x402/commit/7074943)
- Updated dependencies [3c0a740](https://github.com/x402-foundation/x402/commit/3c0a740)
  - @x402/core@2.30.0

### Patch Changes

- [6f1a533](https://github.com/x402-foundation/x402/commit/6f1a533): The SVM batch-settlement facilitator reports the spec error codes for setup transactions and the request envelope. A deposit whose `open` or `top_up` transaction fails the sponsor checks (layout, signers, compute budget, size, decoding) is now `invalid_batch_settlement_svm_setup_transaction` instead of `transaction_failed`; a binding Memo naming another receiver authorizer is `invalid_batch_settlement_svm_receiver_authorizer_mismatch`, a grace period other than `extra.withdrawDelay` is `invalid_batch_settlement_svm_withdraw_delay_mismatch`, and an unaccepted message version is `unsupported_transaction_version`. A deposit proof the escrow cannot cover is `invalid_batch_settlement_svm_cumulative_exceeds_deposit`, kept apart from `invalid_batch_settlement_svm_cumulative_amount_mismatch` for a voucher that does not match server state. A refund of a sealed or distributed channel, or one whose voucher lies outside the settled-to-deposit range, is `invalid_batch_settlement_svm_close_state`. The batch server classifies its own setup-transaction failures the same way. `/verify` now requires `paymentPayload.accepted` to equal `paymentRequirements` in every field except the per-402 `recentBlockhash` and `recentSlot`, and reports a mismatch (including a network mismatch) as `invalid_payment_requirements` instead of `network_mismatch`. ([#3971](https://github.com/x402-foundation/x402/pull/3971)) - Thanks [@lgalabru](https://github.com/lgalabru)!
- [6f1a533](https://github.com/x402-foundation/x402/commit/6f1a533): The SVM upto and batch-settlement facilitators take `paymentChannelsTreasuryOwner`, the treasury owner the payment-channels program was built with. `distribute`, the readiness simulation and rent cleanup derive the treasury token account from it instead of from the network label alone, so a facilitator can run against a custom or local build of the program (for example a localnet validator whose program carries the mainnet constant while requirements use devnet's CAIP-2 id). Unset keeps the deployed program's owner for the network. ([#3971](https://github.com/x402-foundation/x402/pull/3971)) - Thanks [@lgalabru](https://github.com/lgalabru)!
- [6f1a533](https://github.com/x402-foundation/x402/commit/6f1a533): SVM transaction v1 follow-ups: - `toFacilitatorSvmSigner().getConfirmedTransaction` / `getConfirmedTransactionInnerInstructions` and `channelHistoryReads().getTransaction` request `maxSupportedTransactionVersion: 1`. With `0`, the RPC refused every v1 transaction, so a v1 batch-settlement distribution stayed `settlement_pending`, the smart-wallet post-settle check fell back to the balance difference, and the receiver-binding history reader could not read a v1 open. - The x402 v1 exact facilitator (`ExactSvmSchemeV1`) takes `transactionVersions` like the v2 one, and `registerExactSvmScheme` accepts `transactionVersions` and applies it to both. - The open/settle/distribute readiness simulation of the upto and batch-settlement facilitators gates on their configured `transactionVersions`. - The batch-settlement channel manager clamps the advertised `maxClaimChannels` / `maxSettleChannels` to the protocol maximum (18 / 13). Compatibility note: the batch-settlement facilitator requires `paymentPayload.accepted` to equal `paymentRequirements` (spec §4.5), ignoring only the dynamic `extra` fields the server regenerates per `PaymentRequired`. This is stricter than core's `paymentRequirementsMatchAccepted`, which allows extra fields in `accepted.extra`: a client that adds its own metadata there is rejected with `invalid_payment_requirements`. ([#3971](https://github.com/x402-foundation/x402/pull/3971)) - Thanks [@lgalabru](https://github.com/lgalabru)!

## 2.29.0

### Minor Changes

- [72dde23](https://github.com/x402-foundation/x402/commit/72dde23): Negotiate the Solana transaction message version between facilitator, server and client for the `exact` scheme, ahead of transaction v1 (SIMD-0385). - Facilitators (`exact` and the legacy x402 v1 `exact`) advertise the message versions they accept as `extra.transactionVersions` in `/supported`; the advertised set is `[0]`. - Servers copy `transactionVersions` from the facilitator's supported kind into `PaymentRequirements.extra`. - Clients build one of the advertised versions via `resolveTransactionVersion`: version 0 when the field is absent or lists `0`, otherwise they refuse with `unsupported_transaction_version`. - Verifiers (`exact` static and smart-wallet paths, legacy x402 v1 `exact`) reject any message version they do not model with `unsupported_transaction_version` before inspecting signatures or instructions. Legacy messages remain accepted for backward compatibility but are deprecated and never advertised. ([#3474](https://github.com/x402-foundation/x402/pull/3474)) - Thanks [@lgalabru](https://github.com/lgalabru) and [@claude](https://github.com/claude)!
- [57e703e](https://github.com/x402-foundation/x402/commit/57e703e): Negotiate the Solana transaction message version for the `upto` scheme and the shared payment-channels open transaction. - The `upto` facilitator advertises `extra.transactionVersions` (`[0]`) in `/supported`; the server forwards it in the challenge. - The `upto` client builds one of the advertised versions via `resolveTransactionVersion` and refuses with `unsupported_transaction_version` when version 0 is not among them. - `verifyOpenTransaction` and the `upto` settlement simulation reject any message version other than legacy or 0 before inspecting the instruction layout, and the facilitator reports it as `invalidReason`/`errorReason` `unsupported_transaction_version`. - Facilitator-built claim and reclaim transactions use transaction v1 independently of the client's open version, with explicit inline compute and loaded-account-data limits. The settlement loaded-account-data budget defaults to 4 MiB (mainnet Token-2022's program data alone is ~1.32 MiB) and is operator-configurable via `settleLoadedAccountsDataSizeLimit` on the facilitator and rent-cleanup configs. - Rent cleanup greedily packs reclaim instructions to the v1 4,096-byte wire, 64-account, and 64-instruction ceilings instead of using a fixed batch size. - The `batch-settlement` facilitator advertises `extra.transactionVersions` (`[0]`), which servers already forward, and the batch client refuses to build deposits, top-ups, or refunds with `unsupported_transaction_version` when the advertised set excludes every version it can build. - The v1 size check measures the fully serialized transaction instead of summing message and signature sizes. - **Peer dependency:** `@solana/kit` must now be `>=8.0.0` (was `>=5.1.0`). Kit 8.0.0 is the first release that both builds transaction v1 and verifies signatures over v1 message bytes. ([#3710](https://github.com/x402-foundation/x402/pull/3710)) - Thanks [@lgalabru](https://github.com/lgalabru) and [@claude](https://github.com/claude)!
- Updated dependencies [636f585](https://github.com/x402-foundation/x402/commit/636f585)
- Updated dependencies [76f2f28](https://github.com/x402-foundation/x402/commit/76f2f28)
- Updated dependencies [732c181](https://github.com/x402-foundation/x402/commit/732c181)
- Updated dependencies [8c2b431](https://github.com/x402-foundation/x402/commit/8c2b431)
- Updated dependencies [3525075](https://github.com/x402-foundation/x402/commit/3525075)
- Updated dependencies [e95b066](https://github.com/x402-foundation/x402/commit/e95b066)
- Updated dependencies [3bd3c1d](https://github.com/x402-foundation/x402/commit/3bd3c1d)
- Updated dependencies [bc31d3e](https://github.com/x402-foundation/x402/commit/bc31d3e)
- Updated dependencies [db2c98e](https://github.com/x402-foundation/x402/commit/db2c98e)
- Updated dependencies [7abd80f](https://github.com/x402-foundation/x402/commit/7abd80f)
- Updated dependencies [fa5eb06](https://github.com/x402-foundation/x402/commit/fa5eb06)
- Updated dependencies [3ca54cb](https://github.com/x402-foundation/x402/commit/3ca54cb)
- Updated dependencies [b609bf5](https://github.com/x402-foundation/x402/commit/b609bf5)
- Updated dependencies [8065278](https://github.com/x402-foundation/x402/commit/8065278)
  - @x402/core@2.29.0

### Patch Changes

- [46beddd](https://github.com/x402-foundation/x402/commit/46beddd): Fixed refunds for persisted server-signed batch channels after a client restart. ([#3637](https://github.com/x402-foundation/x402/pull/3637)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [306fd36](https://github.com/x402-foundation/x402/commit/306fd36): Propagate `invalidMessage` from the settle-time re-verification into `SettleResponse.errorMessage`, including the EVM auth-capture collect and lifecycle settle paths, matching the behavior already present in the avm, casper, cardano, hedera, tvm, and xrpl mechanisms. Settle failures previously returned only `errorReason`, so the diagnostic detail (e.g. the underlying Solana simulation error) was dropped even though `/verify` returned it. ([#3119](https://github.com/x402-foundation/x402/pull/3119)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [7abd80f](https://github.com/x402-foundation/x402/commit/7abd80f): Call scheme `settleOnCancel` even when no before-handler settle has completed, passing the completed `settledPhases` so the scheme decides. A failure-path receipt includes a cancel settle only when a before-handler settlement exists; otherwise it echoes that settlement or is omitted, and MCP rethrows the handler error when there is no failure receipt. SVM `upto` and auth-capture `settleOnCancel` return nothing unless the before-handler settle already completed. ([#3993](https://github.com/x402-foundation/x402/pull/3993)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [a3e342e](https://github.com/x402-foundation/x402/commit/a3e342e): Fail SVM batch-settlement server verification closed when a store call fails before the request is reserved. Previously the `afterVerify` hook threw, core kept the facilitator's valid result, and the handler ran with no reservation or request-id fence. ([#3697](https://github.com/x402-foundation/x402/pull/3697)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [e7a3b4f](https://github.com/x402-foundation/x402/commit/e7a3b4f): Reject reuse of a server-mode batch-settlement request id with a different ceiling as `invalid_batch_settlement_svm_operation_ceiling_changed` instead of `transaction_failed`, so servers can tell it apart from other failures and treat it like `duplicate_settlement`. `MemoryBatchOperationStore.reserve` now returns the existing operation instead of throwing; custom `BatchOperationStore` implementations should do the same. ([#3696](https://github.com/x402-foundation/x402/pull/3696)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [751590a](https://github.com/x402-foundation/x402/commit/751590a): Reject SVM batch facilitator vouchers that do not advance beyond the onchain settled watermark. ([#3661](https://github.com/x402-foundation/x402/pull/3661)) - Thanks [@phdargen](https://github.com/phdargen)!
- [57e703e](https://github.com/x402-foundation/x402/commit/57e703e): Reject unsupported transaction versions before inspecting client-supplied top-up and request-close transactions. ([#3710](https://github.com/x402-foundation/x402/pull/3710)) - Thanks [@lgalabru](https://github.com/lgalabru) and [@claude](https://github.com/claude)!
- [8355d00](https://github.com/x402-foundation/x402/commit/8355d00): Import exact client public keys as extractable before Kit's `verifySignature`. Kit 8.5 reads those bytes to reject small-order points and throws otherwise, so every client signature was reported as `invalid_exact_svm_payload_signature_invalid` and every exact payment was refused. ([#4013](https://github.com/x402-foundation/x402/pull/4013)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- [b5b0c13](https://github.com/x402-foundation/x402/commit/b5b0c13): Added optional recipient ATA diagnostics after failed exact payment simulation, preserving the original failure when account lookup is unavailable. ([#3962](https://github.com/x402-foundation/x402/pull/3962)) - Thanks [@AkshatGada](https://github.com/AkshatGada)!
- [d7b428f](https://github.com/x402-foundation/x402/commit/d7b428f): Fixed missing receiver payout callbacks for cooperative seals and refunds. Coalesced overlapping accounting within a shared store instance and returned `settlement_pending` on recording failure so retries can recover without rebroadcasting. Callbacks must still atomically deduplicate by transaction across processes and crash recovery. ([#3606](https://github.com/x402-foundation/x402/pull/3606)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [2dc791f](https://github.com/x402-foundation/x402/commit/2dc791f): SVM upto: add `facilitatorTransactionVersion` (0 or 1) to `UptoSvmFacilitatorConfig` and `UptoSvmRentCleanupManagerConfig` to choose the message version of the claim, cancel, and rent-cleanup transactions the facilitator builds itself. Client-built versions are unaffected. Unset keeps v1. ([#4028](https://github.com/x402-foundation/x402/pull/4028)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [57e703e](https://github.com/x402-foundation/x402/commit/57e703e): Honor explicit `maxReclaimsPerTx` values above 16 for v1 rent cleanup, with batches bounded by the actual wire, account, and instruction limits. V1 cleanup now defaults to `DEFAULT_MAX_RECLAIMS_PER_TX_V1` (62), the most reclaims that fit one v1 transaction with a shared fee and rent payer; v0 keeps its default of 8, invalid-value fallback, and cap of 16. ([#3710](https://github.com/x402-foundation/x402/pull/3710)) - Thanks [@lgalabru](https://github.com/lgalabru) and [@claude](https://github.com/claude)!

## 2.28.0

### Minor Changes

- [600131c](https://github.com/x402-foundation/x402/commit/600131c): Added an SVM `batch-settlement` implementation for long-lived payment channels and cumulative offchain vouchers. Reuses the `upto` payment-channel primitives, adds client-signed vouchers and concurrent server-signed metering with itemized receipts, batched claim/distribution operations, payer-forced close and grace-period finalization, and onchain facilitator recovery. Ships dedicated client, server, and facilitator entry points. Recovery preserves signed transactions before submission, constrains postcondition reads to the confirmation slot, and reconciles actual payouts and merchant paid state without new distribution request fields. Includes replaceable recovery storage and an idempotent payout-recording callback. A broadcast whose blockhash has expired with no record of its signature is reported as `transaction_failed` and released rather than left pending, reads rejected for the confirmation-slot floor are retried, and a payout whose attribution is ambiguous is answered with `invalid_batch_settlement_svm_payout_attribution_ambiguous` and released. The facilitator signer gains an optional `isBlockhashValid` capability. Server-signed channels are opt-in on the client. `BatchSvmScheme` (client) takes `serverSignedChannelsPolicy`, shaped like the core spend controls: `allowedOperators` lists the operator keys that may hold the client's voucher authority, `maxDeposit` (a USD amount, default `$1`, or `false`) caps the escrow locked per channel for default assets, and `allowedAssets` opts in other tokens with atomic caps. Every deposit hint, including the server's `minDeposit`, is clamped to the cap. Trust is keyed by operator only, so it behaves the same over HTTP and MCP. Without a grant a server-signed accept is refused and the scheme's own creation-failure hook pays the same resource's client-signed accept instead; the optional `scheme.paymentPolicy` can be registered on the `x402Client` to prefer trusted metered accepts. Server-mode clients also refuse a corrective 402 whose cumulative exceeds their confirmed watermark plus their own unresolved request ceilings. On the server, a route can pin `extra.voucherSigner: "client"` next to a configured operator so one resource lists both accepts, and server-signed accepts advertise a smaller `minDeposit` hint (3x instead of 10x). The facilitator now verifies the payer proof behind `authorization` and server-mode `deposit` payloads in `/verify`. The facilitator advertises `extra.maxIdleSecs` (default seven days, configurable via `maxIdleSecs`, `0` disables) and its rent cleanup abandon-closes an `Open` channel at the onchain settled watermark once it has seen no facilitator-visible lifecycle activity for that long; channel records now carry `lastActivityAt`. Servers copy the window into the 402 so they know how long they have to claim. The server scheme gains `createChannelManager(facilitator, requirements, options)` for the redemption worker. Watermark reads use the manager's `rpcUrl` through `createRpcClient`. The facilitator's open-deposit simulation and rent cleanup run through the signer's RPC like every other read. ([#3164](https://github.com/x402-foundation/x402/pull/3164)) - Thanks [@lgalabru](https://github.com/lgalabru) and [@claude](https://github.com/claude), [@phdargen](https://github.com/phdargen), [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [a349e7f](https://github.com/x402-foundation/x402/commit/a349e7f): Unified SVM facilitator channel storage. Upto and batch settlement share one `PaymentChannelStorage`: opens and activity are recorded before broadcast and a failed write does not broadcast. A failed open is reverted; activity is kept. Delegated caller identity and the batch receiver-authorizer binding live on that row. `UptoChannelStorage`, `UptoDelegatedAuthStore`, `BatchReceiverAuthorizerStore`, and `BatchDelegatedAuthStore` are removed. Delegated mode requires a caller-identity callback and writes that identity on the channel row. ([#3603](https://github.com/x402-foundation/x402/pull/3603)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!

### Patch Changes

- [a349e7f](https://github.com/x402-foundation/x402/commit/a349e7f): Batch-settlement client refund flow adds `NoBatchChannelToRefundError`, `clientSignedRefundRequirements`, and `locateRefundChannel` so discovery works when the 402 advertises server-signed mode but the open channel is client-signed or only visible on chain. ([#3603](https://github.com/x402-foundation/x402/pull/3603)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- [c84154b](https://github.com/x402-foundation/x402/commit/c84154b): `findPaymentChannelPda` now caches derived channel addresses (bounded LRU, 4,096 entries). The batch-settlement server and facilitator derive the channel PDA on every request; repeat requests on a channel now skip the SHA-256 + off-curve bump search. ([#3601](https://github.com/x402-foundation/x402/pull/3601)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [a349e7f](https://github.com/x402-foundation/x402/commit/a349e7f): Batch settlement validates payment-channel signer capabilities at construction and records confirmation slots via a signer proxy, removing scattered runtime checks and the `submissionSigner()` wrapper. ([#3603](https://github.com/x402-foundation/x402/pull/3603)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
  - @x402/core@2.28.0

## 2.27.0

### Minor Changes

- Updated dependencies [5d3a2b2](https://github.com/x402-foundation/x402/commit/5d3a2b2)
  - @x402/core@2.27.0

## 2.26.0

### Minor Changes

- Updated dependencies [76fe973](https://github.com/x402-foundation/x402/commit/76fe973)
  - @x402/core@2.26.0
- [14e9c2a](https://github.com/x402-foundation/x402/commit/14e9c2a): SVM upto facilitator channel-account re-reads now back off linearly (200/400/600/800/1000ms across 6 reads) rather than doubling (200/400/800/1600ms across 5 reads). Replica lag behind a confirmed open is a small multiple of Solana's slot time, so the same 3.0s budget now buys one more read and caps any single wait at 1s. `UptoSvmFacilitatorConfig.channelReadMaxAttempts` and `channelReadBackoffStepMs` make it configurable. ([#3367](https://github.com/x402-foundation/x402/pull/3367)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [3c2ddfb](https://github.com/x402-foundation/x402/commit/3c2ddfb): SVM upto delegated claim settle now returns `invalid_upto_svm_delegated_auth_store` when the identity store Get fails, instead of collapsing that outage into unauthenticated. ([#3431](https://github.com/x402-foundation/x402/pull/3431)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.25.0

### Minor Changes

- [299b9bc](https://github.com/x402-foundation/x402/commit/299b9bc): Add an optional facilitator-delegated receiver-authorizer mode to SVM `upto`. The facilitator may advertise `receiverAuthorizer` in `/supported`; a server that omits `receiverAuthorizerSigner` delegates voucher signing, and the facilitator signs after correlating the claim settle to the same authenticated caller that opened the channel. ([#3346](https://github.com/x402-foundation/x402/pull/3346)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [1bc2ae8](https://github.com/x402-foundation/x402/commit/1bc2ae8)
- Updated dependencies [299b9bc](https://github.com/x402-foundation/x402/commit/299b9bc)
- Updated dependencies [bbcb974](https://github.com/x402-foundation/x402/commit/bbcb974)
  - @x402/core@2.25.0

### Patch Changes

- [fed6a04](https://github.com/x402-foundation/x402/commit/fed6a04): Replace `node:crypto`/`Buffer` usage in `transactionMessageHash`, `getChannelDistributionHash`, and payment-channel account discovery with `@noble/hashes/sha256` and `@solana/kit`'s base64 codec. These SHA-256 call sites were only ever needed by facilitator-side code, but lived in modules also imported by `exact/client`/`upto/client`, pulling Node's `crypto` module (and `Buffer`) into browser bundles of any consumer that imports the SVM client and forcing a `crypto`/`buffer` polyfill (e.g. `vite-plugin-node-polyfills`). `@noble/hashes` is a pure-JS, dependency-free SHA-256 implementation that produces byte-identical digests and needs no platform crypto API or polyfill on any target (browser, Node, React Native). ([#3335](https://github.com/x402-foundation/x402/pull/3335)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe)!

## 2.24.0

### Minor Changes

- [bb46ffc](https://github.com/x402-foundation/x402/commit/bb46ffc): Declare `upfront` payment flow support on SVM `exact` server schemes. `authorization` remains the default; servers opt in per route via `accepts.extra.paymentFlow`. ([#3240](https://github.com/x402-foundation/x402/pull/3240)) - Thanks [@phdargen](https://github.com/phdargen)!
- [01b0a68](https://github.com/x402-foundation/x402/commit/01b0a68): Verify SVM exact payments without a fee-payer signing round trip: required signatures are checked locally, `simulateTransaction` always runs with `sigVerify` off, and `sendTransaction` skips preflight. Settle checks the duplicate cache before verification, decodes the transaction once (including address lookup tables), and smart-wallet settle fetches a single pre-balance. Confirmation polling starts at 250ms. ([#3263](https://github.com/x402-foundation/x402/pull/3263)) - Thanks [@phdargen](https://github.com/phdargen)!
- [acaa904](https://github.com/x402-foundation/x402/commit/acaa904): Route SVM `upto` facilitator RPC through `toFacilitatorSvmSigner` instead of scheme config: claim settlement simulates before `skipPreflight` send, deposit composite sim uses `replaceRecentBlockhash` without an extra blockhash fetch, and claim overlaps channel read with blockhash prefetch. `UptoSvmFacilitatorConfig.rpc` / `rpcUrl` are removed — pass a paced RPC client or `{ defaultRpcUrl }` to the signer factory (#3183). ([#3274](https://github.com/x402-foundation/x402/pull/3274)) - Thanks [@phdargen](https://github.com/phdargen)!

### Patch Changes

- [ec0f71e](https://github.com/x402-foundation/x402/commit/ec0f71e): Reject invalid smart-wallet compute-unit and priority-fee limits when smart-wallet verification is enabled or its exported verification helpers are called, preventing non-finite or fractional configuration values from silently disabling fee protections or causing misleading payment failures. Export `assertSmartWalletLimits` and `SmartWalletLimits` for pre-validation. Dormant limits remain ignored while smart-wallet verification is disabled. ([#3122](https://github.com/x402-foundation/x402/pull/3122)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
  - @x402/core@2.24.0

## 2.23.0

### Minor Changes

- [4f58723](https://github.com/x402-foundation/x402/commit/4f58723): Normalize default assets into `DEFAULT_ASSETS` + `getDefaultAsset` / `findDefaultAsset`, and add client `spendControls`: by default only recognized pegged assets are allowed with a `$1` USD cap; opt into other tokens via `allowedAssets` (list with optional integer atomic `maxAmountPerPayment`, or `true` to allow any); pass `spendControls: false` to disable all spend controls. A non-integer per-asset cap is a config error; a non-integer 402 amount on that path is dropped. `$` settlement overrides throw when `getAssetDecimals` is unknown instead of guessing 6 decimals. Register helpers scope v1 networks to `config.networks`. ([#3124](https://github.com/x402-foundation/x402/pull/3124)) - Thanks [@phdargen](https://github.com/phdargen)!
- [167a828](https://github.com/x402-foundation/x402/commit/167a828): Add ComputeBudget instructions to SVM `upto` transactions. The channel open prefixes `SetComputeUnitLimit` (default 90,000 CU, spec ceiling 400,000) and `SetComputeUnitPrice` (default 1 microlamport/CU); the open builder treats an explicit `0` as "omit the instruction and let a wallet inject its own". Facilitator-submitted settlement transactions use static limits: claim / zero-charge cancel / rent-cleanup close and distribute default to 100,000 CU (operator-overridable via `settleComputeUnitLimit` on `UptoSvmFacilitatorConfig` / `UptoSvmRentCleanupManagerConfig`), and reclaim batches are sized per channel (25,000 + 5,000 x batch size). A configurable `SetComputeUnitPrice` is attached to facilitator transactions (`computeUnitPriceMicroLamports`, default 1). Defaults assume standard SPL Token settlement; compute-heavy Token-2022 extension mints (e.g. transfer hooks) require explicit overrides. Previously `upto` transactions carried no ComputeBudget instructions, so the runtime reserved 400,000-403,000 CU per transaction (SIMD-0170 defaults) while consuming ~2-50k, inflating block/account cost accounting and making priority fees ~10x more expensive per unit of actual priority. ([#3155](https://github.com/x402-foundation/x402/pull/3155)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [2a706b2](https://github.com/x402-foundation/x402/commit/2a706b2): Split the SVM `upto` rent cleanup manager into two runners and make shutdown wait. Onchain discovery is no longer a branch inside a cleanup pass: `enableDiscovery` is replaced by a public `discover()` and a `discoveryIntervalSecs` on `start()`, so the `getProgramAccounts` sweep can run daily while cleanup keeps its short interval. Discovered Distributed channels are written into channel storage (never overwriting a tracked record) for a later cleanup pass to reclaim. `stop()` now returns a promise: it aborts the run and waits for the in-flight pass rather than leaving a broadcast settle orphaned, and `RentCleanupOptions` accepts a caller `signal`. `maxTxsPerRun` now only bounds the storage scan; the per-rent-payer reclaim budget moved to a separate `maxTxsPerSigner` (both default to 20), so a large reclaim backlog no longer starves the scan. The scan sorts by channel id before applying its resume cursor, making the cursor stable across storage implementations that do not preserve insertion order. `ClientSvmConfig` no longer takes `computeUnitLimit` / `computeUnitPriceMicroLamports`; both schemes' clients use their documented defaults. An empty `extra.memo` is now treated as unset rather than as a required empty memo. ([#3141](https://github.com/x402-foundation/x402/pull/3141)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe) and [@cursoragent](https://github.com/cursoragent), [@claude](https://github.com/claude)!
- [79b6259](https://github.com/x402-foundation/x402/commit/79b6259): Added a usage-based `upto` payment scheme for SVM, backed by an onchain payment-channels program. Resource servers can authorize up to a ceiling and settle the actual metered usage, with client/server/facilitator support, offchain voucher signing, and channel open/distribute/settle helpers. Deposit settle rejects an already-existing channel (`invalid_upto_svm_channel_already_open`) so each authorization opens exactly once. ([#3094](https://github.com/x402-foundation/x402/pull/3094)) - Thanks [@phdargen](https://github.com/phdargen) and [@lgalabru](https://github.com/lgalabru)!
- [656437e](https://github.com/x402-foundation/x402/commit/656437e): Keep public `Money` as `string | number`, but parse and convert internally as decimal strings only. `parseMoney` / `parseMoneyString` return the extracted decimal substring; `MoneyParser` amount is `string | number` (`parsePrice` always passes a string). `convertToTokenAmount` pads/truncates toward zero including to `"0"` instead of throwing on dust. ([#3154](https://github.com/x402-foundation/x402/pull/3154)) - Thanks [@phdargen](https://github.com/phdargen)!
- [8c308ce](https://github.com/x402-foundation/x402/commit/8c308ce): Allow injecting a pre-built RPC client into the SVM `upto` facilitator (`UptoSvmFacilitatorConfig.rpc`, and the rent cleanup manager's config). When provided it is preferred over constructing a client from `rpcUrl`, letting facilitators route channel claim/cleanup sends through their own paced or instrumented transport (e.g. to respect a provider's sendTransaction rate limit). ([#3183](https://github.com/x402-foundation/x402/pull/3183)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- Updated dependencies [79b6259](https://github.com/x402-foundation/x402/commit/79b6259)
- Updated dependencies [4f58723](https://github.com/x402-foundation/x402/commit/4f58723)
- Updated dependencies [ab1a31a](https://github.com/x402-foundation/x402/commit/ab1a31a)
- Updated dependencies [c2612d3](https://github.com/x402-foundation/x402/commit/c2612d3)
- Updated dependencies [656437e](https://github.com/x402-foundation/x402/commit/656437e)
  - @x402/core@2.23.0

### Patch Changes

- [16a23d0](https://github.com/x402-foundation/x402/commit/16a23d0): Added validation guard for TransferChecked ([#3132](https://github.com/x402-foundation/x402/pull/3132)) - Thanks [@phdargen](https://github.com/phdargen)!
- [2a706b2](https://github.com/x402-foundation/x402/commit/2a706b2): Harden the SVM `upto` facilitator and rent cleanup manager: - Clamp `maxReclaimsPerTx` (and fall back non-positive values to the default) so a misconfigured operator setting cannot build a reclaim batch that fails to serialize or loops forever. - Guard `BigInt(requirements.amount)` in claim verification so a malformed requirement is reported as a structured failure instead of an uncaught exception. - Distinguish a settlement confirmation timeout (`settlement_confirmation_timeout`) from an onchain rejection (`transaction_failed`) in claim settlement, and keep the dedup cache entry on timeout so a retry cannot race a second `settle_and_seal` against a transaction that may still land. - Remove the unused `simulateZeroChargeSettle` helper. - Reuse `BASIS_POINTS_DENOMINATOR` instead of a duplicated literal in the rent cleanup manager's abandon-close split. ([#3141](https://github.com/x402-foundation/x402/pull/3141)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe) and [@cursoragent](https://github.com/cursoragent), [@claude](https://github.com/claude)!

## 2.22.0

### Minor Changes

- [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e): Require ATM-keyed `paymentFlows` (and `defaultAssetTransferMethod`) on every `SchemeNetworkServer`. Core resolves ATM/flow from the table, rejects unsupported combinations, and always signals non-`authorization` `paymentFlow` on the 402 wire. All schemes currently declare `authorization` only. ([#3053](https://github.com/x402-foundation/x402/pull/3053)) - Thanks [@phdargen](https://github.com/phdargen)!
- [927fea8](https://github.com/x402-foundation/x402/commit/927fea8): Add operator-configurable transaction limits to `ExactSvmSchemeOptions` for the static verification path: `maxPriorityFeeMicroLamports` (was hardcoded to `MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS`), `maxComputeUnits` (previously unbounded), and `maxRequiredSignatures` (previously unchecked). The facilitator pays the transaction fee, so these bound the fee a payer can make it pay. All three default to existing behavior. ([#3120](https://github.com/x402-foundation/x402/pull/3120)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- Updated dependencies [37412e7](https://github.com/x402-foundation/x402/commit/37412e7)
- Updated dependencies [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e)
- Updated dependencies [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e)
- Updated dependencies [1601942](https://github.com/x402-foundation/x402/commit/1601942)
  - @x402/core@2.22.0

## 2.21.0

### Minor Changes

- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [e335d4f](https://github.com/x402-foundation/x402/commit/e335d4f)
- Updated dependencies [183b270](https://github.com/x402-foundation/x402/commit/183b270)
- Updated dependencies [ee1b148](https://github.com/x402-foundation/x402/commit/ee1b148)
- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [5192e50](https://github.com/x402-foundation/x402/commit/5192e50)
  - @x402/core@2.21.0

## 2.20.0

### Minor Changes

- Updated dependencies [4453a92](https://github.com/x402-foundation/x402/commit/4453a92)

  - @x402/core@2.20.0

- [04c94b6](https://github.com/x402-foundation/x402/commit/04c94b6): Added support for resource servers to include recent blockhash hints in SVM exact payment requirements. Clients use valid hints without a blockhash RPC call and fetch their own blockhash when a hint is absent or malformed. ([#2937](https://github.com/x402-foundation/x402/pull/2937)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.19.0

### Minor Changes

- Updated dependencies [c72cfee](https://github.com/x402-foundation/x402/commit/c72cfee)
  - @x402/core@2.19.0

## 2.18.0

### Minor Changes

- Updated dependencies [a3ad102](https://github.com/x402-foundation/x402/commit/a3ad102)
  - @x402/core@2.18.0

## 2.17.0

### Minor Changes

- Updated dependencies [266b19d](https://github.com/x402-foundation/x402/commit/266b19d)
  - @x402/core@2.17.0

## 2.16.0

### Minor Changes

- Updated dependencies [59ac597](https://github.com/x402-foundation/x402/commit/59ac597)
  - @x402/core@2.16.0

### Patch Changes

- [f5532b8](https://github.com/x402-foundation/x402/commit/f5532b8): Cache SVM exact client mint metadata to avoid repeated mint RPC fetches. ([#2628](https://github.com/x402-foundation/x402/pull/2628)) - Thanks [@wnjoon](https://github.com/wnjoon)!

## 2.15.0

### Minor Changes

- Updated dependencies [bfa580e](https://github.com/x402-foundation/x402/commit/bfa580e)
- Updated dependencies [3a60816](https://github.com/x402-foundation/x402/commit/3a60816)
- Updated dependencies [7539e93](https://github.com/x402-foundation/x402/commit/7539e93)
  - @x402/core@2.15.0

### Patch Changes

- [5a4b5f3](https://github.com/x402-foundation/x402/commit/5a4b5f3): Fix the default SVM smart wallet allowlist to use Swig's active program ID. ([#2509](https://github.com/x402-foundation/x402/pull/2509)) - Thanks [@edo-chan](https://github.com/edo-chan)!

## 2.14.0

### Minor Changes

- ba2eb68: Added simulation-based smart wallet verification (Path 2) to the SVM exact facilitator. When `enableSmartWalletVerification` is set, transactions that the static positional path rejects (smart-wallet-wrapped layouts, extra instructions) are re-verified by simulating the transaction and inspecting CPI inner instructions for a matching `TransferChecked` — so a facilitator can accept payments from any allowlisted smart-wallet program (Squads, Swig, SPL Governance, Metaplex Core, Lighthouse) without a per-wallet parser. Includes fee-payer isolation with Address Lookup Table resolution, operator-configurable compute-budget caps, post-settlement transfer verification (TOCTOU defense), and seller-required memo enforcement at parity with the static path. The static path's instruction-count ceiling was raised from 6 to 7 so wallets that inject multiple Lighthouse assertions (e.g. Phantom) verify without falling back to simulation.
- 3ba526c: Fixed SVM exact facilitator deduplication to key on the transaction message hash rather than the full signed-transaction bytes, preventing an attacker from bypassing the cache by randomizing the mutable fee-payer signature slot.
- 588e038: Fixed a security issue in the SVM exact facilitator where the compute unit price cap was silently bypassed. `verifyComputePriceInstruction` read `parsedInstruction.microLamports` (always `undefined`) instead of the correct `parsedInstruction.data.microLamports`, causing the comparison against the 5 µLamport/CU maximum to always evaluate to false. An attacker could include an arbitrarily large `SetComputeUnitPrice` instruction and the facilitator would sign as fee payer, paying the inflated priority fee.
- Updated dependencies [be788e0]
- Updated dependencies [0af31dd]
  - @x402/core@2.14.0

## 2.13.0

### Minor Changes

- Updated dependencies [ad08a9a]
- Updated dependencies [5fca9f3]
- Updated dependencies [95f2094]
- Updated dependencies [49ea054]
  - @x402/core@2.13.0

## 2.12.0

### Minor Changes

- Updated dependencies [608034f]
- Updated dependencies [d235050]
- Updated dependencies [45d7d19]
  - @x402/core@2.12.0

## 2.11.0

### Minor Changes

- dc04108: Fixed a bug affecting USD prices with 7+ decimal places of precision (e.g. `$0.0000001` or smaller).
- Updated dependencies [a051f48]
- Updated dependencies [dc04108]
  - @x402/core@2.11.0

## 2.10.0

### Minor Changes

- 077b294: Add optional `extra.memo` support to SVM exact scheme. When a seller provides `extra.memo` in PaymentRequirements, the client uses it as the Memo instruction data instead of a random nonce, and the facilitator verifies the memo content matches. Enables payment reconciliation without unique deposit addresses.

- @x402/core@2.10.0

## 2.9.0

### Minor Changes

- 2250cae: Migrated project from coinbase/x402 to x402-foundation/x402 organization

### Patch Changes

- Updated dependencies [8cf3fca]
- Updated dependencies [c0e3969]
- Updated dependencies [2250cae]
- Updated dependencies [d352574]
  - @x402/core@2.9.0

## 2.8.0

### Minor Changes

- Updated dependencies [067f297]
- Updated dependencies [4c1e44f]
- Updated dependencies [5135fab]
  - @x402/core@2.8.0

## 2.7.0

### Minor Changes

- Updated dependencies [8931cb3]
  - @x402/core@2.7.0

## 2.6.0

### Minor Changes

- 7cd93d8: Add in-memory SettlementCache to prevent duplicate SVM transaction settlement during on-chain confirmation window
- Updated dependencies [f41baed]
- Updated dependencies [aeef1bf]
- Updated dependencies [2564781]
- Updated dependencies [b341973]
- Updated dependencies [29fe09a]
  - @x402/core@2.6.0

## 2.5.0

### Minor Changes

- Updated dependencies [96a9db0]
- Updated dependencies [d0a2b11]
- Updated dependencies
  - @x402/core@2.5.0

## 2.4.0

### Minor Changes

- Updated dependencies [57a5488]
- Updated dependencies [018181b]
- Updated dependencies [3fb55d7]
  - @x402/core@2.4.0

## 2.3.0

### Minor Changes

- 51b8445: Bumped @x402/core dependency to 2.3.0
- bd01572: Added memo instruction with random nonce to SVM transactions to ensure uniqueness and prevent duplicate transaction attacks when multiple payments occur within the same Solana slot

### Patch Changes

- Updated dependencies [51b8445]
- Updated dependencies [51b8445]
  - @x402/core@2.3.0

## 2.0.0

- Implements x402 2.0.0 for the TypeScript SDK.

## 1.0.0

- Implements x402 1.0.0 for the TypeScript SDK.
