import { describe, expect, it } from "vitest";
import { ATTO_MAX_AMOUNT, decodeAttoAddress, encodeAttoAddress, isAttoNetwork } from "../../src";
import { decodeSendBlock, decodeTransaction, readHex, toHex } from "../../src/block";
import { MAX_TIMESTAMP } from "../../src/constants";
import { verifySignature } from "../../src/exact/facilitator/validate";
import { generateAttoWork, verifyWork, workDifficulty, workThreshold } from "../../src/work";
import { HASH, NOW, TRANSACTION, variedBlock } from "../fixture";

describe("Atto SEND profile", () => {
  it("authenticates the spec vector", () => {
    const payment = decodeTransaction(TRANSACTION, "atto:local");
    expect(payment.blockHash).toHaveLength(32);
    expect(toHex(payment.blockHash)).toBe(HASH);
    expect(verifySignature(payment)).toBe(true);
    const target = {
      timestamp: payment.timestamp,
      previous: TRANSACTION.block.previous,
    };
    expect(workDifficulty(Buffer.concat([payment.work, readHex(target.previous, 32)]))).toBe(
      253745989609579n,
    );
    expect(workThreshold("atto:local", target.timestamp)).toBe(429496729550000n);
    expect(verifyWork({ ...target, network: "atto:local" }, payment.work)).toBe(true);
    expect(verifyWork({ ...target, network: "atto:live" }, payment.work)).toBe(false);
  });

  it("normalizes matching compatibility fields and hexadecimal case", () => {
    const { block } = TRANSACTION;
    const variant = variedBlock(
      {
        previous: block.previous.toLowerCase(),
        publicKey: toHex(decodeAttoAddress(block.address)).toLowerCase(),
        receiverAlgorithm: "V1",
        receiverPublicKey: toHex(decodeAttoAddress(block.receiverAddress)),
      },
      {
        ...TRANSACTION,
        signature: TRANSACTION.signature.toLowerCase(),
        work: TRANSACTION.work.toLowerCase(),
      },
    );
    const payment = decodeTransaction(variant, "atto:local");
    expect(payment.transaction).toEqual(TRANSACTION);
    expect(toHex(payment.blockHash)).toBe(HASH);
  });

  it("rejects malformed, noncanonical and unsupported addresses", () => {
    const { address } = TRANSACTION.block;
    expect(encodeAttoAddress(decodeAttoAddress(address))).toBe(address);
    for (const invalid of [
      null,
      address.toUpperCase(),
      address.slice(0, -1) + "d",
      address.slice(0, -2) + "ac",
      address.replace("aab2", "bab2"),
    ]) {
      expect(() => decodeAttoAddress(invalid)).toThrow("Invalid Atto address");
    }
    expect(() => encodeAttoAddress(new Uint8Array(31))).toThrow("32 bytes");
    expect(isAttoNetwork("atto:unknown")).toBe(false);
    expect(isAttoNetwork("toString")).toBe(false);
  });

  it.each([
    { type: "RECEIVE" },
    { network: "UNKNOWN" },
    { version: "0" },
    { version: 0.1 },
    { version: 1 },
    { algorithm: "V2" },
    { height: "1" },
    { height: 2 },
    { height: "18446744073709551616" },
    { height: "0002" },
    { amount: "-1" },
    { amount: "0" },
    { amount: (ATTO_MAX_AMOUNT + 1n).toString() },
    { balance: (ATTO_MAX_AMOUNT + 1n).toString() },
    { timestamp: "-9223372036854775809" },
    { timestamp: "9223372036854775808" },
    { timestamp: "123 " },
    { timestamp: "123\n" },
    { timestamp: "+123" },
    { timestamp: "-0" },
    { timestamp: "1.5" },
    { timestamp: "1e9" },
    { previous: "0x" + TRANSACTION.block.previous },
    { previous: "Z".repeat(64) },
    { address: TRANSACTION.block.receiverAddress },
    { publicKey: "00".repeat(32) },
    { receiverAlgorithm: "UNKNOWN" },
    { receiverPublicKey: "00".repeat(32) },
  ])("rejects block fields %j", fields => {
    expect(() => decodeTransaction(variedBlock(fields), "atto:local")).toThrow();
  });

  it("preserves boundary native values before online validation", () => {
    const native = decodeSendBlock(
      variedBlock({
        amount: ATTO_MAX_AMOUNT.toString(),
        balance: "0",
        height: "18446744073709551615",
        timestamp: "-9223372036854775808",
      }).block,
      "atto:local",
    );
    expect(native).toMatchObject({
      amount: ATTO_MAX_AMOUNT,
      balance: 0n,
      height: (1n << 64n) - 1n,
      timestamp: -(1n << 63n),
    });
  });
});

describe("Atto work schedule", () => {
  it("uses UTC year boundaries, exact odd-year factors, and the full supported date range", () => {
    expect(workThreshold("atto:live", BigInt(Date.UTC(2023, 11, 31)))).toBeUndefined();
    expect(workThreshold("atto:live", BigInt(Date.UTC(2024, 0, 1)))).toBe(8_589_934_591n);
    expect(workThreshold("atto:beta", BigInt(Date.UTC(2026, 11, 31, 23, 59, 59)))).toBe(
      42_949_672_955n,
    );
    expect(workThreshold("atto:dev", BigInt(Date.UTC(2029, 0, 1)))).toBe(171_798_691_820n);
    const maxDateMs = 8_640_000_000_000_000n;
    expect(workThreshold("atto:live", maxDateMs)).toBe(0n);
    expect(workThreshold("atto:live", maxDateMs + 1n)).toBe(0n);
    expect(workThreshold("atto:local", MAX_TIMESTAMP)).toBe(0n);
  });

  it("finds valid CPU work against the local vector target", async () => {
    const request = {
      network: "atto:local",
      previous: TRANSACTION.block.previous,
      timestamp: BigInt(NOW),
    } as const;
    const work = await generateAttoWork(request);
    expect(verifyWork(request, readHex(work, 8))).toBe(true);
    await expect(generateAttoWork({ ...request, timestamp: 0n })).rejects.toThrow("schedule");
  });
});
