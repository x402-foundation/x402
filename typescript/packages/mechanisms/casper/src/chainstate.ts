import { CLValue, byteHash } from "casper-js-sdk";
import type { Contract, ContractPackage, RpcClient } from "casper-js-sdk";

/** Validated chain head used as one consistent snapshot. */
export type ChainBlock = { stateRoot: string; chainTime: bigint; protocolMajor: number };

const INVALID_BLOCK = "latest block is missing valid state, timestamp, or protocol version";

/** Reads the chain head and validates its state root, timestamp and protocol version. */
export async function latestBlock(rpc: RpcClient): Promise<ChainBlock> {
  const { block } = await rpc.getLatestBlock();
  const stateRoot = block.stateRootHash?.toHex() ?? "";
  const timestampMs = block.timestamp?.toMilliseconds();
  const major = /^\d+$/.test(block.protocolVersion?.split(".")[0] ?? "")
    ? Number(block.protocolVersion!.split(".")[0])
    : 0;
  if (
    !/[1-9a-f]/i.test(stateRoot) ||
    !Number.isFinite(timestampMs) ||
    timestampMs <= 0 ||
    major === 0 ||
    major > 0xffff
  ) {
    throw new Error(INVALID_BLOCK);
  }
  return { stateRoot, chainTime: BigInt(Math.floor(timestampMs / 1000)), protocolMajor: major };
}

type VersionedPackage = {
  versions?: ContractPackage["versions"];
  disabledVersions?: ContractPackage["disabledVersions"];
};

function versionHashHex(version: ContractPackage["versions"][number]): string {
  const hash = version.contractHash as {
    hash?: { toHex(): string };
    toJSON?(): string;
  };
  const hex = hash.hash?.toHex() ?? hash.toJSON?.() ?? "";
  return hex.replace(/^(hash-|contract-)/, "");
}

/**
 * Picks the highest enabled version whose protocol major does not exceed
 * `protocolMajor`, ordered by (major, version). Returns its contract hash hex.
 */
export function selectActiveContractVersion(
  pkg: VersionedPackage,
  protocolMajor: number,
): string | undefined {
  const disabled = pkg.disabledVersions ?? [];
  let best: ContractPackage["versions"][number] | undefined;
  let bestHash = "";
  for (const version of pkg.versions ?? []) {
    if (version.protocolVersionMajor > protocolMajor || version.contractVersion === 0) continue;
    const hash = versionHashHex(version);
    if (/^0*$/.test(hash)) continue;
    if (
      disabled.some(
        ([major, ver]) => major === version.protocolVersionMajor && ver === version.contractVersion,
      )
    ) {
      continue;
    }
    if (
      !best ||
      version.protocolVersionMajor > best.protocolVersionMajor ||
      (version.protocolVersionMajor === best.protocolVersionMajor &&
        version.contractVersion > best.contractVersion)
    ) {
      best = version;
      bestHash = hash;
    }
  }
  return best ? bestHash : undefined;
}

/** Resolves a contract package hash to its active contract at the block's state root. */
export async function activeContract(
  rpc: RpcClient,
  block: ChainBlock,
  packageHash: string,
): Promise<Contract> {
  const packageResult = await rpc.queryGlobalStateByStateHash(
    block.stateRoot,
    `hash-${packageHash}`,
    [],
  );
  const contractPackage = packageResult.storedValue.contractPackage;
  if (!contractPackage) throw new Error("not a contract package");
  const hash = selectActiveContractVersion(contractPackage, block.protocolMajor);
  if (!hash) {
    throw new Error("package has no enabled version for the current or an earlier protocol");
  }
  const contractResult = await rpc.queryGlobalStateByStateHash(block.stateRoot, `hash-${hash}`, []);
  const contract = contractResult.storedValue.contract;
  if (!contract) throw new Error("active version is not a contract");
  return contract;
}

/** Returns the prefixed URef of a named-key dictionary on the contract. */
export function dictionaryURef(contract: Contract, name: string): string {
  const uref = contract.namedKeys?.find(named => named.name === name)?.key?.uRef;
  if (!uref) throw new Error(`contract is missing the ${name} dictionary URef`);
  return uref.toPrefixedString();
}

/**
 * Recognizes only the explicit missing-value JSON-RPC response (code -32003),
 * never a missing seed, unavailable state root, timeout or malformed response.
 */
export function isDictionaryItemMissing(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("sourceErr" in err)) return false;
  const source = (err as { sourceErr?: { code?: unknown; data?: unknown } }).sourceErr;
  if (source?.code !== -32003 || typeof source.data !== "string") return false;
  return (
    source.data === "value was not found in the global state" ||
    source.data.startsWith("ValueNotFound(")
  );
}

const concat = (...parts: Uint8Array[]): Uint8Array => Buffer.concat(parts);
const blake2bHex = (bytes: Uint8Array): string => Buffer.from(byteHash(bytes)).toString("hex");

/** balances dictionary key: base64 of the serialized 33-byte Key. */
export function cep18BalanceKey(owner: Uint8Array): string {
  return Buffer.from(owner).toString("base64");
}

/** allowances dictionary key: hex(blake2b256(owner || spender)). */
export function cep18AllowanceKey(owner: Uint8Array, spender: Uint8Array): string {
  return blake2bHex(concat(owner, spender));
}

/**
 * Item key of Permit2's pauseable.is_paused in its Odra `state` dictionary:
 * hex(blake2b256(u32 BE of the field path packed in nibbles)). The path is
 * [pauseable=5, is_paused=1], so the input is 0x00000051. It follows Permit2's
 * field order; chainstate.test pins it.
 */
export const PERMIT2_PAUSED_KEY =
  "7cf4913318105bb26c19f067fd182d54163a90919ed05236f8f26f359521567b";

/** Permit2 used_nonces key: hex(blake2b256(owner || U256 bytesrepr(nonce))). */
export function permit2NonceKey(owner: Uint8Array, nonce: bigint): string {
  return blake2bHex(concat(owner, CLValue.newCLUInt256(nonce).bytes()));
}
