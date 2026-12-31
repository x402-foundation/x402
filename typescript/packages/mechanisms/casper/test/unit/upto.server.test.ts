import { describe, expect, it } from "vitest";
import { CASPER_MAINNET_CAIP2, CASPER_TESTNET_CAIP2, CSPR_USDC_TESTNET_ASSET } from "../../src";
import { UptoCasperScheme } from "../../src/upto/server";
import {
  ErrFailedToConvertAmount,
  ErrFailedToParseAmount,
  ErrInvalidAsset,
  ErrInvalidPayTo,
  ErrMissingFacilitatorAddress,
  ErrUptoNotDeployed,
} from "../../src/upto/server/errors";

const testAsset = "aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788";
const testPayTo = "00aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788";
const testFacilitator = "00ABCDEFabcdef0011223344556677889900aabbccddeeff001122334455667788";
const lowerFacilitator = testFacilitator.toLowerCase();

function validRequirements(overrides: Record<string, unknown> = {}) {
  return {
    scheme: "upto",
    network: CASPER_TESTNET_CAIP2,
    asset: testAsset,
    amount: "1000000",
    payTo: testPayTo,
    maxTimeoutSeconds: 300,
    extra: {},
    ...overrides,
  };
}

function kind(extra?: Record<string, unknown>) {
  return { x402Version: 2, scheme: "upto", network: CASPER_TESTNET_CAIP2, extra };
}

