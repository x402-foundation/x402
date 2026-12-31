import { describe, expect, it } from "vitest";
import {
  buildCanonicalTypeString,
  buildDomain,
  CASPER_DOMAIN_TYPES,
  computeTypeHash,
  hashStruct,
  hashTypedData,
} from "@casper-ecosystem/casper-eip-712";
import { PublicKey } from "casper-js-sdk";
import {
  UPTO_PERMIT2_TYPES,
  buildUptoPermit2Digest,
  parseCanonicalU256,
  parseCanonicalU64,
} from "../../src/permit2";
import type { UptoPermit2Authorization } from "../../src/types";
import { bytesToHex, hexToBytes } from "../../src/utils";

const NETWORK = "casper:casper-test";
const PERMIT2 = "33".repeat(32);
const U256_MAX = (2n ** 256n - 1n).toString();

const golden = (): UptoPermit2Authorization => ({
  from: "00" + "77".repeat(32),
  permitted: { token: "01" + "11".repeat(32), amount: "500" },
  spender: "01" + "44".repeat(32),
  nonce: "7",
  deadline: "1000",
  witness: {
    to: "00" + "55".repeat(32),
    facilitator: "00" + "66".repeat(32),
    validAfter: "900",
  },
});

const GOLDEN_DIGEST = "b6bad959ddbf464b12434bacd0c2edc30c4282d2f352a14fb9b12ae803ff48bd";

describe("upto Permit2 digest", () => {
  it("type strings and hashes match Go", () => {
    const permit = buildCanonicalTypeString("PermitWitnessTransferFrom", UPTO_PERMIT2_TYPES);
    expect(permit).toBe(
      "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,Witness witness)TokenPermissions(address token,uint256 amount)Witness(address to,address facilitator,uint256 validAfter)",
    );
    expect(bytesToHex(computeTypeHash(permit))).toBe(
      "51dff6974ad4388c499e7fcfe838d2bd767162553a144098ce20ea661d70c2ee",
    );
    expect(
      bytesToHex(computeTypeHash(buildCanonicalTypeString("Witness", UPTO_PERMIT2_TYPES))),
    ).toBe("d4171c445a74218b01d4fd8af34ff1106580ea1e36ff837e64484bfaa2253b75");
  });

  it("struct hashes match Go", () => {
    const a = golden();
    const witness = {
      to: `0x${a.witness.to}`,
      facilitator: `0x${a.witness.facilitator}`,
      validAfter: 900n,
    };
    expect(bytesToHex(hashStruct("Witness", UPTO_PERMIT2_TYPES, witness))).toBe(
      "6790d321a629f19074b1be4cf6c0aff3766d2bf073182613d014f4bcbdf5f420",
    );
    const message = {
      permitted: { token: `0x${a.permitted.token}`, amount: 500n },
      spender: `0x${a.spender}`,
      nonce: 7n,
      deadline: 1000n,
      witness,
    };
    expect(bytesToHex(hashStruct("PermitWitnessTransferFrom", UPTO_PERMIT2_TYPES, message))).toBe(
      "f5cad14e4e8ceadccbdbdb21f495f8f9ae1701a8266cf71c72338fff424ed09c",
    );
    // sanity: the full digest equals hashTypedData over the same message
    const domain = buildDomain("Permit2", "1", NETWORK, `0x${PERMIT2}`);
    expect(
      bytesToHex(
        hashTypedData(domain, UPTO_PERMIT2_TYPES, "PermitWitnessTransferFrom", message, {
          domainTypes: CASPER_DOMAIN_TYPES,
        }),
      ),
    ).toBe(GOLDEN_DIGEST);
  });

  it("golden digest matches Go and ignores from", () => {
    expect(bytesToHex(buildUptoPermit2Digest(NETWORK, PERMIT2, golden()))).toBe(GOLDEN_DIGEST);
    const other = { ...golden(), from: "00" + "99".repeat(32) };
    expect(bytesToHex(buildUptoPermit2Digest(NETWORK, PERMIT2, other))).toBe(GOLDEN_DIGEST);
  });

  const vectors = [
    {
      name: "ed25519",
      pub: "018a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c",
      sig: "015868837539215813bc699ebecc22dd1322af548e8c02920680324b5fbb77f544be1fd084ac823db6390e40b7c13a5bfc809cb243b322c01fcb2fec0a00728707",
    },
    {
      name: "secp256k1",
      pub: "02031b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f",
      sig: "027dbca1dcd78e78c433524ccf27302b243be01e4a53892472d50a1f8f19a1d99f111e95b2b8ea629713d4132b212829bc625134f8da23b9d12901dc6a5dcaca1b",
    },
  ];

  for (const v of vectors) {
    it(`verifies ${v.name} signature over the golden digest`, () => {
      const digest = buildUptoPermit2Digest(NETWORK, PERMIT2, golden());
      const pub = PublicKey.fromHex(v.pub);
      const sig = hexToBytes(v.sig);
      expect(() => pub.verifySignature(digest, sig)).not.toThrow();
      const bad = digest.slice();
      bad[0] ^= 0xff;
      expect(() => pub.verifySignature(bad, sig)).toThrow();
    });
  }

  const mutations: [string, (a: UptoPermit2Authorization) => void, string][] = [
    ["deadline overflow", a => (a.deadline = "18446744073709551616"), "deadline"],
    [
      "validAfter overflow",
      a => (a.witness.validAfter = "18446744073709551616"),
      "witness.validAfter",
    ],
    ["amount abc", a => (a.permitted.amount = "abc"), "permitted.amount"],
    ["nonce empty", a => (a.nonce = ""), "nonce"],
    ["nonce +5", a => (a.nonce = "+5"), "nonce"],
    ["nonce -5", a => (a.nonce = "-5"), "nonce"],
    ["nonce 05", a => (a.nonce = "05"), "nonce"],
    ["nonce space", a => (a.nonce = " 5"), "nonce"],
    ["nonce hex", a => (a.nonce = "0x05"), "nonce"],
    ["nonce 2^256", a => (a.nonce = (2n ** 256n).toString()), "nonce"],
    ["deadline +5", a => (a.deadline = "+5"), "deadline"],
    ["token zz", a => (a.permitted.token = "zz"), "permitted.token"],
    ["spender short", a => (a.spender = "01"), "spender"],
    ["witness.to empty", a => (a.witness.to = ""), "witness.to"],
    ["facilitator short", a => (a.witness.facilitator = "00"), "witness.facilitator"],
  ];

  for (const [name, mutate, field] of mutations) {
    it(`rejects ${name}`, () => {
      const a = golden();
      mutate(a);
      expect(() => buildUptoPermit2Digest(NETWORK, PERMIT2, a)).toThrow(
        new RegExp(`^invalid ${field.replace(".", "\\.")}: `),
      );
    });
  }

  it("parses canonical numbers", () => {
    expect(parseCanonicalU64("18446744073709551615")).toBe(18446744073709551615n);
    expect(parseCanonicalU64("0")).toBe(0n);
    expect(parseCanonicalU256(U256_MAX)).toBe(2n ** 256n - 1n);
    expect(() => parseCanonicalU64("18446744073709551616")).toThrow();
    expect(() => parseCanonicalU256((2n ** 256n).toString())).toThrow();
  });
});
