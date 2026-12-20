/**
 * A sponsored x402 payment group whose payment is signed by a native Falcon-1024 (post-quantum) Algorand account.
 *
 * Built with algosdk 3.9 (`addressWithSignersFromRawFalcon1024Signer`) and @algorandfoundation/falcon-wasm 1.0.1
 * from a fixed, public test seed (32 x 0x2a). It matches `buildPaymentGroup` in facilitator.test.ts: testnet genesis,
 * rounds 1000-2000, USDC testnet ASA, PAY_TO, amount 1000, and the FACIL_KEY fee payer (fee 2000). The signed
 * payment carries its signature in the `pqsig` field, which algokit-utils' SignedTransaction decoder does not model.
 */
export const FALCON_PAYER_ADDRESS = "SAYBEPDN7CVZXPSG4LU26JJHFSXH4EGD3DGE3344TAW54XAGLZ6EZTFW6I";
export const FALCON_FEE_PAYER_ADDRESS =
  "XR2O4XPXMYHED2V3VCGKXKXXOTAHMV3FCQ7TZEW3P5ZCNXUPTIXWJRQWUQ";

/** Unsigned fee payer transaction (base64 msgpack). */
export const FALCON_GROUP_FEE_PAYER_TXN =
  "iaNmZWXNB9CiZnbNA+ijZ2VurHRlc3RuZXQtdjEuMKJnaMQgSGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiKjZ3Jw" +
  "xCBEVLktFcmVF3DdcOWv3QbtVarmspWb6riN/G/9WxF6ZaJsds0H0KNyY3bEILx07l33Zg5B6ruojKuq93TAdldlFD88ktt/" +
  "cibej5ovo3NuZMQgvHTuXfdmDkHqu6iMq6r3dMB2V2UUPzyS239yJt6Pmi+kdHlwZaNwYXk=";

/** Falcon-1024-signed asset transfer (base64 msgpack signed transaction with a `pqsig` field). */
export const FALCON_GROUP_SIGNED_PAYMENT =
  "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";
