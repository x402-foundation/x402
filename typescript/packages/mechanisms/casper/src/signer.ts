import { HttpHandler, KeyAlgorithm, PrivateKey, RpcClient } from "casper-js-sdk";
import type { Network } from "@x402/core/types";
import { NetworkConfigs, type NetworkConfig } from "./constants";
import type {
  ClientCasperSigner,
  FacilitatorCasperSigner,
  FacilitatorCasperSignerConfig,
  RpcUrlConfig,
} from "./types";
import { chainNameFromNetwork } from "./utils";

const ACCOUNT_HASH_PREFIX = "00";

/**
 * Pause execution for the given number of milliseconds.
 *
 * @param ms - Milliseconds to sleep.
 * @returns Promise that resolves after the delay.
 */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Resolve an RPC URL for a network.
 *
 * @param network - CAIP-2 network identifier.
 * @param config - Optional RPC URL config.
 * @returns RPC URL.
 */
function resolveRpcUrl(network: Network, config?: RpcUrlConfig): string {
  return config?.[network] ?? NetworkConfigs[network]?.rpcUrl ?? "";
}

/**
 * Create a client signer from a Casper private key.
 *
 * @param privateKey - Casper private key.
 * @returns Client signer.
 */
export function toClientCasperSigner(privateKey: PrivateKey): ClientCasperSigner {
  const accountAddress = `${ACCOUNT_HASH_PREFIX}${privateKey.publicKey.accountHash().toHex()}`;
  const publicKey = privateKey.publicKey.toHex();

  return {
    accountAddress: () => accountAddress,
    publicKey: () => publicKey,
    signEIP712: async digest => privateKey.signAndAddAlgorithmBytes(digest),
  };
}

/**
 * Create a client signer from a hex-encoded private key.
 *
 * @param privateKey - Hex-encoded private key.
 * @param algorithm - Key algorithm.
 * @returns Client signer.
 */
export async function createClientCasperSigner(
  privateKey: string,
  algorithm: KeyAlgorithm = KeyAlgorithm.ED25519,
): Promise<ClientCasperSigner> {
  return toClientCasperSigner(PrivateKey.fromHex(privateKey, algorithm));
}

// Cross-realm brands. Under CommonJS each entry point bundles its own copy of
// these classes, and a duplicate install has another, so class identity is not
// enough: the brands are global symbols every copy shares.
const EXECUTION_ERROR_BRAND: unique symbol = Symbol.for(
  "@x402/casper/CasperTransactionExecutionError",
);
const REJECTED_ERROR_BRAND: unique symbol = Symbol.for(
  "@x402/casper/CasperTransactionRejectedError",
);

/**
 * Whether a value carries a brand on its prototype chain.
 *
 * @param value - Value to test.
 * @param brand - Brand symbol.
 * @returns True when `value[brand] === true`.
 */
function hasBrand(value: unknown, brand: symbol): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[brand] === true
  );
}

/**
 * Whether an error is a {@link CasperTransactionExecutionError} from any copy of
 * this package (another bundle or install), not only this module's class.
 *
 * @param value - Value to test.
 * @returns True for a branded execution error.
 */
export function isCasperTransactionExecutionError(
  value: unknown,
): value is CasperTransactionExecutionError {
  return (
    hasBrand(value, EXECUTION_ERROR_BRAND) &&
    typeof (value as CasperTransactionExecutionError).executionMessage === "string"
  );
}

/**
 * Whether an error is a {@link CasperTransactionRejectedError} from any copy of
 * this package (another bundle or install), not only this module's class.
 *
 * @param value - Value to test.
 * @returns True for a branded rejection error.
 */
export function isCasperTransactionRejectedError(
  value: unknown,
): value is CasperTransactionRejectedError {
  return hasBrand(value, REJECTED_ERROR_BRAND);
}

/**
 * Thrown by `waitForTransaction` when the transaction was executed on chain and reverted.
 */
export class CasperTransactionExecutionError extends Error {
  readonly executionMessage: string;

  /**
   * @param executionMessage - Error message reported by the execution result.
   */
  constructor(executionMessage: string) {
    super(`transaction execution failed: ${executionMessage}`);
    this.name = "CasperTransactionExecutionError";
    this.executionMessage = executionMessage;
  }

  /** @returns The cross-realm brand. */
  get [EXECUTION_ERROR_BRAND](): true {
    return true;
  }

  /**
   * Matches errors from any copy of this class by brand. Subclasses keep the
   * ordinary prototype check.
   *
   * @param value - Value to test.
   * @returns Whether `value` is an instance.
   */
  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== CasperTransactionExecutionError) {
      return Function.prototype[Symbol.hasInstance].call(this, value);
    }
    return isCasperTransactionExecutionError(value);
  }
}

/**
 * Thrown by `putTransaction` when the node answered with a JSON-RPC error response,
 * meaning the transaction was not broadcast.
 */
export class CasperTransactionRejectedError extends Error {
  /**
   * @param message - Submission failure message.
   */
  constructor(message: string) {
    super(message);
    this.name = "CasperTransactionRejectedError";
  }

