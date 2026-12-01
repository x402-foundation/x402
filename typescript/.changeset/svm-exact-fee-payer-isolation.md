---
"@x402/svm": patch
---

Fixed exact SVM verification accepting transactions that list the facilitator fee payer in a protocol instruction. A compiled Solana message gives every instruction that lists the fee payer its signer privilege, so the v2 static path now rejects the fee payer in any ComputeBudget, `TransferChecked` or Memo instruction (for example as an extra multisig signer on the transfer), and the x402 v1 scheme rejects it in every instruction, including its optional Lighthouse and Memo instructions. Both return `invalid_exact_svm_payload_transaction_fee_payer_transferring_funds`.
