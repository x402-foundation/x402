import { describe, expect, it } from "vitest";
import { UptoCasperScheme } from "../../src/upto/facilitator";
import type { FacilitatorCasperSigner } from "../../src/types";

const signerWith = (addresses: string[]) =>
  ({ getAddresses: () => addresses }) as unknown as FacilitatorCasperSigner;

describe("UptoCasperScheme facilitator", () => {
  it("exposes scheme and caip family", () => {
    const s = new UptoCasperScheme(signerWith([]));
    expect(s.scheme).toBe("upto");
    expect(s.caipFamily).toBe("casper:*");
  });

  it("tags bare account hashes in getExtra", () => {
    const s = new UptoCasperScheme(signerWith(["ab".repeat(32)]));
    expect(s.getExtra("casper:casper-test")).toEqual({
      facilitatorAddress: "00" + "ab".repeat(32),
    });
  });

  it("lowercases already tagged addresses", () => {
    const s = new UptoCasperScheme(signerWith(["00" + "AB".repeat(32)]));
    expect(s.getExtra("casper:casper-test")).toEqual({
      facilitatorAddress: "00" + "ab".repeat(32),
    });
  });

  it("returns undefined where upto is not deployed", () => {
    const s = new UptoCasperScheme(signerWith(["ab".repeat(32)]));
    expect(s.getExtra("casper:casper")).toBeUndefined();
  });

  it("returns undefined without a 00-tagged address", () => {
    const s = new UptoCasperScheme(signerWith(["01" + "ab".repeat(32)]));
    expect(s.getExtra("casper:casper-test")).toBeUndefined();
  });

  it("returns signer addresses unchanged from getSigners", () => {
    const list = ["ab".repeat(32), "01" + "cd".repeat(32)];
    const s = new UptoCasperScheme(signerWith(list));
    expect(s.getSigners("casper:casper-test")).toEqual(list);
  });
});
