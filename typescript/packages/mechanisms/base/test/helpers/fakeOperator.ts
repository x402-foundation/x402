import { expect } from "vitest";
import { bytesToHex, hexToBytes, sha256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Network, PaymentRequirements, SettleResponse } from "@x402/core/types";

import { CLEARING_EMPTY_ROOT } from "../../src/clearing/constants";
import { payRequestDigest } from "../../src/clearing/encoding";
import { nextStateForRequest } from "../../src/clearing/receipt";
import { deploymentId, operatorAckDigest, validateDeployment } from "../../src/clearing/signature";
import { creditsRoot, paymentsRoot } from "../../src/clearing/tree";
import {
  type ClearingCredit,
  type ClearingDeployment,
  type ClearingEntry,
  type ClearingFeeRule,
  type ClearingPayRequest,
  type ClearingPayResponse,
  type ClearingReceipt,
  type ClearingState,
  type PrepareResponse,
  compareAddress,
  computeClearingFee,
} from "../../src/clearing/types";

export const NETWORK: Network = "eip155:84532";
export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Hex;
export const FEE_ACCOUNT = "0xdAe9B270DE0B9101De8f4d59Dd06F95f954B5d2D" as Hex;
export const SELLER = "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c" as Hex;
export const SELLER_2 = "0x1111111111111111111111111111111111111111" as Hex;
export const SELLER_HIGH = "0xf000000000000000000000000000000000000001" as Hex;
export const STRANGER = "0x2222222222222222222222222222222222222222" as Hex;
export const SETTLEMENT = "0x8De03F800104B52a9105475d1213E2e614f8C561" as Hex;
export const SALT = "0x5f9c788a171080bf102b13f5570772a9dc22a6cb941d1f92314b39824eb0dcca" as Hex;

export const PAYER_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
export const OP_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
export const STRANGER_KEY =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;

/** Minimal fake clearing operator implementing prepare, accept, cut, and Merkle openings. */
export class FakeClearingOperator {
  readonly opAccount = privateKeyToAccount(OP_KEY);
  readonly deployment: ClearingDeployment;
  epoch = 10n;
  fee = 10n;
  feeRule: ClearingFeeRule | null = null;
  serveCurrentEpoch = false;
  spendable = 10_000_000n;
  down = false;
  prepareCount = 0;
  currentEpochCount = 0;
  editPrepare?: (resp: PrepareResponse) => void;
  editCurrentEpoch?: (resp: Record<string, unknown>) => void;

  private lastRowRoot: Hex = CLEARING_EMPTY_ROOT;
  private entries: ClearingEntry[] = [];
  private lastPaymentsRoot: Hex | null = null;
  private lastPayerSig: Hex | null = null;
  private cumulativeDebit = 0n;

  constructor() {
    this.deployment = validateDeployment({
      network: NETWORK,
      asset: USDC,
      operator: this.opAccount.address,
      feeAccount: FEE_ACCOUNT,
      operatorUrl: "https://operator.example",
      epochSeconds: 60,
      settlement: SETTLEMENT,
      salt: SALT,
    });
  }

  requirements(payTo: Hex = SELLER, amount = "1000"): PaymentRequirements {
    return {
      scheme: "clearing",
      network: NETWORK,
      asset: USDC,
      amount,
      payTo,
      maxTimeoutSeconds: 300,
      extra: {
        operator: this.deployment.operator,
        feeAccount: this.deployment.feeAccount,
        paymentFlow: "upfront",
      },
    };
  }

  cut(): void {
    this.lastRowRoot = this.lastPaymentsRoot ?? CLEARING_EMPTY_ROOT;
    this.epoch += 1n;
    this.entries = [];
    this.lastPaymentsRoot = null;
    this.lastPayerSig = null;
    this.cumulativeDebit = 0n;
  }

