/**
 * TypeScript Facilitator for E2E Testing
 *
 * This facilitator provides HTTP endpoints for payment verification and settlement
 * using the x402 TypeScript SDK.
 *
 * Features:
 * - Payment verification and settlement
 * - Bazaar discovery extension support
 * - Verified payment tracking (verify → settle flow)
 * - Discovery resource cataloging
 */

import {
  Account,
  Ed25519PrivateKey,
  PrivateKey,
  PrivateKeyVariants,
} from "@aptos-labs/ts-sdk";
import { base58 } from "@scure/base";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { toFacilitatorAptosSigner } from "@x402/aptos";
import { ExactAptosScheme } from "@x402/aptos/exact/facilitator";
import {
  FacilitatorCasperSigner,
  createFacilitatorCasperSigner,
} from "@x402/casper";
import { ExactCasperScheme } from "@x402/casper/exact/facilitator";
import { toFacilitatorAvmSigner } from "@x402/avm";
import { ExactAvmScheme } from "@x402/avm/exact/facilitator";
import { toFacilitatorCantonSigner } from "@x402/canton";
import { ExactCantonScheme } from "@x402/canton/exact/facilitator";
import { x402Facilitator } from "@x402/core/facilitator";
import {
  Network,
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import { type AuthorizerSigner, toFacilitatorEvmSigner } from "@x402/evm";
import { BatchSettlementEvmScheme } from "@x402/evm/batch-settlement/facilitator";
import {
  AuthCaptureEvmScheme,
  InMemoryAuthCaptureDelegatedAuthStorage,
} from "@x402/evm/auth-capture/facilitator";
import { ExactEvmScheme } from "@x402/evm/exact/facilitator";
import { UptoEvmScheme } from "@x402/evm/upto/facilitator";
import { ExactEvmSchemeV1 } from "@x402/evm/exact/v1/facilitator";
import { NETWORKS as EVM_V1_NETWORKS } from "@x402/evm/v1";
import {
  BAZAAR,
  extractDiscoveryInfo,
  type DiscoveryResource,
} from "@x402/extensions/bazaar";
import {
  EIP2612_GAS_SPONSORING,
  createErc20ApprovalGasSponsoringExtension,
} from "@x402/extensions";
import {
  AccountId,
  Client as HederaClient,
  PrivateKey as HederaPrivateKey,
  createHederaClient,
  createHederaGetTokenCustomFees,
  createHederaGetTransactionRecord,
  createHederaPreflightTransfer,
  createHederaResolveEvmAddress,
  createHederaSignAndSubmitTransaction,
  createHederaSimulateContractCall,
  createHederaSubmitContractExecute,
  createHederaVerifyPayerSignature,
  toFacilitatorHederaSigner,
} from "@x402/hedera";
import {
  ExactHederaScheme,
  type HederaTransferExecutorConfig,
} from "@x402/hedera/exact/facilitator";
import { toFacilitatorSvmSigner } from "@x402/svm";
import {
  BatchSvmScheme as BatchSettlementSvmScheme,
  createReceiverBindingHistoryReader,
  InMemoryBatchChannelStorage,
  type BatchSvmFacilitatorConfig,
} from "@x402/svm/batch-settlement/facilitator";
import { ExactSvmScheme } from "@x402/svm/exact/facilitator";
import { UptoSvmScheme } from "@x402/svm/upto/facilitator";
import { ExactSvmSchemeV1 } from "@x402/svm/exact/v1/facilitator";
import { NETWORKS as SVM_V1_NETWORKS } from "@x402/svm/v1";
import {
  createEd25519Signer,
  type FacilitatorStellarSigner,
} from "@x402/stellar";
import { toFacilitatorKeetaSigner, FacilitatorKeetaSigner } from "@x402/keeta";
import { ExactKeetaScheme } from "@x402/keeta/exact/facilitator";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import {
  getConcordiumGrpcUrl,
  parseGrpcUrl,
  toConcordiumFacilitatorSigner,
} from "@x402/concordium";
import { ExactConcordiumScheme } from "@x402/concordium/exact/facilitator";
import {
  HighloadV3Config,
  toFacilitatorTvmSigner,
  TVM_PROVIDER_TONAPI,
  TVM_PROVIDER_TONCENTER,
  type FacilitatorHighloadV3Signer,
} from "@x402/tvm";
import { ExactTvmScheme } from "@x402/tvm/exact/facilitator";
import {
  createFacilitatorNearSigner,
  type FacilitatorNearSignerConfig,
} from "@x402/near";
import { ExactNearScheme as ExactNearFacilitatorScheme } from "@x402/near/exact/facilitator";
import { ExactXrplScheme as ExactXrplFacilitatorScheme } from "@x402/xrpl/exact/facilitator";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Ed25519Keypair as SuiEd25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { getSuiNetworkName, SUI_FULLNODE_URLS, type SuiExecutor } from "@x402/sui";
import { ExactSuiScheme as ExactSuiFacilitatorScheme } from "@x402/sui/exact/facilitator";
import * as KeetaNet from "@keetanetwork/keetanet-client";
import crypto from "crypto";
import dotenv from "dotenv";
import express from "express";
import {
  createWalletClient,
  http,
  nonceManager,
  publicActions,
  Chain,
  parseTransaction,
  recoverTransactionAddress,
  type TransactionSerialized,
} from "viem";
import { getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia, base } from "viem/chains";
import { resolveNetworkCaip2 } from "./catalog-network.js";
import { toFacilitatorCardanoSigner } from "@x402/cardano";
import { ExactCardanoScheme as ExactCardanoFacilitatorScheme } from "@x402/cardano/exact/facilitator";
import { BazaarCatalog } from "./bazaar.js";

dotenv.config();

// Configuration — network identity from harness-injected `${ID}_NETWORK` or catalog testnet
const PORT = process.env.PORT || "4022";
const EVM_NETWORK = resolveNetworkCaip2("evm");
const SVM_NETWORK = resolveNetworkCaip2("svm");
const APTOS_NETWORK = resolveNetworkCaip2("aptos");
const AVM_NETWORK = resolveNetworkCaip2("avm");
const CANTON_NETWORK = resolveNetworkCaip2("canton");
const HEDERA_NETWORK = resolveNetworkCaip2("hedera");
const KEETA_NETWORK = resolveNetworkCaip2("keeta");
const STELLAR_NETWORK = resolveNetworkCaip2("stellar");
const TVM_NETWORK = resolveNetworkCaip2("tvm");
const NEAR_NETWORK = resolveNetworkCaip2("near");
const CASPER_NETWORK = resolveNetworkCaip2("casper");
const NEAR_RPC_URL = process.env.NEAR_RPC_URL;
const XRPL_NETWORK = resolveNetworkCaip2("xrpl");
const XRPL_RPC_URL = process.env.XRPL_RPC_URL;
const SUI_NETWORK = resolveNetworkCaip2("sui");
const SUI_RPC_URL = process.env.SUI_RPC_URL;
const CCD_NETWORK = resolveNetworkCaip2("ccd");
const CARDANO_NETWORK = resolveNetworkCaip2("cardano");
const CARDANO_RPC_URL = process.env.CARDANO_RPC_URL;
const CCD_RPC_URL =
  process.env.CCD_RPC_URL || getConcordiumGrpcUrl(CCD_NETWORK as Network);
const EVM_RPC_URL = process.env.EVM_RPC_URL;
const SVM_RPC_URL = process.env.SVM_RPC_URL;
const AVM_RPC_URL = process.env.AVM_RPC_URL;
const APTOS_RPC_URL = process.env.APTOS_RPC_URL;
const CASPER_RPC_URL = process.env.CASPER_RPC_URL;
const HEDERA_RPC_URL = process.env.HEDERA_RPC_URL;
const STELLAR_RPC_URL = process.env.STELLAR_RPC_URL;
const TVM_PROVIDER = (
  process.env.TVM_PROVIDER || TVM_PROVIDER_TONCENTER
).toLowerCase();

// Map CAIP-2 network IDs to viem chains
function getEvmChain(network: string): Chain {
  switch (network) {
    case "eip155:8453":
      return base;
    case "eip155:84532":
    default:
      return baseSepolia;
  }
}

console.log(`🌐 EVM Network: ${EVM_NETWORK}`);
console.log(`🌐 SVM Network: ${SVM_NETWORK}`);
console.log(`🌐 Aptos Network: ${APTOS_NETWORK}`);
console.log(`🌐 Casper Network: ${CASPER_NETWORK}`);
console.log(`🌐 AVM Network: ${AVM_NETWORK}`);
console.log(`🌐 Hedera Network: ${HEDERA_NETWORK}`);
console.log(`🌐 Keeta Network: ${KEETA_NETWORK}`);
console.log(`🌐 Stellar Network: ${STELLAR_NETWORK}`);
console.log(`🌐 TVM Network: ${TVM_NETWORK}`);
console.log(`🌐 CCD Network: ${CCD_NETWORK}`);
console.log(`🌐 Cardano Network: ${CARDANO_NETWORK}`);
console.log(`🌐 CCD gRPC URL: ${CCD_RPC_URL}`);
if (EVM_RPC_URL) console.log(`🌐 EVM RPC URL: ${EVM_RPC_URL}`);
if (SVM_RPC_URL) console.log(`🌐 SVM RPC URL: ${SVM_RPC_URL}`);
if (AVM_RPC_URL) console.log(`🌐 AVM RPC URL: ${AVM_RPC_URL}`);
if (APTOS_RPC_URL) console.log(`🌐 Aptos RPC URL: ${APTOS_RPC_URL}`);
if (HEDERA_RPC_URL) console.log(`🌐 Hedera Node URL: ${HEDERA_RPC_URL}`);
if (CASPER_RPC_URL) console.log(`🌐 Casper RPC URL: ${CASPER_RPC_URL}`);
if (STELLAR_RPC_URL) console.log(`🌐 Stellar RPC URL: ${STELLAR_RPC_URL}`);
console.log(`🌐 TVM Provider: ${TVM_PROVIDER}`);

const hasFacilitatorCredential = [
  process.env.FACILITATOR_EVM_PRIVATE_KEY,
  process.env.FACILITATOR_SVM_PRIVATE_KEY,
  process.env.FACILITATOR_APTOS_PRIVATE_KEY,
  process.env.FACILITATOR_CASPER_PRIVATE_KEY &&
    process.env.FACILITATOR_CASPER_PRIVATE_KEY_ALGORITHM,
  process.env.FACILITATOR_AVM_PRIVATE_KEY,
  process.env.FACILITATOR_HEDERA_ACCOUNT_ID &&
    process.env.FACILITATOR_HEDERA_PRIVATE_KEY,
  process.env.FACILITATOR_KEETA_MNEMONIC,
  process.env.FACILITATOR_STELLAR_PRIVATE_KEY,
  process.env.FACILITATOR_TVM_PRIVATE_KEY,
  process.env.FACILITATOR_NEAR_ACCOUNT_ID &&
    process.env.FACILITATOR_NEAR_PRIVATE_KEY,
  process.env.FACILITATOR_CCD_PRIVATE_KEY &&
    process.env.FACILITATOR_CCD_ADDRESS,
  process.env.XRPL_NETWORK, // keyless XRPL facilitator
  process.env.SUI_NETWORK, // keyless Sui facilitator; FACILITATOR_SUI_PRIVATE_KEY adds gas sponsorship
  process.env.BLOCKFROST_PROJECT_ID, // Cardano runs provider-only without a mnemonic
  process.env.FACILITATOR_CANTON_PARTY && process.env.CANTON_PARTICIPANT_URL,
].some(Boolean);

if (!hasFacilitatorCredential) {
  console.error("❌ At least one facilitator network credential is required");
  process.exit(1);
}

// Initialize the EVM account from private key when configured
const evmAccount = process.env.FACILITATOR_EVM_PRIVATE_KEY
  ? privateKeyToAccount(
      process.env.FACILITATOR_EVM_PRIVATE_KEY as `0x${string}`,
      {
        nonceManager,
      },
    )
  : undefined;
if (evmAccount) {
  console.info(`EVM Facilitator account: ${evmAccount.address}`);
}

// Batch-settlement receiver authorizer advertised in /supported. Servers may
// delegate to this address or supply their own (SERVER_EVM_RECEIVER_AUTHORIZER_PRIVATE_KEY).
const authorizerSigner: AuthorizerSigner | undefined = evmAccount
  ? {
      address: evmAccount.address,
      signTypedData: (params) =>
        evmAccount.signTypedData(
          params as Parameters<typeof evmAccount.signTypedData>[0],
        ),
    }
  : undefined;
if (authorizerSigner) {
  console.info(`EVM Receiver Authorizer: ${authorizerSigner.address}`);
}

const defaultAuthCaptureForwardingOperator =
  "0x8FE415CdB559fBF5B235B81CC4F7a69684A274bb";
const authCaptureCustomOperatorAllowlist = (
  process.env.FACILITATOR_EVM_AUTH_CAPTURE_CUSTOM_OPERATORS?.trim() ||
  defaultAuthCaptureForwardingOperator
)
  .split(",")
  .map(entry => entry.trim())
  .filter(entry => entry.length > 0);
if (authCaptureCustomOperatorAllowlist.length > 0) {
  console.info(
    `EVM Auth-capture custom operators: ${authCaptureCustomOperatorAllowlist.join(", ")}`,
  );
}

// Initialize the SVM account from private key when configured
const svmAccount = process.env.FACILITATOR_SVM_PRIVATE_KEY
  ? await createKeyPairSignerFromBytes(
      base58.decode(process.env.FACILITATOR_SVM_PRIVATE_KEY as string),
    )
  : undefined;
if (svmAccount) {
  console.info(`SVM Facilitator account: ${svmAccount.address}`);
}

// Initialize the Aptos account from private key (format to AIP-80 compliant format) if provided
let aptosAccount: Account | undefined;
if (process.env.FACILITATOR_APTOS_PRIVATE_KEY) {
  const formattedAptosKey = PrivateKey.formatPrivateKey(
    process.env.FACILITATOR_APTOS_PRIVATE_KEY as string,
    PrivateKeyVariants.Ed25519,
  );
  const aptosPrivateKey = new Ed25519PrivateKey(formattedAptosKey);
  aptosAccount = Account.fromPrivateKey({ privateKey: aptosPrivateKey });
  console.info(
    `Aptos Facilitator account: ${aptosAccount.accountAddress.toStringLong()}`,
  );
}

// Initialize the AVM signer from private key (optional)
let avmSigner: ReturnType<typeof toFacilitatorAvmSigner> | undefined;
if (process.env.FACILITATOR_AVM_PRIVATE_KEY) {
  avmSigner = toFacilitatorAvmSigner(
    process.env.FACILITATOR_AVM_PRIVATE_KEY as string,
  );
  console.info(`AVM Facilitator account: ${avmSigner.getAddresses()[0]}`);
}

let casperFacilitatorSigner: FacilitatorCasperSigner | undefined;
if (process.env.FACILITATOR_CASPER_PRIVATE_KEY) {
  casperFacilitatorSigner = await createFacilitatorCasperSigner(
    process.env.FACILITATOR_CASPER_PRIVATE_KEY,
    process.env.FACILITATOR_CASPER_PRIVATE_KEY_ALGORITHM === "secp256k1"
      ? 2
      : 1, // Default to ED25519 if not specified);
    {
      rpcUrlConfig: CASPER_RPC_URL
        ? { [`${CASPER_NETWORK}`]: CASPER_RPC_URL }
        : undefined,
      speculativeRpcUrlConfig: process.env.CASPER_SPECULATIVE_RPC_URL
        ? { [`${CASPER_NETWORK}`]: process.env.CASPER_SPECULATIVE_RPC_URL }
        : undefined,
    },
  );
  console.info(
    `Casper Facilitator account: ${casperFacilitatorSigner.getAddresses(CASPER_NETWORK as Network)[0]}`,
  );
}

// Initialize the Canton signer from a participant + facilitator party (optional)
let cantonSigner: ReturnType<typeof toFacilitatorCantonSigner> | undefined;
if (
  process.env.FACILITATOR_CANTON_PARTY &&
  process.env.CANTON_PARTICIPANT_URL &&
  process.env.CANTON_TOKEN &&
  process.env.CANTON_USER_ID &&
  process.env.CANTON_SYNCHRONIZER_ID
) {
  cantonSigner = toFacilitatorCantonSigner({
    participantUrl: process.env.CANTON_PARTICIPANT_URL,
    token: process.env.CANTON_TOKEN,
    userId: process.env.CANTON_USER_ID,
    synchronizerId: process.env.CANTON_SYNCHRONIZER_ID,
    facilitatorParties: [process.env.FACILITATOR_CANTON_PARTY],
  });
  console.info(`Canton Facilitator party: ${cantonSigner.getAddresses()[0]}`);
}

// Initialize the Hedera signer from account + private key (optional)
let hederaSigner: ReturnType<typeof toFacilitatorHederaSigner> | undefined;
// transferExecutor is on only when HEDERA_TE_EXECUTOR_ID is set; it admits that one executor.
// HEDERA_TE_GAS_LIMIT is the gas for simulating and submitting `executeTransfer`; the scheme
// constructor checks its range.
const hederaTeExecutor = process.env.HEDERA_TE_EXECUTOR_ID?.trim();
const hederaTeGasLimit = process.env.HEDERA_TE_GAS_LIMIT?.trim() || "400000";
if (hederaTeExecutor && !/^\d+$/.test(hederaTeGasLimit)) {
  throw new Error(`HEDERA_TE_GAS_LIMIT must be a whole number, got "${hederaTeGasLimit}"`);
}
const hederaTransferExecutor: HederaTransferExecutorConfig | undefined = hederaTeExecutor
  ? { executors: { [HEDERA_NETWORK]: [hederaTeExecutor] }, gasLimit: Number(hederaTeGasLimit) }
  : undefined;
if (
  process.env.FACILITATOR_HEDERA_ACCOUNT_ID &&
  process.env.FACILITATOR_HEDERA_PRIVATE_KEY
) {
  const hederaAccountId = process.env.FACILITATOR_HEDERA_ACCOUNT_ID;
  const hederaKey = HederaPrivateKey.fromStringECDSA(
    process.env.FACILITATOR_HEDERA_PRIVATE_KEY,
  );

  const hederaMirror = {
    mirrorNodeUrl: process.env.HEDERA_MIRROR_NODE_URL || undefined,
  };

  const buildHederaClient = (network: string): HederaClient => {
    const client = createHederaClient(network, HEDERA_RPC_URL);
    client.setOperator(AccountId.fromString(hederaAccountId), hederaKey);
    return client;
  };

  hederaSigner = toFacilitatorHederaSigner({
    getAddresses: () => [hederaAccountId],
    signAndSubmitTransaction: createHederaSignAndSubmitTransaction(
      buildHederaClient,
      hederaKey,
    ),
    verifyPayerSignature: createHederaVerifyPayerSignature(),
    preflightTransfer: createHederaPreflightTransfer(),
    // transferExecutor capabilities, unused unless hederaTransferExecutor is set
    resolveEvmAddress: createHederaResolveEvmAddress(hederaMirror),
    getTokenCustomFees: createHederaGetTokenCustomFees(hederaMirror),
    simulateContractCall: createHederaSimulateContractCall(hederaMirror),
    submitContractExecute: createHederaSubmitContractExecute(
      buildHederaClient,
      hederaKey,
    ),
    getTransactionRecord: createHederaGetTransactionRecord(hederaMirror),
  });
  console.info(`Hedera Facilitator account: ${hederaAccountId}`);
  if (hederaTransferExecutor) {
    console.info(
      `Hedera transferExecutor executor: ${process.env.HEDERA_TE_EXECUTOR_ID}`,
    );
  }
}

let keetaSigner: FacilitatorKeetaSigner | undefined;
if (process.env.FACILITATOR_KEETA_MNEMONIC) {
  const keetaAccount = KeetaNet.lib.Account.fromSeed(
    await KeetaNet.lib.Account.seedFromPassphrase(
      process.env.FACILITATOR_KEETA_MNEMONIC,
    ),
    0,
  );
  console.info(
    `Keeta Facilitator account: ${keetaAccount.publicKeyString.toString()}`,
  );
  keetaSigner = toFacilitatorKeetaSigner([keetaAccount]);
}

// Initialize the Stellar signer from private key (optional)
let stellarSigner: FacilitatorStellarSigner | undefined;
if (process.env.FACILITATOR_STELLAR_PRIVATE_KEY) {
  stellarSigner = createEd25519Signer(
    process.env.FACILITATOR_STELLAR_PRIVATE_KEY as string,
    STELLAR_NETWORK as Network,
  );
  console.info(`Stellar Facilitator account: ${stellarSigner.address}`);
}

// Initialize the TVM highload signer from private key (optional)
let tvmSigner: FacilitatorHighloadV3Signer | undefined;
if (process.env.FACILITATOR_TVM_PRIVATE_KEY) {
  const tvmConfig = HighloadV3Config.fromPrivateKey(
    process.env.FACILITATOR_TVM_PRIVATE_KEY,
    {
      provider: TVM_PROVIDER,
      apiKey:
        TVM_PROVIDER === TVM_PROVIDER_TONAPI
          ? process.env.TVM_TONAPI_API_KEY
          : process.env.TVM_TONCENTER_API_KEY,
      providerBaseUrl: process.env.TVM_RPC_URL,
    },
  );
  tvmSigner = toFacilitatorTvmSigner({ [TVM_NETWORK]: tvmConfig });
  console.info(
    `TVM Facilitator account: ${tvmSigner.getAddressesForNetwork(TVM_NETWORK)[0]}`,
  );
}

// Initialize the NEAR facilitator (relayer) signer from account + key (optional)
let nearSigner: ReturnType<typeof createFacilitatorNearSigner> | undefined;
if (
  process.env.FACILITATOR_NEAR_ACCOUNT_ID &&
  process.env.FACILITATOR_NEAR_PRIVATE_KEY
) {
  nearSigner = createFacilitatorNearSigner({
    relayers: [
      {
        accountId: process.env.FACILITATOR_NEAR_ACCOUNT_ID,
        secretKey: process.env
          .FACILITATOR_NEAR_PRIVATE_KEY as FacilitatorNearSignerConfig["relayers"][number]["secretKey"],
      },
    ],
    rpcUrls: NEAR_RPC_URL ? { [NEAR_NETWORK]: NEAR_RPC_URL } : undefined,
  });
  console.info(
    `NEAR Facilitator relayer: ${process.env.FACILITATOR_NEAR_ACCOUNT_ID}`,
  );
}

let cardanoSigner: ReturnType<typeof toFacilitatorCardanoSigner> | undefined;
if (process.env.BLOCKFROST_PROJECT_ID && CARDANO_RPC_URL) {
  cardanoSigner = toFacilitatorCardanoSigner({
    mnemonic: process.env.FACILITATOR_CARDANO_MNEMONIC,
    network: CARDANO_NETWORK,
    provider: {
      blockfrost: {
        baseUrl: CARDANO_RPC_URL,
        projectId: process.env.BLOCKFROST_PROJECT_ID,
      },
    },
    awaitConfirmation: false,
  });
  console.info(
    `Cardano Facilitator account: ${cardanoSigner.getAddresses()[0] ?? "(provider-only, no wallet)"}`,
  );
}

let concordiumSigner:
  | ReturnType<typeof toConcordiumFacilitatorSigner>
  | undefined;
if (
  process.env.FACILITATOR_CCD_PRIVATE_KEY &&
  process.env.FACILITATOR_CCD_ADDRESS
) {
  const [host, port] = parseGrpcUrl(CCD_RPC_URL);
  concordiumSigner = toConcordiumFacilitatorSigner(
    process.env.FACILITATOR_CCD_ADDRESS,
    process.env.FACILITATOR_CCD_PRIVATE_KEY,
    { host, port, useTls: true },
  );
  console.info(
    `CCD Facilitator account: ${process.env.FACILITATOR_CCD_ADDRESS} on ${CCD_NETWORK} (private key)`,
  );
}

// Create a Viem client with both wallet and public capabilities when EVM is configured
const evmChain = getEvmChain(EVM_NETWORK);
const viemClient = evmAccount
  ? createWalletClient({
      account: evmAccount,
      chain: evmChain,
      transport: http(EVM_RPC_URL),
    }).extend(publicActions)
  : undefined;

const evmSigner =
  evmAccount && viemClient
    ? toFacilitatorEvmSigner({
        address: evmAccount.address,
        readContract: (args: {
          address: `0x${string}`;
          abi: readonly unknown[];
          functionName: string;
          args?: readonly unknown[];
        }) =>
          viemClient.readContract({
            ...args,
            args: args.args || [],
          }),
        verifyTypedData: (args: {
          address: `0x${string}`;
          domain: Record<string, unknown>;
          types: Record<string, unknown>;
          primaryType: string;
          message: Record<string, unknown>;
          signature: `0x${string}`;
        }) => viemClient.verifyTypedData(args as any),
        writeContract: (args: {
          address: `0x${string}`;
          abi: readonly unknown[];
          functionName: string;
          args: readonly unknown[];
          gas?: bigint;
        }) =>
          viemClient.writeContract({
            ...args,
            args: args.args || [],
            gas: args.gas,
          }),
        sendTransaction: (args: { to: `0x${string}`; data: `0x${string}` }) =>
          viemClient.sendTransaction(args),
        waitForTransactionReceipt: (args: { hash: `0x${string}` }) =>
          viemClient.waitForTransactionReceipt(args),
        getCode: (args: { address: `0x${string}` }) => viemClient.getCode(args),
        simulateCalls: (args: {
          account: `0x${string}`;
          calls: readonly {
            to: `0x${string}`;
            data?: `0x${string}`;
            gas?: bigint;
          }[];
        }) =>
          viemClient.simulateCalls(
            args as Parameters<typeof viemClient.simulateCalls>[0],
          ),
      })
    : undefined;

// Facilitator can now handle all Solana networks with automatic RPC creation
// Pass custom RPC URL if provided
const svmSigner = svmAccount
  ? toFacilitatorSvmSigner(
      svmAccount,
      SVM_RPC_URL ? { defaultRpcUrl: SVM_RPC_URL } : undefined,
    )
  : undefined;

const DEFAULT_SVM_COMPUTE_UNIT_PRICE_MICROLAMPORTS = 100_000;

function svmComputeUnitPriceMicroLamports(): number {
  const raw = process.env.SVM_COMPUTE_UNIT_PRICE_MICROLAMPORTS?.trim();
  if (!raw) {
    return DEFAULT_SVM_COMPUTE_UNIT_PRICE_MICROLAMPORTS;
  }
  const price = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(price)) {
    throw new Error(
      `Invalid SVM_COMPUTE_UNIT_PRICE_MICROLAMPORTS "${raw}": must be a non-negative integer`,
    );
  }
  return price;
}

