import { describe, expect, it, vi } from "vitest";
import { ContractPackage, ContractVersion, byteHash } from "casper-js-sdk";
import type { Contract, RpcClient } from "casper-js-sdk";
import {
  activeContract,
  cep18AllowanceKey,
  cep18BalanceKey,
  dictionaryURef,
  isDictionaryItemMissing,
  latestBlock,
  permit2NonceKey,
  PERMIT2_PAUSED_KEY,
  selectActiveContractVersion,
} from "../../src/chainstate";

const owner = new Uint8Array([0x00, ...new Array(32).fill(0x55)]);
const spender = new Uint8Array([0x01, ...new Array(32).fill(0x33)]);

const blake2bHex = (bytes: Uint8Array): string => Buffer.from(byteHash(bytes)).toString("hex");
const concat = (...parts: number[][] | Uint8Array[]): Uint8Array =>
  new Uint8Array(Buffer.concat(parts.map(p => Buffer.from(p))));

describe("dictionary keys", () => {
  // Permit2 field path [pauseable=5, is_paused=1] packs into the u32 0x51;
  // pinned against the deployed testnet contract.
  it("pins Permit2's is_paused state key", () => {
    expect(PERMIT2_PAUSED_KEY).toBe(blake2bHex(concat([0x00, 0x00, 0x00, 0x51])));
    expect(PERMIT2_PAUSED_KEY).toBe(
      "7cf4913318105bb26c19f067fd182d54163a90919ed05236f8f26f359521567b",
    );
  });

  it("builds permit2 nonce keys from U256 bytesrepr", () => {
    expect(permit2NonceKey(owner, 7n)).toBe(blake2bHex(concat(owner, [0x01, 0x07])));
    expect(permit2NonceKey(owner, 0n)).toBe(blake2bHex(concat(owner, [0x00])));
    expect(permit2NonceKey(owner, 256n)).toBe(blake2bHex(concat(owner, [0x02, 0x00, 0x01])));
    expect(permit2NonceKey(owner, 2n ** 256n - 1n)).toBe(
      blake2bHex(concat(owner, [0x20], new Array(32).fill(0xff))),
    );
  });

  it("builds cep18 allowance keys ordered by owner then spender", () => {
    expect(cep18AllowanceKey(owner, spender)).toBe(blake2bHex(concat(owner, spender)));
    expect(cep18AllowanceKey(owner, spender)).not.toBe(cep18AllowanceKey(spender, owner));
  });

  it("builds cep18 balance keys as base64", () => {
    expect(cep18BalanceKey(owner)).toBe(Buffer.from(owner).toString("base64"));
  });
});

const version = (major: number, ver: number, hashByte: number): ContractVersion =>
  ({
    contractHash: { hash: { toHex: () => hashByte.toString(16).padStart(2, "0").repeat(32) } },
    contractVersion: ver,
    protocolVersionMajor: major,
  }) as unknown as ContractVersion;

const pkg = (versions: ContractVersion[], disabledVersions: number[][] = []): ContractPackage =>
  ({ versions, disabledVersions }) as unknown as ContractPackage;

describe("selectActiveContractVersion", () => {
  it("picks the highest enabled version", () => {
    const p = pkg([version(2, 1, 0xa1), version(2, 3, 0xa3), version(2, 2, 0xa2)]);
    expect(selectActiveContractVersion(p, 2)).toBe("a3".repeat(32));
  });

  it("orders by protocol major before version", () => {
    const p = pkg([version(2, 5, 0xa5), version(3, 1, 0xb1)]);
    expect(selectActiveContractVersion(p, 3)).toBe("b1".repeat(32));
  });

  it("skips disabled versions", () => {
    const p = pkg([version(2, 1, 0xa1), version(2, 2, 0xa2)], [[2, 2]]);
    expect(selectActiveContractVersion(p, 2)).toBe("a1".repeat(32));
  });

  it("skips versions above the block protocol major and version zero", () => {
    const p = pkg([version(2, 1, 0xa1), version(3, 1, 0xb1), version(2, 0, 0xc0)]);
    expect(selectActiveContractVersion(p, 2)).toBe("a1".repeat(32));
  });

  it("skips versions with an all-zero or missing contract hash", () => {
    const p = pkg([version(2, 1, 0xa1), version(2, 5, 0x00)]);
    expect(selectActiveContractVersion(p, 2)).toBe("a1".repeat(32));
    const missing = { contractVersion: 9, protocolVersionMajor: 2, contractHash: {} };
    expect(
      selectActiveContractVersion(
        pkg([version(2, 1, 0xa1), missing as unknown as ContractVersion]),
        2,
      ),
    ).toBe("a1".repeat(32));
  });

  it("returns undefined when nothing is usable", () => {
    expect(selectActiveContractVersion(pkg([]), 2)).toBeUndefined();
    expect(selectActiveContractVersion(pkg([version(3, 1, 0xb1)]), 2)).toBeUndefined();
    expect(selectActiveContractVersion({}, 2)).toBeUndefined();
  });
});

