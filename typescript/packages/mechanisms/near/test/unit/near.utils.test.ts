import { describe, expect, it } from "vitest";
import {
  computeTimeoutBlocks,
  decodeSignedDelegateB64,
  parseFtTransferArgs,
  settlementCacheKey,
} from "../../src/utils";
import { buildSignedDelegateB64, tamperSignature } from "./fixtures/near.fixture";

describe("near utils", () => {
  it("decodes a signed delegate action and exposes normalized fields", async () => {
    const { b64, publicKey } = await buildSignedDelegateB64({
      senderId: "alice.testnet",
      receiverId: "usdc.testnet",
      ftReceiver: "merchant.testnet",
      amount: "1000000",
      nonce: 7n,
      maxBlockHeight: 9999n,
    });

    const { delegate } = decodeSignedDelegateB64(b64);
    expect(delegate.senderId).toBe("alice.testnet");
    expect(delegate.receiverId).toBe("usdc.testnet");
    expect(delegate.publicKey).toBe(publicKey);
    expect(delegate.curve).toBe("ed25519");
    expect(delegate.nonce).toBe(7n);
    expect(delegate.maxBlockHeight).toBe(9999n);
    expect(delegate.actionCount).toBe(1);
    expect(delegate.functionCall?.methodName).toBe("ft_transfer");
    expect(delegate.functionCall?.deposit).toBe(1n);

    const args = parseFtTransferArgs(delegate.functionCall!.args);
    expect(args.receiver_id).toBe("merchant.testnet");
    expect(args.amount).toBe("1000000");
  });

  it("verifies a valid ed25519 signature", async () => {
    const { b64 } = await buildSignedDelegateB64({ curve: "ed25519" });
    expect(decodeSignedDelegateB64(b64).verifySignature()).toBe(true);
  });

  it("verifies a valid secp256k1 signature", async () => {
    const { b64 } = await buildSignedDelegateB64({ curve: "secp256k1" });
    const decoded = decodeSignedDelegateB64(b64);
    expect(decoded.delegate.curve).toBe("secp256k1");
    expect(decoded.verifySignature()).toBe(true);
  });

  it("rejects a tampered signature", async () => {
    const { b64 } = await buildSignedDelegateB64();
    const tampered = tamperSignature(b64);
    expect(decodeSignedDelegateB64(tampered).verifySignature()).toBe(false);
  });

  it("computes deterministic timeout blocks (1 block/sec)", () => {
    expect(computeTimeoutBlocks(60)).toBe(60n);
    expect(computeTimeoutBlocks(1)).toBe(1n);
    expect(computeTimeoutBlocks(0)).toBe(1n); // floored to at least one block
  });

  it("derives a stable cache key that differs per payload", async () => {
    const { b64: a } = await buildSignedDelegateB64({ nonce: 1n });
    const { b64: b } = await buildSignedDelegateB64({ nonce: 2n });
    expect(settlementCacheKey(a)).toBe(settlementCacheKey(a));
    expect(settlementCacheKey(a)).not.toBe(settlementCacheKey(b));
    expect(settlementCacheKey(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects malformed ft_transfer args", () => {
    expect(() => parseFtTransferArgs(new TextEncoder().encode("{}"))).toThrow();
    expect(() =>
      parseFtTransferArgs(
        new TextEncoder().encode(JSON.stringify({ receiver_id: "a.near", amount: 5 })),
      ),
    ).toThrow();
  });

  // Each of these is accepted by JSON.parse but rejected by the token contract, which decodes
  // ft_transfer args with serde_json through near-sdk. Accepting them would let a payment pass
  // verify and then fail on chain.
  it("rejects ft_transfer args the token contract cannot deserialize", () => {
    const utf8 = (text: string) => new TextEncoder().encode(text);
    const tail = `"receiver_id":"merchant.testnet","amount":"1000000"`;
    const rejected: Record<string, Uint8Array> = {
      "duplicate amount": utf8(
        `{"receiver_id":"merchant.testnet","amount":"1","amount":"1000000"}`,
      ),
      "duplicate amount, escaped name": utf8(
        `{"receiver_id":"merchant.testnet","amount":"1","\\u0061mount":"1000000"}`,
      ),
      "duplicate receiver_id": utf8(`{"receiver_id":"evil.testnet",${tail}}`),
      "lone surrogate in receiver_id": utf8(`{"receiver_id":"\\ud800","amount":"1000000"}`),
      "lone low surrogate inside receiver_id": utf8(
        `{"receiver_id":"merchant\\udc00.testnet","amount":"1000000"}`,
      ),
      "duplicate memo": utf8(`{${tail},"memo":"a","memo":"b"}`),
      "memo that is not a string": utf8(`{${tail},"memo":123}`),
      "leading byte order mark": new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(`{${tail}}`)]),
      "invalid UTF-8 in memo": new Uint8Array([...utf8(`{${tail},"memo":"`), 0xff, ...utf8(`"}`)]),
      "lone high surrogate in memo": utf8(`{${tail},"memo":"\\ud800"}`),
      "lone low surrogate in memo": utf8(`{${tail},"memo":"\\udc00"}`),
      "high surrogate without a low one": utf8(`{${tail},"memo":"\\ud800\\u0041"}`),
      "lone surrogate in a member name": utf8(`{${tail},"\\ud800":1}`),
      "invalid UTF-8 in a member name": new Uint8Array([
        ...utf8(`{${tail},"`),
        0xff,
        ...utf8(`":1}`),
      ]),
    };
    for (const [name, args] of Object.entries(rejected)) {
      expect(() => parseFtTransferArgs(args), name).toThrow();
    }
  });

  it("accepts ft_transfer args the token contract accepts", () => {
    const utf8 = (text: string) => new TextEncoder().encode(text);
    const tail = `"receiver_id":"merchant.testnet","amount":"1000000"`;
    const accepted: Record<string, Uint8Array> = {
      "null memo": utf8(`{${tail},"memo":null}`),
      "memo with a surrogate pair": utf8(`{${tail},"memo":"\\ud83d\\ude00"}`),
      "escaped receiver_id": utf8(`{"receiver_id":"merch\\u0061nt.testnet","amount":"1000000"}`),
      "escaped backslash in memo": utf8(`{${tail},"memo":"C:\\\\ud800"}`),
      "unknown fields, repeated": utf8(`{${tail},"x":1e400,"x":[[[]]]}`),
      // the contract skips the values of fields it does not read without decoding them
      "lone surrogate in an unknown value": utf8(`{${tail},"x":"\\ud800","y":{"\\ud800":1}}`),
    };
    for (const [name, args] of Object.entries(accepted)) {
      const parsed = parseFtTransferArgs(args);
      expect(parsed.receiver_id, name).toBe("merchant.testnet");
      expect(parsed.amount, name).toBe("1000000");
    }

    // A null memo is accepted as input but comes back as an omitted field, not null.
    const nullMemo = parseFtTransferArgs(utf8(`{${tail},"memo":null}`));
    expect("memo" in nullMemo).toBe(false);
    expect(nullMemo.memo).toBeUndefined();
  });
});