describe("UptoCasperScheme server", () => {
  it("has the upto identity", () => {
    const s = new UptoCasperScheme();
    expect(s.scheme).toBe("upto");
    expect(s.defaultAssetTransferMethod).toBe("default");
    expect(s.paymentFlows.default.supported).toEqual(["authorization"]);
  });

  it("reports asset decimals for default assets only", () => {
    const s = new UptoCasperScheme();
    expect(s.getAssetDecimals(CSPR_USDC_TESTNET_ASSET, CASPER_TESTNET_CAIP2)).toBe(6);
    expect(s.getAssetDecimals(testAsset, CASPER_TESTNET_CAIP2)).toBeUndefined();
  });

  it("prices dollar strings with no name/version extra", async () => {
    const res = await new UptoCasperScheme().parsePrice("$0.01", CASPER_TESTNET_CAIP2);
    expect(res).toEqual({ amount: "10000", asset: CSPR_USDC_TESTNET_ASSET, extra: {} });
  });

  it("returns explicit asset amounts and validates them", async () => {
    const s = new UptoCasperScheme();
    const res = await s.parsePrice({ amount: "5", asset: testAsset }, CASPER_TESTNET_CAIP2);
    expect(res.amount).toBe("5");
    await expect(s.parsePrice({ amount: "5", asset: "bad" }, CASPER_TESTNET_CAIP2)).rejects.toThrow(
      ErrInvalidAsset,
    );
    await expect(
      s.parsePrice({ amount: "0", asset: testAsset }, CASPER_TESTNET_CAIP2),
    ).rejects.toThrow(ErrFailedToParseAmount);
  });

  it("rejects amounts above u256 using bigint", async () => {
    const tooBig = (2n ** 256n).toString();
    await expect(
      new UptoCasperScheme().parsePrice({ amount: tooBig, asset: testAsset }, CASPER_TESTNET_CAIP2),
    ).rejects.toThrow(ErrFailedToParseAmount);
    const max = (2n ** 256n - 1n).toString();
    const ok = await new UptoCasperScheme().parsePrice(
      { amount: max, asset: testAsset },
      CASPER_TESTNET_CAIP2,
    );
    expect(ok.amount).toBe(max);
  });

  it("custom parser wins; null falls back to default", async () => {
    const winner = new UptoCasperScheme().registerMoneyParser(async () => ({
      amount: "9999",
      asset: testAsset,
    }));
    const res = await winner.parsePrice(1.0, CASPER_TESTNET_CAIP2);
    expect(res.amount).toBe("9999");
    expect(res.asset).toBe(testAsset);

    const fallback = new UptoCasperScheme().registerMoneyParser(async () => null);
    const def = await fallback.parsePrice("1", CASPER_TESTNET_CAIP2);
    expect(def.asset).toBe(CSPR_USDC_TESTNET_ASSET);
    expect(def.amount).toBe("1000000");
  });

  it("still prices on a network without upto deployment", async () => {
    const res = await new UptoCasperScheme().parsePrice("$0.01", CASPER_MAINNET_CAIP2);
    expect(res.amount).toBe("10000");
  });

  it("rejects prices needing fractional atomic units", async () => {
    await expect(
      new UptoCasperScheme().parsePrice("$0.0000001", CASPER_TESTNET_CAIP2),
    ).rejects.toThrow(ErrFailedToConvertAmount);
  });

  it("enhance copies the facilitator address lowercased", async () => {
    const res = await new UptoCasperScheme().enhancePaymentRequirements(
      validRequirements(),
      kind({ facilitatorAddress: testFacilitator }),
      [],
    );
    expect(res.extra?.facilitatorAddress).toBe(lowerFacilitator);
    expect(res.extra).not.toHaveProperty("name");
    expect(res.extra).not.toHaveProperty("version");
    expect(res.amount).toBe("1000000");
  });

  it.each([
    ["undefined extra", undefined],
    ["missing", {}],
    ["empty", { facilitatorAddress: "" }],
    ["non-string", { facilitatorAddress: 42 }],
    ["01 tagged", { facilitatorAddress: "01" + testFacilitator.slice(2) }],
    ["too short", { facilitatorAddress: "00aabb" }],
    ["0x prefix", { facilitatorAddress: "0x" + testFacilitator }],
    ["non-hex", { facilitatorAddress: "00zz" + testFacilitator.slice(4) }],
    ["extra suffix", { facilitatorAddress: testFacilitator + "00" }],
  ])("enhance rejects facilitator address: %s", async (_name, extra) => {
    await expect(
      new UptoCasperScheme().enhancePaymentRequirements(validRequirements(), kind(extra), []),
    ).rejects.toThrow(ErrMissingFacilitatorAddress);
  });

  it("enhance rejects networks without upto deployment", async () => {
    await expect(
      new UptoCasperScheme().enhancePaymentRequirements(
        validRequirements({ network: CASPER_MAINNET_CAIP2 }),
        kind({ facilitatorAddress: testFacilitator }),
        [],
      ),
    ).rejects.toThrow(ErrUptoNotDeployed);
  });

  it("enhance fills the default asset and converts decimal amounts", async () => {
    const s = new UptoCasperScheme();
    const res = await s.enhancePaymentRequirements(
      validRequirements({ asset: "", amount: "1.5" }),
      kind({ facilitatorAddress: testFacilitator }),
      [],
    );
    expect(res.asset).toBe(CSPR_USDC_TESTNET_ASSET);
    expect(res.amount).toBe("1500000");
  });

  it("enhance validates asset, payTo and amount", async () => {
    const s = new UptoCasperScheme();
    const k = kind({ facilitatorAddress: testFacilitator });
    await expect(
      s.enhancePaymentRequirements(validRequirements({ asset: "bad" }), k, []),
    ).rejects.toThrow(ErrInvalidAsset);
    await expect(
      s.enhancePaymentRequirements(validRequirements({ payTo: "bad" }), k, []),
    ).rejects.toThrow(ErrInvalidPayTo);
    await expect(
      s.enhancePaymentRequirements(validRequirements({ amount: "0.5" }), k, []),
    ).rejects.toThrow(ErrFailedToParseAmount);
  });

  it("enhance copies extension keys but never overwrites facilitatorAddress", async () => {
    const s = new UptoCasperScheme();
    const k = kind({ facilitatorAddress: testFacilitator, foo: "bar", other: "x" });
    const res = await s.enhancePaymentRequirements(validRequirements(), k, [
      "foo",
      "missing",
      "facilitatorAddress",
    ]);
    expect(res.extra?.foo).toBe("bar");
    expect(res.extra).not.toHaveProperty("other");
    expect(res.extra).not.toHaveProperty("missing");
    expect(res.extra?.facilitatorAddress).toBe(lowerFacilitator);
  });
});
