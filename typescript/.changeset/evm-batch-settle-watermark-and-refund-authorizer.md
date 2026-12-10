---
"@x402/evm": patch
---

EVM batch-settlement voucher settle requires the verify context. The charge commits only when the stored watermark still matches the verified `chargedCumulativeAmount`. A repeated settle aborts with `invalid_batch_settlement_evm_channel_busy`. A watermark that moved after verify aborts with `invalid_batch_settlement_evm_cumulative_amount_mismatch`. The channel is not charged twice. Channel-manager refunds include the channel `receiverAuthorizer` in the facilitator payment requirements. A delegated refund then passes channel validation.
