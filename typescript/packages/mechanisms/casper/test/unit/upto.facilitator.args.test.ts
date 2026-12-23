import { describe, expect, it } from "vitest";
import { KeyAlgorithm, PrivateKey } from "casper-js-sdk";
import { buildSettleArgs, mapRevert, revertReason } from "../../src/upto/facilitator/args";
import * as errors from "../../src/upto/facilitator/errors";
import type { Verified } from "../../src/upto/facilitator/types";
import { hexToBytes } from "../../src/utils";

const sigBytes = new Uint8Array(65);
sigBytes[0] = 0x01;
for (let i = 1; i < 65; i++) sigBytes[i] = i;

const publicKey = PrivateKey.generate(KeyAlgorithm.ED25519).publicKey;

const verified = {
  permittedAmount: 1_000_000n,
  nonce: 2n ** 255n,
  deadline: 1793802207n,
  validAfter: 1793798547n,
  from: hexToBytes("00" + "11".repeat(32)),
  token: hexToBytes("01" + "22".repeat(32)),
  to: hexToBytes("00" + "33".repeat(32)),
  facilitator: hexToBytes("00" + "44".repeat(32)),
  signature: sigBytes,
  publicKey,
} as unknown as Verified;

describe("buildSettleArgs", () => {
  it("builds args in the proxy entry point order with the right CL types", () => {
    const args = buildSettleArgs(verified, 1858n);
    const entries = Array.from(args.args.entries());
    expect(entries.map(([name]) => name)).toEqual([
      "token",
      "amount",
      "nonce",
      "deadline",
      "owner",
      "public_key",
      "signature",
      "settlement_amount",
      "to",
      "facilitator",
      "valid_after",
    ]);
    expect(entries.map(([, v]) => v.getType().toString())).toEqual([
      "Key",
      "U256",
      "U256",
      "U64",
      "Key",
      "PublicKey",
      "(List of U8)",
      "U256",
      "Key",
      "Key",
      "U64",
    ]);
    const get = (name: string) => args.args.get(name)!;
    expect(get("token").getKey().toPrefixedString()).toMatch(/^hash-/);
    expect(get("owner").getKey().toPrefixedString()).toMatch(/^account-hash-/);
    expect(get("amount").ui256!.toString()).toBe("1000000");
    expect(get("settlement_amount").ui256!.toString()).toBe("1858");
    expect(get("nonce").ui256!.toString()).toBe((2n ** 255n).toString());
    expect(get("deadline").ui64!.toString()).toBe("1793802207");
    expect(get("valid_after").ui64!.toString()).toBe("1793798547");
    expect(get("signature").list!.elements.length).toBe(65);
  });
});

describe("mapRevert", () => {
  const table: Array<[string, string]> = [
    ["40230", errors.ErrInvalidPayload],
    ["40231", errors.ErrSettlementExceedsAmount],
    ["40232", errors.ErrFacilitatorMismatch],
    ["40233", errors.ErrPermit2NotYetValid],
    ["40500", errors.ErrPermit2DeadlineExpired],
    ["40501", errors.ErrPermit2InvalidSignature],
    ["40502", errors.ErrPermit2InvalidSignature],
    ["40503", errors.ErrPermit2InvalidNonce],
    ["40507", errors.ErrSettlementExceedsAmount],
    ["21001", "invalid_upto_casper_permit2_paused"],
    ["60001", errors.ErrInsufficientFunds],
    ["60002", errors.ErrPermit2AllowanceRequired],
    ["60003", errors.ErrSelfPayment],
  ];
  it.each(table)("maps User error %s", (code, reason) => {
    expect(mapRevert(`User error: ${code}`)).toBe(reason);
    expect(revertReason(`execution reverted: User error: ${code}`)).toBe(reason);
  });

  it("falls back to invalid_transaction_state for unlisted failures", () => {
    expect(mapRevert("User error: 99999")).toBe("invalid_transaction_state");
    expect(mapRevert("Out of gas")).toBe("invalid_transaction_state");
  });

  it("respects the word boundary", () => {
    expect(revertReason("User error: 402310")).toBeUndefined();
  });
});
