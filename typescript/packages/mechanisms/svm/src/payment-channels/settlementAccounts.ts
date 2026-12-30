/** Payout-account checks a facilitator runs before co-signing a deposit or a claim. */

import { address, type Address } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token-2022";
import type { PaymentRequirements } from "@x402/core/types";

import { decodeTokenAccount, unusableSettlementAccount } from "./tokenAccount";
import type { PaymentChannelFacilitatorSigner } from "./signer";

/**
 * Ensure the deposit can land and the channel can later distribute before the
 * sponsor co-signs it. Each payout destination (payer return, receiver,
 * treasury) must be a usable token account for this mint: `distribute` sends an
 * unusable payer or receiver account's share to the treasury without failing, so
 * simulating it does not catch one.
 * The payer's must also hold the deposit ("It MUST confirm the payer has
 * sufficient tokens").
 *
 * @param signer - Facilitator signer whose RPC reads the accounts
 * @param requirements - Route requirements (mint, network, payTo)
 * @param args - The channel's payer, token program, treasury owner and deposit
 * @param args.payer - Channel payer
 * @param args.tokenProgram - Token program of the mint
 * @param args.treasuryOwner - Owner of the payment-channels treasury
 * @param args.deposit - Amount the deposit transaction moves from the payer
 * @param args.reason - Scheme error code that prefixes each failure
 */
export async function assertSettlementAccounts(
  signer: Pick<PaymentChannelFacilitatorSigner, "getAccountInfo">,
  requirements: PaymentRequirements,
  args: {
    payer: string;
    tokenProgram: string;
    treasuryOwner: Address;
    deposit: bigint;
    reason: string;
  },
): Promise<void> {
  const required = [
    { label: "payer", minimum: args.deposit, owner: address(args.payer) },
    { label: "recipient", minimum: 0n, owner: address(requirements.payTo) },
    { label: "payment-channel treasury", minimum: 0n, owner: args.treasuryOwner },
  ];
  // Derived first, so the reads start in this order and run at once.
  const atas = await Promise.all(
    required.map(({ owner }) => payoutAta(requirements, owner, args.tokenProgram)),
  );
  const results = await Promise.allSettled(
    required.map((account, index) =>
      assertPayoutAccount(signer, requirements, { ...args, ...account, ata: atas[index] }),
    ),
  );
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
}

/**
 * Ensure `payTo` has a usable token account before a claim pays it. The payer's
 * is left out on purpose: a payer who closes it loses their own refund, and
 * refusing the claim for it would let them block the payment.
 *
 * @param signer - Facilitator signer whose RPC reads the account
 * @param requirements - Route requirements (mint, network, payTo)
 * @param args - The mint's token program and the failure prefix
 * @param args.tokenProgram - Token program of the mint
 * @param args.reason - Scheme error code that prefixes each failure
 */
export async function assertRecipientAccount(
  signer: Pick<PaymentChannelFacilitatorSigner, "getAccountInfo">,
  requirements: PaymentRequirements,
  args: { tokenProgram: string; reason: string },
): Promise<void> {
  const owner = address(requirements.payTo);
  const ata = await payoutAta(requirements, owner, args.tokenProgram);
  await assertPayoutAccount(signer, requirements, {
    ...args,
    ata,
    label: "recipient",
    minimum: 0n,
    owner,
  });
}

/**
 * Derive one owner's associated token account for the route's mint.
 *
 * @param requirements - Route requirements (mint)
 * @param owner - Owner of the account
 * @param tokenProgram - Token program of the mint
 * @returns The associated token account's address
 */
async function payoutAta(
  requirements: PaymentRequirements,
  owner: Address,
  tokenProgram: string,
): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({
    mint: address(requirements.asset),
    owner,
    tokenProgram: address(tokenProgram),
  });
  return ata;
}

/**
 * Read one owner's associated token account and throw unless it is usable.
 *
 * @param signer - Facilitator signer whose RPC reads the account
 * @param requirements - Route requirements (mint, network)
 * @param args - The account to check
 * @param args.ata - The owner's associated token account
 * @param args.label - Role named in the failure
 * @param args.minimum - Balance the account must hold
 * @param args.owner - Owner of the account
 * @param args.reason - Scheme error code that prefixes each failure
 * @param args.tokenProgram - Token program of the mint
 */
async function assertPayoutAccount(
  signer: Pick<PaymentChannelFacilitatorSigner, "getAccountInfo">,
  requirements: PaymentRequirements,
  args: {
    ata: Address;
    label: string;
    minimum: bigint;
    owner: Address;
    reason: string;
    tokenProgram: string;
  },
): Promise<void> {
  const { ata, label, minimum, owner, reason, tokenProgram } = args;
  let account: Awaited<ReturnType<typeof signer.getAccountInfo>>;
  try {
    account = await signer.getAccountInfo(ata, requirements.network, {
      commitment: "confirmed",
      encoding: "base64",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${reason}: read ${label} ATA ${ata}: ${message}`);
  }
  if (!account) {
    throw new Error(`${reason}: missing ${label} ATA: ${ata}`);
  }
  const encoded = Array.isArray(account.data) ? account.data[0] : account.data;
  const data =
    typeof encoded === "string" ? new Uint8Array(Buffer.from(encoded, "base64")) : new Uint8Array();
  const problem = unusableSettlementAccount(
    { data, programOwner: account.owner.toString() },
    owner,
    requirements.asset,
    tokenProgram,
  );
  if (problem) {
    throw new Error(`${reason}: ${label} ATA ${ata} ${problem}`);
  }
  const balance = decodeTokenAccount(data)!.amount;
  if (balance < minimum) {
    throw new Error(
      `${reason}: ${label} ATA ${ata} holds ${balance}, less than the ${minimum} deposit`,
    );
  }
}
