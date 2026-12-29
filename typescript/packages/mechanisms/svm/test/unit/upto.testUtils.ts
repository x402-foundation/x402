import { SOLANA_DEVNET_CAIP2 } from "../../src/constants";
import { USDC_DEVNET_ADDRESS } from "../../src/defaultAssets";
import { getPaymentChannelsTreasuryOwner } from "../../src/payment-channels/onchain";
import { settlementAtaReader } from "./helpers/tokenAccount";

/** Default `maxTimeoutSeconds` used by upto fixtures across `upto.facilitator.test.ts` and `upto.pendingSettlement.test.ts`. */
export const MAX_TIMEOUT_SECONDS = 300;

/** Computes a voucher's `expiresAt` challenge deadline relative to now. */
export function challengeExpiresAt(maxTimeoutSeconds = MAX_TIMEOUT_SECONDS): number {
  return Math.floor(Date.now() / 1000) + maxTimeoutSeconds;
}

/**
 * Account reader serving usable devnet USDC accounts for a deposit's payer,
 * `payTo` and treasury, and nothing at any other address.
 *
 * @param payer - Channel payer
 * @param payTo - Payout recipient
 * @returns An async account reader
 */
export function depositAtaReader(payer: string, payTo: string) {
  return settlementAtaReader({
    mint: USDC_DEVNET_ADDRESS,
    owners: () => [payer, payTo, getPaymentChannelsTreasuryOwner(SOLANA_DEVNET_CAIP2)],
    fallback: null,
  });
}