/** SVM batch-settlement facilitator channel storage and optional archive history. */
function buildSvmBatchFacilitatorConfig(network: Network): BatchSvmFacilitatorConfig {
  const archiveRpcUrl = process.env.SVM_ARCHIVE_RPC_URL?.trim();
  const config: BatchSvmFacilitatorConfig = {
    channelStorage: new InMemoryBatchChannelStorage(),
    computeUnitPriceMicroLamports: svmComputeUnitPriceMicroLamports(),
  };
  if (archiveRpcUrl) {
    config.receiverBindingHistoryReader = createReceiverBindingHistoryReader({
      [network]: archiveRpcUrl,
    });
    console.info(`SVM batch-settlement binding history RPC: ${archiveRpcUrl}`);
  }
  return config;
}

// Facilitator can handle all Aptos networks with automatic RPC creation
// Pass custom RPC URL if provided
const aptosSigner = aptosAccount
  ? toFacilitatorAptosSigner(
      aptosAccount,
      APTOS_RPC_URL ? { defaultRpcUrl: APTOS_RPC_URL } : undefined,
    )
  : undefined;

const verifiedPayments = new Map<string, number>();
const bazaarCatalog = new BazaarCatalog();

function createPaymentHash(paymentPayload: PaymentPayload): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify(paymentPayload, (_, value) =>
        typeof value === "bigint" ? value.toString() : value,
      ),
    )
    .digest("hex");
}

