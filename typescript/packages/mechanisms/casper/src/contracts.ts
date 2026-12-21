import {
  byteHash,
  Contract,
  Key,
  ParamDictionaryIdentifier,
  ParamDictionaryIdentifierContractNamedKey,
  RpcClient,
  StateGetDictionaryResult,
} from "casper-js-sdk";

import { hexToBytes } from "./utils";

type CasperContractHash = {
  hash?: { toHex(): string };
  toJSON?(): string;
};

type CasperContractVersion = {
  contractHash: CasperContractHash;
  contractVersion: number;
  protocolVersionMajor: number;
};

type CasperContractPackage = {
  disabledVersions?: number[][];
  versions?: CasperContractVersion[];
};

type CasperStateResult = {
  storedValue: {
    contractPackage?: CasperContractPackage;
    contract?: CasperContract;
  };
};

type CasperEntryPoint = {
  name?: string;
};

type CasperNamedKey = {
  name?: string;
};

type CasperContract = {
  entryPoints?: CasperEntryPoint[];
  namedKeys?: CasperNamedKey[];
};

export class UnsupportedCasperAssetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedCasperAssetError";
  }
}

export async function getActiveContractForToken(
  rpcClient: InstanceType<typeof RpcClient>,
  assetKey: string,
): Promise<Contract & { contractHash: string }> {
  const packageState = await rpcClient.queryLatestGlobalState(`hash-${assetKey}`, []);

  const contractKey = findActiveContractHash(packageState);
  try {
    const contractState = await rpcClient.queryLatestGlobalState(contractKey, []);
    if (!contractState.storedValue.contract) {
      throw new UnsupportedCasperAssetError("active contract not found");
    }
    return { ...contractState.storedValue.contract, contractHash: contractKey };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof UnsupportedCasperAssetError) {
      throw new UnsupportedCasperAssetError(`failed to get active contract for token: ${message}`);
    }
    throw new Error(`failed to get active contract for token: ${message}`);
  }
}

function contractVersionHash(version: CasperContractVersion): string {
  const hash = version.contractHash.hash?.toHex() ?? version.contractHash.toJSON?.();
  if (!hash) {
    throw new UnsupportedCasperAssetError("contract version is missing contract hash");
  }
  return hash.replace(/^(hash-|contract-)/, "");
}

function findActiveContractHash(packageState: CasperStateResult): string {
  if (packageState.storedValue.contractPackage) {
    const contractPackage = packageState.storedValue.contractPackage;

    const versions = contractPackage?.versions ?? [];
    if (versions.length === 0) {
      throw new UnsupportedCasperAssetError("contract package has no active versions");
    }

    const disabledVersions = new Set(
      (contractPackage?.disabledVersions ?? []).map(
        ([protocolVersionMajor, contractVersion]) => `${protocolVersionMajor}:${contractVersion}`,
      ),
    );
    const activeVersions = versions.filter(
      version =>
        !disabledVersions.has(`${version.protocolVersionMajor}:${version.contractVersion}`),
    );
    if (activeVersions.length === 0) {
      throw new UnsupportedCasperAssetError("contract package has no enabled versions");
    }

    const activeVersionHash = activeVersions.reduce((selected, version) =>
      version.contractVersion > selected.contractVersion ? version : selected,
    );
    return `hash-${contractVersionHash(activeVersionHash)}`;
  }
  throw new UnsupportedCasperAssetError("token package not found");
}

export async function readDictionaryU256OrDefault(
  rpcClient: InstanceType<typeof RpcClient>,
  contractHash: string,
  dictionaryName: string,
  itemKey: string,
): Promise<bigint> {
  try {
    const result = await readDictionaryItem(rpcClient, contractHash, dictionaryName, itemKey);
    const value = result.storedValue.clValue?.ui256?.toString();
    if (value && /^\d+$/.test(value)) {
      return BigInt(value);
    }
  } catch (error) {
    if (isMissingDictionaryItem(error)) {
      return 0n;
    }
    throw error;
  }
  throw new Error("invalid U256 dictionary value");
}

async function readDictionaryItem(
  rpcClient: InstanceType<typeof RpcClient>,
  contractKey: string,
  dictionaryName: string,
  itemKey: string,
) {
  return rpcClient.getDictionaryItemByIdentifier(
    null,
    new ParamDictionaryIdentifier(
      undefined,
      new ParamDictionaryIdentifierContractNamedKey(contractKey, dictionaryName, itemKey),
    ),
  );
}

function hasSourceErr(error: unknown): error is { sourceErr: { code?: unknown; data?: unknown } } {
  return typeof error === "object" && error !== null && "sourceErr" in error;
}

/** JSON-RPC error code a Casper node returns when a global state query finds no value. */
const QUERY_FAILED_CODE = -32003;

/**
 * Whether a dictionary read failed only because the item key has no entry. A dictionary
 * name the contract does not have ("dictionary URef not found", code -32018) is not a miss.
 *
 * @param error - The error thrown by the dictionary read.
 * @returns True when the item is absent from an existing dictionary.
 */
export function isMissingDictionaryItem(error: unknown): boolean {
  if (!hasSourceErr(error) || error.sourceErr?.code !== QUERY_FAILED_CODE) {
    return false;
  }
  const data = String(error.sourceErr.data);
  // Casper 2.x nodes report the message; 1.x nodes report the debug form of the error.
  return data === "value was not found in the global state" || data.startsWith("ValueNotFound(");
}

export function dictionaryKeyForAddress(address: string): string {
  const key = Key.fromBytes(hexToBytes(address)).result;
  return Buffer.from(key.bytes()).toString("base64");
}

/**
 * CEP-3009 `used_nonces` item key: hex(blake2b256(Key::to_bytes() || Bytes::to_bytes())),
 * where `Bytes` is the nonce prefixed with its little-endian u32 length.
 *
 * @param payer - Serialized payer Key, hex.
 * @param nonce - Authorization nonce, hex.
 * @returns The dictionary item key.
 */
export function dictionaryKeyForUsedNonces(payer: string, nonce: string): string {
  const payerKey = Key.fromBytes(hexToBytes(payer)).result;
  const nonceBytes = hexToBytes(nonce);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(nonceBytes.length);
  return Buffer.from(
    byteHash(Buffer.concat([Buffer.from(payerKey.bytes()), length, Buffer.from(nonceBytes)])),
  ).toString("hex");
}

export async function readDictionaryBool(
  rpcClient: InstanceType<typeof RpcClient>,
  contractKey: string,
  dictionaryName: string,
  itemKey: string,
): Promise<boolean> {
  return parseUsedNonceResult(
    await readDictionaryItem(rpcClient, contractKey, dictionaryName, itemKey),
  );
}

function parseUsedNonceResult(result: StateGetDictionaryResult): boolean {
  const boolValue = result.storedValue.clValue?.bool?.getValue();
  if (typeof boolValue === "boolean") {
    return boolValue;
  }

  throw new Error("invalid used_nonces dictionary value");
}