  /** @returns The cross-realm brand. */
  get [REJECTED_ERROR_BRAND](): true {
    return true;
  }

  /**
   * Matches errors from any copy of this class by brand. Subclasses keep the
   * ordinary prototype check.
   *
   * @param value - Value to test.
   * @returns Whether `value` is an instance.
   */
  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== CasperTransactionRejectedError) {
      return Function.prototype[Symbol.hasInstance].call(this, value);
    }
    return isCasperTransactionRejectedError(value);
  }
}

/**
 * Whether an error from casper-js-sdk is a JSON-RPC error response from the node
 * (as opposed to an HTTP-status or network failure).
 *
 * @param error - Error thrown by the RPC client.
 * @returns True when `sourceErr` is a non-Error object with a numeric `code`.
 */
function isJsonRpcErrorResponse(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("sourceErr" in error)) return false;
  const sourceErr = error.sourceErr;
  return (
    typeof sourceErr === "object" &&
    sourceErr !== null &&
    !(sourceErr instanceof Error) &&
    "code" in sourceErr &&
    typeof sourceErr.code === "number"
  );
}

/**
 * Create a facilitator signer from a Casper private key.
 *
 * @param privateKey - Casper private key.
 * @param config - RPC URL and optional SpecExec URL config.
 * @returns Facilitator signer.
 */
export async function toFacilitatorCasperSigner(
  privateKey: PrivateKey,
  config: FacilitatorCasperSignerConfig,
): Promise<FacilitatorCasperSigner> {
  const { rpcUrlConfig, speculativeRpcUrlConfig } = config;
  const rpcClients = new Map<string, InstanceType<typeof RpcClient>>();

  const getNetworkConfig = async (network: Network): Promise<NetworkConfig> => {
    const rpcUrl = resolveRpcUrl(network, rpcUrlConfig);
    if (!rpcUrl) {
      throw new Error(`unsupported Casper network: ${network}`);
    }
    return {
      chainName: chainNameFromNetwork(network),
      rpcUrl,
    };
  };

  const getRpcClient = async (network: Network): Promise<InstanceType<typeof RpcClient>> => {
    const networkConfig = await getNetworkConfig(network);
    const existing = rpcClients.get(networkConfig.rpcUrl);
    if (existing) {
      return existing;
    }
    const client = new RpcClient(new HttpHandler(networkConfig.rpcUrl));
    rpcClients.set(networkConfig.rpcUrl, client);
    return client;
  };

  return {
    getNetworkConfig,

    getAddresses: () => [privateKey.publicKey.accountHash().toHex()],

    getPublicKeyHex: () => privateKey.publicKey.toHex(),

    getSpeculativeRpcUrl: network => {
      const speculativeRpcUrl = speculativeRpcUrlConfig?.[network]?.trim();
      return speculativeRpcUrl === "" ? undefined : speculativeRpcUrl;
    },

    signTransaction: async transaction => {
      transaction.sign(privateKey);
    },

    putTransaction: async (network, transaction) => {
      const rpcClient = await getRpcClient(network);
      try {
        const result = await rpcClient.putTransaction(transaction);
        return result.transactionHash.toHex();
      } catch (error: unknown) {
        const sourceErr =
          typeof error === "object" && error !== null && "sourceErr" in error
            ? ` - ${JSON.stringify(error.sourceErr)}`
            : "";
        const message = error instanceof Error ? `${error.message}${sourceErr}` : String(error);
        const submissionMessage = `transaction submission failed: ${message}`;
        throw isJsonRpcErrorResponse(error)
          ? new CasperTransactionRejectedError(submissionMessage)
          : new Error(submissionMessage);
      }
    },

    waitForTransaction: async (network, transactionHash) => {
      const rpcClient = await getRpcClient(network);
      const start = Date.now();
      const timeoutMs = 60_000;
      const pollIntervalMs = 3_000;

      while (Date.now() - start < timeoutMs) {
        const info = await rpcClient.getTransactionByTransactionHash(transactionHash);
        const execInfo = info.executionInfo;
        if (execInfo && execInfo.blockHeight !== 0 && execInfo.executionResult) {
          const errorMessage = execInfo.executionResult.errorMessage;
          if (errorMessage) {
            throw new CasperTransactionExecutionError(errorMessage);
          }
          return;
        }

        await sleep(pollIntervalMs);
      }

      throw new Error(`Timed out waiting for transaction ${transactionHash}`);
    },
  };
}

/**
 * Create a facilitator signer from a hex-encoded private key.
 *
 * @param privateKey - Hex-encoded private key.
 * @param algorithm - Key algorithm.
 * @param config - RPC URL and optional SpecExec URL config.
 * @returns Facilitator signer.
 */
export async function createFacilitatorCasperSigner(
  privateKey: string,
  algorithm: KeyAlgorithm = KeyAlgorithm.ED25519,
  config: FacilitatorCasperSignerConfig,
): Promise<FacilitatorCasperSigner> {
  return toFacilitatorCasperSigner(PrivateKey.fromHex(privateKey, algorithm), config);
}