function isBatchSettlementScheme(requirements: PaymentRequirements): boolean {
  return requirements.scheme === "batch-settlement";
}

/** Flows that skip facilitator /verify; validity is established at settle instead. */
function skipsVerifyBeforeSettle(requirements: PaymentRequirements): boolean {
  if (isBatchSettlementScheme(requirements)) {
    return true;
  }
  const paymentFlow = requirements.extra?.paymentFlow;
  return paymentFlow === "escrow" || paymentFlow === "upfront";
}

function cleanupVerifiedPaymentTracking(paymentHash: string): void {
  verifiedPayments.delete(paymentHash);
}

// For batch-settlement payloads the action lives at payload.payload.type
// (deposit / voucher) or payload.payload.settleAction (claimWithSignature /
// settle / refundWithSignature). Used by onAfterSettle to detect deposits.
function extractPayloadAction(paymentPayload: PaymentPayload): string {
  const inner = paymentPayload.payload as Record<string, unknown> | undefined;
  if (!inner || typeof inner !== "object") {
    return "n/a";
  }
  if (typeof inner.type === "string") {
    return inner.type;
  }
  if (typeof inner.settleAction === "string") {
    return inner.settleAction;
  }
  return "n/a";
}

// Minimal ABI fragment for reading channel state from the BatchSettlement contract
const BATCH_SETTLEMENT_ADDRESS =
  "0x4020e07E964De72a79367828c9C6140fcaE00003" as const;
