import {
  INT,
  decodeTransaction,
  encodeAttoAddress,
  isRecord,
  readHex,
  readInteger,
  toHex,
} from "./block";
import {
  ATTO_MAX_AMOUNT,
  ATTO_NETWORKS,
  MAX_HEIGHT,
  MAX_TIMESTAMP,
  MIN_TIMESTAMP,
} from "./constants";
import type { AttoAccount, AttoNetwork, AttoNodeClient, AttoTransaction } from "./types";

export type AttoNodeOptions = {
  timeoutMs?: number;
} & (
  | { nodeUrl: string; nodeUrls?: never }
  | { nodeUrls: Partial<Record<AttoNetwork, string>>; nodeUrl?: never }
);

const NATIVE_INTEGER_FIELDS = new Set([
  "height",
  "balance",
  "timestamp",
  "amount",
  "lastTransactionTimestamp",
]);

// Node 22 supplies the original token to the reviver and exposes raw JSON numbers.
const losslessJson = JSON as unknown as {
  parse(
    text: string,
    reviver: (key: string, value: unknown, context: { source?: string }) => unknown,
  ): unknown;
  rawJSON(text: string): object;
};

export const rawInteger = (integer: string): object => losslessJson.rawJSON(integer);

/**
 * Parses native JSON without using the rounded value of an integer token.
 *
 * @param text - Native node response.
 * @returns Parsed JSON with native integer fields represented as bigint.
 */
function parseNativeJson(text: string): unknown {
  return losslessJson.parse(text, (key, value, { source }) => {
    if (!NATIVE_INTEGER_FIELDS.has(key)) return value;
    if (typeof value !== "number" || !source || source.length > 20 || !INT.test(source)) {
      throw new Error("Expected an unquoted Atto integer");
    }
    return BigInt(source);
  });
}

/**
 * Validates the confirmed SEND in a native node response.
 *
 * @param text - Native transaction JSON.
 * @param network - Selected Atto network.
 * @returns Transaction in the address-based profile.
 */
function parseNativeTransaction(text: string, network: AttoNetwork): AttoTransaction {
  const transaction = parseNativeJson(text);
  if (!isRecord(transaction) || !isRecord(transaction.block)) {
    throw new Error("Missing Atto node transaction block");
  }
  const { height, timestamp, balance, amount } = transaction.block;
  const address =
    transaction.block.address !== undefined
      ? transaction.block.address
      : transaction.block.algorithm === "V1"
        ? encodeAttoAddress(readHex(transaction.block.publicKey, 32))
        : undefined;
  const receiverAddress =
    transaction.block.receiverAddress !== undefined
      ? transaction.block.receiverAddress
      : transaction.block.receiverAlgorithm === "V1"
        ? encodeAttoAddress(readHex(transaction.block.receiverPublicKey, 32))
        : undefined;
  return decodeTransaction(
    {
      ...transaction,
      block: {
        ...transaction.block,
        address,
        receiverAddress,
        height: String(height),
        balance: String(balance),
        timestamp: String(timestamp),
        amount: String(amount),
      },
    },
    network,
  ).transaction;
}

/**
 * Serializes a SEND using exact native numbers and derived compatibility fields.
 *
 * @param transaction - Address-based transaction.
 * @param network - Selected Atto network.
 * @returns Native JSON for the node.
 */
function serializeNativeTransaction(transaction: AttoTransaction, network: AttoNetwork): string {
  const {
    transaction: normalized,
    publicKey,
    receiverPublicKey,
  } = decodeTransaction(transaction, network);
  const { block } = normalized;
  return JSON.stringify({
    ...normalized,
    block: {
      ...block,
      height: rawInteger(block.height),
      balance: rawInteger(block.balance),
      timestamp: rawInteger(block.timestamp),
      amount: rawInteger(block.amount),
      publicKey: toHex(publicKey),
      receiverAlgorithm: "V1",
      receiverPublicKey: toHex(receiverPublicKey),
    },
  });
}

/**
 * Reads the first non-empty NDJSON object line without waiting for an open stream to close.
 *
 * @param response - Successful streaming HTTP response.
 * @returns Trimmed first non-empty line, or empty string if closed without output.
 */
