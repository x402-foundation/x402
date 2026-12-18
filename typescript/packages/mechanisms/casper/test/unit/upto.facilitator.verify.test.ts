import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { newSpeculativeClient, speculativeExec } = vi.hoisted(() => {
  const speculativeExec = vi.fn();
  return {
    speculativeExec,
    newSpeculativeClient: vi.fn(function () {
      return { speculativeExec };
    }),
  };
});

vi.mock("casper-js-sdk", async importOriginal => {
  const actual = await importOriginal<typeof import("casper-js-sdk")>();
  return { ...actual, SpeculativeClient: { newSpeculativeClient } };
});

import { KeyAlgorithm, PrivateKey, type Deploy } from "casper-js-sdk";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { UptoCasperScheme, type UptoCasperSchemeConfig } from "../../src/upto/facilitator/scheme";
import { UptoCasperScheme as UptoClientScheme } from "../../src/upto/client/scheme";
import * as errors from "../../src/upto/facilitator/errors";
import {
  buildSettleCall,
  verifyUpto,
  type VerifyDeps,
  type VerifyPhase,
} from "../../src/upto/facilitator/verify";
import type { ChainReader, ChainView } from "../../src/upto/facilitator/state";
import { buildUptoPermit2Digest } from "../../src/permit2";
import { toClientCasperSigner } from "../../src/signer";
import { DEFAULT_UPTO_PAYMENT_MOTES, UPTO_CONTRACTS_BY_NETWORK } from "../../src/constants";
import { bytesToHex, hexToBytes } from "../../src/utils";
import type {
  FacilitatorCasperSigner,
  UptoCasperPayload,
  UptoPermit2Authorization,
} from "../../src/types";

const NETWORK = "casper:casper-test";
const MAINNET = "casper:casper";
const ASSET = "0cb6f94834c60510d532b0ae077b18b4100874a4c867396d61c2b13c790ead52";
const PAY_TO = "0076d080b4e769f0b29c77fc6472d6e425710840c2f46a4506e5544d2ce34f43a3";
const AMOUNT = "1000000";
const RPC_URL = "http://rpc.invalid/rpc";
const SPECULATIVE_URL = "http://speculative.invalid/rpc";
const NOW_MS = 1_800_000_000_000;
const NOW = BigInt(NOW_MS / 1000);
const CONTRACTS = UPTO_CONTRACTS_BY_NETWORK[NETWORK];
const SECP256K1_N = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");

const payerEd25519 = PrivateKey.fromHex("01".repeat(32), KeyAlgorithm.ED25519);
const payerSecp256k1 = PrivateKey.fromHex("11".repeat(32), KeyAlgorithm.SECP256K1);
const facilitatorKey = PrivateKey.fromHex("02".repeat(32), KeyAlgorithm.ED25519);
const otherKey = PrivateKey.fromHex("03".repeat(32), KeyAlgorithm.ED25519);
const FACILITATOR = "00" + facilitatorKey.publicKey.accountHash().toHex();
const OTHER_ADDRESS = "00" + otherKey.publicKey.accountHash().toHex();

const someEffects = [{ key: "hash-" + "00".repeat(32), kind: "Identity" }];

type Fixture = {
  scheme: UptoCasperScheme;
  signer: { [K in keyof FacilitatorCasperSigner]: ReturnType<typeof vi.fn> };
  payload: PaymentPayload;
  requirements: PaymentRequirements;
  view: ChainView;
  viewErr?: Error;
  reader: ReturnType<typeof vi.fn>;
  payerKey: PrivateKey;
  payer: string;
};

const p = (f: Fixture) => f.payload.payload as unknown as UptoCasperPayload;
const auth = (f: Fixture): UptoPermit2Authorization => p(f).permit2Authorization;

/**
 * Builds a fixture whose payload is signed by the real upto client and whose
 * chain view accepts it.
 *
 * @param payerKey - Payer private key.
 * @param config - Facilitator scheme config.
 * @returns Fixture.
 */