  fetchFn: typeof fetch = async (input, init) => {
    if (this.down) {
      throw new Error("operator down");
    }
    const url = String(input);
    if (url.endsWith("/v1/epochs/current")) {
      if (!this.serveCurrentEpoch) {
        return new Response("not found", { status: 404 });
      }
      this.currentEpochCount += 1;
      const body: Record<string, unknown> = {
        epoch: this.epoch.toString(),
        operator: this.deployment.operator,
        settlement: this.deployment.settlement,
        deploymentId: deploymentId(this.deployment),
        fee: this.feeRule === null ? null : { account: FEE_ACCOUNT, rule: { ...this.feeRule } },
      };
      this.editCurrentEpoch?.(body);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    expect(url).toBe("https://operator.example/v1/payments:prepare");
    this.prepareCount += 1;
    const body = JSON.parse(String(init?.body)) as { payer: Hex; credits: ClearingCredit[] };
    const credits: ClearingCredit[] = body.credits.map(c => ({ ...c }));
    const quotedFee =
      this.serveCurrentEpoch && this.feeRule !== null
        ? computeClearingFee(this.feeRule, BigInt(body.credits[0].amount))
        : this.serveCurrentEpoch && this.feeRule === null
          ? 0n
          : this.fee;
    if (quotedFee > 0n) {
      credits.push({ recipient: FEE_ACCOUNT, amount: quotedFee.toString() });
      credits.sort((a, b) => compareAddress(a.recipient, b.recipient));
    }
    const nextEntries = this.applyCredits(this.entries, credits);
    const payments = paymentsRoot(nextEntries);
    const latest = this.lastPaymentsRoot ?? CLEARING_EMPTY_ROOT;

    const currentState: ClearingState = {
      epoch: this.epoch.toString(),
      account: body.payer,
      payments,
      previous: this.lastRowRoot,
    };
    const nextState: ClearingState = {
      epoch: (this.epoch + 1n).toString(),
      account: body.payer,
      payments: creditsRoot(credits),
      previous: latest,
    };

    const makeTyped = (msg: ClearingState) => ({
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
          { name: "salt", type: "bytes32" },
        ],
        State: [
          { name: "epoch", type: "uint64" },
          { name: "account", type: "address" },
          { name: "payments", type: "bytes32" },
          { name: "previous", type: "bytes32" },
        ],
      },
      primaryType: "State",
      domain: {
        name: "Base Micropayments",
        version: "1",
        chainId: "84532",
        verifyingContract: SETTLEMENT,
        salt: SALT,
      },
      message: msg,
    });

    const resp: PrepareResponse = {
      typedData: makeTyped(currentState),
      next: { typedData: makeTyped(nextState) },
      credits,
      fee: quotedFee > 0n ? { account: FEE_ACCOUNT, amount: quotedFee.toString() } : null,
      previous: {
        cumulativeDebit: this.cumulativeDebit.toString(),
        payments: this.lastPaymentsRoot,
        payerSignature: this.lastPayerSig,
        entries: this.entries.map(e => ({ ...e })),
      },
      entries: nextEntries,
      spendable: this.spendable.toString(),
    };