const channelsAbi = [
  {
    type: "function",
    name: "channels",
    stateMutability: "view",
    inputs: [{ name: "channelId", type: "bytes32" }],
    outputs: [
      { name: "balance", type: "uint256" },
      { name: "totalClaimed", type: "uint256" },
    ],
  },
] as const;

async function readChannelBalance(channelId: `0x${string}`): Promise<bigint> {
  if (!viemClient) {
    throw new Error("EVM facilitator not configured");
  }
  const result = (await viemClient.readContract({
    address: BATCH_SETTLEMENT_ADDRESS,
    abi: channelsAbi,
    functionName: "channels",
    args: [channelId],
  })) as readonly [bigint, bigint];
  return result[0];
}

// Avoid stale state after a deposit is mined
async function waitForChannelDepositConfirmed(
  channelId: `0x${string}`,
  expectedMinBalance: bigint,
  options: {
    initialDelayMs?: number;
    maxDelayMs?: number;
    timeoutMs?: number;
  } = {},
): Promise<void> {
  const initialDelayMs = options.initialDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 4_000;
  const timeoutMs = options.timeoutMs ?? 30_000;

  const startedAt = Date.now();
  let delayMs = initialDelayMs;
  let attempt = 0;
  let lastBalance = 0n;

  while (Date.now() - startedAt < timeoutMs) {
    attempt += 1;
    try {
      lastBalance = await readChannelBalance(channelId);
    } catch (err) {
      console.warn(
        `⏳ deposit confirm: read failed on attempt ${attempt} for channel ${channelId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (lastBalance >= expectedMinBalance) {
      console.log(
        `⏳ deposit confirm: channel ${channelId} balance=${lastBalance} (>= ${expectedMinBalance}) after ${attempt} attempt(s) in ${Date.now() - startedAt}ms`,
      );
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, delayMs));
    delayMs = Math.min(delayMs * 2, maxDelayMs);
  }

  throw new Error(
    `deposit_confirm_timeout: channel ${channelId} balance=${lastBalance} (< ${expectedMinBalance}) after ${attempt} attempt(s) in ${Date.now() - startedAt}ms`,
  );
}

async function waitForBatchSettlementDepositConfirmed(
  extra: Record<string, unknown> | undefined,
): Promise<void> {
  const channelState = extra?.channelState as
    | Record<string, unknown>
    | undefined;
  const channelId =
    typeof channelState?.channelId === "string"
      ? (channelState.channelId as `0x${string}`)
      : undefined;
  const balanceStr =
    typeof channelState?.balance === "string"
      ? channelState.balance
      : undefined;

  if (!channelId || !balanceStr) {
    console.warn(
      "⏳ deposit confirm: settle response missing channelState.channelId/balance, skipping on-chain wait",
    );
    return;
  }

  let expectedMinBalance: bigint;
  try {
    expectedMinBalance = BigInt(balanceStr);
  } catch {
    console.warn(
      `⏳ deposit confirm: unparseable balance ${balanceStr}, skipping wait`,
    );
    return;
  }

  if (expectedMinBalance === 0n) {
    return;
  }

  try {
    await waitForChannelDepositConfirmed(channelId, expectedMinBalance);
  } catch (err) {
    console.error(
      `⏳ deposit confirm: ${err instanceof Error ? err.message : String(err)} — proceeding anyway`,
    );
  }
}

const facilitator = new x402Facilitator();

// Register each configured family (exact CAIP-2 from catalog / env)
if (evmSigner && authorizerSigner) {
  facilitator
    .register(EVM_NETWORK as Network, new ExactEvmScheme(evmSigner))
    .register(EVM_NETWORK as Network, new UptoEvmScheme(evmSigner))
    .register(
      EVM_NETWORK as Network,
      new BatchSettlementEvmScheme(evmSigner, authorizerSigner, {
        delegatedRefund: true,
      }),
    )
    .register(
      EVM_NETWORK as Network,
      new AuthCaptureEvmScheme(evmSigner, {
        ...(authorizerSigner
          ? {
              authorizerSigner,
              delegatedAuthStorage: new InMemoryAuthCaptureDelegatedAuthStorage(),
              resolveCallerIdentity: async () => "x402-e2e",
              onStorageError: (error: unknown, network: string, paymentInfoHash: string) => {
                console.warn("[delegated-auth-storage]", {
                  network,
                  paymentInfoHash,
                  error: error instanceof Error ? error.message : error,
                });
              },
            }
          : {}),
        ...(authCaptureCustomOperatorAllowlist.length > 0
          ? {
              operators: authCaptureCustomOperatorAllowlist.map(address => ({
                address: getAddress(address),
                operatorType: "custom" as const,
              })),
            }
          : {}),
        customOperatorAuthorizeGasLimit: 1_000_000n,
        refundFunding: false,
      }),
    )
    .registerV1(EVM_V1_NETWORKS as Network[], new ExactEvmSchemeV1(evmSigner));
}
if (svmSigner) {
  facilitator
    .register(
      SVM_NETWORK as Network,
      new ExactSvmScheme(svmSigner, undefined, {
        enableSmartWalletVerification: true,
        maxSplits: 8,
        ataCreationSponsored: true,
      }),
    )
    .register(
      SVM_NETWORK as Network,
      new UptoSvmScheme(svmSigner, {
        computeUnitPriceMicroLamports: svmComputeUnitPriceMicroLamports(),
      }),
    )
    .register(
      SVM_NETWORK as Network,
      new BatchSettlementSvmScheme(svmSigner, buildSvmBatchFacilitatorConfig(SVM_NETWORK as Network)),
    )
    .registerV1(SVM_V1_NETWORKS as Network[], new ExactSvmSchemeV1(svmSigner));
}
if (avmSigner) {
  facilitator.register(AVM_NETWORK as Network, new ExactAvmScheme(avmSigner));
}
if (cantonSigner) {
  facilitator.register(
    CANTON_NETWORK as Network,
    new ExactCantonScheme(cantonSigner, {
      synchronizerId: process.env.CANTON_SYNCHRONIZER_ID as string,
      networks: [CANTON_NETWORK as Network],
      ...(process.env.CANTON_REGISTRY_TRUSTED_PARTIES
        ? { registryTrustedParties: JSON.parse(process.env.CANTON_REGISTRY_TRUSTED_PARTIES) }
        : {}),
    }),
  );
}
if (aptosSigner) {
  facilitator.register(
    APTOS_NETWORK as Network,
    new ExactAptosScheme(aptosSigner),
  );
}
if (casperFacilitatorSigner) {
  facilitator.register(
    CASPER_NETWORK as Network,
    new ExactCasperScheme(casperFacilitatorSigner),
  );
}
if (hederaSigner) {
  facilitator.register(
    HEDERA_NETWORK as Network,
    new ExactHederaScheme(hederaSigner, {
      transferExecutor: hederaTransferExecutor,
    }),
  );
}
if (keetaSigner) {
  facilitator.register(
    KEETA_NETWORK as Network,
    new ExactKeetaScheme(keetaSigner, console),
  );
}
if (stellarSigner) {
  facilitator.register(
    STELLAR_NETWORK as Network,
    new ExactStellarScheme([stellarSigner]),
  );
}
if (tvmSigner) {
  facilitator.register(TVM_NETWORK as Network, new ExactTvmScheme(tvmSigner));
}
if (nearSigner) {
  facilitator.register(
    NEAR_NETWORK as Network,
    new ExactNearFacilitatorScheme(nearSigner),
  );
}
if (process.env.XRPL_NETWORK) {
  facilitator.register(
    XRPL_NETWORK as Network,
    new ExactXrplFacilitatorScheme(
      XRPL_RPC_URL
        ? {
            wsUrlByNetwork: {
              [XRPL_NETWORK as `xrpl:${number}`]: XRPL_RPC_URL,
            },
          }
        : {},
    ),
  );
  console.info(
    `XRPL facilitator enabled on ${XRPL_NETWORK} (payer-signed; no facilitator signer)`,
  );
}
if (process.env.SUI_NETWORK) {
  const suiClient = new SuiGrpcClient({
    network: getSuiNetworkName(SUI_NETWORK as Network),
    baseUrl: SUI_RPC_URL || SUI_FULLNODE_URLS[SUI_NETWORK],
  });
  const sponsor = process.env.FACILITATOR_SUI_PRIVATE_KEY
    ? SuiEd25519Keypair.fromSecretKey(process.env.FACILITATOR_SUI_PRIVATE_KEY)
    : undefined;
  // The sponsor co-signs and submits; its gas comes from its address balance.
  const executeTransaction: SuiExecutor | undefined = sponsor
    ? async ({ transaction, signatures }) => {
        const { signature } = await sponsor.signTransaction(transaction);
        return suiClient.core.executeTransaction({
          transaction,
          signatures: [...signatures, signature],
        });
      }
    : undefined;
  facilitator.register(
    SUI_NETWORK as Network,
    new ExactSuiFacilitatorScheme({
      clients: { [SUI_NETWORK]: suiClient },
      ...(sponsor ? { feePayer: sponsor.toSuiAddress(), executeTransaction } : {}),
    }),
  );
  console.info(
    sponsor
      ? `Sui facilitator enabled on ${SUI_NETWORK}, sponsoring gas from ${sponsor.toSuiAddress()}`
      : `Sui facilitator enabled on ${SUI_NETWORK} (payer-signed; no facilitator signer)`,
  );
}
if (concordiumSigner) {
  facilitator.register(
    CCD_NETWORK as Network,
    new ExactConcordiumScheme({ signer: concordiumSigner }),
  );
}
if (cardanoSigner) {
  facilitator.register(
    CARDANO_NETWORK as Network,
    new ExactCardanoFacilitatorScheme(cardanoSigner, {
      acceptMempool: process.env.CARDANO_L1_CONFIRMATIONS?.trim() === "-1",
    }),
  );
}

facilitator.registerExtension(BAZAAR);

if (evmSigner && viemClient) {
  const erc20ApprovalSigner = {
    ...evmSigner,
    sendTransactions: async (
      transactions: (
        | `0x${string}`
        | { to: `0x${string}`; data: `0x${string}`; gas?: bigint }
      )[],
    ): Promise<`0x${string}`[]> => {
      const hashes: `0x${string}`[] = [];
      for (const tx of transactions) {
        let hash: `0x${string}`;
        if (typeof tx === "string") {
          // Parse the raw tx to extract sender and gas params for potential gas funding
          const parsed = parseTransaction(tx);
          const payerAddress = await recoverTransactionAddress({
            serializedTransaction: tx as TransactionSerialized,
          });
          const gas = parsed.gas ?? 70_000n;
          const maxFeePerGas = parsed.maxFeePerGas ?? 1_000_000_000n;
          const gasCost = gas * maxFeePerGas;

          // Check if the payer has enough ETH for gas
          const payerBalance = await viemClient.getBalance({
            address: payerAddress,
          });
          if (payerBalance < gasCost) {
            const deficit = gasCost - payerBalance;
            console.log(
              `⛽ Funding payer ${payerAddress} with ${deficit} wei for gas`,
            );
            const fundHash = await viemClient.sendTransaction({
              to: payerAddress,
              value: deficit,
            });
            const fundReceipt = await viemClient.waitForTransactionReceipt({
              hash: fundHash,
            });
            if (fundReceipt.status !== "success") {
              throw new Error(`gas_funding_failed: ${fundHash}`);
            }
            console.log(`⛽ Gas funding confirmed: ${fundHash}`);
          }

          hash = await viemClient.sendRawTransaction({
            serializedTransaction: tx,
          });
        } else {
          hash = await viemClient.sendTransaction(tx);
        }
        const receipt = await viemClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") {
          throw new Error(`transaction_failed: ${hash}`);
        }
        hashes.push(hash);
      }
      return hashes;
    },
  };

  facilitator
    .registerExtension(EIP2612_GAS_SPONSORING)
    .registerExtension(
      createErc20ApprovalGasSponsoringExtension(erc20ApprovalSigner),
    );
}

facilitator
  // Lifecycle hooks for payment tracking and discovery
  .onAfterVerify(async (context) => {
    // Hook 1: Track verified payment for verify→settle flow validation
    if (context.result.isValid) {
      const paymentHash = createPaymentHash(context.paymentPayload);
      verifiedPayments.set(paymentHash, Date.now());

      // Hook 2: Extract and catalog bazaar discovery info
      const discovered = extractDiscoveryInfo(
        context.paymentPayload,
        context.requirements,
      );
      if (discovered) {
        const action =
          "toolName" in discovered ? discovered.toolName : discovered.method;
        if (!action) {
          return;
        }
        let resourceUrl = discovered.resourceUrl;
        if (
          discovered.discoveryInfo.input.type === "mcp" &&
          "toolName" in discovered &&
          discovered.toolName &&
          (!resourceUrl || resourceUrl.startsWith("null/"))
        ) {
          resourceUrl = `mcp://tool/${discovered.toolName}`;
        }
        const catalogEntry: DiscoveryResource = {
          resource: resourceUrl,
          type: discovered.discoveryInfo.input.type,
          x402Version: discovered.x402Version,
          accepts: [context.requirements],
          lastUpdated: new Date().toISOString(),
          description: discovered.description,
          mimeType: discovered.mimeType,
          serviceName: discovered.serviceName,
          tags: discovered.tags,
          iconUrl: discovered.iconUrl,
          extensions: discovered.extensions,
        };
        bazaarCatalog.add(catalogEntry);
        console.log(`📦 Discovered resource: ${action} ${resourceUrl}`);
      }
    }
  })
  .onBeforeSettle(async (context) => {
    // Hook 3: Validate payment was previously verified (authorization flow only).
    // Escrow/upfront/batch-settlement skip /verify — see x402ResourceServer.verifyPayment.
    if (skipsVerifyBeforeSettle(context.requirements)) {
      return;
    }

    const paymentHash = createPaymentHash(context.paymentPayload);
    const verificationTimestamp = verifiedPayments.get(paymentHash);

    if (!verificationTimestamp) {
      return {
        abort: true,
        reason: "Payment must be verified before settlement",
      };
    }

    // Check verification isn't too old (5 minute timeout)
    const age = Date.now() - verificationTimestamp;
    if (age > 5 * 60 * 1000) {
      verifiedPayments.delete(paymentHash);
      return {
        abort: true,
        reason: "Payment verification expired (must settle within 5 minutes)",
      };
    }
  })
  .onVerifyFailure(async (context) => {
    // Surface the rejection reason: the resource server relays it to the client
    // only inside the PAYMENT-REQUIRED header, so without this line a failed
    // paid retry shows up in the harness as a bare "Payment failed (402)".
    console.log(
      `⚠️ Verification failed (${context.requirements.scheme} ${context.requirements.network}): ${context.error.message}`,
    );
  })
  .onAfterSettle(async (context) => {
    // A non-terminal `settlement_pending` result is followed by the resource
    // server's automatic retry with the same payload (core's
    // settleWithPendingRetry); that retry must still pass Hook 3, so the
    // verified-payment record is kept until a terminal outcome.
    if (
      !context.result.success &&
      context.result.errorReason === "settlement_pending"
    ) {
      console.log(
        `⏳ Settlement pending: ${context.result.transaction} (${JSON.stringify(context.result.extra ?? {})})`,
      );
      return;
    }
    // Hook 4: Clean up verified payment tracking after settlement
    if (!skipsVerifyBeforeSettle(context.requirements)) {
      cleanupVerifiedPaymentTracking(createPaymentHash(context.paymentPayload));
    }

    if (context.result.success) {
      console.log(`✅ Settlement completed: ${context.result.transaction}`);
    }

    // For EVM batch-settlement deposits, wait for the deposit to be confirmed
    // onchain by reading the BatchSettlement contract. The SVM facilitator
    // confirms the open before it answers, so no read-back is needed there.
    if (
      isBatchSettlementScheme(context.requirements) &&
      context.requirements.network.startsWith("eip155:") &&
      context.result.success &&
      extractPayloadAction(context.paymentPayload) === "deposit"
    ) {
      await waitForBatchSettlementDepositConfirmed(context.result.extra);
    }
  })
  .onSettleFailure(async (context) => {
    // Hook 5: Clean up on settlement failure too
    if (!skipsVerifyBeforeSettle(context.requirements)) {
      cleanupVerifiedPaymentTracking(createPaymentHash(context.paymentPayload));
    }

    console.error(`❌ Settlement failed: ${context.error.message}`);
  });