async function newFixture(
  payerKey: PrivateKey = payerEd25519,
  config: UptoCasperSchemeConfig = {},
): Promise<Fixture> {
  const requirements: PaymentRequirements = {
    scheme: "upto",
    network: NETWORK,
    asset: ASSET,
    amount: AMOUNT,
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { facilitatorAddress: FACILITATOR },
  };
  const clientSigner = toClientCasperSigner(payerKey);
  const result = await new UptoClientScheme(clientSigner).createPaymentPayload(2, requirements);
  const signer = {
    getNetworkConfig: vi.fn(async () => ({ chainName: "casper-test", rpcUrl: RPC_URL })),
    getAddresses: vi.fn(() => [FACILITATOR]),
    getPublicKeyHex: vi.fn(() => facilitatorKey.publicKey.toHex()),
    getSpeculativeRpcUrl: vi.fn((): string | undefined => undefined),
    signTransaction: vi.fn(async () => {}),
    putTransaction: vi.fn(),
    waitForTransaction: vi.fn(),
  };
  const f = {
    scheme: new UptoCasperScheme(signer as unknown as FacilitatorCasperSigner, config),
    signer,
    payload: {
      x402Version: 2,
      accepted: { ...requirements },
      payload: result.payload,
    },
    requirements,
    view: {
      chainTime: NOW,
      nonceUsed: false,
      paused: false,
      allowance: 1_000_000n,
      balance: 1_000_000n,
    },
    payerKey,
    payer: clientSigner.accountAddress(),
  } as Fixture;
  f.reader = vi.fn(async () => {
    if (f.viewErr) throw f.viewErr;
    return { ...f.view };
  });
  (f.scheme as unknown as { chainReader: ChainReader }).chainReader =
    f.reader as unknown as ChainReader;
  return f;
}

/**
 * Re-signs the fixture's (possibly edited) authorization with the payer key.
 *
 * @param f - Fixture.
 */
function resign(f: Fixture) {
  const digest = buildUptoPermit2Digest(NETWORK, CONTRACTS.permit2Package, auth(f));
  p(f).signature = bytesToHex(f.payerKey.signAndAddAlgorithmBytes(digest));
}

const depsOf = (f: Fixture) => (f.scheme as unknown as { verifyDeps(): VerifyDeps }).verifyDeps();

const runVerifyUpto = (f: Fixture, phase: VerifyPhase) =>
  verifyUpto(depsOf(f), f.payload, f.requirements, phase);

async function expectReason(f: Fixture, reason: string) {
  const resp = await f.scheme.verify(f.payload, f.requirements);
  expect(resp.isValid).toBe(false);
  expect(resp.invalidReason, resp.invalidMessage).toBe(reason);
  return resp;
}

async function expectValid(f: Fixture) {
  const resp = await f.scheme.verify(f.payload, f.requirements);
  expect(resp, resp.invalidMessage).toEqual({ isValid: true, payer: f.payer });
}

async function expectSettleReason(f: Fixture, reason: string) {
  const result = await runVerifyUpto(f, "settle");
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.response.invalidReason).toBe(reason);
}

const simulatedDeploy = (): Deploy => speculativeExec.mock.calls[0][1] as Deploy;

