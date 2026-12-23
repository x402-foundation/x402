# @x402/evm Changelog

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

- [857a73e](https://github.com/x402-foundation/x402/commit/857a73e): Fixed a batch-settlement file-lock race that could let two processes hold the same channel lock after recovering a dead owner's marker. Stale recovery now rechecks, unlinks, and recreates the marker under a recovery lock, a missing marker is not treated as stale, and release removes a marker only when it still belongs to the releasing holder. ([#4843](https://github.com/x402-foundation/x402/pull/4843)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [8a3a151](https://github.com/x402-foundation/x402/commit/8a3a151): Exact EIP-3009 settlement now returns `invalid_exact_evm_facilitator_insufficient_balance` when a signature-shaped transfer revert is a relayer gas shortfall. The check is opt-in: it runs only for a `FacilitatorEvmSigner` that provides the new optional `estimateCallGas`, `getBalance` and `estimateFeesPerGas` methods. It prices the transfer with an `eth_estimateGas` that sets no fee cap and compares it with the facilitator's native balance. Signers without those methods, and failures where the balance covers the gas, keep the existing behaviour: `invalid_exact_evm_transaction_failed` when the transfer still simulates, otherwise `invalid_exact_evm_signature`. ([#4708](https://github.com/x402-foundation/x402/pull/4708)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen), [@mialbu](https://github.com/mialbu), [@claude](https://github.com/claude)!
- [6a4d742](https://github.com/x402-foundation/x402/commit/6a4d742): Exact EIP-3009 settlement now returns `invalid_exact_evm_facilitator_insufficient_balance` when the broadcast fails without a specific reason and the facilitator's native balance cannot cover the transfer gas. This covers the node's `gas required exceeds allowance (N)` message and a bare `execution reverted`, both of which an underfunded facilitator produces. The balance decides, not the error text: any broadcast failure without a specific reason, including a transport or nonce error, reports the shortfall when the balance is in fact too low, and the original error stays in `errorMessage`. Without a proven shortfall the reason stays `invalid_exact_evm_transaction_failed`. Like the check added for signature-shaped reverts, this runs only for a `FacilitatorEvmSigner` that provides `estimateCallGas`, `getBalance` and `estimateFeesPerGas`. ([#4769](https://github.com/x402-foundation/x402/pull/4769)) - Thanks [@mialbu](https://github.com/mialbu) and [@claude](https://github.com/claude)!
- [857f51d](https://github.com/x402-foundation/x402/commit/857f51d): Exact EIP-3009 settlement now returns `invalid_exact_evm_facilitator_insufficient_balance` when the node rejects the settlement transaction with `insufficient funds for gas`, meaning the facilitator's own native balance cannot pay for gas. This failure was reported as the payer's `invalid_exact_evm_insufficient_balance`. ([#4605](https://github.com/x402-foundation/x402/pull/4605)) - Thanks [@pjdurden](https://github.com/pjdurden)!
- [57fbc7c](https://github.com/x402-foundation/x402/commit/57fbc7c): Report `invalid_exact_evm_transaction_failed` instead of `invalid_exact_evm_signature` when an `exact` EIP-3009 settlement broadcast fails with an invalid-signature revert but the same transfer still simulates, as when an ERC-1271 payer's signature check runs out of gas under the broadcast's gas estimate. ([#4705](https://github.com/x402-foundation/x402/pull/4705)) - Thanks [@mortezashojaei](https://github.com/mortezashojaei)!
- [3b64a24](https://github.com/x402-foundation/x402/commit/3b64a24): Fixed TypeScript projects using `moduleResolution` `"node"` so current packages expose declarations at their public entrypoints. HTTP package `types` fields now point to shipped CJS declarations, and `typesVersions` maps every current public subpath to its shipped CJS declaration. Modern `exports` resolution is unchanged; frozen legacy packages are not modified. ([#4192](https://github.com/x402-foundation/x402/pull/4192)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.34.0

### Minor Changes

- [cf2ccc5](https://github.com/x402-foundation/x402/commit/cf2ccc5): Add `maxCaptureWindowSeconds` to the auth-capture `AuthCaptureEvmScheme` client (second constructor argument, default 7 days). The client now rejects, before signing, a server-announced `captureDeadline` further out than this window, so a malicious server can no longer lock a payer's escrowed funds until the `uint48` maximum. Servers that advertise a capture deadline beyond 7 days need clients to raise the option. ([#4592](https://github.com/x402-foundation/x402/pull/4592)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- [66483ed](https://github.com/x402-foundation/x402/commit/66483ed): Add delegated caller-identity binding support and enforcement in `BatchSettlementEvmScheme` (`resolveCallerIdentity`, `delegatedAuthStore`, `onStorageError`, `InMemoryDelegatedAuthStore`, `DelegatedAuthIdentityConflictError`, and `DelegatedSettleStep`) across `/verify` (`deposit`, `voucher`, and `refund`) and `/settle` (`deposit` open/top-up/reconcile, `claim`, and `refund` including bundled claims). Self-authorizing channels without an existing binding continue to work while conflicting bindings and unbound delegated channels fail closed with `invalid_batch_settlement_evm_delegated_settle_unauthenticated`. Wire format is unchanged. ([#4636](https://github.com/x402-foundation/x402/pull/4636)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- Updated dependencies [d3b0ef0](https://github.com/x402-foundation/x402/commit/d3b0ef0)
  - @x402/core@2.34.0

### Patch Changes

- [2e15950](https://github.com/x402-foundation/x402/commit/2e15950): EVM batch-settlement channel managers now always claim outstanding vouchers on channels with a pending timed withdrawal. `claim()`, `getClaimableVouchers()`, and the automatic claim job no longer let `idleSecs` or `selectClaimChannels` skip those channels, so a voucher that already paid for delivered service lands before `finalizeWithdraw` drains the escrow. ([#4211](https://github.com/x402-foundation/x402/pull/4211)) - Thanks [@pjdurden](https://github.com/pjdurden)!
- [c487e4f](https://github.com/x402-foundation/x402/commit/c487e4f): EVM batch-settlement refunds now record a broadcast transaction in the `PendingSettlementStore` when the receipt wait times out, as deposits already do. A retry of the same refund (same channel and refund nonce, whatever amount it recomputes) waits on that transaction instead of re-simulating it. Previously the retry of a refund that had already landed failed with `invalid_batch_settlement_evm_refund_simulation_failed` or `invalid_batch_settlement_evm_refund_no_balance`. The retry stays `settlement_pending` until the transaction confirms and the advanced refund nonce is visible onchain, and a reverted one is terminal. A store read error fails the refund with `invalid_batch_settlement_evm_refund_transaction_failed` before any chain access. ([#4576](https://github.com/x402-foundation/x402/pull/4576)) - Thanks [@tekkue](https://github.com/tekkue)!
- [ff5b105](https://github.com/x402-foundation/x402/commit/ff5b105): EVM batch-settlement voucher settle requires the verify context. The charge commits only when the stored watermark still matches the verified `chargedCumulativeAmount`. A repeated settle aborts with `invalid_batch_settlement_evm_channel_busy`. A watermark that moved after verify aborts with `invalid_batch_settlement_evm_cumulative_amount_mismatch`. The channel is not charged twice. Channel-manager refunds include the channel `receiverAuthorizer` in the facilitator payment requirements. A delegated refund then passes channel validation. ([#4664](https://github.com/x402-foundation/x402/pull/4664)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [d3b0ef0](https://github.com/x402-foundation/x402/commit/d3b0ef0): Reject batch-settlement `voucher` and `deposit` payloads while the channel has a pending timed withdrawal, with the new `invalid_batch_settlement_evm_withdrawal_pending` reason, and mirror `withdrawRequestedAt` so outstanding vouchers are claimed first. `refund` payloads stay allowed. A failed deposit settle carries the channel snapshot in `extra.channelState`, and a self-managed server now also releases its admission lock on any structured `/verify` rejection. ([#4571](https://github.com/x402-foundation/x402/pull/4571)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent), [@erkancamli](https://github.com/erkancamli)!
- [d3b0ef0](https://github.com/x402-foundation/x402/commit/d3b0ef0): Batch-settlement self-managed claims no longer stall on one unclaimable channel: a batch that fails simulation is split to isolate it, its row is resynced from the `extra.channelState` the facilitator now returns, and later claims are capped at the channel balance. A voucher commit also rejects a charge above the channel balance and ignores a verify snapshot older than a later refund or onchain resync, so a slow request cannot restore a balance that was lowered meanwhile. After a single failed claim is resynced, the part still held in escrow is claimed in the same run, and a row that fails with no onchain state to resync from is skipped for a few minutes. A claim capped at a cached balance also raises the stored balance to the claimed total, and the rest of such a row is tried once uncapped in the same run, so a top-up this process never saw is not left unclaimed. ([#4571](https://github.com/x402-foundation/x402/pull/4571)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent), [@erkancamli](https://github.com/erkancamli)!
- [b4e0309](https://github.com/x402-foundation/x402/commit/b4e0309): Add USDC on Injective EVM mainnet (`eip155:1776`, `0xa00C59fF5a080D2b954d0c75e46E22a0c371235a`) and testnet (`eip155:1439`, `0x0C382e685bbeeFE5d3d9C29e29E341fEE8E84C5d`), EIP-712 domain `USDC` / `2`, as the default assets for those networks, so money prices such as `"$0.01"` work on Injective without spelling out the asset. ([#4656](https://github.com/x402-foundation/x402/pull/4656)) - Thanks [@code0xff](https://github.com/code0xff) and [@claude](https://github.com/claude)!
- [d8fb1ab](https://github.com/x402-foundation/x402/commit/d8fb1ab): Add Circle USDC as the default asset on Ethereum Sepolia (`eip155:11155111`), OP Sepolia (`eip155:11155420`) and Polygon Amoy (`eip155:80002`), so money prices such as `"$0.01"` work on these testnets like they already do on their mainnets. ([#4570](https://github.com/x402-foundation/x402/pull/4570)) - Thanks [@oeduardoal](https://github.com/oeduardoal)!

## 2.33.0

### Minor Changes

- [363cf27](https://github.com/x402-foundation/x402/commit/363cf27): The batch-settlement facilitator now derives the deposit and refund settle `extra.channelState` from the confirmed receipt's `Deposited`, `Claimed` and `Refunded` events plus the pre-transaction state, instead of polling channel state after confirmation. A deposit receipt without a `Deposited` event for the channel fails with `invalid_batch_settlement_evm_deposit_transaction_failed`, and a receipt whose `logs` field is missing fails with the new `invalid_batch_settlement_evm_receipt_logs_unavailable`; both are terminal. A failed pre-refund channel read now rejects with `invalid_batch_settlement_evm_rpc_read_failed` before broadcast. The refund `withdrawRequestedAt` now survives a partial withdrawal reduction and `totalClaimed` comes from the bundled `Claimed` event. Voucher verify re-reads channel state after each `CHANNEL_STATE_REREAD_DELAYS_MS` wait (at most three re-reads) while the balance cannot cover `maxClaimableAmount`, and the server deposit and refund after-settle hooks never lower a stored `totalClaimed` or `refundNonce`. The deposit hook also never lowers `withdrawRequestedAt`; a refund snapshot of 0 still clears it. An omitted `channelState` field, including a missing `channelState` object, keeps the stored value and does not reject the settle. A present field that is not a canonical non-negative integer rejects with `invalid_batch_settlement_evm_refund_payload`. A reverted deposit, refund, claim, or settle receipt reports `invalid_batch_settlement_evm_transaction_reverted`; the operation-specific transaction-failed codes stay for a bad broadcast hash or a receipt that is missing its expected event. A deposit reconcile whose follow-up channel read fails still returns `channelState.balance` from `Deposited.newBalance` and omits the fields that event does not carry. A refund uses a same-receipt `Deposited.newBalance` and subtracts one following `Refunded`. A same-receipt `ChannelClosed` reports balance, `totalClaimed` and `withdrawRequestedAt` as 0. Otherwise balance is the pre-read minus `Refunded.amount`, and `balance` is omitted when that is negative, when the pre-read showed a pending withdrawal, or when the pre-read is older than half the channel's `withdrawDelay`, since `finalizeWithdraw` can lower the balance without a refund event. When a deposit receipt has more than one `Deposited` event for the same channel and amount, `channelState.balance` is the last event's `newBalance`. The refund after-settle hook deletes a channel only when that response includes a balance at or under the charged total. A refund whose `channelState` omits `balance` sets `onchainSyncedAt` to 0, so the next voucher re-reads instead of trusting the pre-refund balance. A cached channel row with a non-zero `withdrawRequestedAt` is never treated as fresh, so an EOA voucher always re-reads onchain state while a withdrawal is pending. A deposit that omits `totalClaimed` or `withdrawRequestedAt` leaves `onchainSyncedAt` unchanged. A delegated refund is signed only after the pre-read succeeds and the refundable amount is not zero. `BatchSettlementEvmScheme` (facilitator) now takes a `BatchSettlementFacilitatorEvmSigner`, whose `waitForTransactionReceipt` returns required `logs`; this is type-only, signers built with `toFacilitatorEvmSigner` over a viem client already conform, and a custom signer that declares `logs` optional must make it required. The `channelState` wire shape is unchanged. ([#4459](https://github.com/x402-foundation/x402/pull/4459)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- Updated dependencies [e014e31](https://github.com/x402-foundation/x402/commit/e014e31)
  - @x402/core@2.33.0

### Patch Changes

- [8b08d99](https://github.com/x402-foundation/x402/commit/8b08d99): Add Circle USDC on Avalanche Fuji (`eip155:43113`, `0x5425890298aed601595a70AB815c96711a31Bc65`, EIP-712 domain `USD Coin` / `2`) as the network's default asset, so money prices such as `"$0.01"` work on Fuji like they already do on Avalanche C-Chain. ([#4527](https://github.com/x402-foundation/x402/pull/4527)) - Thanks [@Adi-21](https://github.com/Adi-21) and [@claude](https://github.com/claude)!
- [363cf27](https://github.com/x402-foundation/x402/commit/363cf27): The batch-settlement facilitator now advertises `delegatedRefund` next to `receiverAuthorizer` in `/supported`. It is `false` by default, since the scheme has no `/settle` caller authentication and rejects unsigned refunds, so a self-managed server that delegates `receiverAuthorizer` to it fails at `initialize()` instead of on its first refund. A host that authenticates `/settle` callers out of band can opt in with `new BatchSettlementEvmScheme(signer, authorizerSigner, { delegatedRefund: true })`, which advertises `true` and signs unsigned refunds with `authorizerSigner`. ([#4459](https://github.com/x402-foundation/x402/pull/4459)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [8cb749e](https://github.com/x402-foundation/x402/commit/8cb749e): The batch-settlement facilitator now rejects a refund that has no `refundAuthorizerSignature` with `invalid_batch_settlement_evm_refund_authorizer_signature` instead of signing it with its authorizer key, since it has no `/settle` caller authentication. Server-signed refunds are unchanged. ([#4417](https://github.com/x402-foundation/x402/pull/4417)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [be1440e](https://github.com/x402-foundation/x402/commit/be1440e): `UptoEvmScheme.enhancePaymentRequirements` now converts a decimal asset amount (for example `{ amount: "0.01", asset }` for a default asset) to atomic units, as the exact EVM server and the Python and Go upto servers do. Previously the dotted string was sent unchanged in the 402. A dotted amount for an asset that is not a known default now throws. ([#4422](https://github.com/x402-foundation/x402/pull/4422)) - Thanks [@studiokvc](https://github.com/studiokvc) and [@claude](https://github.com/claude)!

## 2.32.0

### Minor Changes

- [035d954](https://github.com/x402-foundation/x402/commit/035d954): Batch-settlement voucher verification (facilitator `verifyVoucher` and the server's local check) rejects ECDSA signatures that `x402BatchSettlement` cannot recover: anything other than 65 bytes with a low `s` and `v` of 27 or 28. Previously a high-s or `v` = 0/1 voucher signature verified off-chain, and the later claim reverted. ([#4316](https://github.com/x402-foundation/x402/pull/4316)) - Thanks [@erikreppel](https://github.com/erikreppel) and [@erkancamli](https://github.com/erkancamli)!
- Updated dependencies [4e12019](https://github.com/x402-foundation/x402/commit/4e12019)

  - @x402/core@2.32.0

- [057590e](https://github.com/x402-foundation/x402/commit/057590e): Add Circle-issued USDC as the default stablecoin on OP Mainnet (chain ID 10), Unichain (130), Sonic (146), HyperEVM (999), Ink (57073), Linea (59144), Codex (81224) and Plume (98866), so `price: "$0.01"` resolves on these networks and clients recognize the token under default spend controls. ([#4337](https://github.com/x402-foundation/x402/pull/4337)) - Thanks [@Shikhyy](https://github.com/Shikhyy)!
- [f8ba292](https://github.com/x402-foundation/x402/commit/f8ba292): Add Sperax USD (USDs) on Arbitrum One (`eip155:42161`) as a Permit2 default asset, so `"$0.10 USDs"` resolves and clients recognize USDs under default spend controls. Bare `"$0.10"` still resolves to USDC. USDs has no EIP-3009 and its `permit()` does not set allowances, so the entry omits `supportsEip2612` and first payments use ERC-20 approval gas sponsoring. ([#3514](https://github.com/x402-foundation/x402/pull/3514)) - Thanks [@nirholas](https://github.com/nirholas) and [@claude](https://github.com/claude)!
- [29f0983](https://github.com/x402-foundation/x402/commit/29f0983): Batch-settlement client recovery rejects a corrective-402 voucher signature that `x402BatchSettlement` cannot recover. A high-s or `v` of 0/1 signature no longer overwrites local channel state. ([#4319](https://github.com/x402-foundation/x402/pull/4319)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [5511054](https://github.com/x402-foundation/x402/commit/5511054): The `exact` EVM facilitator now reports a recipient mismatch as `invalid_exact_evm_payload_recipient_mismatch`, the reason listed in the x402 v2 specification and emitted by the Python facilitator, instead of `invalid_exact_evm_recipient_mismatch`. The legacy `x402` client already accepts only the specified reason. ([#4174](https://github.com/x402-foundation/x402/pull/4174)) - Thanks [@shlee1223](https://github.com/shlee1223)!
- [b38d3be](https://github.com/x402-foundation/x402/commit/b38d3be): The exact EVM facilitator rejects a non-canonical `PaymentRequirements.amount` during verify and settle with `invalid_exact_evm_required_amount`. The exact server rejects the same strings in `parsePrice` and after `enhancePaymentRequirements` converts a dotted human amount on a known asset. ([#4303](https://github.com/x402-foundation/x402/pull/4303)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [4e12019](https://github.com/x402-foundation/x402/commit/4e12019): Fixed `x402Client.createPaymentPayload` throwing `TypeError` when a payment option has a missing or non-string `asset`. The client drops that option and pays a remaining valid option. If none remain, it throws an error that the payment requirement is missing `asset`. EVM `findDefaultAsset` returns undefined for a non-string asset. ([#4290](https://github.com/x402-foundation/x402/pull/4290)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [0a4c6df](https://github.com/x402-foundation/x402/commit/0a4c6df): Add World Chain (`eip155:480`) and World Chain Sepolia (`eip155:4801`) USDC as default assets, matching the Go SDK, so `"$0.01"` prices resolve there and default client spend controls accept World Chain USDC. ([#4331](https://github.com/x402-foundation/x402/pull/4331)) - Thanks [@mortezashojaei](https://github.com/mortezashojaei)!

## 2.31.0

### Minor Changes

- Updated dependencies [d3eb19d](https://github.com/x402-foundation/x402/commit/d3eb19d)
- Updated dependencies [cfbfe65](https://github.com/x402-foundation/x402/commit/cfbfe65)
  - @x402/core@2.31.0

### Patch Changes

- [4f67451](https://github.com/x402-foundation/x402/commit/4f67451): Add Hemi mainnet (chain ID 43111) and Hemi Testnet (chain ID 743111) with USDC.e as the default stablecoin, and the v1 network names `hemi` and `hemi-testnet`. ([#4213](https://github.com/x402-foundation/x402/pull/4213)) - Thanks [@dimitryB](https://github.com/dimitryB) and [@claude](https://github.com/claude)!
- [fc2de23](https://github.com/x402-foundation/x402/commit/fc2de23): Fixed the batch-settlement channel manager aborting a refund sweep on a channel whose balance is already fully charged. `refund`, `refundIdleChannels` and the auto refund job now skip such channels instead of sending a zero-amount cooperative refund, which the contract rejects (`ZeroRefund`), so the channels after it are still refunded. This matches the Go and Python channel managers. ([#4225](https://github.com/x402-foundation/x402/pull/4225)) - Thanks [@erkancamli](https://github.com/erkancamli)!
- [b70d6d5](https://github.com/x402-foundation/x402/commit/b70d6d5): Normalize the EIP-2612 `permit` recovery byte to 27/28 in `splitEip2612Signature`, so signatures whose last byte is the raw y-parity (0/1) no longer fail on `ecrecover`-based tokens. ([#3583](https://github.com/x402-foundation/x402/pull/3583)) - Thanks [@artofbitcoin](https://github.com/artofbitcoin) and [@claude](https://github.com/claude)!
- [95625e4](https://github.com/x402-foundation/x402/commit/95625e4): Fixed EVM batch-settlement channel managers claiming or refunding foreign-network channels in shared storage. Server writes now persist the request network; manager selection uses it first and retains channel-id binding checks for legacy rows. Failed claim batches no longer block later batches or settlement of successful claims. `BatchClaimError` exposes the batch errors, successful results, and any completed settlement; automatic claim jobs report both successful batches and failures. ([#4141](https://github.com/x402-foundation/x402/pull/4141)) - Thanks [@mortezashojaei](https://github.com/mortezashojaei)!
- [1d2858c](https://github.com/x402-foundation/x402/commit/1d2858c): Add Robinhood Chain mainnet (chain ID 4663) with USDG (Global Dollar) as the default stablecoin ([#4207](https://github.com/x402-foundation/x402/pull/4207)) - Thanks [@soli0x](https://github.com/soli0x)!

## 2.30.0

### Minor Changes

- [c349511](https://github.com/x402-foundation/x402/commit/c349511): Move batch-settlement admission locks off the durable `Channel` record onto `ChannelLockStorage`. Acquire in `onBeforeVerify` after cheap local rejects (one channel Get under the lock); `onAfterVerify` only stashes facilitator extras. `pendingRequest` is removed from `Channel`. **Breaking (custom storage):** implementors of `ChannelStorage` must drop `pendingRequest` handling and implement `ChannelLockStorage` for admission locks (leftover `pendingRequest` JSON is ignored, no backfill). InMemory, Redis, and File implement both roles; pass `lockStorage` to mix backends (e.g. File durable + Redis locks). Redis channel delete also drops the `:server:lock:` key; contested `updateChannel` CAS retries are bounded by `maxUpdateWaitMs` (default 5s). Unreadable file lock markers older than 30s are stolen so a crash cannot pin the channel. ([#4061](https://github.com/x402-foundation/x402/pull/4061)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- [c349511](https://github.com/x402-foundation/x402/commit/c349511): Facilitator-managed voucher custody for the batch-settlement client and server: `voucherStoreMode: "facilitator"`, `extra.voucherManager` / `extra.refundAuthorizer` on managed 402s, server pass-through `/verify` + `/settle` for every payload (including `voucher`) with a facilitator-minted `pendingId`, managed refund consent via `refundAuthorizerSigner` or the facilitator's `delegatedRefund`, and an optional server-side replica store. The client packs `extra.refundAuthorizer` into `ChannelConfig.salt` as `bytes12(entropy) || bytes20(refundAuthorizer)` and accepts a channel index as `salt`. Also adds the `m.x402ChargeCounts` claim attestation (`decodeClaimAttestation`) and the `@x402/evm/batch-settlement` export. Self-managed custody stays the default and is unchanged on the wire. ([#4061](https://github.com/x402-foundation/x402/pull/4061)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- Updated dependencies [0f41a8d](https://github.com/x402-foundation/x402/commit/0f41a8d)
- Updated dependencies [c349511](https://github.com/x402-foundation/x402/commit/c349511)
- Updated dependencies [7074943](https://github.com/x402-foundation/x402/commit/7074943)
- Updated dependencies [3c0a740](https://github.com/x402-foundation/x402/commit/3c0a740)
  - @x402/core@2.30.0

### Patch Changes

- [f99b2dc](https://github.com/x402-foundation/x402/commit/f99b2dc): Fixed synchronous auth-capture settlement and cancellation bookkeeping so stored payment balances remain usable for later refunds. ([#4092](https://github.com/x402-foundation/x402/pull/4092)) - Thanks [@mortezashojaei](https://github.com/mortezashojaei)!
- [c349511](https://github.com/x402-foundation/x402/commit/c349511): Harden facilitator-managed batch settlement: managed EVM state parsing fails closed without releasing or corrupting facilitator admission state. Abandoned request contexts expire after the server's own `maxTimeoutSeconds` (minimum 5 seconds) plus a 10-second grace, malformed replica state is ignored, and refund enrichment failures retain the pending lock handle so `settlement_preflight_failed` cancellation can still release it. Self-managed batch settlement now also releases its admission lock on `settlement_preflight_failed`, so a pre-facilitator settle failure no longer holds the lock until its TTL. The wire contract is unchanged. ([#4061](https://github.com/x402-foundation/x402/pull/4061)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- [c349511](https://github.com/x402-foundation/x402/commit/c349511): Fail closed on batch-settlement lock-store and storage implementation errors. A `TypeError`, `SyntaxError`, or `RangeError` while persisting a deposit charge after a successful settle now aborts the settle (`AfterSettleAbortError`, `voucher_store_unavailable`) instead of escaping core's `afterSettle` handling and returning a successful settle without a recorded charge. Any exception in `beforeVerify` after the admission `pendingId` is minted (lock acquire errors, corrupt stored channel rows) now returns a `verification_state_unavailable` abort and drops the request context, rather than being warned by core and continuing to facilitator verification with only the onchain `totalClaimed` baseline. ([#4061](https://github.com/x402-foundation/x402/pull/4061)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- [70303ce](https://github.com/x402-foundation/x402/commit/70303ce): The exact EVM facilitator reports `invalid_exact_evm_payload` when an EIP-3009 or Permit2 payload is malformed, on v1 and v2 verify and settle. This reason replaces `invalid_payload`. The message names the first bad field, and `payer` is set when `from` is a string. The legacy `x402` `ErrorReasons` enum accepts this reason. ([#4052](https://github.com/x402-foundation/x402/pull/4052)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [58e667f](https://github.com/x402-foundation/x402/commit/58e667f): The upto EVM facilitator reports `invalid_upto_evm_payload` on verify and settle when a Permit2 payload is malformed, and `invalid_upto_evm_required_amount` on verify when `requirements.amount` is not a number. This reason replaces `unsupported_payload_type`. The message names the first bad field, and `payer` is set when `from` is a string. ([#4115](https://github.com/x402-foundation/x402/pull/4115)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.29.0

### Minor Changes

- [28376d6](https://github.com/x402-foundation/x402/commit/28376d6): Bring the EVM auth-capture SDK to the v1.1 proposed spec: `paymentFlow` / `captureMode` replace `autoCapture`, facilitator-relayed capture/void/refund, salt binding, and namespaced `invalid_auth_capture_evm_*` error codes. **Breaking:** `extra.autoCapture` is rejected. Error reasons move from `invalid_*` to `invalid_auth_capture_evm_*`. Settle target is selected by `operatorType`, not `getCode`. Deadlines must be both-absolute or both-relative (mixing throws). Escrow routes with `operatorType: "custom"` must set `captureMode: "deferred"`; the sync default now throws at enhance time rather than escrowing funds the facilitator will not finalize. ([#3203](https://github.com/x402-foundation/x402/pull/3203)) - Thanks [@phdargen](https://github.com/phdargen) and [@A1igator](https://github.com/A1igator)!
- [1566e13](https://github.com/x402-foundation/x402/commit/1566e13): Added facilitator-authored settlement metadata (`m`) to the builder-code ERC-8021 Schema 2 suffix. `DataSuffixContext` accepts `metadata`, `encodeBuilderCodeSuffix` and `parseBuilderCodeSuffixFromCalldata` handle `m`, and encoding now throws instead of truncating when the CBOR exceeds 65,535 bytes. ([#3666](https://github.com/x402-foundation/x402/pull/3666)) - Thanks [@phdargen](https://github.com/phdargen)!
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

- [636f585](https://github.com/x402-foundation/x402/commit/636f585): Add `AfterSettleAbortError`: an `afterSettle` hook can throw it to fail an onchain-successful settle closed (`success: false`) while keeping transaction, amount, payer, and onchain extra. HTTP `PAYMENT-RESPONSE` and MCP `_meta` forward that receipt, and other `afterSettle` errors stay non-fatal. EVM batch-settlement deposit persistence failures now abort this way instead of surfacing as successful settles. ([#3994](https://github.com/x402-foundation/x402/pull/3994)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [2430637](https://github.com/x402-foundation/x402/commit/2430637): Fixed a facilitator crash when an asset-contract `eth_getCode` fails before verify awaits the check. The stored promise now has a rejection handler, and awaiting the check still throws that error. ([#3974](https://github.com/x402-foundation/x402/pull/3974)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [470419d](https://github.com/x402-foundation/x402/commit/470419d): Fail closed when a batch-settlement refund receipt has no positive Refunded amount (possible no-op early return). ([#3096](https://github.com/x402-foundation/x402/pull/3096)) - Thanks [@SashaMIT](https://github.com/SashaMIT)!
- [8355435](https://github.com/x402-foundation/x402/commit/8355435): Fixed batch-settlement charged-amount baseline when the server has no local channel record (after a full refund, idle auto-refund, or restart). The server now uses the facilitator-verified onchain `totalClaimed` instead of inferring it from the client voucher, and rejects the request if it is missing. The facilitator now requires non-refund vouchers and deposits to advance `maxClaimableAmount` to at least `totalClaimed + amount`. The facilitator also rejects a malformed or negative `requirements.amount` with a typed invalid response, keeps the minimum advance strictly above `totalClaimed` (so zero-price routes behave identically across SDKs), and the server parses `totalClaimed` with one canonical rule (no leading zeros, bounded numeric fallback). ([#3655](https://github.com/x402-foundation/x402/pull/3655)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe)!
- [53486aa](https://github.com/x402-foundation/x402/commit/53486aa): Preserve recognized EIP-3009 contract revert reasons during exact/EVM verification. Probe unclassified simulation failures only when the node answered; transport errors retain the generic simulation-failed reason without extra diagnostic reads. ([#3101](https://github.com/x402-foundation/x402/pull/3101)) - Thanks [@shuhei0866](https://github.com/shuhei0866)!
- [9da8085](https://github.com/x402-foundation/x402/commit/9da8085): Normalize the EIP-3009 signature `v` to 27 or 28 before calling `transferWithAuthorization`, so signatures that encode `v` as 0 or 1 are no longer rejected on-chain. ([#3822](https://github.com/x402-foundation/x402/pull/3822)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [ec61ea5](https://github.com/x402-foundation/x402/commit/ec61ea5): Reject ERC-6492 wrappers whose factory calldata is empty. `classifyErc6492Payer` treats viem's `"0x"` as no deployment info, so exact verify returns `invalid_exact_evm_signature` instead of accepting a payment that settle cannot broadcast. v1 exact verify and auth-capture collect use the same helper. ([#4021](https://github.com/x402-foundation/x402/pull/4021)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [7438976](https://github.com/x402-foundation/x402/commit/7438976): Fixed exact EVM verify reporting a failed payer `eth_getCode` as `invalid_exact_evm_signature`. The lookup failure is now `invalid_exact_evm_failed_to_verify_signature`, matching Go and Python, so a transient RPC error is not treated as a bad signature. ([#3690](https://github.com/x402-foundation/x402/pull/3690)) - Thanks [@Bartok9](https://github.com/Bartok9)!
- [39b5440](https://github.com/x402-foundation/x402/commit/39b5440): Fixed exact EVM verify and settle throwing on a malformed payload. Both now return `invalid_payload` when the EIP-3009 or Permit2 authorization is missing or the wrong shape. ([#3975](https://github.com/x402-foundation/x402/pull/3975)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [97a3625](https://github.com/x402-foundation/x402/commit/97a3625): Reject non-canonical (high-s) EOA signatures in exact-scheme EIP-3009 verify (v1 and v2) with `invalid_exact_evm_non_canonical_signature`. Only a 65-byte signature from a payer with no bytecode is rejected. Adds the exported `isCanonicalEcdsaSignature` and `isPlainNonCanonicalEcdsaSignature` helpers. ([#2728](https://github.com/x402-foundation/x402/pull/2728)) - Thanks [@kakedashi3](https://github.com/kakedashi3) and [@claude](https://github.com/claude)!
- [306fd36](https://github.com/x402-foundation/x402/commit/306fd36): Propagate `invalidMessage` from the settle-time re-verification into `SettleResponse.errorMessage`, including the EVM auth-capture collect and lifecycle settle paths, matching the behavior already present in the avm, casper, cardano, hedera, tvm, and xrpl mechanisms. Settle failures previously returned only `errorReason`, so the diagnostic detail (e.g. the underlying Solana simulation error) was dropped even though `/verify` returned it. ([#3119](https://github.com/x402-foundation/x402/pull/3119)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [7abd80f](https://github.com/x402-foundation/x402/commit/7abd80f): Call scheme `settleOnCancel` even when no before-handler settle has completed, passing the completed `settledPhases` so the scheme decides. A failure-path receipt includes a cancel settle only when a before-handler settlement exists; otherwise it echoes that settlement or is omitted, and MCP rethrows the handler error when there is no failure receipt. SVM `upto` and auth-capture `settleOnCancel` return nothing unless the before-handler settle already completed. ([#3993](https://github.com/x402-foundation/x402/pull/3993)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [b5ee357](https://github.com/x402-foundation/x402/commit/b5ee357): Warn (once per network) when gas sponsoring is advertised but the client cannot read the chain, instead of silently skipping the sponsored permit/approval; document that `rpcUrl` or a reading signer is required for sponsored Permit2 payments. ([#3459](https://github.com/x402-foundation/x402/pull/3459)) - Thanks [@GigaHierz](https://github.com/GigaHierz) and [@claude](https://github.com/claude)!
- [8065278](https://github.com/x402-foundation/x402/commit/8065278): Depend on zod ^4.6.6 so GHSA-mrhx-c7xc-m3w5 (CVE-2023-54404) is fixed. There is no patched zod 3.x. `PaymentRequired` `accepts`, the legacy `x402Response` and discovered-resource `accepts` arrays, legacy discovery `items`, legacy supported `kinds`, and SIWX `resources` now reject more than 1024 entries. Inferred payment object types are unchanged. The re-exported `z`, schema classes, and `parsePaymentRequired` / `parsePaymentRequirements` / `parsePaymentPayload` results are zod 4. Code that passed those schemas into a zod 3 API, or read `ZodError.errors`, needs zod 4 (use `.issues`). Legacy `processPriceToAtomicAmount` error text now uses zod 4 issue messages, for example "expected number to be >=0.0001". ([#3983](https://github.com/x402-foundation/x402/pull/3983)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.28.0

### Minor Changes

- [dd89698](https://github.com/x402-foundation/x402/commit/dd89698): Add Arc mainnet (chain ID 5042) and Arc Testnet (chain ID 5042002) with native USDC as the default stablecoin ([#3590](https://github.com/x402-foundation/x402/pull/3590)) - Thanks [@NotMcAfee](https://github.com/NotMcAfee)!

### Patch Changes

- [a9955ae](https://github.com/x402-foundation/x402/commit/a9955ae): Add Monad testnet USDC (`0x534b2f3A21130d7a60830c2Df862319e593943A3`, EIP-3009) as the default asset for `eip155:10143` so `"$0.10"` dollar-string pricing resolves on Monad testnet. Register v1 network name `monad-testnet`. ([#3570](https://github.com/x402-foundation/x402/pull/3570)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
  - @x402/core@2.28.0

## 2.27.0

### Minor Changes

- Updated dependencies [5d3a2b2](https://github.com/x402-foundation/x402/commit/5d3a2b2)
  - @x402/core@2.27.0

### Patch Changes

- [59f1347](https://github.com/x402-foundation/x402/commit/59f1347): `getEvmChainId` now requires a bare decimal CAIP-2 reference (`eip155:<digits>`). It used to call `parseInt`, which stops at the first non-digit, so `eip155:0x2105` resolved to chain ID `0` and `eip155:8453abc` to `8453` instead of being rejected — and that chain ID is signed into the EIP-712 domain for Permit2, EIP-3009 and batch-settlement. Chain IDs beyond `Number.MAX_SAFE_INTEGER` are now rejected instead of silently rounded. The Go and Python SDKs already reject all of these. ([#3521](https://github.com/x402-foundation/x402/pull/3521)) - Thanks [@HereForTheTechNFT](https://github.com/HereForTheTechNFT)!

## 2.26.0

### Minor Changes

- [c10d3bb](https://github.com/x402-foundation/x402/commit/c10d3bb): EVM facilitators now cache a positive asset-contract check for 15 minutes instead of issuing a fresh eth_getCode on the payment token for every payment. Only positive results are cached, so a token observed mid-deployment still recovers on the next request. The cache is keyed by network and asset so entries cannot collide across chains. ([#3363](https://github.com/x402-foundation/x402/pull/3363)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [76fe973](https://github.com/x402-foundation/x402/commit/76fe973): Pass the resolved atomic `spendControls` cap to every scheme on `PaymentPayloadContext.maxAmountPerPayment` (omitted when uncapped) so capital-locking schemes can reuse client policy without re-resolving it. Batch-settlement EVM servers always announce `extra.minDeposit` (default `10 × amount`, optional per-route override via `accepts.extra.minDeposit`). Clients size deposits from the hint when valid, clamped to that cap × `depositMultiplier` when a spend cap is set. Uncapped payments (`spendControls: false` or no per-asset cap) also leave deposits uncapped. Older 402s fall back to `depositMultiplier` for sizing. Servers may opt in to SDK enforcement via `enforceMinDeposit: true` (default off; facilitator never enforces). Export `invalid_batch_settlement_evm_deposit_below_min_deposit` for custom server enforcement. ([#3372](https://github.com/x402-foundation/x402/pull/3372)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- Updated dependencies [76fe973](https://github.com/x402-foundation/x402/commit/76fe973)
  - @x402/core@2.26.0

### Patch Changes

- [4fb5d07](https://github.com/x402-foundation/x402/commit/4fb5d07): Add Celo mainnet USDT (`0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e`) and USAT (`0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771`), both EIP-3009, as default assets for `eip155:42220`, so `"$0.10 USDT"` and `"$0.10 USAT"` resolve on Celo. Bare `"$0.10"` still resolves to USDC. ([#3457](https://github.com/x402-foundation/x402/pull/3457)) - Thanks [@GigaHierz](https://github.com/GigaHierz)!
- [20e525c](https://github.com/x402-foundation/x402/commit/20e525c): EVM exact settle's ERC-6492 branch now reads payer deployment from the verify it already awaited rather than issuing a second eth_getCode. Both reads happen within one settle call and before any deploy transaction, so this is not the post-deploy re-read that races RPC state propagation. ([#3365](https://github.com/x402-foundation/x402/pull/3365)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.25.0

### Minor Changes

- Updated dependencies [1bc2ae8](https://github.com/x402-foundation/x402/commit/1bc2ae8)
- Updated dependencies [299b9bc](https://github.com/x402-foundation/x402/commit/299b9bc)
- Updated dependencies [bbcb974](https://github.com/x402-foundation/x402/commit/bbcb974)
  - @x402/core@2.25.0

### Patch Changes

- Update commerce-payments v1.1 auth-capture deployment addresses (AuthCaptureEscrow, EIP-3009 token collector, Permit2 token collector, and OperatorRefundCollector) to the current canonical CREATE2 set on Base. v1.0 addresses are unchanged; default exports still point at v1.1.

## 2.24.0

### Minor Changes

- [121c98f](https://github.com/x402-foundation/x402/commit/121c98f): Add Ethereum mainnet (eip155:1) and Avalanche C-Chain (eip155:43114) native USDC as the default stablecoin ([#3241](https://github.com/x402-foundation/x402/pull/3241)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- [6557149](https://github.com/x402-foundation/x402/commit/6557149): Add Sei mainnet (chain ID 1329) and Sei Testnet (chain ID 1328) with native USDC as the default stablecoin ([#3227](https://github.com/x402-foundation/x402/pull/3227)) - Thanks [@alexander-sei](https://github.com/alexander-sei)!
- [44f6b17](https://github.com/x402-foundation/x402/commit/44f6b17): Align the EVM auth-capture **client** with the v1.1 spec: commerce-payments deployment selection via optional `extra.authCaptureEscrow` (v1.1 default), salt binding when `extra.receiverAuthorizer` or `extra.policy` is non-zero, and v1.0/v1.1 canonical addresses in `@x402/evm/auth-capture/client`. **Breaking (client):** the default commerce-payments deployment is now v1.1 (escrow + token collectors), so PaymentInfo hashes and signatures differ from the previous v1.0-only client unless the server sets `extra.authCaptureEscrow` to the v1.0 escrow. When `extra.receiverAuthorizer` or `extra.policy` is non-zero, collect payloads also include `saltNonce` alongside the derived `salt` (salt binding). ([#3283](https://github.com/x402-foundation/x402/pull/3283)) - Thanks [@phdargen](https://github.com/phdargen)!
- [bb46ffc](https://github.com/x402-foundation/x402/commit/bb46ffc): Declare `upfront` payment flow support on EVM `exact` server schemes. `authorization` remains the default; servers opt in per route via `accepts.extra.paymentFlow`. ([#3240](https://github.com/x402-foundation/x402/pull/3240)) - Thanks [@phdargen](https://github.com/phdargen)!

### Patch Changes

- [f41d9be](https://github.com/x402-foundation/x402/commit/f41d9be): Stop persisting untrusted batch-settlement `channelState` from PAYMENT-RESPONSE. Successful payment responses update local storage from previous state plus capped `chargedAmount` and any client-signed deposit, except when a present extra `chargedCumulativeAmount` does not equal that next cumulative — then the charge write is skipped. Onchain snapshot diffs and a missing extra cumulative do not block the write. Refunds cap the signed amount to the locally refundable balance. Failed settlements leave local state unchanged. A disagreeing server is handled by existing corrective recovery. ([#3251](https://github.com/x402-foundation/x402/pull/3251)) - Thanks [@phdargen](https://github.com/phdargen)!
  - @x402/core@2.24.0

## 2.23.0

### Minor Changes

- [4f58723](https://github.com/x402-foundation/x402/commit/4f58723): Normalize default assets into `DEFAULT_ASSETS` + `getDefaultAsset` / `findDefaultAsset`, and add client `spendControls`: by default only recognized pegged assets are allowed with a `$1` USD cap; opt into other tokens via `allowedAssets` (list with optional integer atomic `maxAmountPerPayment`, or `true` to allow any); pass `spendControls: false` to disable all spend controls. A non-integer per-asset cap is a config error; a non-integer 402 amount on that path is dropped. `$` settlement overrides throw when `getAssetDecimals` is unknown instead of guessing 6 decimals. Replace `DEFAULT_STABLECOINS` / `USDC_CONFIG` / `DEFAULT_ASSET_BY_NETWORK` with `DEFAULT_ASSETS` (list per network). `getAssetDecimals` is asset-aware. Register helpers scope v1 networks to `config.networks`. ([#3124](https://github.com/x402-foundation/x402/pull/3124)) - Thanks [@phdargen](https://github.com/phdargen)!
- [6dba93e](https://github.com/x402-foundation/x402/commit/6dba93e): Add a `settlement_pending` error reason for the `exact`, `upto`, and `batch-settlement` EVM schemes. Previously, a receipt-wait failure after a settlement transaction broadcast (e.g. an RPC error or timeout) was reported as a terminal settlement failure, even though the transaction may still confirm on chain — callers relying on the old terminal error reason for this case should switch to handling `settlement_pending`. The EIP-3009 and Permit2 facilitator settle paths (shared by `exact` and `upto`), and the `batch-settlement` settle/claim/deposit/refund actions, now catch `waitForTransactionReceipt` failures and return `settlement_pending` with the broadcast transaction hash and network, so callers can reconcile on chain before deciding whether to retry. Settle now also validates the broadcast transaction hash before waiting on it, so a signer that reports success without a usable hash fails terminally rather than reporting `settlement_pending` without a hash to reconcile against. An ERC-20-approval-gas-sponsoring extension signer that fails to broadcast a valid settlement transaction hash for `exact`/`upto` Permit2 settlement now reports `erc20_approval_broadcast_failed` (previously the internal-only sentinel `erc20_approval_tx_failed` could leak through as the error reason). `upto` settle responses now report `amount` only when settlement succeeded, matching the Go and Python SDKs. `toFacilitatorEvmSigner` accepts a `confirmationTimeoutMs` option (default `180_000`, matching viem's own default) bounding every receipt wait the returned signer performs. Facilitators deployed behind a platform request deadline (serverless functions, gateway timeouts) should set it a few seconds below that deadline; otherwise the default wait outlives the platform limit, the process is killed mid-wait, and the caller receives a 5xx with no transaction hash instead of `settlement_pending` with a hash to reconcile against. ([#3083](https://github.com/x402-foundation/x402/pull/3083)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe) and [@ethanoroshiba](https://github.com/ethanoroshiba), [@claude](https://github.com/claude), [@cursoragent](https://github.com/cursoragent)!
- [656437e](https://github.com/x402-foundation/x402/commit/656437e): Keep public `Money` as `string | number`, but parse and convert internally as decimal strings only. `parseMoney` / `parseMoneyString` return the extracted decimal substring; `MoneyParser` amount is `string | number` (`parsePrice` always passes a string). `convertToTokenAmount` pads/truncates toward zero including to `"0"` instead of throwing on dust. ([#3154](https://github.com/x402-foundation/x402/pull/3154)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [79b6259](https://github.com/x402-foundation/x402/commit/79b6259)
- Updated dependencies [4f58723](https://github.com/x402-foundation/x402/commit/4f58723)
- Updated dependencies [ab1a31a](https://github.com/x402-foundation/x402/commit/ab1a31a)
- Updated dependencies [c2612d3](https://github.com/x402-foundation/x402/commit/c2612d3)
- Updated dependencies [656437e](https://github.com/x402-foundation/x402/commit/656437e)
  - @x402/core@2.23.0

## 2.22.0

### Minor Changes

- [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e): Require ATM-keyed `paymentFlows` (and `defaultAssetTransferMethod`) on every `SchemeNetworkServer`. Core resolves ATM/flow from the table, rejects unsupported combinations, and always signals non-`authorization` `paymentFlow` on the 402 wire. All schemes currently declare `authorization` only. ([#3053](https://github.com/x402-foundation/x402/pull/3053)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [37412e7](https://github.com/x402-foundation/x402/commit/37412e7)
- Updated dependencies [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e)
- Updated dependencies [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e)
- Updated dependencies [1601942](https://github.com/x402-foundation/x402/commit/1601942)
  - @x402/core@2.22.0

## 2.21.0

### Minor Changes

- [242d6e9](https://github.com/x402-foundation/x402/commit/242d6e9): Add Celo mainnet (chain ID 42220) and Celo Sepolia (chain ID 11142220) support with USDC as the default stablecoin ([#3025](https://github.com/x402-foundation/x402/pull/3025)) - Thanks [@GigaHierz](https://github.com/GigaHierz) and [@claude](https://github.com/claude)!
- [db9dabd](https://github.com/x402-foundation/x402/commit/db9dabd): Add Flare mainnet (chain ID 14) support with USD₮0 as the default stablecoin ([#3031](https://github.com/x402-foundation/x402/pull/3031)) - Thanks [@whawk46](https://github.com/whawk46)!
- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [e335d4f](https://github.com/x402-foundation/x402/commit/e335d4f)
- Updated dependencies [183b270](https://github.com/x402-foundation/x402/commit/183b270)
- Updated dependencies [ee1b148](https://github.com/x402-foundation/x402/commit/ee1b148)
- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [5192e50](https://github.com/x402-foundation/x402/commit/5192e50)
  - @x402/core@2.21.0

### Patch Changes

- [dea7937](https://github.com/x402-foundation/x402/commit/dea7937): Verified the Transfer event in the post-settle receipt for exact/eip3009 settle, matching the defensive event-shape check already performed by @x402/evm batch-settlement and @x402/stellar exact. Added ErrTransferEventMismatch (`invalid_exact_evm_transfer_event_mismatch`) so a successful tx that emitted no matching Transfer is no longer reported as a successful settlement. ([#2385](https://github.com/x402-foundation/x402/pull/2385)) - Thanks [@Mameta29](https://github.com/Mameta29) and [@phdargen](https://github.com/phdargen)!

## 2.20.0

### Minor Changes

- Updated dependencies [4453a92](https://github.com/x402-foundation/x402/commit/4453a92)
  - @x402/core@2.20.0
- [e5c5051](https://github.com/x402-foundation/x402/commit/e5c5051): Fixed `batch-settlement` throwing `No default asset configured for network …` on EVM networks outside `DEFAULT_STABLECOINS` when the caller supplies an explicit `amount` + `asset`. Asset metadata now flows through `parsePrice`/the caller instead of being re-derived from the registry in `enhancePaymentRequirements`, `createChannelManager` accepts an optional explicit token, and `defaultMoneyConversion` sets `assetTransferMethod` for permit2 tokens (matching the `exact` scheme). ([#2924](https://github.com/x402-foundation/x402/pull/2924)) - Thanks [@fretchen](https://github.com/fretchen)!

## 2.19.0

### Minor Changes

- Updated dependencies [c72cfee](https://github.com/x402-foundation/x402/commit/c72cfee)
  - @x402/core@2.19.0

### Patch Changes

- [c72cfee](https://github.com/x402-foundation/x402/commit/c72cfee): Fix an unauthenticated path-traversal and pre-verification channel-mutation issue in the batch-settlement server scheme. The untrusted `channelId` from an incoming payload previously reached the file-storage path builder (only lowercased) and reserved/wrote channel state before the voucher signature was verified, so a crafted `channelId` could escape `{root}/server/` and mutate or create arbitrary channel files. Channel ids are now validated to canonical `bytes32` form before any read, lock, write, or delete across file, in-memory, and Redis storage (server and client), and file paths are asserted to stay within the storage root. Verification is now two-phase: `handleBeforeVerify` is read-only and binds the claimed `channelId` to its `channelConfig` and network before touching storage, while the reservation, cumulative re-check, and persist happen in a single atomic `updateChannel` in `handleAfterVerify`. Invalid signatures, failed facilitator results, malformed ids, and transport errors now perform zero storage mutation. Storage failures and missing reservation context fail verification closed, and later after-verify aborts clear matching committed reservations. Corrective payment-required enrichment soft-fails when the claimed id fails binding instead of throwing from storage. Valid channel ids round-trip unchanged, so on-disk filenames and record bytes are identical; in-memory and Redis keys use the same lowercased canonical form. ([#2863](https://github.com/x402-foundation/x402/pull/2863)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.18.0

### Minor Changes

- Updated dependencies [a3ad102](https://github.com/x402-foundation/x402/commit/a3ad102)
  - @x402/core@2.18.0

### Patch Changes

- [d9bd02d](https://github.com/x402-foundation/x402/commit/d9bd02d): Add Igra mainnet (eip155:38833) default stablecoin USDC via Permit2 ([#2800](https://github.com/x402-foundation/x402/pull/2800)) - Thanks [@emdin](https://github.com/emdin)!
- [0486033](https://github.com/x402-foundation/x402/commit/0486033): Align the exact EVM authorization-value-mismatch error code across SDKs. The `@x402/evm` facilitator now emits the spec-documented `invalid_exact_evm_payload_authorization_value_mismatch` reason when an authorization value does not match the required amount, matching the Go facilitator (the previous `invalid_exact_evm_authorization_value` string was not in the spec error registry). The legacy `x402` `ErrorReasons` enum now accepts this reason so responses from the Python/Go facilitators no longer fail TypeScript schema validation. ([#2744](https://github.com/x402-foundation/x402/pull/2744)) - Thanks [@DrVelvetFog](https://github.com/DrVelvetFog)!

## 2.17.0

### Minor Changes

- [266b19d](https://github.com/x402-foundation/x402/commit/266b19d): Declares `receiverAuthorizer` in facilitator supported as optional. If a facilitator opts in to provide `receiverAuthorizer`, servers may delegate to it. Otherwise, they must provide their own. ([#2700](https://github.com/x402-foundation/x402/pull/2700)) - Thanks [@phdargen](https://github.com/phdargen)!
- Made the batch-settlement facilitator `authorizerSigner` optional. A facilitator that omits it no longer advertises a `receiverAuthorizer` in `/supported` and requires servers to supply their own claim/refund authorizer signatures, returning `invalid_batch_settlement_evm_authorizer_not_configured` when one is missing. The batch-settlement server scheme now also implements `validateFacilitatorSupport`, so a server configured without a `receiverAuthorizerSigner` (intending to delegate) fails fast during `initialize()` when the facilitator does not advertise a usable `receiverAuthorizer`, instead of only failing lazily on the first request.
- [4cba262](https://github.com/x402-foundation/x402/commit/4cba262): Expanded wallet compatibility so payments verify and settle consistently across plain EOAs, deployed smart accounts (ERC-4337 / ERC-7579), counterfactual ERC-6492 wallets, and ERC-7702-delegated EOAs. Pre-verification now mirrors on-chain signature checking, so a payment that passes `verify` is the same one that succeeds at `settle`. Added counterfactual ERC-6492 support to the `exact` and `batch-settlement` flows — the wallet is deployed and its signature validated together during `verify` — gated by a new `eip6492AllowedFactories` allowlist you set on the facilitator scheme config. Also added a wallet-compatibility guide documenting which wallet and scheme combinations are supported. ([#2658](https://github.com/x402-foundation/x402/pull/2658)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe) and [@cursoragent](https://github.com/cursoragent)!
- Updated dependencies [266b19d](https://github.com/x402-foundation/x402/commit/266b19d)
  - @x402/core@2.17.0

## 2.16.0

### Minor Changes

- Updated dependencies [59ac597](https://github.com/x402-foundation/x402/commit/59ac597)
  - @x402/core@2.16.0

## 2.15.0

### Minor Changes

- [238fac4](https://github.com/x402-foundation/x402/commit/238fac4): Add Mezo mainnet (chain ID 31612) support with mUSD as the default stablecoin ([#2590](https://github.com/x402-foundation/x402/pull/2590)) - Thanks [@ryanRfox](https://github.com/ryanRfox)!
- [5304005](https://github.com/x402-foundation/x402/commit/5304005): Add XDC Network mainnet (chain ID 50) and Apothem testnet (chain ID 51) support with USDC as the default stablecoin ([#2597](https://github.com/x402-foundation/x402/pull/2597)) - Thanks [@AnilChinchawale](https://github.com/AnilChinchawale)!
- [6acb8fc](https://github.com/x402-foundation/x402/commit/6acb8fc): Added calldataSuffix support for builder-code extension ([#2329](https://github.com/x402-foundation/x402/pull/2329)) - Thanks [@0xClouds](https://github.com/0xClouds) and [@pk-coinbase](https://github.com/pk-coinbase), [@phdargen](https://github.com/phdargen)!
- Updated dependencies [bfa580e](https://github.com/x402-foundation/x402/commit/bfa580e)
- Updated dependencies [3a60816](https://github.com/x402-foundation/x402/commit/3a60816)
- Updated dependencies [7539e93](https://github.com/x402-foundation/x402/commit/7539e93)
  - @x402/core@2.15.0

### Patch Changes

- [c4420b7](https://github.com/x402-foundation/x402/commit/c4420b7): Fixed a bug where EVM facilitator verify accepted payments whose asset address was an EOA. Calling any function on an EOA via `eth_call` silently returns empty data without reverting, causing on-chain simulation to pass and the subsequent settlement to land as a no-op with no `Transfer` event emitted. The fix checks `eth_getCode` on the asset address early in `verifyEIP3009`, `verifyPermit2`, and `verifyUptoPermit2`; any address with no bytecode is rejected with `asset_not_deployed_contract`. ([#2554](https://github.com/x402-foundation/x402/pull/2554)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe)!
- [f4c532e](https://github.com/x402-foundation/x402/commit/f4c532e): Set EVM authorization `validAfter` to 0 to reduce onchain timing failures when payloads are queued or block timestamps lag behind client clocks ([#2601](https://github.com/x402-foundation/x402/pull/2601)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.14.0

### Minor Changes

- 10e59e1: Add auth-capture client scheme for detecting and signing payment payloads
- 51f889b: **[Breaking for facilitator implementers using ERC-4337 smart wallet deployment]** Fixed ERC-6492 factory call injection vulnerability in EVM exact settlement (v1 and v2) and simplified the configuration API. The `deployERC4337WithEIP6492` boolean has been removed; `eip6492AllowedFactories?: string[]` is now the sole gate for enabling smart wallet deployment. Settlement deploys an undeployed smart wallet if and only if its factory address is present in `eip6492AllowedFactories` (case-insensitive). An empty or omitted list disables the feature entirely and rejects factory deployment calls with `eip6492_factory_not_allowed`. Facilitators previously using `deployERC4337WithEIP6492: true` must remove that field and populate `eip6492AllowedFactories` with every factory address they trust.
- d4bdfa7: Clarify exact EVM channel asset semantics and align voucher asset selection with the transfer method.
- Updated dependencies [be788e0]
- Updated dependencies [0af31dd]
  - @x402/core@2.14.0

## 2.13.0

### Minor Changes

- 114b6b1: Add HPP mainnet (chain ID 190415) and HPP Sepolia (chain ID 181228) support with USDC.e (Bridged USDC) as the default stablecoin
- 581e55e: Add ADI Chain (chain ID 36900) support with USDC.e as the default stablecoin
- 3ba5d2e: add optional batch-settlement client/file-storage and server/file-storage (and server/redis-storage) exports to avoid pulling Node-fs/Redis helpers into default bundles
- a242149: unwrap ERC-6492 signatures for exact/upto permit2 flows and batch-settlement
- abbd40e: Added checks for 0 amount to settle/refund for batch-settlement
- Updated dependencies [ad08a9a]
- Updated dependencies [5fca9f3]
- Updated dependencies [95f2094]
- Updated dependencies [49ea054]
  - @x402/core@2.13.0

## 2.12.0

### Minor Changes

- 45d7d19: Implemented batch-settlement mechanism
- e7150b3: Add Radius Network (chain ID 723487) and Radius Testnet (chain ID 72344) support with SBC as the default stablecoin
- ee7c156: chore: tighten viem dependency floor to ^2.48.11

  Raises the viem floor in every `@x402/*` package.json that lists viem as a direct dep so future `pnpm install` re-resolutions cannot regress below this version. Fixes the incomplete tightening from #2013.

- Updated dependencies [608034f]
- Updated dependencies [d235050]
- Updated dependencies [45d7d19]
  - @x402/core@2.12.0

## 2.11.0

### Minor Changes

- 032295b: fix(paywall): use dynamic token decimals instead of hardcoding 6

  The EVM paywall no longer assumes all tokens have 6 decimal places. Server-side amount conversion in `evmPaywall.generateHtml`:

  - Resolves the token's decimal precision via a new `getDefaultTokenDecimals` helper that looks up the network in `@x402/evm`'s `DEFAULT_STABLECOINS` registry — the same source the scheme `getAssetDecimals` methods read from and the inline scheme dispatch in `@x402/core`'s `x402ResourceServer` uses. Falls back to 6 (USDC default) when the network is unknown.
  - Replaces the lossy `parseFloat(amount) / 10**decimals` math with `Number(formatUnits(BigInt(amount), decimals))`, preserving precision through the atomic-to-display conversion.

  `@x402/evm` now publicly re-exports `DEFAULT_STABLECOINS` from `./shared/defaultAssets` so consumers can read the canonical default-asset registry directly.

### Patch Changes

- dc04108: Fixed a bug affecting USD prices with 7+ decimal places of precision (e.g. `$0.0000001` or smaller).
- Updated dependencies [a051f48]
- Updated dependencies [dc04108]
  - @x402/core@2.11.0

## 2.10.0

### Minor Changes

- 9424291: chore: bump viem lockfile to 2.47.12

  Updates the resolved viem version across all direct dependencies, adding chain definitions for Mezo Testnet, MegaETH, Stable, and Stable Testnet that were missing from previously locked versions.

  - @x402/core@2.10.0

## 2.9.0

### Minor Changes

- 8c80edd: Add Polygon mainnet (chain ID 137) support with USDC as the default stablecoin
- bbe45f5: Add Stable mainnet (chain ID 988) support with USDT0 as the default stablecoin
- bff876d: Add Stable testnet (chain ID 2201) support with USDT0 as the default stablecoin
- 2250cae: Migrated project from coinbase/x402 to x402-foundation/x402 organization
- d352574: Add upto payment scheme TypeScript SDK with client, facilitator, and server support for permit2-based "up to" payments on EVM chains.

### Patch Changes

- 9f52f9c: Add Arbitrum One (chain ID 42161) and Arbitrum Sepolid (chain ID 421614) support with USDC as the default stablecoin
- 011e680: Add Mezo Testnet (chain ID 31611) support with mUSD as the default stablecoin
- ad2658a: Updated x402UptoPermit2Proxy canonical address to 0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002, deployed with deterministic bytecode for reproducible cross-chain CREATE2 addresses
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

- 8b731cb: Replaced `sendRawApprovalAndSettle` with a generic `sendTransactions` signer method that accepts an array of pre-signed serialized transactions or unsigned call intents. The signer owns execution strategy (sequential, batched, or atomic bundling). Closed fail-open verification paths, aligned Permit2 amount check to exact match, and added `signerForNetwork` to the extensions package.

### Patch Changes

- d8e9f3f: Added simulation to permit2 verify and (optional) settle
- 1a6e08b: Simulate transaction in verify and (optional) settle; Added multicall utility for efficient rpc calls; Fixed undeployed smart wallet handling to prevent facilitator grieving and account for implementation dependent verifyTypedData
- Updated dependencies [8931cb3]
  - @x402/core@2.7.0

## 2.6.0

### Minor Changes

- f431337: Added assetTransferMethod and supportsEip2612 flag to defaultAssets
- Updated dependencies [f41baed]
- Updated dependencies [aeef1bf]
- Updated dependencies [2564781]
- Updated dependencies [b341973]
- Updated dependencies [29fe09a]
  - @x402/core@2.6.0

## 2.5.0

### Minor Changes

- 7fe268f: Implemented the erc20 approval gas sponsorship extension
- 33a9cab: Update Permit2 witness struct (remove extra field), contract addresses, and error names for post-audit x402 proxy contracts on Base Sepolia

### Patch Changes

- 55a4396: Separated v1 legacy network name resolution from v2 CAIP-2 resolution; getEvmChainId now only accepts eip155:CHAIN_ID format, v1 code uses getEvmChainIdV1 from v1/index
- Updated dependencies [96a9db0]
- Updated dependencies [7fe268f]
- Updated dependencies [1ab1c86]
- Updated dependencies [d0a2b11]
- Updated dependencies
  - @x402/core@2.5.0
  - @x402/extensions@2.5.0

## 2.4.0

### Minor Changes

- 018181b: Implement EIP-2612 gasless Permit2 approval extension

  - Implemented EIP-2612 gas sponsoring for the exact EVM scheme — clients automatically sign EIP-2612 permits when Permit2 allowance is insufficient, and facilitators route to `settleWithPermit` when the extension is present

### Patch Changes

- Updated dependencies [57a5488]
- Updated dependencies [018181b]
- Updated dependencies [3fb55d7]
  - @x402/core@2.4.0
  - @x402/extensions@2.4.0

## 2.3.1

### Patch Changes

- 0c6064d: Add MegaETH mainnet (chain ID 4326) support with USDM as the default stablecoin
- Updated dependencies [9ec9f15]
  - @x402/core@2.3.1

## 2.3.0

### Minor Changes

- 51b8445: Bumped @x402/core dependency to 2.3.0
- 51b8445: Upgraded exact evm to support permit2 payments

### Patch Changes

- adb1b55: Improved error messages for insufficient funds. The `invalidMessage` field now includes the required amount, available balance, asset denomination, and actionable guidance when payment fails due to insufficient funds.
- Updated dependencies [51b8445]
- Updated dependencies [51b8445]
  - @x402/core@2.3.0

## 2.0.0

- Implements x402 2.0.0 for the TypeScript SDK.

## 1.0.0

- Implements x402 1.0.0 for the TypeScript SDK.
