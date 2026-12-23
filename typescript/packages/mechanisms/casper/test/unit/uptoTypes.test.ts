import { describe, expect, it } from "vitest";
import { getUptoContracts, parseUptoPayload, type UptoCasperPayload } from "../../src";

const fullPayload = (): UptoCasperPayload => ({
  permit2Authorization: {
    from: "00aa",
    permitted: { token: "tok", amount: "1000" },
    spender: "00bb",
    nonce: "7",
    deadline: "1900000000",
    witness: { to: "00cc", facilitator: "00dd", validAfter: "0" },
  },
  publicKey: "01pk",
  signature: "01sig",
});

const FIELDS = [
  "permit2Authorization.from",
  "permit2Authorization.permitted.token",
  "permit2Authorization.permitted.amount",
  "permit2Authorization.spender",
  "permit2Authorization.nonce",
  "permit2Authorization.deadline",
  "permit2Authorization.witness.to",
  "permit2Authorization.witness.facilitator",
  "permit2Authorization.witness.validAfter",
  "publicKey",
  "signature",
];

/**
 * Applies a mutation to the leaf named by a dotted path.
 *
 * @param obj - Object to mutate
 * @param path - Dotted field path
 * @param value - New value, or undefined to delete
 */
function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur = obj;
  for (const p of parts.slice(0, -1)) cur = cur[p] as Record<string, unknown>;
  const last = parts[parts.length - 1];
  if (value === undefined) delete cur[last];
  else cur[last] = value;
}

describe("getUptoContracts", () => {
  it("returns the testnet contracts", () => {
    expect(getUptoContracts("casper:casper-test")).toEqual({
      permit2Package: "d1549567f9fda00fd55ea3679a6014cd4c1e1fab20088b96189fb51ca1b99e30",
      proxyPackage: "d81c118c879d7977eccd505b2bdb5cad793170302ec13493dbbe81a92bd97e2d",
    });
  });

  it("throws for networks without a deployment", () => {
    expect(() => getUptoContracts("casper:casper")).toThrow(
      /upto not deployed on network casper:casper/,
    );
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
    "throws for the inherited object key %s",
    network => {
      expect(() => getUptoContracts(network)).toThrow(`upto not deployed on network ${network}`);
    },
  );
});

describe("parseUptoPayload", () => {
  it("round-trips a full payload", () => {
    expect(parseUptoPayload(fullPayload())).toEqual(fullPayload());
  });

  it.each(FIELDS)("rejects missing, empty or non-string %s", field => {
    for (const bad of [undefined, "", 5]) {
      const p = fullPayload() as unknown as Record<string, unknown>;
      setPath(p, field, bad);
      expect(() => parseUptoPayload(p)).toThrow(`upto payload missing field ${field}`);
    }
  });

  it("rejects null and empty objects", () => {
    expect(() => parseUptoPayload(null)).toThrow(/upto payload missing field/);
    expect(() => parseUptoPayload({})).toThrow(/upto payload missing field/);
  });
});