const blockResult = (over: { root?: string; ts?: number; protocol?: string | undefined }) => ({
  block: {
    stateRootHash: { toHex: () => over.root ?? "ab".repeat(32) },
    timestamp: { toMilliseconds: () => over.ts ?? 1_700_000_123_456 },
    protocolVersion: "protocol" in over ? over.protocol : "2.0.0",
  },
});

const rpcWithBlock = (result: unknown) =>
  ({ getLatestBlock: vi.fn().mockResolvedValue(result) }) as unknown as RpcClient;

describe("latestBlock", () => {
  it("reads state root, chain time in seconds and protocol major", async () => {
    const block = await latestBlock(rpcWithBlock(blockResult({})));
    expect(block).toEqual({
      stateRoot: "ab".repeat(32),
      chainTime: 1_700_000_123n,
      protocolMajor: 2,
    });
  });

  const invalid = "latest block is missing valid state, timestamp, or protocol version";

  it("rejects an all-zero or empty state root", async () => {
    await expect(latestBlock(rpcWithBlock(blockResult({ root: "00".repeat(32) })))).rejects.toThrow(
      invalid,
    );
    await expect(latestBlock(rpcWithBlock(blockResult({ root: "" })))).rejects.toThrow(invalid);
  });

  it("rejects zero protocol major and unparseable versions", async () => {
    for (const protocol of ["0.0.0", "x.1.0", "", undefined]) {
      await expect(latestBlock(rpcWithBlock(blockResult({ protocol })))).rejects.toThrow(invalid);
    }
  });

  it("rejects invalid timestamps", async () => {
    for (const ts of [0, Number.NaN, -5]) {
      await expect(latestBlock(rpcWithBlock(blockResult({ ts })))).rejects.toThrow(invalid);
    }
  });
});

describe("activeContract", () => {
  const contract = { namedKeys: [] } as unknown as Contract;
  const block = { stateRoot: "cd".repeat(32), chainTime: 10n, protocolMajor: 2 };

  it("queries both package and contract at the block state root", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        storedValue: { contractPackage: pkg([version(2, 1, 0xa1)]) },
      })
      .mockResolvedValueOnce({ storedValue: { contract } });
    const rpc = { queryGlobalStateByStateHash: query } as unknown as RpcClient;

    await expect(activeContract(rpc, block, "ee".repeat(32))).resolves.toBe(contract);
    expect(query).toHaveBeenNthCalledWith(1, block.stateRoot, `hash-${"ee".repeat(32)}`, []);
    expect(query).toHaveBeenNthCalledWith(2, block.stateRoot, `hash-${"a1".repeat(32)}`, []);
  });

  it("reports a non-package, a missing version, and a non-contract", async () => {
    const run = (results: unknown[]) => {
      const query = vi.fn();
      results.forEach(r => query.mockResolvedValueOnce(r));
      return activeContract(
        { queryGlobalStateByStateHash: query } as unknown as RpcClient,
        block,
        "ee".repeat(32),
      );
    };
    await expect(run([{ storedValue: {} }])).rejects.toThrow("not a contract package");
    await expect(run([{ storedValue: { contractPackage: pkg([]) } }])).rejects.toThrow(
      "package has no enabled version for the current or an earlier protocol",
    );
    await expect(
      run([{ storedValue: { contractPackage: pkg([version(2, 1, 0xa1)]) } }, { storedValue: {} }]),
    ).rejects.toThrow("active version is not a contract");
  });
});

describe("dictionaryURef", () => {
  const uref = { toPrefixedString: () => "uref-aa-007" };
  const contract = {
    namedKeys: [
      { name: "balances", key: { uRef: uref } },
      { name: "other", key: {} },
    ],
  } as unknown as Contract;

  it("returns the prefixed URef of a named dictionary", () => {
    expect(dictionaryURef(contract, "balances")).toBe("uref-aa-007");
  });

  it("throws when the named key is absent or not a URef", () => {
    expect(() => dictionaryURef(contract, "allowances")).toThrow(
      "contract is missing the allowances dictionary URef",
    );
    expect(() => dictionaryURef(contract, "other")).toThrow(
      "contract is missing the other dictionary URef",
    );
  });
});

describe("isDictionaryItemMissing", () => {
  const rpcError = (code: number, data: unknown) => ({ sourceErr: { code, data } });

  it("is true for the explicit missing-value responses", () => {
    expect(
      isDictionaryItemMissing(rpcError(-32003, "value was not found in the global state")),
    ).toBe(true);
    expect(isDictionaryItemMissing(rpcError(-32003, 'ValueNotFound("abc")'))).toBe(true);
  });

  it("is false for other data, other codes and plain errors", () => {
    expect(isDictionaryItemMissing(rpcError(-32003, "something else"))).toBe(false);
    expect(isDictionaryItemMissing(rpcError(-32003, undefined))).toBe(false);
    expect(
      isDictionaryItemMissing(rpcError(-32002, "value was not found in the global state")),
    ).toBe(false);
    expect(isDictionaryItemMissing(new Error("value was not found in the global state"))).toBe(
      false,
    );
    expect(isDictionaryItemMissing(null)).toBe(false);
  });
});
