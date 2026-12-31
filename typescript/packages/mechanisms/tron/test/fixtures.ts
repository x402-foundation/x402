import { TronWeb } from "tronweb";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
export const payer = TronWeb.address.fromHex("41" + "11".repeat(20));
export const payTo = TronWeb.address.fromHex("41" + "44".repeat(20));
export const signature = ("0x" +
  "01".padStart(64, "0") +
  "01".padStart(64, "0") +
  "1b") as `0x${string}`;
export const requirements: PaymentRequirements = {
  scheme: "exact",
  network: "tron:3448148188",
  asset: "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
  amount: "1000",
  payTo,
  maxTimeoutSeconds: 60,
  extra: { assetTransferMethod: "permit2" },
};
export function tipPayload(): PaymentPayload {
  const accepted = {
    ...requirements,
    extra: { assetTransferMethod: "tip3009", name: "Example", version: "1" },
  };
  return {
    x402Version: 2,
    accepted,
    payload: {
      signature,
      authorization: {
        from: "0x" + "11".repeat(20),
        to: "0x" + "44".repeat(20),
        value: "1000",
        validAfter: "0",
        validBefore: String(Math.floor(Date.now() / 1000) + 60),
        nonce: "0x" + "01".repeat(32),
      },
    },
  };
}
