import { describe, expect, it, vi } from "vitest";
import { bytesToHex, hexToBytes, sha256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type {
  Network,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
} from "@x402/core/types";

import { ClearingEvmScheme, PaymentInFlightError } from "../../../src/clearing/client/scheme";
import { CLEARING_EMPTY_ROOT } from "../../../src/clearing/constants";
import { payRequestDigest } from "../../../src/clearing/encoding";
import { ClearingOperatorError, fetchClearingDeployment } from "../../../src/clearing/operator";
import { nextStateForRequest } from "../../../src/clearing/receipt";
import {
  deploymentId,
  operatorAckDigest,
  validateDeployment,
} from "../../../src/clearing/signature";
import { creditsRoot, paymentsRoot } from "../../../src/clearing/tree";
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
  decodePayRequestPayload,
} from "../../../src/clearing/types";
import type { ClientEvmSigner } from "@x402/evm";

import { sepoliaRule } from "./fixtures/sepoliaRule";

const NETWORK: Network = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Hex;
const FEE_ACCOUNT = "0xdAe9B270DE0B9101De8f4d59Dd06F95f954B5d2D" as Hex;
const SELLER = "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c" as Hex;
const SELLER_2 = "0x1111111111111111111111111111111111111111" as Hex;
const SELLER_HIGH = "0xf000000000000000000000000000000000000001" as Hex;
const STRANGER = "0x2222222222222222222222222222222222222222" as Hex;
const SETTLEMENT = "0x8De03F800104B52a9105475d1213E2e614f8C561" as Hex;
const SALT = "0x5f9c788a171080bf102b13f5570772a9dc22a6cb941d1f92314b39824eb0dcca" as Hex;

const PAYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const OP_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const STRANGER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;