// Initialize Express app
const app = express();
app.use(express.json());

/**
 * POST /verify
 * Verify a payment against requirements
 *
 * Note: Payment tracking and bazaar discovery are handled by lifecycle hooks
 */
app.post("/verify", async (req, res) => {
  try {
    const { paymentPayload, paymentRequirements } = req.body as {
      paymentPayload: PaymentPayload;
      paymentRequirements: PaymentRequirements;
    };

    if (!paymentPayload || !paymentRequirements) {
      return res.status(400).json({
        error: "Missing paymentPayload or paymentRequirements",
      });
    }

    // Hooks will automatically:
    // - Track verified payment (onAfterVerify)
    // - Extract and catalog discovery info (onAfterVerify)
    const response: VerifyResponse = await facilitator.verify(
      paymentPayload,
      paymentRequirements,
    );

    res.json(response);
  } catch (error) {
    console.error("Verify error:", error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

/**
 * POST /settle
 * Settle a payment on-chain
 *
 * Note: Verification validation and cleanup are handled by lifecycle hooks
 */
app.post("/settle", async (req, res) => {
  try {
    const { paymentPayload, paymentRequirements } = req.body;

    if (!paymentPayload || !paymentRequirements) {
      return res.status(400).json({
        error: "Missing paymentPayload or paymentRequirements",
      });
    }

    // Hooks will automatically:
    // - Validate payment was verified (onBeforeSettle - will abort if not)
    // - Check verification timeout (onBeforeSettle)
    // - Clean up tracking (onAfterSettle / onSettleFailure)
    const response: SettleResponse = await facilitator.settle(
      paymentPayload as PaymentPayload,
      paymentRequirements as PaymentRequirements,
    );

    res.json(response);
  } catch (error) {
    console.error("Settle error:", error);

    res.status(500).json({
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

/**
 * GET /supported
 * Get supported payment kinds and extensions
 */
app.get("/supported", async (req, res) => {
  try {
    const response = facilitator.getSupported();
    res.json(response);
  } catch (error) {
    console.error("Supported error:", error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.get("/discovery/resources", (req, res) => {
  try {
    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;

    const response = bazaarCatalog.getResources(limit, offset);
    res.json(response);
  } catch (error) {
    console.error("Discovery resources error:", error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.get("/discovery/search", (req, res) => {
  try {
    const query = req.query.query as string;
    if (!query) {
      return res.status(400).json({ error: "query parameter is required" });
    }
    const type = req.query.type as string | undefined;
    const limit = req.query.limit
      ? parseInt(req.query.limit as string)
      : undefined;

    const response = bazaarCatalog.searchResources(query, type, limit);
    res.json(response);
  } catch (error) {
    console.error("Discovery search error:", error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

/**
 * GET /health
 * Health check endpoint
 */
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    evmNetwork: EVM_NETWORK,
    svmNetwork: SVM_NETWORK,
    avmNetwork: avmSigner ? AVM_NETWORK : "(not configured)",
    aptosNetwork: aptosAccount ? APTOS_NETWORK : "(not configured)",
    casperNetwork: casperFacilitatorSigner
      ? CASPER_NETWORK
      : "(not configured)",
    hederaNetwork: hederaSigner ? HEDERA_NETWORK : "(not configured)",
    keetaNetwork: process.env.FACILITATOR_KEETA_MNEMONIC
      ? KEETA_NETWORK
      : "(not configured)",
    stellarNetwork: stellarSigner ? STELLAR_NETWORK : "(not configured)",
    nearNetwork: nearSigner ? NEAR_NETWORK : "(not configured)",
    xrplNetwork: process.env.XRPL_NETWORK ? XRPL_NETWORK : "(not configured)",
    suiNetwork: process.env.SUI_NETWORK ? SUI_NETWORK : "(not configured)",
    ccdNetwork: concordiumSigner ? CCD_NETWORK : "(not configured)",
    cardanoNetwork: cardanoSigner ? CARDANO_NETWORK : "(not configured)",
    facilitator: "typescript",
    version: "2.0.0",
    extensions: [BAZAAR.key],
    discoveredResources: bazaarCatalog.getCount(),
  });
});

/**
 * POST /close
 * Graceful shutdown endpoint
 */
app.post("/close", (req, res) => {
  res.json({ message: "Facilitator shutting down gracefully" });
  console.log("Received shutdown request");

  // Give time for response to be sent
  setTimeout(async () => {
    await keetaSigner?.destroy();
    process.exit(0);
  }, 100);
});

// Start the server
let server = app.listen(parseInt(PORT), () => {
  console.log(`
╔════════════════════════════════════════════════════════╗
║           x402 TypeScript Facilitator                  ║
╠════════════════════════════════════════════════════════╣
║  Server:       http://localhost:${PORT}                ║
║  EVM Network:  ${EVM_NETWORK}                          ║
║  SVM Network:  ${SVM_NETWORK}                          ║
║  AVM Network:  ${AVM_NETWORK}                          ║
║  Aptos Network: ${APTOS_NETWORK}                       ║
║  Casper Network: ${CASPER_NETWORK}                         ║
║  Hedera Network: ${HEDERA_NETWORK}                     ║
║  Keeta Network: ${KEETA_NETWORK}                       ║
║  NEAR Network: ${NEAR_NETWORK}                         ║
║  XRPL Network: ${XRPL_NETWORK}                         ║
║  CCD Network:  ${CCD_NETWORK}                          ║
║  EVM Address:  ${evmAccount?.address ?? "(not configured)"}                   ║
║  AVM Address:  ${avmSigner ? avmSigner.getAddresses()[0] : "(not configured)"}
║  Aptos Address: ${aptosAccount ? aptosAccount.accountAddress.toStringLong().slice(0, 20) + "..." : "(not configured)"}
║  Hedera Address: ${process.env.FACILITATOR_HEDERA_ACCOUNT_ID || "(not configured)"} ║
║  Keeta Address: ${keetaSigner?.getAddresses()[0] || "(not configured)"} ║
║  Stellar Address: ${stellarSigner ? stellarSigner.address : "(not configured)"} ║
║  NEAR Address: ${process.env.FACILITATOR_NEAR_ACCOUNT_ID || "(not configured)"} ║
║  CCD Address:  ${concordiumSigner ? concordiumSigner.getAddress() : "(not configured)"} ║
║  Extensions:   bazaar                                  ║
║                                                        ║
║  Endpoints:                                            ║
║  • POST /verify              (verify payment)          ║
║  • POST /settle              (settle payment)          ║
║  • GET  /supported           (get supported kinds)     ║
║  • GET  /discovery/resources (list discovered)         ║
║  • GET  /health              (health check)            ║
║  • POST /close               (shutdown server)         ║
╚════════════════════════════════════════════════════════╝
  `);

  // Log that facilitator is ready (needed for e2e test discovery)
  console.log("Facilitator listening");
});

if (keetaSigner) {
  const shutdown = async () => {
    server.close(async () => {
      await keetaSigner.destroy();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