async function readFirstNdjsonLine(response: Response): Promise<string> {
  if (!response.body) return (await response.text()).trim();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) return line;
      }
      if (done) return buffer.trim();
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** HTTP failure returned by the trusted Atto node. */
export class AttoNodeHttpError extends Error {
  /**
   * Creates a node HTTP error.
   *
   * @param status - HTTP status code.
   */
  constructor(readonly status: number) {
    super(`Atto node returned HTTP ${status}`);
    this.name = "AttoNodeHttpError";
  }
}

/**
 * Parses and normalizes an HTTP(S) base URL without query or fragment components.
 *
 * @param value - Configured endpoint base URL.
 * @param label - Option name included in validation errors.
 * @returns Normalized base URL ending with a single trailing slash.
 */
export function parseBaseUrl(value: string, label: string): URL {
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Atto ${label}`);
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.search ||
    url.hash ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    throw new Error(`Invalid Atto ${label}`);
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url;
}

/**
 * Connects to the configured native node or nodes.
 *
 * @param options - Trusted node endpoints and optional timeout.
 * @returns Native node client.
 */
export function createAttoNodeClient(options: AttoNodeOptions): AttoNodeClient {
  const { timeoutMs } = options;
  const defaultBaseUrl =
    options.nodeUrl !== undefined ? parseBaseUrl(options.nodeUrl, "nodeUrl") : undefined;
  const networkBaseUrls: Partial<Record<AttoNetwork, URL>> = {};
  if (options.nodeUrls) {
    for (const [network, url] of Object.entries(options.nodeUrls)) {
      if (url !== undefined) {
        networkBaseUrls[network as AttoNetwork] = parseBaseUrl(url, `nodeUrls.${network}`);
      }
    }
  }

  const fetchNode = async (network: AttoNetwork, path: string, init?: RequestInit) => {
    const baseUrl = networkBaseUrls[network] ?? defaultBaseUrl;
    if (!baseUrl) throw new Error(`No Atto node configured for ${network}`);
    const url = new URL(path, baseUrl).toString();
    // The node waits up to 40 seconds for confirmation on the submission stream.
    const signal = AbortSignal.timeout(timeoutMs ?? (init?.method === "POST" ? 45_000 : 30_000));
    return fetch(url, { ...init, signal, redirect: "error" });
  };

  const cancelBody = (response: Response) => response.body?.cancel().catch(() => undefined);

  return {
    async getAccount(network, publicKey) {
      const expectedPublicKeyHex = toHex(readHex(publicKey, 32));
      const response = await fetchNode(network, `accounts/${expectedPublicKeyHex}`);
      if (response.status === 404) {
        await cancelBody(response);
        return null;
      }
      if (!response.ok) {
        await cancelBody(response);
        throw new AttoNodeHttpError(response.status);
      }
      const account = parseNativeJson(await response.text());
      if (
        !isRecord(account) ||
        account.network !== ATTO_NETWORKS[network].native ||
        account.algorithm !== "V1" ||
        typeof account.publicKey !== "string" ||
        toHex(readHex(account.publicKey, 32)) !== expectedPublicKeyHex ||
        typeof account.version !== "number" ||
        !Number.isInteger(account.version) ||
        account.version < 0 ||
        account.version > 65_535
      ) {
        throw new Error("Invalid Atto account");
      }
      return {
        version: account.version,
        height: readInteger(String(account.height), 1n, MAX_HEIGHT),
        balance: readInteger(String(account.balance), 0n, ATTO_MAX_AMOUNT),
        lastTransactionHash: toHex(readHex(account.lastTransactionHash, 32)),
        lastTransactionTimestamp: readInteger(
          String(account.lastTransactionTimestamp),
          MIN_TIMESTAMP,
          MAX_TIMESTAMP,
        ),
      } satisfies AttoAccount;
    },
    async getTransaction(network, hash) {
      const response = await fetchNode(network, `transactions/${toHex(readHex(hash, 32))}`);
      if (response.status === 404) {
        await cancelBody(response);
        return null;
      }
      if (!response.ok) {
        await cancelBody(response);
        throw new AttoNodeHttpError(response.status);
      }
      return parseNativeTransaction(await response.text(), network);
    },
    async submitTransaction(network, transaction) {
      const response = await fetchNode(network, "transactions/stream?deduplicate=true", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/x-ndjson" },
        body: serializeNativeTransaction(transaction, network),
      });
      if (!response.ok) {
        await cancelBody(response);
        throw new AttoNodeHttpError(response.status);
      }
      const confirmation = await readFirstNdjsonLine(response);
      return confirmation ? parseNativeTransaction(confirmation, network) : null;
    },
  };
}