/** Minimal fake clearing operator implementing prepare, accept, cut, and Merkle openings. */
class FakeClearingOperator {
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

function makeSigner(key: Hex = PAYER_KEY, opts?: { lowV?: boolean }) {
  const account = privateKeyToAccount(key);
  let signs = 0;
  const signer: ClientEvmSigner & { signCount: () => number } = {
    address: account.address,
    signCount: () => signs,
    async signTypedData(msg) {
      signs += 1;
      const sig = await account.signTypedData(msg as Parameters<typeof account.signTypedData>[0]);
      if (opts?.lowV) {
        const b = hexToBytes(sig);
        b[64] -= 27;
        return bytesToHex(b);
      }
      return sig;
    },
  };
  return signer;
}

function makeSyncedOperator() {
  const op = new FakeClearingOperator();
  op.serveCurrentEpoch = true;
  op.feeRule = { ...sepoliaRule };
  return op;
}

function respondWithRefusal(
  scheme: ClearingEvmScheme,
  requirements: PaymentRequirements,
  payload: Record<string, unknown>,
  errorReason: string,
) {
  return scheme.schemeHooks.onPaymentResponse!({
    paymentPayload: { x402Version: 2, accepted: requirements, payload },
    requirements,
    settleResponse: { success: false, errorReason, transaction: "", network: NETWORK },
  });
}

function makeScheme(
  op: FakeClearingOperator,
  signer: ClientEvmSigner = makeSigner(),
  overrides?: Partial<ConstructorParameters<typeof ClearingEvmScheme>[0]>,
) {
  return new ClearingEvmScheme({
    signer,
    deployments: { [NETWORK]: op.deployment },
    maxPerPayment: 10_000n,
    fetch: op.fetchFn,
    ...overrides,
  });
}

async function pay(
  scheme: ClearingEvmScheme,
  op: FakeClearingOperator,
  payTo: Hex = SELLER,
  amount = "1000",
): Promise<ClearingPayRequest> {
  const reqs = op.requirements(payTo, amount);
  const res = await scheme.createPaymentPayload(2, reqs);
  const req = decodePayRequestPayload(res.payload);
  const opResp = await op.accept(req);
  await scheme.schemeHooks.onPaymentResponse!({
    paymentPayload: { x402Version: 2, accepted: reqs, payload: res.payload },
    requirements: reqs,
    settleResponse: op.successSettle(opResp, payTo),
  });
  return req;
}

describe("ClearingEvmScheme client", () => {
  it("refuses incomplete constructor configs", () => {
    const op = new FakeClearingOperator();
    const signer = makeSigner();
    expect(() => makeScheme(op, signer, { maxPerPayment: 0n })).toThrow(/maxPerPayment/);
    expect(() => makeScheme(op, signer, { deployments: {} })).toThrow(/no deployments/);
    expect(() => makeScheme(op, signer, { deployments: { "eip155:8453": op.deployment } })).toThrow(
      /keyed by another network/,
    );
    expect(() => makeScheme(op, { ...signer, address: "0x01" as Hex })).toThrow(/signer's address/);
    expect(() => makeScheme(op, signer, { inFlightLimitMs: -1 })).toThrow(/inFlightLimitMs/);
  });

  it("chains multiple payments, normalizes low-v signatures, and supports mid-epoch restart", async () => {
    const op = new FakeClearingOperator();
    const signer = makeSigner(PAYER_KEY, { lowV: true });
    const scheme = makeScheme(op, signer);

    const r1 = await pay(scheme, op, SELLER, "1000");
    const r2 = await pay(scheme, op, SELLER, "2000");
    const r3 = await pay(scheme, op, SELLER_2, "3000");

    expect(r1.latest).toBe(CLEARING_EMPTY_ROOT);
    expect(r2.latest).toBe(r1.payerState.payments);
    expect(r3.latest).toBe(r2.payerState.payments);
    expect(scheme.stats()).toEqual({
      paid: 3,
      chargedNotServed: 0,
      unknown: 0,
      receiptErrors: 0,
    });
    expect(signer.signCount()).toBe(6);

    // Restarted client with the same key trusts its own signed previous state
    const restarted = makeScheme(op, makeSigner(PAYER_KEY));
    const r4 = await pay(restarted, op, SELLER, "500");
    expect(r4.latest).toBe(r3.payerState.payments);
  });

  it("refuses requirements off the pinned deployment before calling prepare", async () => {
    const op = new FakeClearingOperator();
    const signer = makeSigner();
    const scheme = makeScheme(op, signer);

    const cases: Array<[string, (r: PaymentRequirements) => void, RegExp]> = [
      [
        "wrong scheme",
        r => {
          r.scheme = "exact";
        },
        /clearing scheme/,
      ],
      [
        "wrong network",
        r => {
          r.network = "eip155:8453";
        },
        /pinned deployment/,
      ],
      [
        "wrong asset",
        r => {
          r.asset = STRANGER;
        },
        /USDC/,
      ],
      [
        "wrong operator",
        r => {
          r.extra.operator = STRANGER;
        },
        /extra\.operator differs/,
      ],
      [
        "wrong feeAccount",
        r => {
          r.extra.feeAccount = STRANGER;
        },
        /extra\.feeAccount differs/,
      ],
      [
        "wrong paymentFlow",
        r => {
          r.extra.paymentFlow = "authorization";
        },
        /paymentFlow must be upfront/,
      ],
      [
        "payTo zero",
        r => {
          r.payTo = "0x0000000000000000000000000000000000000000";
        },
        /payTo/,
      ],
      [
        "payTo self",
        r => {
          r.payTo = signer.address;
        },
        /payTo/,
      ],
      [
        "payTo feeAccount",
        r => {
          r.payTo = FEE_ACCOUNT;
        },
        /payTo/,
      ],
      [
        "zero amount",
        r => {
          r.amount = "0";
        },
        /positive whole number/,
      ],
      [
        "above maxPerPayment",
        r => {
          r.amount = "10001";
        },
        /maxPerPayment/,
      ],
    ];

    for (const [name, mutate, pattern] of cases) {
      const r = op.requirements();
      mutate(r);
      await expect(scheme.createPaymentPayload(2, r), name).rejects.toThrow(pattern);
    }
    expect(op.prepareCount).toBe(0);
    await expect(scheme.createPaymentPayload(1, op.requirements())).rejects.toThrow(/x402Version/);
  });

  it("caps amount + fee against both maxPerPayment and core context.maxAmountPerPayment", async () => {
    const op = new FakeClearingOperator();
    op.fee = 50n;
    const signer = makeSigner();
    const scheme = makeScheme(op, signer, { maxPerPayment: 5000n });

    // amount (1000) fits core cap (1020), but amount + fee (1050) exceeds core cap (1020)
    await expect(
      scheme.createPaymentPayload(2, op.requirements(SELLER, "1000"), {
        maxAmountPerPayment: "1020",
      }),
    ).rejects.toThrow(/maxPerPayment/);
    expect(signer.signCount()).toBe(0);
  });

  it("refuses tampered prepare responses before signing", async () => {
    const strangerSig = await privateKeyToAccount(STRANGER_KEY).signMessage({ message: "bad" });

    const cases: Array<[string, boolean, (p: PrepareResponse) => void, RegExp]> = [
      [
        "wrong domain name",
        false,
        p => {
          p.typedData.domain.name = "Other";
        },
        /typed data/,
      ],
      [
        "wrong salt in next",
        false,
        p => {
          p.next.typedData.domain.salt = CLEARING_EMPTY_ROOT;
        },
        /typed data/,
      ],
      [
        "extra type field",
        false,
        p => {
          p.typedData.types.State.push({ name: "x", type: "uint8" });
        },
        /typed data/,
      ],
      [
        "wrong payer",
        false,
        p => {
          p.typedData.message.account = STRANGER;
        },
        /another payer/,
      ],
      [
        "wrong fee account",
        false,
        p => {
          p.fee!.account = STRANGER;
        },
        /fee account/,
      ],
      [
        "extra credit",
        false,
        p => {
          p.credits.push({ recipient: STRANGER, amount: "1" });
        },
        /prepared credits/,
      ],
      [
        "altered entries",
        false,
        p => {
          p.entries[0].cumulative = "999999";
        },
        /prepared entries/,
      ],
      [
        "wrong payments root",
        false,
        p => {
          p.typedData.message.payments = CLEARING_EMPTY_ROOT;
        },
        /payments root/,
      ],
      [
        "wrong next epoch",
        false,
        p => {
          p.next.typedData.message.epoch = p.typedData.message.epoch;
        },
        /next state/,
      ],
      [
        "earlier epoch",
        true,
        p => {
          p.typedData.message.epoch = "9";
        },
        /regressed below last countersigned epoch/,
      ],
      [
        "wrong previous state",
        true,
        p => {
          p.previous.entries = [];
        },
        /previous state/,
      ],
      [
        "forged restart signature",
        false,
        p => {
          const entries = [{ recipient: SELLER, cumulative: "500" }];
          p.previous = {
            cumulativeDebit: "500",
            payments: paymentsRoot(entries),
            payerSignature: strangerSig,
            entries,
          };
        },
        /previous state/,
      ],
    ];

    for (const [name, doFirst, mutate, pattern] of cases) {
      const op = new FakeClearingOperator();
      const signer = makeSigner();
      const scheme = makeScheme(op, signer);
      if (doFirst) {
        await pay(scheme, op, SELLER, "1000");
      }
      op.editPrepare = mutate;
      const beforeSigns = signer.signCount();
      await expect(
        scheme.createPaymentPayload(2, op.requirements(SELLER_2, "1000")),
        name,
      ).rejects.toThrow(pattern);
      expect(signer.signCount(), `${name} signed before refusing`).toBe(beforeSigns);
    }
  });

  it("fails closed to unresolved on settlement_pending without reusing payloads across requests and enforces one in-flight payment", async () => {
    const op = new FakeClearingOperator();
    const scheme = makeScheme(op);
    const reqs = op.requirements(SELLER, "1000");

    const first = await scheme.createPaymentPayload(2, reqs);
    await expect(scheme.createPaymentPayload(2, reqs)).rejects.toBeInstanceOf(PaymentInFlightError);

    // Operator already took the payment before the facilitator timed out with settlement_pending.
    await op.accept(decodePayRequestPayload(first.payload));
    const hookRes = await scheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: reqs, payload: first.payload },
      requirements: reqs,
      settleResponse: {
        success: false,
        errorReason: "settlement_pending",
        transaction: payRequestDigest(decodePayRequestPayload(first.payload)),
        network: NETWORK,
      },
    });
    expect(hookRes).toBeUndefined();

    // Subsequent call to the same merchant and price never reuses the first signed payload;
    // it prepares fresh state and reconciles the unresolved payment as chargedNotServed.
    const next = await scheme.createPaymentPayload(2, reqs);
    expect(JSON.stringify(next.payload)).not.toBe(JSON.stringify(first.payload));
    expect(op.prepareCount).toBe(2);

    const opResp = await op.accept(decodePayRequestPayload(next.payload));
    await scheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: reqs, payload: next.payload },
      requirements: reqs,
      settleResponse: op.successSettle(opResp, SELLER),
    });
    expect(scheme.stats()).toEqual({
      paid: 1,
      chargedNotServed: 1,
      unknown: 0,
      receiptErrors: 0,
    });
  });

  it("handles headerless 5xx, next-epoch receipts, inFlightLimitMs expiry, and unresolved outcomes", async () => {
    const op = new FakeClearingOperator();
    const scheme = makeScheme(op, makeSigner(), { inFlightLimitMs: 1 });
    const reqs = op.requirements(SELLER, "1000");

    // Headerless 5xx marks unresolved without blocking on prepare; next payment resolves it as taken
    const p1 = await scheme.createPaymentPayload(2, reqs);
    await op.accept(decodePayRequestPayload(p1.payload));
    await scheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: reqs, payload: p1.payload },
      requirements: reqs,
    });
    expect(scheme.stats()).toEqual({
      paid: 0,
      chargedNotServed: 0,
      unknown: 0,
      receiptErrors: 0,
    });

    // Next-epoch receipt after epoch cut succeeds and reconciles p1 as chargedNotServed
    const p2 = await scheme.createPaymentPayload(2, reqs);
    expect(scheme.stats().chargedNotServed).toBe(1);
    op.cut();
    const nextResp = await op.accept(decodePayRequestPayload(p2.payload));
    await scheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: reqs, payload: p2.payload },
      requirements: reqs,
      settleResponse: op.successSettle(nextResp, SELLER),
    });
    expect(scheme.stats()).toEqual({
      paid: 1,
      chargedNotServed: 1,
      unknown: 0,
      receiptErrors: 0,
    });

    // Unanswered payment becomes unresolved after inFlightLimitMs (1 ms) and resolves as unknown after 2 cuts
    await scheme.createPaymentPayload(2, reqs);
    await new Promise(resolve => setTimeout(resolve, 5));
    op.cut();
    op.cut();
    await pay(scheme, op, SELLER, "1000");
    expect(scheme.stats()).toEqual({
      paid: 2,
      chargedNotServed: 1,
      unknown: 1,
      receiptErrors: 0,
    });
  });

  it("does not throw on bad receipts in onPaymentResponse, invokes onReceiptError, and preserves paid response", async () => {
    const op = new FakeClearingOperator();
    const seenErrors: Array<{ message: string; digest: string }> = [];
    const scheme = makeScheme(op, makeSigner(), {
      onReceiptError: (err, digest) => seenErrors.push({ message: err.message, digest }),
    });
    const reqs = op.requirements(SELLER, "1000");

    const p = await scheme.createPaymentPayload(2, reqs);
    const opResp = await op.accept(decodePayRequestPayload(p.payload));
    const badSettle = op.successSettle(opResp, SELLER);
    delete badSettle.extra!.receipt;

    await expect(
      scheme.schemeHooks.onPaymentResponse!({
        paymentPayload: { x402Version: 2, accepted: reqs, payload: p.payload },
        requirements: reqs,
        settleResponse: badSettle,
      }),
    ).resolves.toBeUndefined();
    expect(scheme.stats()).toEqual({
      paid: 0,
      chargedNotServed: 0,
      unknown: 0,
      receiptErrors: 1,
    });
    expect(seenErrors).toHaveLength(1);
    expect(seenErrors[0].message).toMatch(/extra has no receipt/);

    // Next payment resolves the taken one as chargedNotServed
    await pay(scheme, op, SELLER, "1000");
    expect(scheme.stats()).toEqual({
      paid: 1,
      chargedNotServed: 1,
      unknown: 0,
      receiptErrors: 1,
    });
  });

  it("integrates with x402Client + x402HTTPClient and fails closed on settlement_pending", async () => {
    const op = new FakeClearingOperator();
    const scheme = makeScheme(op);
    const coreClient = new x402Client().register(NETWORK, scheme);
    const httpClient = new x402HTTPClient(coreClient);

    const paymentRequired: PaymentRequired = {
      x402Version: 2,
      resource: {
        url: "https://seller.example/data",
        description: "data",
        mimeType: "application/json",
      },
      accepts: [op.requirements(SELLER, "1000")],
    };

    const firstPayload = await httpClient.createPaymentPayload(paymentRequired);
    const pendingSettle: SettleResponse = {
      success: false,
      errorReason: "settlement_pending",
      transaction: payRequestDigest(decodePayRequestPayload(firstPayload.payload)),
      network: NETWORK,
    };
    const pendingHeader = Buffer.from(JSON.stringify(pendingSettle)).toString("base64");

    const res1 = await httpClient.processPaymentResult(
      firstPayload,
      name => (name.toLowerCase() === "payment-response" ? pendingHeader : null),
      402,
    );
    expect(res1.recovered).toBe(false);

    // While firstPayload is still open (unapplied) on the operator, a second request with the
    // same payee and amount is refused so a deterministic signer cannot emit the same requestDigest
    await expect(httpClient.createPaymentPayload(paymentRequired)).rejects.toThrow(
      /conflicts with an open unresolved authorization/,
    );
    expect(op.prepareCount).toBe(2);

    // Even after a single epoch cut (E -> E+1), firstPayload's fallback nextState can still settle,
    // so an identical (payTo, amount) payment in E+1 is still refused
    op.cut();
    await expect(httpClient.createPaymentPayload(paymentRequired)).rejects.toThrow(
      /conflicts with an open unresolved authorization/,
    );

    // A distinct payment (different recipient or amount) prepares and settles cleanly with a new digest
    const distinctRequired: PaymentRequired = {
      ...paymentRequired,
      accepts: [op.requirements(SELLER_2, "1000")],
    };
    const secondPayload = await httpClient.createPaymentPayload(distinctRequired);
    expect(payRequestDigest(decodePayRequestPayload(secondPayload.payload))).not.toBe(
      payRequestDigest(decodePayRequestPayload(firstPayload.payload)),
    );

    const opResp = await op.accept(decodePayRequestPayload(secondPayload.payload));
    const okHeader = Buffer.from(JSON.stringify(op.successSettle(opResp, SELLER_2))).toString(
      "base64",
    );
    const res2 = await httpClient.processPaymentResult(
      secondPayload,
      name => (name.toLowerCase() === "payment-response" ? okHeader : null),
      200,
    );
    expect(res2.recovered).toBe(false);
    expect(scheme.stats()).toEqual({
      paid: 1,
      chargedNotServed: 0,
      unknown: 0,
      receiptErrors: 0,
    });
  });

  it("covers settlement_pending reconciliation, concurrent lock rejection, >16 unresolved eviction, fee-free payments, and wrong signer", async () => {
    // (a) settlement_pending fails closed immediately; next payment reconciles chargedNotServed
    const op1 = new FakeClearingOperator();
    const s1 = makeScheme(op1);
    const reqs1 = op1.requirements(SELLER, "1000");
    const first = await s1.createPaymentPayload(2, reqs1);
    await op1.accept(decodePayRequestPayload(first.payload));
    const pendingResp = (p: Record<string, unknown>): SettleResponse => ({
      success: false,
      errorReason: "settlement_pending",
      transaction: payRequestDigest(decodePayRequestPayload(p)),
      network: NETWORK,
    });
    expect(
      await s1.schemeHooks.onPaymentResponse!({
        paymentPayload: { x402Version: 2, accepted: reqs1, payload: first.payload },
        requirements: reqs1,
        settleResponse: pendingResp(first.payload),
      }),
    ).toBeUndefined();
    expect(s1.stats()).toEqual({
      paid: 0,
      chargedNotServed: 0,
      unknown: 0,
      receiptErrors: 0,
    });
    await pay(s1, op1, SELLER, "1000");
    expect(s1.stats()).toEqual({
      paid: 1,
      chargedNotServed: 1,
      unknown: 0,
      receiptErrors: 0,
    });

    // (b) Prepare failure on next payment leaves unresolved intact until operator recovers
    const op2 = new FakeClearingOperator();
    const s2 = makeScheme(op2);
    const p2 = await s2.createPaymentPayload(2, op2.requirements(SELLER, "1000"));
    await op2.accept(decodePayRequestPayload(p2.payload));
    op2.down = true;
    await s2.schemeHooks.onPaymentResponse!({
      paymentPayload: {
        x402Version: 2,
        accepted: op2.requirements(SELLER, "1000"),
        payload: p2.payload,
      },
      requirements: op2.requirements(SELLER, "1000"),
    });
    expect(s2.stats().chargedNotServed).toBe(0);
    op2.down = false;
    await pay(s2, op2, SELLER, "1000");
    expect(s2.stats()).toEqual({
      paid: 1,
      chargedNotServed: 1,
      unknown: 0,
      receiptErrors: 0,
    });

    // (c) Concurrent createPaymentPayload across await rejects second with PaymentInFlightError
    const op3 = new FakeClearingOperator();
    let releasePrepare!: () => void;
    const gate = new Promise<void>(r => {
      releasePrepare = r;
    });
    let calls = 0;
    const slowFetch: typeof fetch = async (input, init) => {
      calls += 1;
      if (calls === 1) {
        await gate;
      }
      return op3.fetchFn(input, init);
    };
    const s3 = makeScheme(op3, makeSigner(), { fetch: slowFetch });
    const pFirst = s3.createPaymentPayload(2, op3.requirements(SELLER, "1000"));
    const pSecond = s3.createPaymentPayload(2, op3.requirements(SELLER, "1000"));
    releasePrepare();
    await expect(pFirst).resolves.toBeDefined();
    await expect(pSecond).rejects.toBeInstanceOf(PaymentInFlightError);

    // (d) Hard cap at 16 open unresolved authorizations (never evicting live records) + findDefaultAsset + fee-free
    const op4 = new FakeClearingOperator();
    op4.fee = 0n;
    const signer4 = makeSigner();
    const s4 = makeScheme(op4, signer4, { inFlightLimitMs: 1 });
    expect(s4.findDefaultAsset(USDC, NETWORK)?.decimals).toBe(6);
    for (let i = 0; i < 16; i++) {
      await s4.createPaymentPayload(2, op4.requirements(SELLER, String(100 + i)));
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    const signsAtCap = signer4.signCount();
    // 17th distinct payment is refused at capacity without evicting any live authorization
    await expect(s4.createPaymentPayload(2, op4.requirements(SELLER, "999"))).rejects.toThrow(
      /too many open unresolved authorizations/,
    );
    // Oldest authorization (#0, amount "100") remains protected against conflict
    await expect(s4.createPaymentPayload(2, op4.requirements(SELLER, "100"))).rejects.toThrow(
      /conflicts with an open unresolved authorization/,
    );
    expect(signer4.signCount()).toBe(signsAtCap);
    expect(s4.stats().unknown).toBe(0);
    // Once all 16 open authorizations expire past E+1, slots free and reconciliation accounts them as unknown
    op4.cut();
    op4.cut();
    await pay(s4, op4, SELLER, "100");
    expect(s4.stats().paid).toBe(1);
    expect(s4.stats().unknown).toBe(16);

    // (e) Signer returning wrong key's signature or malformed signature is rejected
    const op5 = new FakeClearingOperator();
    const wrongAcct = privateKeyToAccount(STRANGER_KEY);
    const badSigner: ClientEvmSigner = {
      address: privateKeyToAccount(PAYER_KEY).address,
      signTypedData: msg =>
        wrongAcct.signTypedData(msg as Parameters<typeof wrongAcct.signTypedData>[0]),
    };
    const s5 = makeScheme(op5, badSigner);
    await expect(s5.createPaymentPayload(2, op5.requirements(SELLER, "100"))).rejects.toThrow(
      /does not recover/,
    );

    const malformedSigner: ClientEvmSigner = {
      address: privateKeyToAccount(PAYER_KEY).address,
      signTypedData: async () => "0x1234",
    };
    const s6 = makeScheme(op5, malformedSigner);
    await expect(s6.createPaymentPayload(2, op5.requirements(SELLER, "100"))).rejects.toThrow(
      /does not recover/,
    );
  });

  it("supports single deployment shorthand, rejects inFlightLimitMs 0, enforces spendable and recovering cap, and guards prepare state", async () => {
    const op = new FakeClearingOperator();
    const signer = makeSigner();
    // Single deployment shorthand works
    const shortScheme = new ClearingEvmScheme({
      signer,
      deployment: op.deployment,
      maxPerPayment: "5000",
      fetch: op.fetchFn,
    });
    await pay(shortScheme, op, SELLER, "1000");
    expect(shortScheme.stats().paid).toBe(1);

    // inFlightLimitMs <= 0 is rejected
    expect(
      () =>
        new ClearingEvmScheme({
          signer,
          deployment: op.deployment,
          maxPerPayment: "5000",
          inFlightLimitMs: 0,
        }),
    ).toThrow(/inFlightLimitMs/);

    // Spendable < amount + fee rejects before signing
    const opLow = new FakeClearingOperator();
    opLow.fee = 10n;
    opLow.editPrepare = resp => {
      resp.spendable = "1005";
    };
    const lowSigner = makeSigner();
    const lowScheme = makeScheme(opLow, lowSigner);
    await expect(
      lowScheme.createPaymentPayload(2, opLow.requirements(SELLER, "1000")),
    ).rejects.toThrow(/spendable balance/);
    expect(lowSigner.signCount()).toBe(0);

    // Leading-zero and >u64 core caps are accepted cleanly
    const opCap = new FakeClearingOperator();
    opCap.fee = 10n;
    const capScheme = makeScheme(opCap, makeSigner(), { maxPerPayment: "5000" });
    const okLeading = await capScheme.createPaymentPayload(2, opCap.requirements(SELLER, "1000"), {
      maxAmountPerPayment: "002000",
    });
    expect(okLeading.x402Version).toBe(2);
    const reqs = opCap.requirements(SELLER, "1000");
    await capScheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: reqs, payload: okLeading.payload },
      requirements: reqs,
      settleResponse: {
        success: false,
        errorReason: "settlement_pending",
        transaction: payRequestDigest(decodePayRequestPayload(okLeading.payload)),
        network: NETWORK,
      },
    });

    // Core cap below amount + fee (1010) rejects before signing
    await expect(
      capScheme.createPaymentPayload(2, reqs, { maxAmountPerPayment: "1005" }),
    ).rejects.toThrow(/maxPerPayment/);

    // >u64 core cap falls back to maxPerPayment and prepares fresh payload for a distinct purchase
    const freshPayload = await capScheme.createPaymentPayload(
      2,
      opCap.requirements(SELLER_2, "1000"),
      {
        maxAmountPerPayment: "9999999999999999999999999999",
      },
    );
    expect(freshPayload.payload).not.toBe(okLeading.payload);

    // Omitted paymentFlow or on-wire assetTransferMethod sentinel is rejected
    const missingFlow = op.requirements(SELLER, "1000");
    delete (missingFlow.extra as Record<string, unknown>).paymentFlow;
    await expect(shortScheme.createPaymentPayload(2, missingFlow)).rejects.toThrow(
      /paymentFlow must be upfront/,
    );
    const leakedAtm = op.requirements(SELLER, "1000");
    (leakedAtm.extra as Record<string, unknown>).assetTransferMethod = "default";
    await expect(shortScheme.createPaymentPayload(2, leakedAtm)).rejects.toThrow(
      /assetTransferMethod must not be set/,
    );

    // Non-integer or > 2^31 - 1 timeouts are rejected
    for (const badMs of [0.5, 2_147_483_648]) {
      expect(
        () =>
          new ClearingEvmScheme({
            signer,
            deployment: op.deployment,
            maxPerPayment: "5000",
            operatorTimeoutMs: badMs,
          }),
      ).toThrow(/operatorTimeoutMs/);
      expect(
        () =>
          new ClearingEvmScheme({
            signer,
            deployment: op.deployment,
            maxPerPayment: "5000",
            inFlightLimitMs: badMs,
          }),
      ).toThrow(/inFlightLimitMs/);
    }

    // Throwing onReceiptError callback never rejects onPaymentResponse
    const opErrCb = new FakeClearingOperator();
    const errCbScheme = makeScheme(opErrCb, makeSigner(), {
      onReceiptError: () => {
        throw new Error("callback exploded");
      },
    });
    const cbReqs = opErrCb.requirements(SELLER, "1000");
    const cbPayload = await errCbScheme.createPaymentPayload(2, cbReqs);
    await expect(
      errCbScheme.schemeHooks.onPaymentResponse!({
        paymentPayload: { x402Version: 2, accepted: cbReqs, payload: cbPayload.payload },
        requirements: cbReqs,
        settleResponse: {
          success: true,
          transaction: payRequestDigest(decodePayRequestPayload(cbPayload.payload)),
          network: NETWORK,
          extra: {},
        },
      }),
    ).resolves.toBeUndefined();
    expect(errCbScheme.stats().receiptErrors).toBe(1);

    // settlement_pending always fails closed without returning { recovered: true }
    const opMismatch = new FakeClearingOperator();
    const mismatchScheme = makeScheme(opMismatch);
    const mismatchReqs = opMismatch.requirements(SELLER, "1000");
    const mismatchPayload = await mismatchScheme.createPaymentPayload(2, mismatchReqs);
    const mismatchHook = await mismatchScheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: mismatchReqs, payload: mismatchPayload.payload },
      requirements: mismatchReqs,
      settleResponse: {
        success: false,
        errorReason: "settlement_pending",
        transaction: CLEARING_EMPTY_ROOT,
        network: NETWORK,
      },
    });
    expect(mismatchHook).toBeUndefined();

    // Tampered prepare with jumped epoch must not evict unresolved payment before checkPrepare passes
    const opTamper = new FakeClearingOperator();
    const tamperScheme = makeScheme(opTamper);
    const tamperReqs = opTamper.requirements(SELLER, "1000");
    const unresolvedP1 = await tamperScheme.createPaymentPayload(2, tamperReqs);
    await opTamper.accept(decodePayRequestPayload(unresolvedP1.payload));
    await tamperScheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: tamperReqs, payload: unresolvedP1.payload },
      requirements: tamperReqs,
    });
    opTamper.editPrepare = resp => {
      // Jump epoch by +5 so classifyOutcome would mark unresolvedP1 "unknown", while corrupting paymentsRoot
      resp.typedData.message.epoch = (BigInt(resp.typedData.message.epoch) + 5n).toString();
      resp.next.typedData.message.epoch = (BigInt(resp.typedData.message.epoch) + 1n).toString();
      resp.typedData.message.payments = CLEARING_EMPTY_ROOT;
    };
    await expect(tamperScheme.createPaymentPayload(2, tamperReqs)).rejects.toThrow();
    expect(tamperScheme.stats()).toEqual({
      paid: 0,
      chargedNotServed: 0,
      unknown: 0,
      receiptErrors: 0,
    });
    // Next legitimate prepare still reconciles unresolvedP1 as chargedNotServed and succeeds
    opTamper.editPrepare = undefined;
    await pay(tamperScheme, opTamper, SELLER, "1000");
    expect(tamperScheme.stats()).toEqual({
      paid: 1,
      chargedNotServed: 1,
      unknown: 0,
      receiptErrors: 0,
    });

    // Adjacent-epoch (E -> E+1) continuity: tampered msg.previous is rejected before signing
    const opAdj = new FakeClearingOperator();
    const adjSigner = makeSigner();
    const adjScheme = makeScheme(opAdj, adjSigner);
    await pay(adjScheme, opAdj, SELLER, "1000");
    const signsBeforeCut = adjSigner.signCount();
    opAdj.cut();
    opAdj.editPrepare = resp => {
      resp.typedData.message.previous = CLEARING_EMPTY_ROOT;
    };
    await expect(
      adjScheme.createPaymentPayload(2, opAdj.requirements(SELLER, "1000")),
    ).rejects.toThrow(/previous epoch root/);
    expect(adjSigner.signCount()).toBe(signsBeforeCut);
    opAdj.editPrepare = undefined;
    await pay(adjScheme, opAdj, SELLER, "1000");
    expect(adjScheme.stats().paid).toBe(2);

    // Adjacent-epoch with an unresolved epoch-E payment that landed at end of E reconciles cleanly
    const opAdjUnres = new FakeClearingOperator();
    const adjUnresScheme = makeScheme(opAdjUnres);
    await pay(adjUnresScheme, opAdjUnres, SELLER, "1000");
    const unresReqs = opAdjUnres.requirements(SELLER, "1000");
    const unresPay = await adjUnresScheme.createPaymentPayload(2, unresReqs);
    await opAdjUnres.accept(decodePayRequestPayload(unresPay.payload));
    await adjUnresScheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: unresReqs, payload: unresPay.payload },
      requirements: unresReqs,
    });
    opAdjUnres.cut();
    await pay(adjUnresScheme, opAdjUnres, SELLER, "1000");
    expect(adjUnresScheme.stats()).toEqual({
      paid: 2,
      chargedNotServed: 1,
      unknown: 0,
      receiptErrors: 0,
    });

    // Aggregate total debit overflow across multiple recipients is rejected before signing
    const maxU64Minus100 = ((1n << 64n) - 1n - 100n).toString();
    const opOverflow = new FakeClearingOperator();
    opOverflow.fee = 0n;
    const prevEntries = [{ recipient: SELLER_2, cumulative: maxU64Minus100 }];
    const prevRoot = paymentsRoot(prevEntries);
    const prevSelfSig = await privateKeyToAccount(PAYER_KEY).signTypedData({
      domain: {
        name: "Base Micropayments",
        version: "1",
        chainId: 84532n,
        verifyingContract: opOverflow.deployment.settlement,
        salt: opOverflow.deployment.salt,
      },
      types: {
        State: [
          { name: "epoch", type: "uint64" },
          { name: "account", type: "address" },
          { name: "payments", type: "bytes32" },
          { name: "previous", type: "bytes32" },
        ],
      },
      primaryType: "State",
      message: {
        epoch: opOverflow.epoch,
        account: privateKeyToAccount(PAYER_KEY).address,
        payments: prevRoot,
        previous: CLEARING_EMPTY_ROOT,
      },
    });
    opOverflow.editPrepare = resp => {
      resp.previous = {
        cumulativeDebit: maxU64Minus100,
        payments: prevRoot,
        payerSignature: prevSelfSig,
        entries: prevEntries,
      };
      const newEntries = [...prevEntries, { recipient: SELLER, cumulative: "1000" }];
      resp.entries = newEntries;
      resp.typedData.message.payments = paymentsRoot(newEntries);
      resp.next.typedData.message.previous = prevRoot;
    };
    const overflowSigner = makeSigner();
    const overflowScheme = makeScheme(opOverflow, overflowSigner, { maxPerPayment: "5000" });
    await expect(
      overflowScheme.createPaymentPayload(2, opOverflow.requirements(SELLER, "1000")),
    ).rejects.toThrow(/overflows u64/);
    expect(overflowSigner.signCount()).toBe(0);
  });

  it("supports constructor operatorUrl override, canonical default, and ignores untrusted wire extra.operatorUrl", async () => {
    const op = new FakeClearingOperator();
    const seenUrls: string[] = [];
    const trackingFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.endsWith("/v1/epochs/current")) {
        return new Response("not found", { status: 404 });
      }
      return op.fetchFn("https://operator.example/v1/payments:prepare", init);
    };

    // 1. Constructor config.operatorUrl overrides deployment.operatorUrl and ignores wire extra.operatorUrl
    const customScheme = new ClearingEvmScheme({
      signer: makeSigner(),
      deployment: { ...op.deployment, operatorUrl: undefined },
      operatorUrl: "https://staging.operator.example/",
      maxPerPayment: "5000",
      fetch: trackingFetch,
    });
    const reqWithSpoofedUrl = op.requirements(SELLER, "1000");
    reqWithSpoofedUrl.extra = {
      ...reqWithSpoofedUrl.extra,
      operatorUrl: "https://evil.example",
    };
    await customScheme.createPaymentPayload(2, reqWithSpoofedUrl);
    expect(seenUrls).toEqual([
      "https://staging.operator.example/v1/payments:prepare",
      "https://staging.operator.example/v1/epochs/current",
    ]);

    // 2. Omitting operatorUrl uses canonical Base Sepolia URL
    seenUrls.length = 0;
    const canonicalScheme = new ClearingEvmScheme({
      signer: makeSigner(),
      deployment: { ...op.deployment, operatorUrl: undefined },
      maxPerPayment: "5000",
      fetch: trackingFetch,
    });
    await canonicalScheme.createPaymentPayload(2, op.requirements(SELLER, "1000"));
    expect(seenUrls).toEqual([
      "https://sepolia.micropayments.base.org/v1/payments:prepare",
      "https://sepolia.micropayments.base.org/v1/epochs/current",
    ]);

    // 3. Rejects config.operatorUrl when multiple networks are configured
    expect(
      () =>
        new ClearingEvmScheme({
          signer: makeSigner(),
          deployments: {
            "eip155:84532": op.deployment,
            "eip155:8453": { ...op.deployment, network: "eip155:8453" },
          },
          operatorUrl: "https://staging.operator.example",
          maxPerPayment: "5000",
        }),
    ).toThrow(/multiple deployments/);
  });

  it("signs steady-state payments locally with zero prepare calls, tracks spendable, and resyncs over TLS on stale_state and fee_mismatch", async () => {
    // (a) Steady-state local signing across multiple sellers (including SELLER_HIGH > FEE_ACCOUNT) and E -> E+1 cut
    const op = makeSyncedOperator();
    op.spendable = 10_000n;
    const scheme = makeScheme(op);

    const r1 = await pay(scheme, op, SELLER, "1000");
    const r2 = await pay(scheme, op, SELLER_HIGH, "1000");
    // Verify credits.sort put FEE_ACCOUNT (0xdAe9...) before SELLER_HIGH (0xf000...)
    expect(r2.credits[0].recipient.toLowerCase()).toBe(FEE_ACCOUNT.toLowerCase());
    expect(r2.credits[1].recipient.toLowerCase()).toBe(SELLER_HIGH.toLowerCase());
    expect(r2.latest).toBe(r1.payerState.payments);

    // The fallback settles without a prepare; the next payment refreshes the new epoch's fee.
    op.cut();
    const r3 = await pay(scheme, op, SELLER, "1000");
    expect(r3.payerState.epoch).toBe("10");
    expect(op.prepareCount).toBe(1);
    expect(op.currentEpochCount).toBe(1);
    const r4 = await pay(scheme, op, SELLER_2, "500");
    expect(r4.payerState.epoch).toBe("11");
    expect(op.prepareCount).toBe(2);
    expect(op.currentEpochCount).toBe(2);
    expect(scheme.stats()).toEqual({
      paid: 4,
      chargedNotServed: 0,
      unknown: 0,
      receiptErrors: 0,
    });

    // (b) Local spendable tracking refreshes over TLS when cached balance looks low (catches top-ups and refuses underfunded before signing)
    const opLow = makeSyncedOperator();
    opLow.spendable = 2020n; // exact spend for 2 x (1000 + 10)
    const lowSigner = makeSigner();
    const lowScheme = makeScheme(opLow, lowSigner);
    await pay(lowScheme, opLow, SELLER, "1000");
    await pay(lowScheme, opLow, SELLER, "1000");
    expect(opLow.prepareCount).toBe(1);

    // Local spendable is now 0 -> refreshes from operator; operator still reports 500 -> rejects before signing
    opLow.spendable = 500n;
    const signsBefore = lowSigner.signCount();
    await expect(
      lowScheme.createPaymentPayload(2, opLow.requirements(SELLER, "1000")),
    ).rejects.toThrow(/spendable balance/);
    expect(lowSigner.signCount()).toBe(signsBefore);
    expect(opLow.prepareCount).toBe(2);

    // Buyer tops up -> next call refreshes and succeeds
    opLow.spendable = 5000n;
    await pay(lowScheme, opLow, SELLER, "1000");
    expect(lowScheme.stats().paid).toBe(3);

    // (c) Concurrent device stale_state -> TLS resync proves pending dropped, verifies monotonic self-signed state, returns { recovered: true }
    const opStale = makeSyncedOperator();
    const dev1 = makeScheme(opStale, makeSigner(PAYER_KEY));
    const dev2 = makeScheme(opStale, makeSigner(PAYER_KEY));
    await pay(dev1, opStale, SELLER, "1000");
    await pay(dev2, opStale, SELLER_2, "500"); // advances epoch 10 state behind dev1's back

    const staleReqs = opStale.requirements(SELLER, "1000");
    const stalePayload = await dev1.createPaymentPayload(2, staleReqs);
    const resyncHook = await respondWithRefusal(
      dev1,
      staleReqs,
      stalePayload.payload,
      "clearing_operator_error",
    );
    expect(resyncHook).toEqual({ recovered: true });
    await pay(dev1, opStale, SELLER, "1000");
    expect(dev1.stats()).toEqual({
      paid: 2,
      chargedNotServed: 0,
      unknown: 0,
      receiptErrors: 0,
    });

    // (d) Fee rule change mid-epoch -> TLS resync sees fee changed, returns { recovered: true }, retry pays new fee
    const opFee = makeSyncedOperator();
    const feeScheme = makeScheme(opFee);
    await pay(feeScheme, opFee, SELLER, "1000");
    opFee.feeRule = {
      version: 1,
      flatMicro: "2000000", // flat 2 units
      ratePpm: 0,
      minMicro: "0",
      maxMicro: null,
    };
    const feeReqs = opFee.requirements(SELLER, "1000");
    const badFeePayload = await feeScheme.createPaymentPayload(2, feeReqs);
    const feeHook = await respondWithRefusal(
      feeScheme,
      feeReqs,
      badFeePayload.payload,
      "clearing_payment_refused",
    );
    expect(feeHook).toEqual({ recovered: true });
    const retried = await pay(feeScheme, opFee, SELLER, "1000");
    expect(
      retried.credits.find(c => c.recipient.toLowerCase() === FEE_ACCOUNT.toLowerCase())?.amount,
    ).toBe("2");

    // (e) Fee-free deployment (fee: null) signs locally with 1 credit and zero extra prepares
    const opFree = new FakeClearingOperator();
    opFree.serveCurrentEpoch = true;
    opFree.feeRule = null;
    const freeScheme = makeScheme(opFree);
    await pay(freeScheme, opFree, SELLER, "1000");
    const free2 = await pay(freeScheme, opFree, SELLER_2, "500");
    expect(free2.credits).toHaveLength(1);
    expect(opFree.prepareCount).toBe(1);
  });

  it("does not retry an open payment based on the next epoch's fee", async () => {
    const op = makeSyncedOperator();
    const scheme = makeScheme(op);
    await pay(scheme, op);
    const requirements = op.requirements();
    const pending = await scheme.createPaymentPayload(2, requirements);
    expect(op.prepareCount).toBe(1);

    op.cut();
    op.feeRule = null;
    const result = await respondWithRefusal(
      scheme,
      requirements,
      pending.payload,
      "clearing_payment_refused",
    );
    expect(op.prepareCount).toBe(2);
    expect(result).toBeUndefined();
  });

  it("refreshes fees after a fallback receipt before signing the next payment", async () => {
    const op = makeSyncedOperator();
    const scheme = makeScheme(op);
    const requirements = op.requirements();
    const first = await scheme.createPaymentPayload(2, requirements);

    op.cut();
    op.feeRule = { ...sepoliaRule, ratePpm: 2_000 };
    const accepted = await op.accept(decodePayRequestPayload(first.payload));
    await scheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: requirements, payload: first.payload },
      requirements,
      settleResponse: op.successSettle(accepted, SELLER),
    });
    expect(scheme.stats().paid).toBe(1);

    const next = await pay(scheme, op);
    expect(
      next.credits.find(c => c.recipient.toLowerCase() === FEE_ACCOUNT.toLowerCase())?.amount,
    ).toBe("2");
    expect(op.prepareCount).toBe(2);
    await pay(scheme, op);
    expect(op.prepareCount).toBe(2);
  });

  it("refuses auto-retry when TLS resync proves pending was taken, unchanged, or past E+1, and rejects same-epoch older state replay", async () => {
    // (a) Lying merchant settles payment then returns fake 402 -> TLS prepare sees taken -> NO auto-retry (zero double-charge!)
    const opTaken = makeSyncedOperator();
    const sTaken = makeScheme(opTaken);
    await pay(sTaken, opTaken, SELLER, "1000");
    const reqsTaken = opTaken.requirements(SELLER, "1000");
    const pTaken = await sTaken.createPaymentPayload(2, reqsTaken);
    await opTaken.accept(decodePayRequestPayload(pTaken.payload));
    const takenHook = await respondWithRefusal(
      sTaken,
      reqsTaken,
      pTaken.payload,
      "clearing_payment_refused",
    );
    expect(takenHook).toBeUndefined();
    expect(sTaken.stats()).toEqual({
      paid: 1,
      chargedNotServed: 1,
      unknown: 0,
      receiptErrors: 0,
    });

    // (b) Lying merchant returns fake 402 while pending is still open with unchanged fee -> NO auto-retry!
    const opOpen = makeSyncedOperator();
    const sOpen = makeScheme(opOpen);
    await pay(sOpen, opOpen, SELLER, "1000");
    const reqsOpen = opOpen.requirements(SELLER, "1000");
    const pOpen = await sOpen.createPaymentPayload(2, reqsOpen);
    const openHook = await respondWithRefusal(sOpen, reqsOpen, pOpen.payload, "invalid_payload");
    expect(openHook).toBeUndefined();

    // (c) Slow-loris merchant stalls across 2 epoch cuts -> TLS prepare shows unknown -> NO auto-retry!
    const opStall = makeSyncedOperator();
    const sStall = makeScheme(opStall);
    await pay(sStall, opStall, SELLER, "1000");
    const reqsStall = opStall.requirements(SELLER, "1000");
    const pStall = await sStall.createPaymentPayload(2, reqsStall);
    opStall.cut();
    opStall.cut();
    const stallHook = await respondWithRefusal(
      sStall,
      reqsStall,
      pStall.payload,
      "clearing_payment_refused",
    );
    expect(stallHook).toBeUndefined();
    expect(sStall.stats().unknown).toBe(1);

    // (d) Same-epoch replay of an older self-signed state (lower cumulative) is rejected
    const opReplay = new FakeClearingOperator();
    const sReplay = makeScheme(opReplay);
    const rFirst = await pay(sReplay, opReplay, SELLER, "1000");
    await pay(sReplay, opReplay, SELLER, "2000");
    opReplay.editPrepare = resp => {
      const olderEntries: ClearingEntry[] = [
        { recipient: SELLER, cumulative: "1000" },
        { recipient: FEE_ACCOUNT, cumulative: "10" },
      ];
      resp.previous = {
        cumulativeDebit: "1010",
        payments: rFirst.payerState.payments,
        payerSignature: rFirst.signature,
        entries: olderEntries,
      };
    };
    await expect(
      sReplay.createPaymentPayload(2, opReplay.requirements(SELLER_2, "500")),
    ).rejects.toThrow(/previous state/);

    // (e) Mismatched GET /v1/epochs/current falls back safely without caching stale feeRule
    const opMismatch = makeSyncedOperator();
    opMismatch.editCurrentEpoch = body => {
      body.epoch = "999";
    };
    const sMismatch = makeScheme(opMismatch);
    await pay(sMismatch, opMismatch, SELLER, "1000");
    await pay(sMismatch, opMismatch, SELLER, "1000");
    expect(opMismatch.prepareCount).toBe(2);
  });

  it("skips automatic retry when multi-device advances make pending outcome ambiguous", async () => {
    // (a) Same-epoch double-charge regression: P1 settles, device 2 advances state before recovery
    const opSameEpoch = makeSyncedOperator();
    const dev1 = makeScheme(opSameEpoch, makeSigner(PAYER_KEY));
    const dev2 = makeScheme(opSameEpoch, makeSigner(PAYER_KEY));
    await pay(dev1, opSameEpoch, SELLER, "1000");

    const reqs1 = opSameEpoch.requirements(SELLER, "1000");
    const p1 = await dev1.createPaymentPayload(2, reqs1);
    await opSameEpoch.accept(decodePayRequestPayload(p1.payload)); // P1 actually settled
    await pay(dev2, opSameEpoch, SELLER_2, "500"); // Device 2 advances epoch 10 before dev1 recovers

    const hookSame = await respondWithRefusal(dev1, reqs1, p1.payload, "clearing_operator_error");
    expect(hookSame).toBeUndefined();
    expect(dev1.stats()).toEqual({
      paid: 1,
      chargedNotServed: 0,
      unknown: 1,
      receiptErrors: 0,
    });

    // (b) Same-epoch ambiguous drop: P1 dropped, device 2 pays same seller >= P1 amount -> skip retry
    const opAmbigDrop = makeSyncedOperator();
    const a1 = makeScheme(opAmbigDrop, makeSigner(PAYER_KEY));
    const a2 = makeScheme(opAmbigDrop, makeSigner(PAYER_KEY));
    await pay(a1, opAmbigDrop, SELLER, "1000");
    const reqsAmbig = opAmbigDrop.requirements(SELLER, "1000");
    const pAmbig = await a1.createPaymentPayload(2, reqsAmbig);
    await pay(a2, opAmbigDrop, SELLER, "1000"); // Same seller, indistinguishable from P1 settling + dev2 paying
    await pay(a2, opAmbigDrop, SELLER_2, "500");
    const hookAmbig = await respondWithRefusal(
      a1,
      reqsAmbig,
      pAmbig.payload,
      "clearing_payment_refused",
    );
    expect(hookAmbig).toBeUndefined();
    expect(a1.stats().unknown).toBe(1);

    // (c) E -> E+1 cut after P1 settles and device 2 advances epoch E -> skip retry
    const opCross = makeSyncedOperator();
    const c1 = makeScheme(opCross, makeSigner(PAYER_KEY));
    const c2 = makeScheme(opCross, makeSigner(PAYER_KEY));
    await pay(c1, opCross, SELLER, "1000");
    const reqsCross = opCross.requirements(SELLER, "1000");
    const pCross = await c1.createPaymentPayload(2, reqsCross);
    await opCross.accept(decodePayRequestPayload(pCross.payload));
    await pay(c2, opCross, SELLER_2, "500");
    opCross.cut();
    const hookCross = await respondWithRefusal(
      c1,
      reqsCross,
      pCross.payload,
      "clearing_operator_error",
    );
    expect(hookCross).toBeUndefined();

    // (d) E closed at R0, P1 nextState settles in E+1, then device 2 pays in E+1 -> skip retry
    const opNextAmbig = makeSyncedOperator();
    const n1 = makeScheme(opNextAmbig, makeSigner(PAYER_KEY));
    const n2 = makeScheme(opNextAmbig, makeSigner(PAYER_KEY));
    await pay(n1, opNextAmbig, SELLER, "1000");
    const reqsNext = opNextAmbig.requirements(SELLER, "1000");
    const pNext = await n1.createPaymentPayload(2, reqsNext);
    opNextAmbig.cut(); // E closes at R0
    await opNextAmbig.accept(decodePayRequestPayload(pNext.payload)); // P1 nextState settles in E+1
    await pay(n2, opNextAmbig, SELLER_2, "500"); // Device 2 pays in E+1 before recovery
    const hookNext = await respondWithRefusal(
      n1,
      reqsNext,
      pNext.payload,
      "clearing_operator_error",
    );
    expect(hookNext).toBeUndefined();
    expect(n1.stats().unknown).toBe(1);

    // (e) Stateful multi-device interleaving invariant: automatic retry NEVER double-charges
    let rng = 20261213;
    const nextRand = () => {
      rng = (rng * 1664525 + 1013904223) >>> 0;
      return rng / 0x100000000;
    };
    const sellers: Hex[] = [SELLER, SELLER_2, SELLER_HIGH, STRANGER];
    const opFuzz = makeSyncedOperator();
    const d1 = makeScheme(opFuzz, makeSigner(PAYER_KEY));
    const d2 = makeScheme(opFuzz, makeSigner(PAYER_KEY));
    await pay(d1, opFuzz, SELLER, "1000");

    for (let step = 0; step < 40; step++) {
      const target = sellers[Math.floor(nextRand() * sellers.length)];
      const reqs = opFuzz.requirements(target, "1000");
      let p: Awaited<ReturnType<typeof d1.createPaymentPayload>>;
      try {
        p = await d1.createPaymentPayload(2, reqs);
      } catch {
        // Recover unresolved state via a fresh epoch cut when cross-epoch continuity failed closed.
        opFuzz.cut();
        opFuzz.cut();
        await pay(d1, opFuzz, SELLER, "1000");
        continue;
      }

      let settledCount = 0;
      if (nextRand() < 0.5) {
        try {
          await opFuzz.accept(decodePayRequestPayload(p.payload));
          settledCount += 1;
        } catch {
          // Operator refused stale state.
        }
      }
      if (nextRand() < 0.6) {
        const d2Target = sellers[Math.floor(nextRand() * sellers.length)];
        await pay(d2, opFuzz, d2Target, "1000");
      }
      if (nextRand() < 0.25) {
        opFuzz.cut();
      }

      const hook = await respondWithRefusal(d1, reqs, p.payload, "clearing_operator_error");
      if (hook && "recovered" in hook && hook.recovered) {
        const retry = await d1.createPaymentPayload(2, reqs);
        const opResp = await opFuzz.accept(decodePayRequestPayload(retry.payload));
        settledCount += 1;
        await d1.schemeHooks.onPaymentResponse!({
          paymentPayload: { x402Version: 2, accepted: reqs, payload: retry.payload },
          requirements: reqs,
          settleResponse: opFuzz.successSettle(opResp, target),
        });
      }
      expect(settledCount).toBeLessThanOrEqual(1);
    }
  });

  const recipientAt = (idx: number): Hex =>
    `0x${(0x3000 + idx).toString(16).padStart(40, "0")}` as Hex;

  it("rejects 65 prepared recipients before signing", async () => {
    const opPrep65 = new FakeClearingOperator();
    opPrep65.fee = 0n;
    const prev64: ClearingEntry[] = Array.from({ length: 64 }, (_, i) => ({
      recipient: recipientAt(i),
      cumulative: "100",
    }));
    const prev64Root = paymentsRoot(prev64);
    const prev64Sig = await privateKeyToAccount(PAYER_KEY).signTypedData({
      domain: {
        name: "Base Micropayments",
        version: "1",
        chainId: 84532n,
        verifyingContract: opPrep65.deployment.settlement,
        salt: opPrep65.deployment.salt,
      },
      types: {
        State: [
          { name: "epoch", type: "uint64" },
          { name: "account", type: "address" },
          { name: "payments", type: "bytes32" },
          { name: "previous", type: "bytes32" },
        ],
      },
      primaryType: "State",
      message: {
        epoch: opPrep65.epoch,
        account: privateKeyToAccount(PAYER_KEY).address,
        payments: prev64Root,
        previous: CLEARING_EMPTY_ROOT,
      },
    });
    opPrep65.editPrepare = resp => {
      resp.previous = {
        cumulativeDebit: "6400",
        payments: prev64Root,
        payerSignature: prev64Sig,
        entries: prev64,
      };
      const entries65 = [...prev64, { recipient: SELLER, cumulative: "1000" }].sort((a, b) =>
        compareAddress(a.recipient, b.recipient),
      );
      resp.entries = entries65;
      resp.typedData.message.payments = paymentsRoot(entries65);
      resp.next.typedData.message.previous = prev64Root;
    };
    const prep65Signer = makeSigner();
    const prep65Scheme = makeScheme(opPrep65, prep65Signer);
    await expect(
      prep65Scheme.createPaymentPayload(2, opPrep65.requirements(SELLER, "1000")),
    ).rejects.toThrow(/recipient limit/);
    expect(prep65Signer.signCount()).toBe(0);
  });

  it("refreshes a full 64-recipient cache before rejecting a new seller", async () => {
    const opFull = new FakeClearingOperator();
    opFull.serveCurrentEpoch = true;
    opFull.feeRule = null;
    opFull.fee = 0n;
    const fullSigner = makeSigner();
    const fullScheme = makeScheme(opFull, fullSigner);
    for (let i = 0; i < 64; i++) {
      await pay(fullScheme, opFull, recipientAt(i), "10");
    }
    expect(opFull.prepareCount).toBe(1);
    const signsAt64 = fullSigner.signCount();

    // Still same epoch -> refreshes once via prepare and rejects before signing
    await expect(
      fullScheme.createPaymentPayload(2, opFull.requirements(SELLER, "10")),
    ).rejects.toThrow(/recipient limit/);
    expect(opFull.prepareCount).toBe(2);
    expect(fullSigner.signCount()).toBe(signsAt64);

    // Next epoch opens -> full cached map refreshes once via prepare and succeeds for the new seller
    opFull.cut();
    await pay(fullScheme, opFull, SELLER, "10");
    expect(opFull.prepareCount).toBe(3);
    expect(fullScheme.stats().paid).toBe(65);
  }, 20_000);

  it("refreshes the cached fee before rejecting a payment over maxPerPayment", async () => {
    const opFeeDrop = new FakeClearingOperator();
    opFeeDrop.serveCurrentEpoch = true;
    opFeeDrop.feeRule = {
      version: 1,
      flatMicro: "1000000000", // flat 1000 units
      ratePpm: 0,
      minMicro: "0",
      maxMicro: null,
    };
    const feeSigner = makeSigner();
    const feeScheme = makeScheme(opFeeDrop, feeSigner, { maxPerPayment: "1500" });
    await pay(feeScheme, opFeeDrop, SELLER, "400"); // 400 + 1000 = 1400 <= 1500
    expect(opFeeDrop.prepareCount).toBe(1);

    // Cached fee (1000) + 1200 > 1500, but live fee has dropped to 100 -> refresh succeeds
    opFeeDrop.feeRule = {
      version: 1,
      flatMicro: "100000000", // flat 100 units
      ratePpm: 0,
      minMicro: "0",
      maxMicro: null,
    };
    await pay(feeScheme, opFeeDrop, SELLER, "1200"); // 1200 + 100 = 1300 <= 1500
    expect(opFeeDrop.prepareCount).toBe(2);

    // Live fee still exceeds cap -> refreshes once and rejects without signing
    const signsBeforeCap = feeSigner.signCount();
    await expect(
      feeScheme.createPaymentPayload(2, opFeeDrop.requirements(SELLER, "1450")),
    ).rejects.toThrow(/maxPerPayment/);
    expect(opFeeDrop.prepareCount).toBe(3);
    expect(feeSigner.signCount()).toBe(signsBeforeCap);
  });

  it("bases cache freshness on send time and deployment epochSeconds, and honors localSigning: false opt-out", async () => {
    // (a) Short-epoch deployment (epochSeconds = 6 -> 5000 ms freshness): delayed receipts do not extend expired epochs
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const opShort = makeSyncedOperator();
      const shortDeployment: ClearingDeployment = { ...opShort.deployment, epochSeconds: 6 };
      const shortScheme = makeScheme(opShort, makeSigner(), {
        deployments: { [NETWORK]: shortDeployment },
      });

      // Cold start at t=0, receipt arrives at t=3s -> still within original 5s window (local sign succeeds)
      const reqs1 = opShort.requirements(SELLER, "1000");
      const p1 = await shortScheme.createPaymentPayload(2, reqs1);
      const r1 = await opShort.accept(decodePayRequestPayload(p1.payload));
      vi.advanceTimersByTime(3_000);
      await shortScheme.schemeHooks.onPaymentResponse!({
        paymentPayload: { x402Version: 2, accepted: reqs1, payload: p1.payload },
        requirements: reqs1,
        settleResponse: opShort.successSettle(r1, SELLER),
      });
      await pay(shortScheme, opShort, SELLER, "1000");
      expect(opShort.prepareCount).toBe(1);

      // Advance another 2.1s (t=5.1s from epoch sync) -> same-epoch receipts did NOT extend syncedAtMs -> refreshes via prepare
      vi.advanceTimersByTime(2_100);
      await pay(shortScheme, opShort, SELLER, "1000");
      expect(opShort.prepareCount).toBe(2);

      // Delayed receipt after epoch cut: payment sent at t=5.1s settles in E+1, receipt arrives 6s later -> expired!
      opShort.cut();
      const reqsDelayed = opShort.requirements(SELLER, "1000");
      const pDelayed = await shortScheme.createPaymentPayload(2, reqsDelayed);
      const rDelayed = await opShort.accept(decodePayRequestPayload(pDelayed.payload));
      vi.advanceTimersByTime(6_000); // > 5000 ms epoch freshness
      await shortScheme.schemeHooks.onPaymentResponse!({
        paymentPayload: { x402Version: 2, accepted: reqsDelayed, payload: pDelayed.payload },
        requirements: reqsDelayed,
        settleResponse: opShort.successSettle(rDelayed, SELLER),
      });
      await pay(shortScheme, opShort, SELLER, "1000");
      expect(opShort.prepareCount).toBe(3);
    } finally {
      vi.useRealTimers();
    }

    // (b) localSigning: false preserves per-payment prepare behavior, skips /v1/epochs/current, and skips auto-retry
    const opOptOut = makeSyncedOperator();
    const optOut = makeScheme(opOptOut, makeSigner(), { localSigning: false });
    await pay(optOut, opOptOut, SELLER, "1000");
    await pay(optOut, opOptOut, SELLER, "1000");
    await pay(optOut, opOptOut, SELLER_2, "500");
    expect(opOptOut.prepareCount).toBe(3);
    expect(opOptOut.currentEpochCount).toBe(0);

    const optOutReqs = opOptOut.requirements(SELLER, "1000");
    const optOutPayload = await optOut.createPaymentPayload(2, optOutReqs);
    const optOutHook = await respondWithRefusal(
      optOut,
      optOutReqs,
      optOutPayload.payload,
      "clearing_payment_refused",
    );
    expect(optOutHook).toBeUndefined();
    expect(opOptOut.prepareCount).toBe(4);
    expect(opOptOut.currentEpochCount).toBe(0);

    // (c) Deployment without epochSeconds safely stays on per-payment prepare (no guessed freshness window)
    const opNoEpochSec = makeSyncedOperator();
    const depWithoutEpochSec: ClearingDeployment = {
      ...opNoEpochSec.deployment,
      epochSeconds: undefined,
    };
    const noEpochScheme = makeScheme(opNoEpochSec, makeSigner(), {
      deployments: { [NETWORK]: depWithoutEpochSec },
    });
    await pay(noEpochScheme, opNoEpochSec, SELLER, "1000");
    await pay(noEpochScheme, opNoEpochSec, SELLER, "1000");
    expect(opNoEpochSec.prepareCount).toBe(2);
    expect(opNoEpochSec.currentEpochCount).toBe(0);

    // (d) Mismatched deploymentId in GET /v1/epochs/current does not cache
    const opBadId = makeSyncedOperator();
    opBadId.editCurrentEpoch = body => {
      body.deploymentId = CLEARING_EMPTY_ROOT;
    };
    const badIdScheme = makeScheme(opBadId);
    await pay(badIdScheme, opBadId, SELLER, "1000");
    await pay(badIdScheme, opBadId, SELLER, "1000");
    expect(opBadId.prepareCount).toBe(2);
  });

  it("rejects zero-address payer and feeAccount payer at construction", () => {
    const op = new FakeClearingOperator();
    const baseSigner = makeSigner();
    const zeroSigner: ClientEvmSigner = {
      address: "0x0000000000000000000000000000000000000000",
      signTypedData: baseSigner.signTypedData,
    };
    expect(
      () =>
        new ClearingEvmScheme({
          signer: zeroSigner,
          deployment: op.deployment,
          maxPerPayment: "5000",
        }),
    ).toThrow(/zero address/);

    const feeAccountSigner: ClientEvmSigner = {
      address: FEE_ACCOUNT,
      signTypedData: baseSigner.signTypedData,
    };
    expect(
      () =>
        new ClearingEvmScheme({
          signer: feeAccountSigner,
          deployment: op.deployment,
          maxPerPayment: "5000",
        }),
    ).toThrow(/feeAccount/);
    expect(
      () =>
        new ClearingEvmScheme({
          signer: feeAccountSigner,
          deployments: { [NETWORK]: op.deployment },
          maxPerPayment: "5000",
        }),
    ).toThrow(/feeAccount/);
  });

  it("bounds hanging async accessKey suppliers with operatorTimeoutMs and AbortSignal without deadlocking", async () => {
    const op = new FakeClearingOperator();
    let hangKey = true;
    const scheme = makeScheme(op, makeSigner(), {
      operatorTimeoutMs: 50,
      accessKey: () =>
        hangKey ? new Promise<string>(() => undefined) : Promise.resolve("fresh-key"),
    });

    const firstAttempt = scheme.createPaymentPayload(2, op.requirements(SELLER, "1000"));
    await expect(firstAttempt).rejects.toSatisfy(
      (err: unknown) => err instanceof ClearingOperatorError && err.code === "transport_error",
    );
    expect(op.prepareCount).toBe(0);

    // account.lock must be released after the timed-out accessKey supplier so subsequent payments succeed
    hangKey = false;
    await pay(scheme, op, SELLER, "1000");
    expect(op.prepareCount).toBe(1);
    expect(scheme.stats().paid).toBe(1);

    // fetchClearingDeployment honors timeoutMs during accessKey resolution
    const fetchSpy = vi.fn<typeof fetch>();
    await expect(
      fetchClearingDeployment(NETWORK, {
        operatorUrl: "https://operator.example",
        timeoutMs: 50,
        accessKey: () => new Promise<string>(() => undefined),
        fetch: fetchSpy,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ClearingOperatorError && err.code === "transport_error",
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // fetchClearingDeployment honors caller AbortSignal during accessKey resolution
    const controller = new AbortController();
    const pendingFetch = fetchClearingDeployment(NETWORK, {
      operatorUrl: "https://operator.example",
      timeoutMs: 5_000,
      signal: controller.signal,
      accessKey: () => new Promise<string>(() => undefined),
      fetch: fetchSpy,
    });
    controller.abort();
    await expect(pendingFetch).rejects.toSatisfy(
      (err: unknown) => err instanceof ClearingOperatorError && err.code === "transport_error",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
