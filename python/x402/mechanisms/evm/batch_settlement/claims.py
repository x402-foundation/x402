"""Claim selection and post-claim bookkeeping over channel records."""

from __future__ import annotations

import time

from .storage.channel import Channel, ChannelStorage
from .types import VoucherClaim
from .utils import compute_channel_id


def select_claimable_vouchers(
    channels: list[Channel],
    now: int | None = None,
    idle_secs: int | None = None,
    cap_at_balance: bool = False,
) -> list[VoucherClaim]:
    """Collect vouchers eligible for onchain claiming, preserving input order.

    A voucher is claimable when its ``charged_cumulative_amount`` exceeds what has
    already been claimed onchain. ``idle_secs`` skips channels that received a
    request within the last ``idle_secs`` seconds, except channels with a pending timed
    withdrawal: those vouchers must land before ``finalizeWithdraw`` or they become
    unclaimable. ``cap_at_balance`` skips channels whose stored balance is already claimed
    and caps each claim at the stored balance, since the contract rejects a claim above it.
    """
    now_ms = now if now is not None else int(time.time() * 1000)
    claims: list[VoucherClaim] = []
    for c in channels:
        charged = int(c.charged_cumulative_amount)
        claimed = int(c.total_claimed)
        if charged <= claimed:
            continue
        if (
            idle_secs is not None
            and c.withdraw_requested_at <= 0
            and now_ms - c.last_request_timestamp < idle_secs * 1000
        ):
            continue
        total_claimed = charged
        if cap_at_balance:
            balance = int(c.balance)
            if balance <= claimed:
                continue
            total_claimed = min(charged, balance)
        claims.append(
            VoucherClaim(
                channel=c.channel_config,
                max_claimable_amount=c.signed_max_claimable,
                signature=c.signature,
                total_claimed=str(total_claimed),
            )
        )
    return claims


def apply_claimed_totals(
    storage: ChannelStorage,
    claims: list[VoucherClaim],
    network: str,
) -> None:
    """Advance ``total_claimed`` after a successful claim so selection skips claimed vouchers.

    The update callback re-checks row presence and the claimed watermark, so a claim
    that did not advance ``total_claimed`` costs one no-op update.
    """
    for claim in claims:
        channel_id = compute_channel_id(claim.channel, network)
        claimed_amount = int(claim.total_claimed)

        def update(current: Channel | None, claimed_amount: int = claimed_amount) -> Channel | None:
            if current is None or claimed_amount <= int(current.total_claimed):
                return current
            next_ch = current.copy()
            next_ch.total_claimed = str(claimed_amount)
            # The contract accepted the claim, so the onchain balance is at least this large.
            # A stale-low snapshot must not keep the row below its own claimed total.
            if int(current.balance) < claimed_amount:
                next_ch.balance = str(claimed_amount)
            return next_ch

        storage.update_channel(channel_id, update)


__all__ = ["apply_claimed_totals", "select_claimable_vouchers"]
