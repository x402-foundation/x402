import { createInterface } from "node:readline";
import { createPublicClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import {
  UptoEvmScheme as UptoEvmClientScheme,
  type UptoEvmSchemeOptions,
} from "@x402/evm/upto/client";
import { AuthCaptureEvmScheme } from "@x402/evm/auth-capture/client";
import { BatchSettlementEvmScheme } from "@x402/evm/batch-settlement/client";
import { ExactEvmSchemeV1 } from "@x402/evm/v1";
import { toClientEvmSigner } from "@x402/evm";
import { BatchSvmScheme as BatchSettlementSvmScheme } from "@x402/svm/batch-settlement/client";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { UptoSvmScheme } from "@x402/svm/upto/client";
import { ExactSvmSchemeV1 } from "@x402/svm/v1";
import { ExactAptosScheme } from "@x402/aptos/exact/client";
import { Account, Ed25519PrivateKey, PrivateKey, PrivateKeyVariants } from "@aptos-labs/ts-sdk";
import { ExactCasperScheme } from "@x402/casper/exact/client";
import { ClientCasperSigner, createClientCasperSigner } from "@x402/casper";
import { createClientHederaSigner, PrivateKey as HederaPrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { ExactKeetaScheme } from "@x402/keeta/exact/client";
import { toClientKeetaSigner, type ClientKeetaSigner } from "@x402/keeta";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { createEd25519Signer, type Ed25519Signer } from "@x402/stellar";
import { ExactTvmScheme } from "@x402/tvm/exact/client";
import { toClientTvmSigner, TVM_PROVIDER_TONAPI, TVM_PROVIDER_TONCENTER } from "@x402/tvm";
import { createClientNearSigner, type ClientNearSignerConfig } from "@x402/near";
import { ExactNearScheme as ExactNearClientScheme } from "@x402/near/exact/client";
import { createXrplWalletSigner } from "@x402/xrpl";
import { ExactXrplScheme as ExactXrplClientScheme } from "@x402/xrpl/exact/client";
import { Wallet } from "xrpl";
import { ExactAvmScheme as ExactAvmClientScheme } from "@x402/avm/exact/client";
import { toClientAvmSigner } from "@x402/avm";
import { ExactConcordiumScheme } from "@x402/concordium/exact/client";
import { ExactCardanoScheme as ExactCardanoClientScheme } from "@x402/cardano/exact/client";
import { toClientCardanoSigner } from "@x402/cardano";
import { toClientCantonSigner } from "@x402/canton";
import { ExactCantonScheme as ExactCantonClientScheme } from "@x402/canton/exact/client";
import { AccountAddress, buildBasicAccountSigner } from "@concordium/web-sdk";
import * as KeetaNet from "@keetanetwork/keetanet-client";
import { base58 } from "@scure/base";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { keyPairFromSeed, type KeyPair } from "@ton/crypto";
import { x402Client, type SchemeRegistration } from "@x402/core/client";
import type { SettleResponse } from "@x402/core/types";
import { caip2Pattern, resolveNetworkCaip2 } from "./catalog-network.ts";
import { withTransferExecutorAuthorization } from "./hedera-transfer-executor.ts";

export type RequestResult = {
  success: boolean;
  data: unknown;
  status_code: number;
  payment_response?: unknown;
  error?: string;
};

export type BatchSettlementPhase = "initial" | "recovery-refund" | "full";

function refundResult(settleResponse: SettleResponse): RequestResult {
  const success = settleResponse.success;
  return {
    success,
    data: { refund: success },
    status_code: success ? 200 : 500,
    payment_response: settleResponse,
    ...(success
      ? {}
      : { error: `Refund failed: ${settleResponse.errorReason ?? "settle unsuccessful"}` }),
  };
}

function refundErrorResult(error: unknown): RequestResult {
  return {
    success: false,
    data: { refund: false },
    status_code: 500,
    error: error instanceof Error ? error.message : String(error),
  };
}

/**
 * Parses the TVM private key accepted by e2e env fixtures.
 */
function parseTvmKeyPair(privateKey: string): KeyPair {
  const value = privateKey.trim().replace(/^0x/, "");
  let bytes: Buffer;
  if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) {
    bytes = Buffer.from(value, "hex");
  } else {
    bytes = Buffer.from(value, "base64");
  }
  if (bytes.length !== 32 && bytes.length !== 64) {
    throw new Error("CLIENT_TVM_PRIVATE_KEY must be a 32-byte seed or 64-byte secret key");
  }
  return keyPairFromSeed(bytes.subarray(0, 32));
}

export type E2EClientContext = {
  url: string;
  client: x402Client;
  /**
   * The same scheme registrations backing `client`, exposed separately so
   * transports that build their own `x402Client` internally (e.g. MCP's
   * `createx402MCPClient`, which must construct its MCP `Client` against its
   * own resolved `@modelcontextprotocol/sdk` version) can still share this
   * setup instead of duplicating it.
   */
  schemes: SchemeRegistration[];
  batchSettlementScheme: BatchSettlementScheme | undefined;
  batchSettlementPhase: BatchSettlementPhase | undefined;
};

/** Either family's batch-settlement client: both expose `refund(url)`. */
export type BatchSettlementScheme = BatchSettlementEvmScheme | BatchSettlementSvmScheme;

/**
 * The harness derives one 32-byte hex salt per scenario. The SVM channel PDA
 * takes a u64 salt, so fold the hex down to 64 bits.
 *
 * @param channelSalt - 0x-prefixed hex salt from the harness
 * @returns Decimal u64 salt for the SVM client
 */
function svmChannelSalt(channelSalt: string): string {
  return (BigInt(channelSalt) % (1n << 64n)).toString();
}

/** Narrows what {@link createE2EClient} registers, for family-specific clients. */
export type E2EClientOptions = {
  /**
   * Catalog network ids (e.g. `"svm"`) to register schemes for. Defaults to
   * every family whose client credentials are set.
   */
  families?: readonly string[];
  /**
   * Solana transaction message versions the SVM schemes may build. Defaults
   * to the SDK default (`[0, 1]`); `[0]` keeps a client on version 0 even when
   * the facilitator advertises version 1.
   */
  svmTransactionVersions?: readonly (0 | 1)[];
  /**
   * Per-request environment map (used by persistent `--worker` mode so
   * concurrent requests never mutate or race on `process.env`).
   */
  env?: Record<string, string | undefined>;
};

const PER_REQUEST_ENV_KEYS = [
  "RESOURCE_SERVER_URL",
  "ENDPOINT_PATH",
  "BATCH_SETTLEMENT_CHANNEL",
  "BATCH_SETTLEMENT_PHASE",
  "EVM_BATCH_SETTLEMENT_CHANNEL",
  "EVM_BATCH_SETTLEMENT_PHASE",
  "CLIENT_EVM_BATCH_SETTLEMENT_VOUCHER_SIGNER_PRIVATE_KEY",
  "CLIENT_SVM_SERVER_SIGNED_OPERATORS",
] as const;

function resolveNetworkCaip2FromEnv(
  networkId: string,
  env: Record<string, string | undefined>,
): string {
  return env[`${networkId.toUpperCase()}_NETWORK`] || resolveNetworkCaip2(networkId);
}

function networkCaip2PatternFromEnv(
  networkId: string,
  env: Record<string, string | undefined>,
): `${string}:*` {
  return caip2Pattern(resolveNetworkCaip2FromEnv(networkId, env));
}

/**
 * Builds the shared x402 client with all e2e scheme registrations.
 *
 * @param options - Optional family, SVM transaction-version narrowing, and per-request env
 */
export async function createE2EClient(options: E2EClientOptions = {}): Promise<E2EClientContext> {
  const env = options.env ?? process.env;
  const wants = (family: string): boolean => !options.families || options.families.includes(family);
  const baseURL = env.RESOURCE_SERVER_URL as string;
  const endpointPath = env.ENDPOINT_PATH as string;
  const url = `${baseURL}${endpointPath}`;

  const schemes: SchemeRegistration[] = [];
  let batchSettlementScheme: BatchSettlementScheme | undefined;
  let svmServerSignedOperators: string[] = [];
  // One process/request runs one endpoint, so the route path picks which family's
  // batch-settlement scheme drives the phases and the refund.
  const batchFamily: "svm" | "evm" = endpointPath.includes("/svm") ? "svm" : "evm";

  if (wants("evm") && env.CLIENT_EVM_PRIVATE_KEY) {
    const evmAccount = privateKeyToAccount(env.CLIENT_EVM_PRIVATE_KEY as `0x${string}`);

    const evmNetwork = resolveNetworkCaip2FromEnv("evm", env);
    const evmRpcUrl = env.EVM_RPC_URL;
    const evmChain = evmNetwork === "eip155:8453" ? base : baseSepolia;

    const publicClient = createPublicClient({
      chain: evmChain,
      transport: http(evmRpcUrl),
    });

    const evmSigner = toClientEvmSigner(evmAccount, publicClient);

    const evmSchemeOptions = evmRpcUrl ? { rpcUrl: evmRpcUrl } : undefined;

    const uptoSchemeOptions: UptoEvmSchemeOptions | undefined = evmRpcUrl
      ? { rpcUrl: evmRpcUrl }
      : undefined;

    // Batch-settlement scheme uses a per-scenario salt (EVM_BATCH_SETTLEMENT_CHANNEL) so
    // concurrent e2e runs don't collide on the same on-chain channel id. An optional
    // voucher signer (CLIENT_EVM_BATCH_SETTLEMENT_VOUCHER_SIGNER_PRIVATE_KEY) exercises
    // the alt-EOA voucher branch while deposits keep using the main client signer.
    // Always constructs a fresh InMemoryClientChannelStorage for per-request isolation.
    const channelSalt = (env.BATCH_SETTLEMENT_CHANNEL ??
      env.EVM_BATCH_SETTLEMENT_CHANNEL) as `0x${string}` | undefined;
    const voucherSignerKey = env.CLIENT_EVM_BATCH_SETTLEMENT_VOUCHER_SIGNER_PRIVATE_KEY as
      | `0x${string}`
      | undefined;
    const voucherSigner = voucherSignerKey
      ? toClientEvmSigner(privateKeyToAccount(voucherSignerKey), publicClient)
      : undefined;
    const batchSettlementOptions =
      channelSalt || voucherSigner
        ? { ...(channelSalt ? { salt: channelSalt } : {}), ...(voucherSigner ? { voucherSigner } : {}) }
        : undefined;
    const evmBatchSettlementScheme = new BatchSettlementEvmScheme(evmSigner, batchSettlementOptions);
    if (batchFamily === "evm") batchSettlementScheme = evmBatchSettlementScheme;

    const evmPattern = networkCaip2PatternFromEnv("evm", env);
    schemes.push(
      { network: evmPattern, client: new ExactEvmScheme(evmSigner, evmSchemeOptions) },
      {
        network: evmPattern,
        client: new UptoEvmClientScheme(evmSigner, uptoSchemeOptions),
      },
      { network: evmPattern, client: evmBatchSettlementScheme },
      { network: evmPattern, client: new AuthCaptureEvmScheme(evmSigner) },
      { network: "base-sepolia", client: new ExactEvmSchemeV1(evmSigner), x402Version: 1 },
      { network: "base", client: new ExactEvmSchemeV1(evmSigner), x402Version: 1 },
    );
  }

  if (wants("svm") && env.CLIENT_SVM_PRIVATE_KEY) {
    const svmSigner = await createKeyPairSignerFromBytes(
      base58.decode(env.CLIENT_SVM_PRIVATE_KEY),
    );
    const svmSchemeOptions =
      env.SVM_RPC_URL || options.svmTransactionVersions
        ? {
          ...(env.SVM_RPC_URL ? { rpcUrl: env.SVM_RPC_URL } : {}),
          ...(options.svmTransactionVersions
            ? { transactionVersions: options.svmTransactionVersions }
            : {}),
        }
        : undefined;

    // Batch-settlement derives the channel PDA from a per-scenario salt so
    // concurrent e2e runs do not collide on one onchain channel. Discovery
    // stays on: the recovery phase runs with fresh storage and must find the
    // channel the initial phase opened.
    const svmSaltHex = env.BATCH_SETTLEMENT_CHANNEL ?? env.EVM_BATCH_SETTLEMENT_CHANNEL;
    svmServerSignedOperators =
      env.CLIENT_SVM_SERVER_SIGNED_OPERATORS
        ?.split(",")
        .map(part => part.trim())
        .filter(Boolean) ?? [];
    const serverSignedMaxDeposit = env.CLIENT_SVM_SERVER_SIGNED_MAX_DEPOSIT?.trim();
    const svmBatchSettlementScheme = new BatchSettlementSvmScheme(svmSigner, {
      ...svmSchemeOptions,
      ...(svmSaltHex ? { salt: svmChannelSalt(svmSaltHex) } : {}),
      ...(svmServerSignedOperators.length > 0
        ? {
          serverSignedChannelsPolicy: {
            allowedOperators: svmServerSignedOperators,
            ...(serverSignedMaxDeposit ? { maxDeposit: serverSignedMaxDeposit } : {}),
          },
        }
        : {}),
    });
    if (batchFamily === "svm") batchSettlementScheme = svmBatchSettlementScheme;

    const svmPattern = networkCaip2PatternFromEnv("svm", env);
    schemes.push(
      {
        network: svmPattern,
        client: new ExactSvmScheme(svmSigner, svmSchemeOptions),
      },
      {
        network: svmPattern,
        client: new UptoSvmScheme(svmSigner, svmSchemeOptions),
      },
      { network: svmPattern, client: svmBatchSettlementScheme },
      {
        network: "solana-devnet",
        client: new ExactSvmSchemeV1(svmSigner, svmSchemeOptions),
        x402Version: 1,
      },
      { network: "solana", client: new ExactSvmSchemeV1(svmSigner, svmSchemeOptions), x402Version: 1 },
    );
  }

  const ccdPrivateKey = env.CLIENT_CCD_PRIVATE_KEY;
  const ccdAddress = env.CLIENT_CCD_ADDRESS;

  let aptosAccount: Account | undefined;
  if (wants("aptos") && env.CLIENT_APTOS_PRIVATE_KEY) {
    const formattedKey = PrivateKey.formatPrivateKey(
      env.CLIENT_APTOS_PRIVATE_KEY,
      PrivateKeyVariants.Ed25519,
    );
    const aptosPrivateKey = new Ed25519PrivateKey(formattedKey);
    aptosAccount = Account.fromPrivateKey({ privateKey: aptosPrivateKey });
  }

  let casperClientSigner: ClientCasperSigner | undefined;
  if (wants("casper") && env.CLIENT_CASPER_PRIVATE_KEY) {
    casperClientSigner = await createClientCasperSigner(
      env.CLIENT_CASPER_PRIVATE_KEY,
      env.CLIENT_CASPER_PRIVATE_KEY_ALGORITHM === "secp256k1" ? 2 : 1, // Default to ED25519 if not specified
    );
  }

  let hederaClientSigner: ReturnType<typeof createClientHederaSigner> | undefined;
  if (wants("hedera") && env.CLIENT_HEDERA_ACCOUNT_ID && env.CLIENT_HEDERA_PRIVATE_KEY) {
    const hederaClientKey = HederaPrivateKey.fromStringECDSA(env.CLIENT_HEDERA_PRIVATE_KEY);
    hederaClientSigner = withTransferExecutorAuthorization(
      createClientHederaSigner(env.CLIENT_HEDERA_ACCOUNT_ID, hederaClientKey, {
        network: resolveNetworkCaip2FromEnv("hedera", env),
        nodeUrl: env.HEDERA_RPC_URL || undefined,
      }),
      hederaClientKey,
    );
  }

  let keetaSigner: ClientKeetaSigner | undefined;
  if (wants("keeta") && env.CLIENT_KEETA_MNEMONIC) {
    const keetaAccount = KeetaNet.lib.Account.fromSeed(
      await KeetaNet.lib.Account.seedFromPassphrase(env.CLIENT_KEETA_MNEMONIC),
      0,
    );
    keetaSigner = toClientKeetaSigner(keetaAccount);
  }

  let stellarSigner: Ed25519Signer | undefined;
  if (wants("stellar") && env.CLIENT_STELLAR_PRIVATE_KEY) {
    stellarSigner = createEd25519Signer(env.CLIENT_STELLAR_PRIVATE_KEY);
  }

  let avmSigner: ReturnType<typeof toClientAvmSigner> | undefined;
  if (wants("avm") && env.CLIENT_AVM_PRIVATE_KEY) {
    avmSigner = toClientAvmSigner(env.CLIENT_AVM_PRIVATE_KEY);
  }

  const tvmNetwork = resolveNetworkCaip2FromEnv("tvm", env);
  const tvmPrivateKey = env.CLIENT_TVM_PRIVATE_KEY;
  const tvmProvider = (env.TVM_PROVIDER || TVM_PROVIDER_TONCENTER).toLowerCase();
  const tvmScheme = wants("tvm") && tvmPrivateKey
    ? new ExactTvmScheme(
      toClientTvmSigner(parseTvmKeyPair(tvmPrivateKey), {
        network: tvmNetwork,
        provider: tvmProvider,
        apiKey:
          tvmProvider === TVM_PROVIDER_TONAPI
            ? env.TVM_TONAPI_API_KEY
            : env.TVM_TONCENTER_API_KEY,
        providerBaseUrl: env.TVM_RPC_URL,
      }),
    )
    : undefined;

  if (wants("ccd") && ccdPrivateKey && ccdAddress) {
    schemes.push({
      network: networkCaip2PatternFromEnv("ccd", env),
      client: new ExactConcordiumScheme(
        {
          accountAddress: AccountAddress.fromBase58(ccdAddress),
          signer: buildBasicAccountSigner(ccdPrivateKey),
        },
        env.CCD_RPC_URL ? { grpcUrl: env.CCD_RPC_URL } : undefined,
      ),
    });
  }
  if (aptosAccount) {
    schemes.push({
      network: networkCaip2PatternFromEnv("aptos", env),
      client: new ExactAptosScheme(aptosAccount),
    });
  }
  if (casperClientSigner) {
    schemes.push({
      network: networkCaip2PatternFromEnv("casper", env),
      client: new ExactCasperScheme(casperClientSigner),
    });
  }
  if (hederaClientSigner) {
    schemes.push({
      network: networkCaip2PatternFromEnv("hedera", env),
      client: new ExactHederaScheme(hederaClientSigner),
    });
  }
  if (keetaSigner) {
    schemes.push({
      network: networkCaip2PatternFromEnv("keeta", env),
      client: new ExactKeetaScheme(keetaSigner),
    });
  }
  if (stellarSigner) {
    schemes.push({
      network: networkCaip2PatternFromEnv("stellar", env),
      client: new ExactStellarScheme(stellarSigner),
    });
  }
  if (avmSigner) {
    schemes.push({
      network: networkCaip2PatternFromEnv("avm", env),
      client: new ExactAvmClientScheme(avmSigner),
    });
  }
  if (tvmScheme) {
    schemes.push({ network: networkCaip2PatternFromEnv("tvm", env), client: tvmScheme });
  }
  if (wants("near") && env.CLIENT_NEAR_ACCOUNT_ID && env.CLIENT_NEAR_PRIVATE_KEY) {
    const nearNetwork = resolveNetworkCaip2FromEnv("near", env) as `${string}:${string}`;
    const nearSigner = createClientNearSigner({
      accountId: env.CLIENT_NEAR_ACCOUNT_ID,
      secretKey: env.CLIENT_NEAR_PRIVATE_KEY as ClientNearSignerConfig["secretKey"],
      rpcUrls: env.NEAR_RPC_URL ? { [nearNetwork]: env.NEAR_RPC_URL } : undefined,
    });
    schemes.push({
      network: networkCaip2PatternFromEnv("near", env),
      client: new ExactNearClientScheme(nearSigner),
    });
  }
  if (
    wants("cardano") &&
    env.CLIENT_CARDANO_MNEMONIC &&
    env.BLOCKFROST_PROJECT_ID &&
    env.CARDANO_RPC_URL
  ) {
    const cardanoSigner = toClientCardanoSigner({
      mnemonic: env.CLIENT_CARDANO_MNEMONIC,
      network: resolveNetworkCaip2FromEnv("cardano", env),
      provider: {
        blockfrost: {
          baseUrl: env.CARDANO_RPC_URL,
          projectId: env.BLOCKFROST_PROJECT_ID,
        },
      },
    });
    schemes.push({
      network: networkCaip2PatternFromEnv("cardano", env),
      client: new ExactCardanoClientScheme(cardanoSigner),
    });
  }
  if (
    wants("canton") &&
    env.CLIENT_CANTON_PARTY &&
    env.CLIENT_CANTON_PRIVATE_KEY &&
    env.CANTON_PARTICIPANT_URL &&
    env.CANTON_TOKEN &&
    env.CANTON_USER_ID &&
    env.CANTON_SYNCHRONIZER_ID &&
    env.CANTON_SCAN_URL
  ) {
    const cantonSigner = toClientCantonSigner({
      participantUrl: env.CANTON_PARTICIPANT_URL,
      token: env.CANTON_TOKEN,
      userId: env.CANTON_USER_ID,
      synchronizerId: env.CANTON_SYNCHRONIZER_ID,
      scanUrl: env.CANTON_SCAN_URL,
      ...(env.CANTON_SCAN_TOKEN ? { scanToken: env.CANTON_SCAN_TOKEN } : {}),
      party: env.CLIENT_CANTON_PARTY,
      privateKeyPem: env.CLIENT_CANTON_PRIVATE_KEY,
      ...(env.CANTON_TOKEN_REGISTRIES
        ? { tokenRegistries: JSON.parse(env.CANTON_TOKEN_REGISTRIES) }
        : {}),
    });
    schemes.push({
      network: networkCaip2PatternFromEnv("canton", env),
      client: new ExactCantonClientScheme(cantonSigner, {
        ...(env.CANTON_REGISTRY_TRUSTED_PARTIES
          ? { registryTrustedParties: JSON.parse(env.CANTON_REGISTRY_TRUSTED_PARTIES) }
          : {}),
      }),
    });
  }
  if (wants("xrpl") && env.CLIENT_XRPL_SEED) {
    const xrplNetwork = resolveNetworkCaip2FromEnv("xrpl", env) as `xrpl:${number}`;
    const xrplSigner = createXrplWalletSigner(Wallet.fromSeed(env.CLIENT_XRPL_SEED));
    schemes.push({
      network: networkCaip2PatternFromEnv("xrpl", env),
      client: new ExactXrplClientScheme(
        xrplSigner,
        env.XRPL_RPC_URL
          ? { wsUrlByNetwork: { [xrplNetwork]: env.XRPL_RPC_URL } }
          : {},
      ),
    });
  }

  // E2e exercises custom assets and amounts above the default $1 USD cap.
  const client = x402Client.fromConfig({
    schemes,
    spendControls: false,
  });

  if (batchSettlementScheme instanceof BatchSettlementSvmScheme && svmServerSignedOperators.length > 0) {
    client.registerPolicy(batchSettlementScheme.paymentPolicy);
  }

  const batchSettlementPhase = (env.BATCH_SETTLEMENT_PHASE ??
    env.EVM_BATCH_SETTLEMENT_PHASE) as BatchSettlementPhase | undefined;

  return { url, client, schemes, batchSettlementScheme, batchSettlementPhase };
}

function aggregateBatchResult(
  phase: BatchSettlementPhase,
  results: RequestResult[],
  details: Record<string, RequestResult>,
) {
  const firstFailure = results.find(result => !result.success);
  const last = results[results.length - 1]!;
  const statusSource = firstFailure ?? last;
  return {
    success: results.every(result => result.success),
    data: {
      batchSettlement: {
        phase,
        requests: results,
        ...details,
      },
    },
    status_code: statusSource.status_code,
    payment_response: statusSource.payment_response,
  };
}

export type ClientScenarioDeps = {
  url: string;
  batchSettlementPhase: BatchSettlementPhase | undefined;
  batchSettlementScheme: BatchSettlementScheme | undefined;
  issueRequest: () => Promise<RequestResult>;
  /**
   * Overrides how the cooperative refund request is sent. Defaults to
   * `batchSettlementScheme.refund(url)` (a real HTTP request). Transports that
   * don't speak plain HTTP (e.g. MCP) provide a `fetch` shim here instead.
   */
  refund?: () => Promise<SettleResponse>;
  /** Optional per-request env override (used by `--worker` mode). */
  env?: Record<string, string | undefined>;
};

/**
 * Waits until Blockfrost lists this payment's change output. Sequential e2e
 * clients are separate processes, and Blockfrost cannot observe mempool
 * spends, so the next client would otherwise rebuild against the same input.
 *
 * @param result - The completed request result, carrying the settlement receipt.
 * @param env - Environment lookup (defaults to `process.env`).
 */
async function awaitCardanoWalletSettled(
  result: RequestResult,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const receipt = result.payment_response as
    | { network?: string; transaction?: string; payer?: string }
    | undefined;
  if (!receipt?.network?.startsWith("cardano:")) return;
  const { transaction, payer } = receipt;
  const projectId = env.BLOCKFROST_PROJECT_ID;
  const baseUrl = env.CARDANO_RPC_URL;
  if (!transaction || !payer || !projectId || !baseUrl) return;

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/addresses/${payer}/utxos`, {
        headers: { project_id: projectId },
      });
      if (response.ok) {
        const utxos = (await response.json()) as Array<{ tx_hash?: string }>;
        if (Array.isArray(utxos) && utxos.some(utxo => utxo.tx_hash === transaction)) return;
      }
    } catch {
      // Transient Blockfrost/network error — keep polling until the deadline.
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
}

/**
 * Executes the standard single-request or batch-settlement client scenario and returns its result.
 */
export async function executeClientScenario(deps: ClientScenarioDeps): Promise<RequestResult> {
  const { url, batchSettlementPhase, batchSettlementScheme, issueRequest } = deps;
  if (batchSettlementPhase && !batchSettlementScheme) {
    throw new Error(
      "BATCH_SETTLEMENT_PHASE is set but no CLIENT_EVM_PRIVATE_KEY / CLIENT_SVM_PRIVATE_KEY was " +
      "provided to build the batch-settlement scheme for this endpoint from.",
    );
  }
  const sendRefund = deps.refund ?? (() => batchSettlementScheme!.refund(url));

  if (!batchSettlementPhase) {
    const result = await issueRequest();
    await awaitCardanoWalletSettled(result, deps.env);
    return result;
  }

  if (batchSettlementPhase === "initial") {
    const deposit = await issueRequest();
    const voucher = await issueRequest();
    return aggregateBatchResult("initial", [deposit, voucher], { deposit, voucher });
  }

  if (batchSettlementPhase === "recovery-refund") {
    const recoveryVoucher = await issueRequest();
    let refund: RequestResult;
    try {
      refund = refundResult(await sendRefund());
    } catch (error) {
      refund = refundErrorResult(error);
    }
    return aggregateBatchResult("recovery-refund", [recoveryVoucher, refund], {
      recoveryVoucher,
      refund,
    });
  }

  if (batchSettlementPhase === "full") {
    const deposit = await issueRequest();
    const voucher = await issueRequest();
    let refund: RequestResult;
    try {
      refund = refundResult(await sendRefund());
    } catch (error) {
      refund = refundErrorResult(error);
    }
    return aggregateBatchResult("full", [deposit, voucher, refund], { deposit, voucher, refund });
  }

  throw new Error(`Unknown BATCH_SETTLEMENT_PHASE: ${batchSettlementPhase}`);
}

/**
 * Runs the standard single-request or batch-settlement client scenario and prints JSON.
 */
export async function runClientScenario(deps: ClientScenarioDeps): Promise<void> {
  const result = await executeClientScenario(deps);
  console.log(JSON.stringify(result));
  process.exit(0);
}

/** True when the client process was launched in persistent stdio `--worker` mode. */
export function isWorkerMode(argv: readonly string[] = process.argv): boolean {
  return argv.includes("--worker");
}

type WorkerRequest = {
  id: number;
  env?: Record<string, string>;
};

/**
 * Persistent stdio JSON-lines worker loop for TypeScript HTTP clients.
 * Each incoming request constructs a fresh `x402Client` and fresh channel storage,
 * preserving full per-request isolation while avoiding repeated Node + SDK startup costs.
 */
export async function runClientWorker(
  runRequest: (ctx: E2EClientContext, env: Record<string, string | undefined>) => Promise<RequestResult>,
  options: Omit<E2EClientOptions, "env"> = {},
): Promise<void> {
  const writeFrame = (frame: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify({ __x402Worker: true, ...frame })}\n`);
  };

  // Redirect any stray console.log from SDKs to stderr so stdout stays strictly JSON-lines.
  console.log = (...args: unknown[]) => {
    console.error(...args);
  };

  const baseEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of PER_REQUEST_ENV_KEYS) {
    delete baseEnv[key];
  }

  const inFlight = new Set<Promise<void>>();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  writeFrame({ ready: true });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let req: WorkerRequest;
    try {
      req = JSON.parse(trimmed) as WorkerRequest;
    } catch (error) {
      writeFrame({
        id: -1,
        success: false,
        error: `Invalid worker request JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }

    const task = (async () => {
      try {
        const mergedEnv: Record<string, string | undefined> = {
          ...baseEnv,
          ...(req.env ?? {}),
        };
        const ctx = await createE2EClient({ ...options, env: mergedEnv });
        const result = await runRequest(ctx, mergedEnv);
        writeFrame({ id: req.id, success: true, data: result });
      } catch (error) {
        const err = error as { message?: string; response?: { status?: number } };
        writeFrame({
          id: req.id,
          success: false,
          error: err?.message || String(error),
          status_code: err?.response?.status,
        });
      }
    })();

    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  });

  await new Promise<void>((resolve) => {
    rl.once("close", () => resolve());
  });
  await Promise.allSettled(inFlight);
  process.exit(0);
}
