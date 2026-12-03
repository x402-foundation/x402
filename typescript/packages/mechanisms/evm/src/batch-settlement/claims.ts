import type { Network } from "@x402/core/types";
import type { BatchSettlementVoucherClaim } from "./types";
import { computeChannelId } from "./utils";
import type { Channel, ChannelStorage } from "./storage/channel";

export type SelectClaimableVouchersOptions = {
  now?: number;
  idleSecs?: number;
};

/**
 * Collects vouchers that are eligible for onchain claiming.
 *
 * A voucher is claimable when its `chargedCumulativeAmount` exceeds what has
 * already been claimed onchain and the channel still holds unclaimed balance.
 * The claim is capped at the stored balance, since the contract rejects a claim
 * above it. An optional idle filter skips sessions that received a request
 * within the last `idleSecs` seconds, except channels with a pending timed
 * withdrawal: those vouchers must land before `finalizeWithdraw` or they become
 * unclaimable. Input order is preserved.
 *
 * @param channels - Channel records to inspect.
 * @param opts - Optional wall-clock and idle filter.
 * @returns Claimable voucher payloads.
 */
export function selectClaimableVouchers(
  channels: Channel[],
  opts?: SelectClaimableVouchersOptions,
): BatchSettlementVoucherClaim[] {
  const now = opts?.now ?? Date.now();
  const claims: BatchSettlementVoucherClaim[] = [];

  for (const c of channels) {
    const charged = BigInt(c.chargedCumulativeAmount);
    const claimed = BigInt(c.totalClaimed);
    const balance = BigInt(c.balance);
    if (charged <= claimed || balance <= claimed) {
      continue;
    }
    if (opts?.idleSecs !== undefined && !(c.withdrawRequestedAt > 0)) {
      const idleMs = now - c.lastRequestTimestamp;
      if (idleMs < opts.idleSecs * 1000) {
        continue;
      }
    }
    claims.push({
      voucher: {
        channel: c.channelConfig,
        maxClaimableAmount: c.signedMaxClaimable,
      },
      signature: c.signature as `0x${string}`,
      totalClaimed: (charged < balance ? charged : balance).toString(),
    });
  }

  return claims;
}

/**
 * Updates session records after a successful claim so claim selection no longer
 * returns already-claimed vouchers.
 *
 * The callback is authoritative: it re-checks row presence and the claimed
 * watermark, so a claim that did not advance `totalClaimed` costs one no-op
 * update rather than a pre-read on every claim.
 *
 * @param storage - Durable channel store.
 * @param claims - Voucher claims included in the submitted settlement transaction.
 * @param network - CAIP-2 network used to recompute channel ids.
 */
export async function applyClaimedTotals<T extends Channel = Channel>(
  storage: ChannelStorage<T>,
  claims: BatchSettlementVoucherClaim[],
  network: Network,
): Promise<void> {
  for (const claim of claims) {
    const channelId = computeChannelId(claim.voucher.channel, network);
    const claimedAmount = BigInt(claim.totalClaimed);
    await storage.updateChannel(channelId, current => {
      if (!current || claimedAmount <= BigInt(current.totalClaimed)) {
        return current;
      }
      // The contract accepted the claim, so the onchain balance is at least this large.
      // A stale-low snapshot must not keep the row below its own claimed total.
      const balance = BigInt(current.balance);
      return {
        ...current,
        totalClaimed: claimedAmount.toString(),
        ...(balance < claimedAmount ? { balance: claimedAmount.toString() } : {}),
      };
    });
  }
}
