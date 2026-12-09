import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import type { AttoAccount, AttoTransaction } from "../src";

export const HASH = "DEDCDD3B58E06441BD653FA01B917A943C05EAFAABF140B24BADB07B2BD2EEE0";
export const NOW = 1789732800000;
export const TRANSACTION: AttoTransaction = {
  block: {
    type: "SEND",
    network: "LOCAL",
    version: 0,
    algorithm: "V1",
    address: "atto://aab2cb576phbbpq5odorrz2lycmwpzgwgcn2kdk7dxoimzaskuy3rg4s6qz6c",
    height: "2",
    balance: "9500000000",
    timestamp: String(NOW),
    previous: "A0A1A2A3A4A5A6A7A8A9AAABACADAEAFB0B1B2B3B4B5B6B7B8B9BABBBCBDBEBF",
    receiverAddress: "atto://aaqccirdeqssmjzifevcwlbnfyxtamjsgm2dknrxha4tuoz4hu7d76lv23r6q",
    amount: "500000000",
  },
  signature:
    "0859A4636878EC4A6D43F9198F6A49E09773122BBE7797F71866DCC965C602E5EC5598347729945455E840EC484DB88ECE606CA4E985C56AF2D7C1B6FBB6540D",
  work: "ABCF000000000000",
};

export const REQUIREMENTS: PaymentRequirements = {
  scheme: "exact",
  network: "atto:local",
  amount: TRANSACTION.block.amount,
  asset: "ATTO",
  payTo: TRANSACTION.block.receiverAddress,
  maxTimeoutSeconds: 60,
  extra: {},
};

export const ACCOUNT: AttoAccount = {
  version: 0,
  balance: 10_000_000_000n,
  height: 1n,
  lastTransactionHash: TRANSACTION.block.previous,
  lastTransactionTimestamp: BigInt(NOW) - 1n,
};

export const envelope = (
  transaction: unknown = TRANSACTION,
  accepted = REQUIREMENTS,
): PaymentPayload => ({ x402Version: 2, accepted, payload: { transaction } });

export const variedBlock = (
  fields: Record<string, unknown>,
  transaction: AttoTransaction = TRANSACTION,
) => ({ ...transaction, block: { ...transaction.block, ...fields } });