    this.editPrepare?.(resp);
    return new Response(JSON.stringify(resp), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  async accept(req: ClearingPayRequest): Promise<ClearingPayResponse> {
    const isNext = BigInt(req.payerState.epoch) + 1n === this.epoch;
    const state = isNext ? nextStateForRequest(req) : req.payerState;
    const payerSig = isNext ? req.nextSignature : req.signature;

    if (isNext) {
      this.entries = req.credits.map(c => ({ recipient: c.recipient, cumulative: c.amount }));
      this.cumulativeDebit = req.credits.reduce((s, c) => s + BigInt(c.amount), 0n);
    } else {
      this.entries = this.applyCredits(this.entries, req.credits);
      this.cumulativeDebit = this.entries.reduce((s, e) => s + BigInt(e.cumulative), 0n);
    }
    this.lastPaymentsRoot = state.payments;
    this.lastPayerSig = payerSig;

    const opSig = await this.opAccount.sign({ hash: operatorAckDigest(this.deployment, state) });
    const receipts: ClearingReceipt[] = this.entries.map((entry, idx) => {
      const opening = this.buildOpening(this.entries, idx);
      const entryReceipt = this.encodeEntryReceipt(state, payerSig, opSig, entry, opening);
      return {
        recipient: entry.recipient,
        cumulative: entry.cumulative,
        opening,
        entryReceipt,
      };
    });

    return {
      requestDigest: payRequestDigest(req),
      ack: {
        epoch: state.epoch,
        account: state.account,
        cumulativeDebit: this.cumulativeDebit.toString(),
        payments: state.payments,
        previous: state.previous,
        payerSignature: payerSig,
        operatorSignature: opSig,
      },
      receipts,
    };
  }

  successSettle(resp: ClearingPayResponse, payTo: Hex): SettleResponse {
    const receipt = resp.receipts.find(r => r.recipient.toLowerCase() === payTo.toLowerCase())!;
    return {
      success: true,
      payer: resp.ack.account,
      transaction: resp.requestDigest,
      network: NETWORK,
      extra: {
        receipt,
        requestDigest: resp.requestDigest,
        epoch: resp.ack.epoch,
        finality: "preconfirmed",
      },
    };
  }

  private applyCredits(base: ClearingEntry[], credits: ClearingCredit[]): ClearingEntry[] {
    const map = new Map<string, { recipient: Hex; cumulative: bigint }>();
    for (const e of base) {
      map.set(e.recipient.toLowerCase(), {
        recipient: e.recipient,
        cumulative: BigInt(e.cumulative),
      });
    }
    for (const c of credits) {
      const key = c.recipient.toLowerCase();
      const prev = map.get(key);
      map.set(key, {
        recipient: c.recipient,
        cumulative: (prev?.cumulative ?? 0n) + BigInt(c.amount),
      });
    }
    return Array.from(map.values())
      .sort((a, b) => compareAddress(a.recipient, b.recipient))
      .map(e => ({ recipient: e.recipient, cumulative: e.cumulative.toString() }));
  }

  private buildOpening(entries: ClearingEntry[], position: number) {
    return buildOpeningSync(entries, position);
  }

  private encodeEntryReceipt(
    state: ClearingState,
    payerSig: Hex,
    opSig: Hex,
    entry: ClearingEntry,
    opening: { position: number; leafCount: number; siblings: Hex[] },
  ): Hex {
    const total = 104 + 130 + 32 + 8 + 4 + 4 + 1 + opening.siblings.length * 32;
    const buf = new Uint8Array(total);
    const dv = new DataView(buf.buffer);
    dv.setBigUint64(0, BigInt(state.epoch), false);
    buf.set(hexToBytes(state.account), 8 + 12);
    buf.set(hexToBytes(state.payments), 8 + 32);
    buf.set(hexToBytes(state.previous), 8 + 64);
    buf.set(hexToBytes(payerSig), 104);
    buf.set(hexToBytes(opSig), 104 + 65);
    buf.set(hexToBytes(entry.recipient), 104 + 130 + 12);
    dv.setBigUint64(104 + 130 + 32, BigInt(entry.cumulative), false);
    dv.setUint32(104 + 130 + 40, opening.position, false);
    dv.setUint32(104 + 130 + 44, opening.leafCount, false);
    buf[104 + 130 + 48] = opening.siblings.length;
    opening.siblings.forEach((s, idx) => {
      buf.set(hexToBytes(s), 104 + 130 + 49 + idx * 32);
    });
    return bytesToHex(buf);
  }
}

function buildOpeningSync(entries: ClearingEntry[], position: number) {
  let level: Uint8Array[] = entries.map((e, i) => {
    const lb = new Uint8Array(40);
    lb.set(hexToBytes(e.recipient), 12);
    new DataView(lb.buffer).setBigUint64(32, BigInt(e.cumulative), false);
    const leaf = sha256(lb, "bytes");
    const pb = new Uint8Array(36);
    new DataView(pb.buffer).setUint32(0, i, false);
    pb.set(leaf, 4);
    return sha256(pb, "bytes");
  });
  const siblings: Hex[] = [];
  let idx = position;
  while (level.length > 1) {
    if (!(idx % 2 === 0 && idx + 1 === level.length)) {
      const sib = idx % 2 === 0 ? level[idx + 1] : level[idx - 1];
      siblings.push(bytesToHex(sib));
    }
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const pair = new Uint8Array(64);
      pair.set(level[i], 0);
      pair.set(level[Math.min(i + 1, level.length - 1)], 32);
      next.push(sha256(pair, "bytes"));
    }
    level = next;
    idx = Math.floor(idx / 2);
  }
  return { position, leafCount: entries.length, siblings };
}
