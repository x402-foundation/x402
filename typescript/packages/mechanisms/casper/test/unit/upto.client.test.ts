import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyAlgorithm, PrivateKey, PublicKey } from "casper-js-sdk";
import { UptoCasperScheme } from "../../src/upto/client/scheme";
import { UptoCasperScheme as RootUptoCasperScheme } from "../../src";
import * as errors from "../../src/upto/client/errors";
import { buildUptoPermit2Digest } from "../../src/permit2";
import { toClientCasperSigner } from "../../src/signer";
import { UPTO_CONTRACTS_BY_NETWORK } from "../../src/constants";
import { DEFAULT_ASSETS } from "../../src/defaultAssets";
import { hexToBytes } from "../../src/utils";
import type { ClientCasperSigner, UptoCasperPayload } from "../../src/types";

const NETWORK = "casper:casper-test";
const ASSET = DEFAULT_ASSETS[NETWORK][0].asset;
const PAY_TO = "00" + "55".repeat(32);
const FACILITATOR = "00" + "44".repeat(32);
const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;

const key = PrivateKey.generate(KeyAlgorithm.ED25519);
const signer = toClientCasperSigner(key);

const requirements = (overrides: Record<string, unknown> = {}) => ({
  scheme: "upto",
  network: NETWORK,
  asset: ASSET,
  amount: "1000000",
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { facilitatorAddress: FACILITATOR },
  ...overrides,
});

describe("UptoCasperScheme client", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is exported from the package root and exposes scheme and default assets", () => {
    expect(RootUptoCasperScheme).toBe(UptoCasperScheme);
    const scheme = new UptoCasperScheme(signer);
    expect(scheme.scheme).toBe("upto");
    expect(scheme.findDefaultAsset(ASSET, NETWORK)?.asset).toBe(ASSET);
  });

  it("produces a payload whose signature verifies against the recomputed digest", async () => {
    const result = await new UptoCasperScheme(signer).createPaymentPayload(2, requirements());
    const payload = result.payload as unknown as UptoCasperPayload;
    expect(result.x402Version).toBe(2);
    const digest = buildUptoPermit2Digest(
      NETWORK,
      UPTO_CONTRACTS_BY_NETWORK[NETWORK].permit2Package,
      payload.permit2Authorization,
    );
    expect(() =>
      PublicKey.fromHex(payload.publicKey).verifySignature(digest, hexToBytes(payload.signature)),
    ).not.toThrow();
  });

  it("fills the authorization fields", async () => {
    const result = await new UptoCasperScheme(signer).createPaymentPayload(2, requirements());
    const { permit2Authorization: auth, publicKey } =
      result.payload as unknown as UptoCasperPayload;
    expect(publicKey).toBe(signer.publicKey());
    expect(auth.permitted.token).toBe("01" + ASSET);
    expect(auth.spender).toBe("01" + UPTO_CONTRACTS_BY_NETWORK[NETWORK].proxyPackage);
    expect(auth.permitted.amount).toBe("1000000");
    expect(auth.witness.to).toBe(PAY_TO);
    expect(auth.witness.facilitator).toBe(FACILITATOR);
    expect(auth.from).toBe(signer.accountAddress());
    expect(auth.witness.validAfter).toBe(String(NOW - 60));
    expect(auth.deadline).toBe(String(NOW + 300));
  });

  it("clamps validAfter at zero", async () => {
    vi.spyOn(Date, "now").mockReturnValue(10_000);
    const result = await new UptoCasperScheme(signer).createPaymentPayload(2, requirements());
    const { permit2Authorization: auth } = result.payload as unknown as UptoCasperPayload;
    expect(auth.witness.validAfter).toBe("0");
  });

  it("lowercases payTo and facilitator address", async () => {
    const result = await new UptoCasperScheme(signer).createPaymentPayload(
      2,
      requirements({
        payTo: "00" + "AB".repeat(32),
        extra: { facilitatorAddress: "00" + "CD".repeat(32) },
      }),
    );
    const { permit2Authorization: auth } = result.payload as unknown as UptoCasperPayload;
    expect(auth.witness.to).toBe("00" + "ab".repeat(32));
    expect(auth.witness.facilitator).toBe("00" + "cd".repeat(32));
  });

  it("generates a canonical decimal nonce that differs per call", async () => {
    const scheme = new UptoCasperScheme(signer);
    const nonces: string[] = [];
    for (let i = 0; i < 2; i++) {
      const result = await scheme.createPaymentPayload(2, requirements());
      nonces.push((result.payload as unknown as UptoCasperPayload).permit2Authorization.nonce);
    }
    for (const n of nonces) {
      expect(n).toMatch(/^(0|[1-9]\d*)$/);
      expect(BigInt(n) < 2n ** 256n).toBe(true);
    }
    expect(nonces[0]).not.toBe(nonces[1]);
  });

  const rejections: [string, Record<string, unknown>, string][] = [
    ["unsupported network", { network: "eip155:1" }, errors.ErrUnsupportedNetwork],
    ["empty chain name", { network: "casper:" }, errors.ErrUnsupportedNetwork],
    ["upto not deployed", { network: "casper:casper" }, errors.ErrUptoNotDeployed],
    ["invalid asset", { asset: "xyz" }, errors.ErrInvalidAsset],
    ["invalid payTo", { payTo: "nope" }, errors.ErrInvalidPayTo],
    ["zero amount", { amount: "0" }, errors.ErrInvalidAmount],
    ["decimal amount", { amount: "1.5" }, errors.ErrInvalidAmount],
    ["missing facilitator", { extra: {} }, errors.ErrMissingFacilitatorAddress],
    [
      "non-account-hash facilitator",
      { extra: { facilitatorAddress: "01" + "44".repeat(32) } },
      errors.ErrInvalidFacilitatorAddress,
    ],
    ["self payment", { payTo: signer.accountAddress() }, errors.ErrSelfPayment],
  ];
  for (const [name, overrides, code] of rejections) {
    it(`rejects ${name}`, async () => {
      await expect(
        new UptoCasperScheme(signer).createPaymentPayload(2, requirements(overrides)),
      ).rejects.toThrow(new RegExp(`^${code}`));
    });
  }

  it("wraps signer failures", async () => {
    const failing: ClientCasperSigner = {
      ...signer,
      signEIP712: async () => {
        throw new Error("boom");
      },
    };
    await expect(
      new UptoCasperScheme(failing).createPaymentPayload(2, requirements()),
    ).rejects.toThrow(`${errors.ErrFailedToSign}: boom`);
  });

  it("wraps digest failures", async () => {
    // an amount above u256 passes the format check but cannot be hashed
    await expect(
      new UptoCasperScheme(signer).createPaymentPayload(
        2,
        requirements({ amount: "9".repeat(80) }),
      ),
    ).rejects.toThrow(new RegExp(`^${errors.ErrFailedToHash}`));
  });
});