describe("upto facilitator verify", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
    newSpeculativeClient.mockClear();
    speculativeExec.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("accepts a valid ed25519 payload and reads chain state once", async () => {
    const f = await newFixture();
    await expectValid(f);
    expect(f.reader).toHaveBeenCalledTimes(1);
    const [rpcUrl, contracts, asset, owner, nonce] = f.reader.mock.calls[0];
    expect(rpcUrl).toBe(RPC_URL);
    expect(contracts).toEqual(CONTRACTS);
    expect(asset).toBe(ASSET);
    expect(bytesToHex(owner as Uint8Array)).toBe(f.payer);
    expect(nonce).toBe(BigInt(auth(f).nonce));
    expect(newSpeculativeClient).not.toHaveBeenCalled();
  });

  it("accepts a valid secp256k1 payload", async () => {
    await expectValid(await newFixture(payerSecp256k1));
  });

  it("returns every verified field parsed once", async () => {
    const f = await newFixture();
    const result = await runVerifyUpto(f, "verify");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const v = result.verified;
    const a = auth(f);
    expect(v.payer).toBe(f.payer);
    expect(v.network).toBe(NETWORK);
    expect(v.networkConfig.rpcUrl).toBe(RPC_URL);
    expect(v.contracts).toEqual(CONTRACTS);
    expect(v.transferAmount).toBe(1_000_000n);
    expect(v.permittedAmount).toBe(1_000_000n);
    expect(v.nonce).toBe(BigInt(a.nonce));
    expect(v.deadline).toBe(BigInt(a.deadline));
    expect(v.validAfter).toBe(BigInt(a.witness.validAfter));
    expect(bytesToHex(v.from)).toBe(f.payer);
    expect(bytesToHex(v.token)).toBe("01" + ASSET);
    expect(bytesToHex(v.to)).toBe(PAY_TO);
    expect(bytesToHex(v.facilitator)).toBe(FACILITATOR);
    expect(bytesToHex(v.signature)).toBe(p(f).signature);
    expect(v.publicKey.toHex()).toBe(p(f).publicKey);
    expect(v.payload.permit2Authorization.nonce).toBe(a.nonce);
  });

  describe("rejects", () => {
    type Row = [name: string, change: (f: Fixture) => void, reason: string, beforeParse?: true];
    const rows: Row[] = [
      // 1. Scheme, network, parsing.
      [
        "accepted scheme is not upto",
        f => (f.payload.accepted.scheme = "exact"),
        errors.ErrUnsupportedScheme,
        true,
      ],
      [
        "accepted network differs",
        f => (f.payload.accepted.network = MAINNET),
        errors.ErrInvalidNetwork,
        true,
      ],
      [
        "upto not deployed on network",
        f => {
          f.payload.accepted.network = MAINNET;
          f.requirements.network = MAINNET;
        },
        errors.ErrInvalidNetwork,
        true,
      ],
      [
        "signer lacks network",
        f => f.signer.getNetworkConfig.mockRejectedValue(new Error("not configured")),
        errors.ErrInvalidNetwork,
        true,
      ],
      [
        "missing payload field",
        f => delete (f.payload.payload as Record<string, unknown>).signature,
        errors.ErrInvalidPayload,
        true,
      ],
      [
        "payer is a contract address",
        f => (auth(f).from = "01" + f.payer.slice(2)),
        errors.ErrInvalidPayload,
      ],
      [
        "uppercase address",
        f => (auth(f).witness.to = PAY_TO.toUpperCase()),
        errors.ErrInvalidPayload,
      ],
      ["short address", f => (auth(f).spender = "01abcd"), errors.ErrInvalidPayload],
      [
        "amount with leading zero",
        f => (auth(f).permitted.amount = "0" + AMOUNT),
        errors.ErrInvalidPayload,
      ],
      [
        "amount above u256",
        f => (auth(f).permitted.amount = (2n ** 256n).toString()),
        errors.ErrInvalidPayload,
      ],
      ["negative validAfter", f => (auth(f).witness.validAfter = "-1"), errors.ErrInvalidPayload],
      // 2. Bindings.
      [
        "token is not 01 + asset",
        f => (auth(f).permitted.token = "01" + "ab".repeat(32)),
        errors.ErrPermit2TokenMismatch,
      ],
      [
        "token has account tag",
        f => (auth(f).permitted.token = "00" + ASSET),
        errors.ErrPermit2TokenMismatch,
      ],
      [
        "witness.to is not payTo",
        f => (auth(f).witness.to = "00" + "ab".repeat(32)),
        errors.ErrPermit2RecipientMismatch,
      ],
      [
        "witness.facilitator is not extra.facilitatorAddress",
        f => (f.requirements.extra = { facilitatorAddress: "00" + "ab".repeat(32) }),
        errors.ErrFacilitatorMismatch,
      ],
      [
        "extra.facilitatorAddress missing",
        f => (f.requirements.extra = undefined as unknown as Record<string, unknown>),
        errors.ErrFacilitatorMismatch,
      ],
      [
        "witness.facilitator not a signer address",
        f => f.signer.getAddresses.mockReturnValue(["00" + "ab".repeat(32)]),
        errors.ErrFacilitatorMismatch,
      ],
      [
        "spender is another contract",
        f => (auth(f).spender = "01" + "ab".repeat(32)),
        errors.ErrPermit2InvalidSpender,
      ],
      [
        "spender is the proxy with account tag",
        f => (auth(f).spender = "00" + auth(f).spender.slice(2)),
        errors.ErrPermit2InvalidSpender,
      ],
      [
        "self payment",
        f => {
          f.requirements.payTo = f.payer;
          auth(f).witness.to = f.payer;
        },
        errors.ErrSelfPayment,
      ],
      // 3. Signature.
      [
        "tampered permitted.amount",
        f => (auth(f).permitted.amount = "999999"),
        errors.ErrPermit2InvalidSignature,
      ],
      ["tampered nonce", f => (auth(f).nonce = "7"), errors.ErrPermit2InvalidSignature],
      [
        "public key of another account",
        f => (p(f).publicKey = otherKey.publicKey.toHex()),
        errors.ErrPermit2InvalidSignature,
      ],
      [
        "from is not the public key's account",
        f => (auth(f).from = OTHER_ADDRESS),
        errors.ErrPermit2InvalidSignature,
      ],
      [
        "signature tag disagrees",
        f => (p(f).signature = "02" + p(f).signature.slice(2)),
        errors.ErrPermit2InvalidSignature,
      ],
      ["signature not hex", f => (p(f).signature = "zz"), errors.ErrPermit2InvalidSignature],
      [
        "signature truncated",
        f => (p(f).signature = p(f).signature.slice(0, 128)),
        errors.ErrPermit2InvalidSignature,
      ],
      ["public key malformed", f => (p(f).publicKey = "01abcd"), errors.ErrPermit2InvalidSignature],
      // 4. Amount.
      [
        "requirements amount differs",
        f => (f.requirements.amount = "999999"),
        errors.ErrPermit2AmountMismatch,
      ],
      [
        "requirements amount malformed",
        f => (f.requirements.amount = "1e6"),
        errors.ErrPermit2AmountMismatch,
      ],
      // 5–9. Chain state.
      [
        "chain time before validAfter",
        f => (f.view.chainTime = BigInt(auth(f).witness.validAfter) - 1n),
        errors.ErrPermit2NotYetValid,
      ],
      [
        "chain time after deadline",
        f => (f.view.chainTime = BigInt(auth(f).deadline) + 1n),
        errors.ErrPermit2DeadlineExpired,
      ],
      [
        "deadline leaves under eight seconds",
        f => (f.view.chainTime = BigInt(auth(f).deadline) - 7n),
        errors.ErrInvalidDeadline,
      ],
      [
        "deadline beyond maxTimeoutSeconds plus skew",
        f => (f.requirements.maxTimeoutSeconds = 10),
        errors.ErrInvalidDeadline,
      ],
      ["nonce used", f => (f.view.nonceUsed = true), errors.ErrPermit2InvalidNonce],
      ["permit2 paused", f => (f.view.paused = true), errors.ErrPermit2Paused],
      [
        "used nonce outranks paused",
        f => {
          f.view.nonceUsed = true;
          f.view.paused = true;
        },
        errors.ErrPermit2InvalidNonce,
      ],
      [
        "paused outranks allowance",
        f => {
          f.view.paused = true;
          f.view.allowance = 0n;
        },
        errors.ErrPermit2Paused,
      ],
      ["allowance one below", f => (f.view.allowance -= 1n), errors.ErrPermit2AllowanceRequired],
      ["balance one below", f => (f.view.balance -= 1n), errors.ErrInsufficientFunds],
      ["chain read fails", f => (f.viewErr = new Error("rpc down")), errors.ErrPreflightFailed],
    ];

    it.each(rows)("%s", async (_name, change, reason, beforeParse) => {
      const f = await newFixture();
      change(f);
      const resp = await expectReason(f, reason);
      expect(resp.payer).toBe(beforeParse ? undefined : auth(f).from);
    });
  });

  describe("deadline window", () => {
    it("accepts exactly eight seconds left", async () => {
      const f = await newFixture();
      f.view.chainTime = BigInt(auth(f).deadline) - 8n;
      await expectValid(f);
    });

    it("accepts a deadline at maxTimeoutSeconds plus skew, not one second later", async () => {
      const f = await newFixture();
      auth(f).witness.validAfter = "0";
      resign(f);
      f.view.chainTime = BigInt(auth(f).deadline) - 300n - 60n;
      await expectValid(f);
      f.view.chainTime -= 1n;
      await expectReason(f, errors.ErrInvalidDeadline);
    });

    it("honours a custom deadlineSkewSeconds", async () => {
      const f = await newFixture(payerEd25519, { deadlineSkewSeconds: 120 });
      f.requirements.maxTimeoutSeconds = 180;
      await expectValid(f);

      const g = await newFixture();
      g.requirements.maxTimeoutSeconds = 180;
      await expectReason(g, errors.ErrInvalidDeadline);
    });

    it.each([Infinity, -Infinity, NaN, -1])(
      "uses the 60 second default for an unusable deadlineSkewSeconds (%s)",
      async deadlineSkewSeconds => {
        const f = await newFixture(payerEd25519, { deadlineSkewSeconds });
        auth(f).witness.validAfter = "0";
        resign(f);
        f.view.chainTime = BigInt(auth(f).deadline) - 300n - 60n;
        await expectValid(f);
        f.view.chainTime -= 1n;
        await expectReason(f, errors.ErrInvalidDeadline);
      },
    );

    it("rejects a u64::MAX deadline without overflow", async () => {
      const f = await newFixture();
      auth(f).deadline = "18446744073709551615";
      resign(f);
      await expectReason(f, errors.ErrInvalidDeadline);
    });

    it("accepts a sane deadline with maxTimeoutSeconds = MAX_SAFE_INTEGER", async () => {
      const f = await newFixture();
      f.requirements.maxTimeoutSeconds = Number.MAX_SAFE_INTEGER;
      await expectValid(f);
    });
  });

  it.each([
    ["r is zero", (sig: string) => sig.slice(0, 2) + "00".repeat(32) + sig.slice(66)],
    [
      "r is the curve order",
      (sig: string) => sig.slice(0, 2) + SECP256K1_N.toString(16) + sig.slice(66),
    ],
    ["s is zero", (sig: string) => sig.slice(0, 66) + "00".repeat(32)],
  ])("rejects a secp256k1 signature whose %s", async (_name, change) => {
    const f = await newFixture(payerSecp256k1);
    p(f).signature = change(p(f).signature);
    await expectReason(f, errors.ErrPermit2InvalidSignature);
    expect(f.reader).not.toHaveBeenCalled();
  });

  it("rejects a high-s secp256k1 signature before reading chain state", async () => {
    const f = await newFixture(payerSecp256k1);
    const sig = hexToBytes(p(f).signature);
    const s = BigInt("0x" + bytesToHex(sig.slice(33)));
    const highS = (SECP256K1_N - s).toString(16).padStart(64, "0");
    p(f).signature = bytesToHex(sig.slice(0, 33)) + highS;
    await expectReason(f, errors.ErrPermit2InvalidSignature);
    expect(f.reader).not.toHaveBeenCalled();
  });

  it.each([
    ["deadline", "18446744073709551616"],
    ["nonce", "0x07"],
  ] as const)("rejects an unparseable %s before reading chain state", async (field, value) => {
    const f = await newFixture();
    auth(f)[field] = value;
    await expectReason(f, errors.ErrInvalidPayload);
    expect(f.reader).not.toHaveBeenCalled();
  });

  it("sets payer only after the payload parses", async () => {
    const f = await newFixture();
    f.payload.accepted.scheme = "exact";
    expect((await expectReason(f, errors.ErrUnsupportedScheme)).payer).toBeUndefined();

    const g = await newFixture();
    g.view.nonceUsed = true;
    expect((await expectReason(g, errors.ErrPermit2InvalidNonce)).payer).toBe(g.payer);
  });

  it("matches uppercase requirements addresses and signer account hashes", async () => {
    const f = await newFixture();
    f.requirements.asset = ASSET.toUpperCase();
    f.requirements.payTo = PAY_TO.toUpperCase();
    f.requirements.extra = { facilitatorAddress: FACILITATOR.toUpperCase() };
    f.signer.getAddresses.mockReturnValue([FACILITATOR.slice(2).toUpperCase()]);
    await expectValid(f);
    expect(f.reader.mock.calls[0][2]).toBe(ASSET);
  });

  describe("settle phase", () => {
    it("checks allowance and balance against a partial settlement amount", async () => {
      const f = await newFixture();
      f.requirements.amount = "1858";
      f.view.allowance = 1858n;
      f.view.balance = 1858n;
      const result = await runVerifyUpto(f, "settle");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.verified.transferAmount).toBe(1858n);
      expect(result.verified.permittedAmount).toBe(1_000_000n);
    });

    it("settles the full amount", async () => {
      const f = await newFixture();
      const result = await runVerifyUpto(f, "settle");
      expect(result.ok && result.verified.transferAmount).toBe(1_000_000n);
    });

    it("rejects a settlement above the permitted amount before reading chain state", async () => {
      const f = await newFixture();
      f.requirements.amount = "1000001";
      await expectSettleReason(f, errors.ErrSettlementExceedsAmount);
      expect(f.reader).not.toHaveBeenCalled();
    });

    it("rejects a malformed settlement amount", async () => {
      const f = await newFixture();
      f.requirements.amount = "-1";
      await expectSettleReason(f, errors.ErrInvalidPayload);
    });

    it("rejects an allowance below the settlement amount", async () => {
      const f = await newFixture();
      f.requirements.amount = "1858";
      f.view.allowance = 1857n;
      await expectSettleReason(f, errors.ErrPermit2AllowanceRequired);
    });

    /**
     * Builds a fixture settling zero.
     *
     * @returns Fixture.
     */
    async function zeroSettle() {
      const f = await newFixture();
      f.requirements.amount = "0";
      return f;
    }

    it("skips every chain check for a zero settlement", async () => {
      const f = await zeroSettle();
      f.view.allowance = 0n;
      f.view.balance = 0n;
      f.signer.getSpeculativeRpcUrl.mockReturnValue(SPECULATIVE_URL);
      const result = await runVerifyUpto(f, "settle");
      expect(result.ok && result.verified.transferAmount).toBe(0n);
      expect(f.reader).not.toHaveBeenCalled();
      expect(speculativeExec).not.toHaveBeenCalled();
      expect(f.signer.signTransaction).not.toHaveBeenCalled();
    });

    it("ignores a paused Permit2 for a zero settlement", async () => {
      const f = await zeroSettle();
      f.view.paused = true;
      const result = await runVerifyUpto(f, "settle");
      expect(result.ok).toBe(true);
    });

    it.each<[string, (f: Fixture) => void]>([
      ["a used nonce", f => (f.view.nonceUsed = true)],
      ["chain time after deadline", f => (f.view.chainTime = BigInt(auth(f).deadline) + 1n)],
      [
        "chain time before validAfter",
        f => (f.view.chainTime = BigInt(auth(f).witness.validAfter) - 1n),
      ],
      [
        "a deadline beyond maxTimeoutSeconds plus skew",
        f => (f.requirements.maxTimeoutSeconds = 10),
      ],
      ["a failing chain read", f => (f.viewErr = new Error("rpc down"))],
    ])("accepts a zero settlement despite %s", async (_name, change) => {
      const f = await zeroSettle();
      change(f);
      const result = await runVerifyUpto(f, "settle");
      expect(result.ok, result.ok ? "" : result.response.invalidMessage).toBe(true);
      expect(f.reader).not.toHaveBeenCalled();
    });

    it.each<[string, (f: Fixture) => void, string]>([
      ["a bad signature", f => (auth(f).nonce = "7"), errors.ErrPermit2InvalidSignature],
      [
        "a witness.facilitator mismatch",
        f => (f.requirements.extra = { facilitatorAddress: OTHER_ADDRESS }),
        errors.ErrFacilitatorMismatch,
      ],
      [
        "a wrong payTo",
        f => (f.requirements.payTo = "00" + "ab".repeat(32)),
        errors.ErrPermit2RecipientMismatch,
      ],
    ])("still rejects a zero settlement with %s", async (_name, change, reason) => {
      const f = await zeroSettle();
      change(f);
      await expectSettleReason(f, reason);
      expect(f.reader).not.toHaveBeenCalled();
    });
  });

  describe("verify of a zero authorization", () => {
    /**
     * Builds a fixture whose authorization and requirements are both for 0.
     *
     * @returns Fixture.
     */
    async function zeroAuthorization() {
      const f = await newFixture();
      auth(f).permitted.amount = "0";
      f.requirements.amount = "0";
      f.payload.accepted.amount = "0";
      resign(f);
      return f;
    }

    it("still reads chain state and skips pause, allowance and balance", async () => {
      const f = await zeroAuthorization();
      f.view.paused = true;
      f.view.allowance = 0n;
      f.view.balance = 0n;
      await expectValid(f);
      expect(f.reader).toHaveBeenCalledTimes(1);
    });

    it.each<[string, (f: Fixture) => void, string]>([
      ["a used nonce", f => (f.view.nonceUsed = true), errors.ErrPermit2InvalidNonce],
      [
        "chain time after deadline",
        f => (f.view.chainTime = BigInt(auth(f).deadline) + 1n),
        errors.ErrPermit2DeadlineExpired,
      ],
      ["a failing chain read", f => (f.viewErr = new Error("rpc down")), errors.ErrPreflightFailed],
    ])("still rejects %s", async (_name, change, reason) => {
      const f = await zeroAuthorization();
      change(f);
      await expectReason(f, reason);
    });
  });

  describe("speculative simulation", () => {
    async function simulating(result: unknown) {
      const f = await newFixture();
      f.signer.getSpeculativeRpcUrl.mockReturnValue(SPECULATIVE_URL);
      speculativeExec.mockResolvedValue(result);
      return f;
    }
    const failing = (errorMessage: string) =>
      simulating({ executionResult: { errorMessage, effects: [] } });

    it("succeeds and simulates a proxy settle deploy from the facilitator", async () => {
      const f = await simulating({ executionResult: { errorMessage: null, effects: someEffects } });
      await expectValid(f);
      expect(newSpeculativeClient).toHaveBeenCalledTimes(1);
      expect(f.signer.signTransaction).toHaveBeenCalledTimes(1);
      expect(f.signer.signTransaction.mock.calls[0][1]).toBe(NETWORK);

      const deploy = simulatedDeploy();
      expect(deploy.header.chainName).toBe("casper-test");
      expect(deploy.header.account!.toHex()).toBe(facilitatorKey.publicKey.toHex());
      expect(deploy.header.ttl.toMilliseconds()).toBe(16_000);
      const stored = deploy.session.storedVersionedContractByHash!;
      expect(JSON.parse(JSON.stringify(stored.hash))).toBe(CONTRACTS.proxyPackage);
      expect(stored.entryPoint).toBe("settle");
      expect(stored.args.args.get("settlement_amount")!.ui256!.toString()).toBe(AMOUNT);
      expect(stored.args.args.get("amount")!.ui256!.toString()).toBe(AMOUNT);
      expect(deploy.payment.moduleBytes!.args.args.get("amount")!.ui512!.toString()).toBe(
        String(DEFAULT_UPTO_PAYMENT_MOTES),
      );
    });

    it("simulates the settlement amount at settle with the configured payment", async () => {
      const f = await newFixture(payerEd25519, { limitedPaymentMotes: 7_000_000_000 });
      f.signer.getSpeculativeRpcUrl.mockReturnValue(SPECULATIVE_URL);
      speculativeExec.mockResolvedValue({ executionResult: { effects: someEffects } });
      f.requirements.amount = "1858";
      const result = await runVerifyUpto(f, "settle");
      expect(result.ok).toBe(true);

      const deploy = simulatedDeploy();
      const args = deploy.session.storedVersionedContractByHash!.args.args;
      expect(args.get("settlement_amount")!.ui256!.toString()).toBe("1858");
      expect(args.get("amount")!.ui256!.toString()).toBe(AMOUNT);
      expect(deploy.payment.moduleBytes!.args.args.get("amount")!.ui512!.toString()).toBe(
        "7000000000",
      );
      expect(deploy.header.ttl.toMilliseconds()).toBe(16_000);
    });

    it("maps a listed revert to its reason", async () => {
      await expectReason(await failing("User error: 40503"), errors.ErrPermit2InvalidNonce);
    });

    it("maps a paused Permit2", async () => {
      await expectReason(await failing("User error: 21001"), errors.ErrPermit2Paused);
    });

    it("fails on any other execution error", async () => {
      await expectReason(await failing("Out of gas error"), errors.ErrPermit2SimulationFailed);
    });

    it("fails on an unlisted user error", async () => {
      await expectReason(await failing("User error: 12345"), errors.ErrPermit2SimulationFailed);
    });

    it("fails when the result has no effects", async () => {
      const f = await simulating({ executionResult: { errorMessage: null, effects: [] } });
      await expectReason(f, errors.ErrPermit2SimulationFailed);
    });

    it("fails on an unrecognized response", async () => {
      const f = await simulating({ rawJSON: { api_version: "1.5.0" } });
      await expectReason(f, errors.ErrPermit2SimulationFailed);
    });

    it("fails when the speculative client throws", async () => {
      const f = await newFixture();
      f.signer.getSpeculativeRpcUrl.mockReturnValue(SPECULATIVE_URL);
      speculativeExec.mockRejectedValue(new Error("connect ECONNREFUSED"));
      const resp = await expectReason(f, errors.ErrPermit2SimulationFailed);
      expect(resp.invalidMessage).toContain("ECONNREFUSED");
      expect(resp.payer).toBe(f.payer);
      expect(f.signer.signTransaction).toHaveBeenCalledTimes(1);
    });

    it("fails when signing throws", async () => {
      const f = await simulating({ executionResult: { effects: someEffects } });
      f.signer.signTransaction.mockRejectedValue(new Error("no key"));
      await expectReason(f, errors.ErrPermit2SimulationFailed);
      expect(speculativeExec).not.toHaveBeenCalled();
    });

    it("rejects a signer whose key is not witness.facilitator", async () => {
      const f = await simulating({ executionResult: { effects: someEffects } });
      f.signer.getPublicKeyHex.mockReturnValue(otherKey.publicKey.toHex());
      await expectReason(f, errors.ErrFacilitatorMismatch);
      expect(speculativeExec).not.toHaveBeenCalled();
    });

    it.each([
      ["is empty", () => ""],
      ["is malformed", () => "01abcd"],
      [
        "cannot be read",
        () => {
          throw new Error("no key for network");
        },
      ],
    ] as const)("fails when the signer public key %s", async (_name, getPublicKeyHex) => {
      const f = await simulating({ executionResult: { effects: someEffects } });
      f.signer.getPublicKeyHex.mockImplementation(getPublicKeyHex);
      await expectReason(f, errors.ErrPermit2SimulationFailed);
      expect(speculativeExec).not.toHaveBeenCalled();
    });
  });

  it("builds the settle call as a TransactionV1 with a 15 minute TTL", async () => {
    const f = await newFixture();
    const result = await runVerifyUpto(f, "settle");
    if (!result.ok) throw new Error("expected verified");
    const tx = buildSettleCall(depsOf(f), result.verified, "transaction-v1");
    expect(tx.getDeploy()).toBeUndefined();
    expect(tx.ttl.toMilliseconds()).toBe(15 * 60_000);
    expect(tx.chainName).toBe("casper-test");
    expect(tx.initiatorAddr.publicKey!.toHex()).toBe(facilitatorKey.publicKey.toHex());
    expect(tx.entryPoint.customEntryPoint).toBe("settle");
    expect(tx.args.getByName("settlement_amount")!.ui256!.toString()).toBe(AMOUNT);
  });
});
