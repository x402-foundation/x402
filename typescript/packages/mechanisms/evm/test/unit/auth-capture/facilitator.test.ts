import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeErrorResult,
  getAddress,
  hexToBigInt,
  serializeErc6492Signature,
  type Log,
  zeroAddress,
} from "viem";
import {
  InMemoryPendingSettlementStore,
  type PendingSettlementStore,
} from "@x402/core/facilitator";
import { AuthCaptureEvmScheme } from "../../../src/auth-capture/facilitator/scheme";
import {
  InMemoryAuthCaptureDelegatedAuthStorage,
  type AuthCaptureDelegatedAuthStorage,
} from "../../../src/auth-capture/facilitator/delegatedAuth";
import {
  facilitatorAddresses,
  normalizePaymentState,
  PAYMENT_STATE_MAX_ATTEMPTS,
  PAYMENT_STATE_RETRY_DELAYS_MS,
  readPaymentStateForBalances,
  readPaymentStateOnce,
  selectSubmitter,
} from "../../../src/auth-capture/facilitator/utils";
import {
  ESCROW_ABI_WITH_ERRORS,
  ESCROW_EVENTS_ABI_V1_1,
  PAYMENT_INFO_COMPONENTS,
} from "../../../src/auth-capture/abi";
import {
  AUTH_CAPTURE_ESCROW_ADDRESS,
  AUTH_CAPTURE_ESCROW_V1_0_ADDRESS,
  DEFAULT_CUSTOM_OPERATOR_AUTHORIZE_GAS_LIMIT,
  EIP3009_TOKEN_COLLECTOR_ADDRESS,
  EIP3009_TOKEN_COLLECTOR_V1_0_ADDRESS,
  OPERATOR_REFUND_COLLECTOR_ADDRESS,
  PERMIT2_TOKEN_COLLECTOR_ADDRESS,
} from "../../../src/auth-capture/constants";
import {
  computePayerAgnosticPaymentInfoHash,
  computePaymentInfoHash,
  deriveBoundSalt,
} from "../../../src/auth-capture/nonce";
import { paymentInfoToContractTuple } from "../../../src/auth-capture/utils";
import { BUILDER_CODE_KEY } from "../../../src/shared/extensions";
import type { FacilitatorEvmSigner } from "../../../src/signer";
import * as Errors from "../../../src/auth-capture/errors";
import type { PaymentInfoStruct } from "../../../src/auth-capture/types";

const DEPLOYED_BYTECODE = "0x6080604052" as const;
const ERC1271_MAGIC_VALUE = "0x1626ba7e" as const;
const MOCK_TX_HASH = ("0x" + "ab".repeat(32)) as `0x${string}`;
const TOKEN_STORE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" as `0x${string}`;
const INITIAL_BALANCE = BigInt("1000000000");

function makeEscrowEventLog(
  eventName: "PaymentAuthorized" | "PaymentCharged",
  paymentInfo: PaymentInfoStruct,
  amount: bigint,
  tokenCollector: `0x${string}`,
  chainId: number,
  fee?: { feeAmount: string | bigint; feeReceiver: `0x${string}` },
): Log {
  const paymentInfoHash = computePaymentInfoHash(chainId, paymentInfo);
  const tuple = paymentInfoToContractTuple(paymentInfo);
  if (eventName === "PaymentAuthorized") {
    const topics = encodeEventTopics({
      abi: ESCROW_EVENTS_ABI_V1_1,
      eventName: "PaymentAuthorized",
      args: { paymentInfoHash },
    });
    const data = encodeAbiParameters(
      [
        { type: "tuple", name: "paymentInfo", components: [...PAYMENT_INFO_COMPONENTS] },
        { type: "uint256", name: "amount" },
        { type: "address", name: "tokenCollector" },
      ],
      [tuple, amount, tokenCollector],
    );
    return {
      address: AUTH_CAPTURE_ESCROW_ADDRESS,
      topics,
      data,
      blockHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
      blockNumber: 1n,
      transactionHash: "0x2222222222222222222222222222222222222222222222222222222222222222",
      transactionIndex: 0,
      logIndex: 0,
      removed: false,
    };
  }

  const topics = encodeEventTopics({
    abi: ESCROW_EVENTS_ABI_V1_1,
    eventName: "PaymentCharged",
    args: { paymentInfoHash },
  });
  const data = encodeAbiParameters(
    [
      { type: "tuple", name: "paymentInfo", components: [...PAYMENT_INFO_COMPONENTS] },
      { type: "uint256", name: "amount" },
      { type: "address", name: "tokenCollector" },
      { type: "uint256", name: "feeAmount" },
      { type: "address", name: "feeReceiver" },
    ],
    [tuple, amount, tokenCollector, BigInt(fee!.feeAmount), fee!.feeReceiver],
  );
  return {
    address: AUTH_CAPTURE_ESCROW_ADDRESS,
    topics,
    data,
    blockHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
    blockNumber: 1n,
    transactionHash: "0x2222222222222222222222222222222222222222222222222222222222222222",
    transactionIndex: 0,
    logIndex: 0,
    removed: false,
  };
}

describe("AuthCaptureEvmScheme", () => {
  /**
   * Signature verification mirrors on-chain SignatureChecker: it reads the
   * payer's bytecode and, for addresses with code, calls ERC-1271
   * `isValidSignature`. The payer here is a deployed smart account so the
   * fixtures' placeholder signatures verify without real ECDSA material, while
   * every other address (notably `captureAuthorizer`) reads as an EOA so
   * `resolveSettleTarget` targets the canonical escrow.
   */
  const createMockSigner = (
    addresses: readonly `0x${string}`[] = ["0x1234567890123456789012345678901234567890"],
  ) => ({
    getAddresses: () => addresses,
    readContract: vi.fn().mockImplementation(async (args: { functionName: string }) => {
      if (args?.functionName === "isValidSignature") return ERC1271_MAGIC_VALUE;
      if (args?.functionName === "getTokenStore") return TOKEN_STORE;
      if (args?.functionName === "paymentState") {
        return {
          hasCollectedPayment: true,
          capturableAmount: BigInt("1000000"),
          refundableAmount: 0n,
        };
      }
      return INITIAL_BALANCE;
    }),
    writeContract: vi.fn().mockResolvedValue(MOCK_TX_HASH),
    verifyTypedData: vi.fn().mockResolvedValue(true),
    sendTransaction: vi.fn(),
    waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success" }),
    getCode: vi.fn().mockImplementation(async ({ address }: { address: `0x${string}` }) => {
      const lower = address.toLowerCase();
      if (lower === PAYER.toLowerCase() || lower === RECEIVER_AUTHORIZER.toLowerCase()) {
        return DEPLOYED_BYTECODE;
      }
      return "0x";
    }),
  });

  let mockSigner: ReturnType<typeof createMockSigner>;

  function installCustomOperatorSimulation(opts: {
    paymentInfo: PaymentInfoStruct;
    amount?: bigint;
    tokenCollector?: `0x${string}`;
    functionName?: "authorize" | "charge";
    gasUsed?: bigint;
    logs?: Log[];
    forwardedStatus?: "success" | "failure";
    postState?: {
      hasCollectedPayment: boolean;
      capturableAmount: bigint;
      refundableAmount: bigint;
    };
    payerDelta?: bigint;
    tokenStoreDelta?: bigint;
    receiverDelta?: bigint;
    feeReceiverDelta?: bigint;
    facilitatorDelta?: bigint;
    settledPayerDelta?: bigint;
    settledTokenStoreDelta?: bigint;
    settledReceiverDelta?: bigint;
    settledFeeReceiverDelta?: bigint;
    settledFacilitatorDelta?: bigint;
    facilitatorAddress?: `0x${string}`;
    feeAmount?: string | bigint;
    feeReceiver?: `0x${string}`;
    receiptLogs?: Log[];
    rejectDataSuffix?: `0x${string}`;
    chainId?: number;
  }) {
    const amount = opts.amount ?? BigInt("1000000");
    const tokenCollector = opts.tokenCollector ?? EIP3009_TOKEN_COLLECTOR_ADDRESS;
    const functionName = opts.functionName ?? "authorize";
    const chainId = opts.chainId ?? 84532;
    const feeAmount = opts.feeAmount ?? 0;
    const feeReceiver = opts.feeReceiver ?? FEE_RECIPIENT;
    const logs =
      opts.logs ??
      (functionName === "charge"
        ? [
            makeEscrowEventLog(
              "PaymentCharged",
              opts.paymentInfo,
              amount,
              tokenCollector,
              chainId,
              {
                feeAmount,
                feeReceiver,
              },
            ),
          ]
        : [
            makeEscrowEventLog(
              "PaymentAuthorized",
              opts.paymentInfo,
              amount,
              tokenCollector,
              chainId,
            ),
          ]);

    const freshState = {
      hasCollectedPayment: false,
      capturableAmount: 0n,
      refundableAmount: 0n,
    };
    const defaultPostState =
      functionName === "authorize"
        ? { hasCollectedPayment: true, capturableAmount: amount, refundableAmount: 0n }
        : { hasCollectedPayment: true, capturableAmount: 0n, refundableAmount: amount };
    const postState = opts.postState ?? defaultPostState;
    const payerDelta = opts.payerDelta ?? -amount;
    const tokenStoreDelta = opts.tokenStoreDelta ?? (functionName === "authorize" ? amount : 0n);
    const fee = BigInt(feeAmount);
    const receiverDelta = opts.receiverDelta ?? (functionName === "charge" ? amount - fee : 0n);
    const feeReceiverDelta = opts.feeReceiverDelta ?? fee;
    const facilitatorDelta = opts.facilitatorDelta ?? 0n;
    const settledPayerDelta = opts.settledPayerDelta ?? payerDelta;
    const settledTokenStoreDelta = opts.settledTokenStoreDelta ?? tokenStoreDelta;
    const settledReceiverDelta = opts.settledReceiverDelta ?? receiverDelta;
    const settledFeeReceiverDelta = opts.settledFeeReceiverDelta ?? feeReceiverDelta;
    const settledFacilitatorDelta = opts.settledFacilitatorDelta ?? facilitatorDelta;
    const facilitatorAddress = opts.facilitatorAddress ?? FACILITATOR_EOA;
    let settled = false;

    mockSigner.simulateCalls = vi.fn().mockImplementation(async ({ calls }) => {
      const forwardedIndex = calls.findIndex(
        (call: { data?: string; functionName?: string }) => call.data && !call.functionName,
      );
      const results = calls.map(
        (
          call: { functionName?: string; args?: readonly unknown[]; data?: string },
          index: number,
        ) => {
          if (call.data && !call.functionName) {
            if (opts.forwardedStatus === "failure") {
              return { status: "failure" as const };
            }
            if (opts.rejectDataSuffix && call.data.endsWith(opts.rejectDataSuffix.slice(2))) {
              return {
                status: "success" as const,
                logs: [],
                gasUsed: opts.gasUsed ?? 100_000n,
              };
            }
            return {
              status: "success" as const,
              logs,
              gasUsed: opts.gasUsed ?? 100_000n,
            };
          }
          if (call.functionName === "paymentState") {
            return {
              status: "success" as const,
              result: index < forwardedIndex ? freshState : postState,
            };
          }
          if (call.functionName === "balanceOf") {
            const account = (call.args?.[0] as string).toLowerCase();
            const isPre = index < forwardedIndex;
            let base = INITIAL_BALANCE;
            if (account === TOKEN_STORE.toLowerCase()) base = 0n;
            if (account === PAY_TO.toLowerCase()) base = 0n;
            if (account === FEE_RECIPIENT.toLowerCase()) base = 0n;
            if (!isPre) {
              if (account === TOKEN_STORE.toLowerCase()) {
                return { status: "success" as const, result: base + tokenStoreDelta };
              }
              if (account === PAYER.toLowerCase()) {
                return { status: "success" as const, result: base + payerDelta };
              }
              if (account === facilitatorAddress.toLowerCase()) {
                return { status: "success" as const, result: base + facilitatorDelta };
              }
              if (account === PAY_TO.toLowerCase() && functionName === "charge") {
                return { status: "success" as const, result: base + receiverDelta };
              }
              if (account === FEE_RECIPIENT.toLowerCase() && functionName === "charge") {
                return { status: "success" as const, result: base + feeReceiverDelta };
              }
            }
            return { status: "success" as const, result: base };
          }
          return { status: "success" as const, result: 0n };
        },
      );
      return { results };
    });

    mockSigner.writeContract.mockImplementation(async () => {
      settled = true;
      return MOCK_TX_HASH;
    });
    mockSigner.readContract.mockImplementation(
      async (args: { functionName: string; address?: string; args?: readonly unknown[] }) => {
        if (args.functionName === "getTokenStore") return TOKEN_STORE;
        if (args.functionName === "isValidSignature") return ERC1271_MAGIC_VALUE;
        if (args.functionName === "paymentState") {
          return {
            hasCollectedPayment: true,
            capturableAmount: functionName === "authorize" ? amount : 0n,
            refundableAmount: functionName === "charge" ? amount : 0n,
          };
        }
        if (args.functionName === "balanceOf") {
          const account = (args.args?.[0] as string).toLowerCase();
          let base = INITIAL_BALANCE;
          if (account === TOKEN_STORE.toLowerCase()) base = 0n;
          if (account === PAY_TO.toLowerCase()) base = 0n;
          if (account === FEE_RECIPIENT.toLowerCase()) base = 0n;
          if (!settled) return base;
          if (account === TOKEN_STORE.toLowerCase()) return base + settledTokenStoreDelta;
          if (account === PAYER.toLowerCase()) return base + settledPayerDelta;
          if (account === facilitatorAddress.toLowerCase()) {
            return base + settledFacilitatorDelta;
          }
          if (account === PAY_TO.toLowerCase() && functionName === "charge") {
            return base + settledReceiverDelta;
          }
          if (account === FEE_RECIPIENT.toLowerCase() && functionName === "charge") {
            return base + settledFeeReceiverDelta;
          }
          return base;
        }
        return INITIAL_BALANCE;
      },
    );

    mockSigner.waitForTransactionReceipt.mockResolvedValue({
      status: "success",
      logs: opts.receiptLogs ?? logs,
    });
  }

  function customOperatorConfig() {
    return { operators: [{ address: CUSTOM_OPERATOR, operatorType: "custom" as const }] };
  }

  function customOperatorRequirements() {
    return {
      ...mockRequirements,
      extra: {
        ...mockRequirements.extra,
        captureAuthorizer: CUSTOM_OPERATOR,
        operatorType: "custom" as const,
      },
    };
  }

  const ARC_TESTNET = "eip155:5042002";
  const ARC_GAS_TOKEN = "0x3600000000000000000000000000000000000000" as `0x${string}`;
  const ARC_SYSTEM_LOG_EMITTER = "0xffffFFFfFFffffffffffffffFfFFFfffFFFfFFfE" as `0x${string}`;
  // Observed Arc collect fee, used only as an unrelated balance drop.
  const ARC_TX_FEE_UNITS = 22738n;

  const TRANSFER_EVENT_ABI = [
    {
      type: "event",
      name: "Transfer",
      inputs: [
        { name: "from", type: "address", indexed: true },
        { name: "to", type: "address", indexed: true },
        { name: "value", type: "uint256", indexed: false },
      ],
    },
  ] as const;

  function makeTransferLog(
    token: `0x${string}`,
    from: `0x${string}`,
    to: `0x${string}`,
    value: bigint,
  ): Log {
    return {
      address: token,
      topics: encodeEventTopics({
        abi: TRANSFER_EVENT_ABI,
        eventName: "Transfer",
        args: { from, to },
      }),
      data: encodeAbiParameters([{ type: "uint256" }], [value]),
      blockHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
      blockNumber: 1n,
      transactionHash: "0x2222222222222222222222222222222222222222222222222222222222222222",
      transactionIndex: 0,
      logIndex: 1,
      removed: false,
    };
  }

  function arcGasTokenCollect(opts: {
    network?: "eip155:5042" | "eip155:5042002";
    token?: `0x${string}`;
    facilitatorDelta?: bigint;
    settledFacilitatorDelta: bigint;
    settledPayerDelta?: bigint;
    receiptLogs?: Log[];
  }) {
    const network = opts.network ?? ARC_TESTNET;
    const chainId = Number(network.slice("eip155:".length));
    const token = opts.token ?? ARC_GAS_TOKEN;
    const paymentInfo = { ...buildPaymentInfo(CUSTOM_OPERATOR), token };
    const nonce = computePayerAgnosticPaymentInfoHash(chainId, paymentInfo);
    const requirements = {
      ...customOperatorRequirements(),
      network,
      asset: token,
    };
    installCustomOperatorSimulation({
      paymentInfo,
      chainId,
      facilitatorDelta: opts.facilitatorDelta,
      settledFacilitatorDelta: opts.settledFacilitatorDelta,
      settledPayerDelta: opts.settledPayerDelta,
      receiptLogs: opts.receiptLogs,
    });
    return {
      payload: {
        x402Version: 2,
        scheme: "auth-capture",
        resource: { url: "https://example.com/weather", method: "GET" },
        accepted: requirements,
        payload: {
          authorization: {
            from: PAYER,
            to: EIP3009_TOKEN_COLLECTOR_ADDRESS,
            value: "1000000",
            validAfter: "0",
            validBefore: String(futureSeconds),
            nonce,
          },
          signature: "0xabcd" as `0x${string}`,
          salt: SALT,
        },
      },
      requirements,
    };
  }

  const COLLECT_AMOUNT = 1_000_000n;

  function arcGasTokenCharge(opts: {
    facilitatorAddress: `0x${string}`;
    facilitatorDelta?: bigint;
    settledFacilitatorDelta?: bigint;
    tokenStoreDelta?: bigint;
    settledTokenStoreDelta?: bigint;
    receiptLogs?: Log[];
  }) {
    const network = ARC_TESTNET;
    const chainId = Number(network.slice("eip155:".length));
    const token = ARC_GAS_TOKEN;
    const paymentInfo = { ...boundPaymentInfo(CUSTOM_OPERATOR), token };
    const nonce = computePayerAgnosticPaymentInfoHash(chainId, paymentInfo);
    const requirements = {
      ...customOperatorRequirements(),
      network,
      asset: token,
      extra: {
        ...customOperatorRequirements().extra,
        receiverAuthorizer: RECEIVER_AUTHORIZER,
        paymentFlow: "authorization" as const,
      },
    };
    installCustomOperatorSimulation({
      paymentInfo,
      chainId,
      functionName: "charge",
      facilitatorAddress: opts.facilitatorAddress,
      facilitatorDelta: opts.facilitatorDelta,
      settledFacilitatorDelta: opts.settledFacilitatorDelta,
      tokenStoreDelta: opts.tokenStoreDelta,
      settledTokenStoreDelta: opts.settledTokenStoreDelta,
      receiptLogs: opts.receiptLogs,
    });
    const payload = {
      x402Version: 2 as const,
      scheme: "auth-capture" as const,
      resource: { url: "https://example.com/weather", method: "GET" as const },
      accepted: requirements,
      payload: {
        authorization: {
          from: PAYER,
          to: EIP3009_TOKEN_COLLECTOR_ADDRESS,
          value: "1000000",
          validAfter: "0",
          validBefore: String(futureSeconds),
          nonce,
        },
        signature: "0xabcd" as `0x${string}`,
        salt: BOUND_SALT,
        saltNonce: SALT_NONCE,
        amount: "1000000",
        feeAmount: "0",
        feeReceiver: FEE_RECIPIENT,
        authorizerSignature: "0xabcd" as `0x${string}`,
      },
    };
    return { payload, requirements };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSigner = createMockSigner();
  });

  /**
   * Make the escrow simulation revert while leaving ERC-1271 verification and
   * the `balanceOf` fallback intact, so the test asserts revert decoding rather
   * than tripping over an earlier step.
   *
   * @param error - Error the simulated `authorize`/`charge` call throws.
   * @param balance - Payer balance returned by the `balanceOf` fallback.
   */
  function mockSimulationRevert(error: unknown, balance = BigInt("1000000000")) {
    mockSigner.readContract.mockImplementation(async (args: { functionName: string }) => {
      if (args.functionName === "isValidSignature") return ERC1271_MAGIC_VALUE;
      if (args.functionName === "balanceOf") return balance;
      throw error;
    });
  }

  const futureSeconds = Math.floor(Date.now() / 1000) + 3600;
  const captureDeadline = futureSeconds + 86400;
  const refundDeadline = captureDeadline + 86400;

  const FACILITATOR_EOA = "0x1234567890123456789012345678901234567890" as `0x${string}`;
  const SUBMITTER_B = "0x2222222222222222222222222222222222222222" as `0x${string}`;
  const SUBMITTER_C = "0x5555555555555555555555555555555555555555" as `0x${string}`;
  const MULTI_SUBMITTERS = [FACILITATOR_EOA, SUBMITTER_B, SUBMITTER_C] as const;
  const PAYER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as `0x${string}`;
  const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as `0x${string}`;
  const PAY_TO = "0xdddddddddddddddddddddddddddddddddddddddd" as `0x${string}`;
  const CAPTURE_AUTHORIZER = FACILITATOR_EOA;
  const RECEIVER_AUTHORIZER = "0x1111111111111111111111111111111111111111" as `0x${string}`;
  const CUSTOM_OPERATOR = "0xcccccccccccccccccccccccccccccccccccccccc" as `0x${string}`;
  const FEE_RECIPIENT = "0x4444444444444444444444444444444444444444" as `0x${string}`;
  const SALT =
    "0x0000000000000000000000000000000000000000000000000000000000000abc" as `0x${string}`;
  const SALT_NONCE =
    "0x2222222222222222222222222222222222222222222222222222222222222222" as `0x${string}`;
  const BOUND_SALT = deriveBoundSalt(RECEIVER_AUTHORIZER, zeroAddress, SALT_NONCE);

  const mockRequirements = {
    scheme: "auth-capture",
    network: "eip155:84532",
    amount: "1000000",
    asset: ASSET,
    payTo: PAY_TO,
    maxTimeoutSeconds: 60,
    extra: {
      captureAuthorizer: CAPTURE_AUTHORIZER,
      captureDeadline,
      refundDeadline,
      feeRecipient: FEE_RECIPIENT,
      minFeeBps: 0,
      maxFeeBps: 100,
      name: "USDC",
      version: "2",
    },
  };

  // Build a PaymentInfoStruct that matches what the facilitator will reconstruct.
  function buildPaymentInfo(operator: `0x${string}` = CAPTURE_AUTHORIZER): PaymentInfoStruct {
    return {
      operator,
      payer: PAYER,
      receiver: PAY_TO,
      token: ASSET,
      maxAmount: "1000000",
      preApprovalExpiry: futureSeconds,
      authorizationExpiry: captureDeadline,
      refundExpiry: refundDeadline,
      minFeeBps: 0,
      maxFeeBps: 100,
      feeReceiver: FEE_RECIPIENT,
      salt: SALT,
    };
  }

  function buildEip3009Payload(operator: `0x${string}` = CAPTURE_AUTHORIZER) {
    const paymentInfo = buildPaymentInfo(operator);
    const nonce = computePayerAgnosticPaymentInfoHash(84532, paymentInfo);
    const extra = { ...mockRequirements.extra, captureAuthorizer: operator };
    const accepted = { ...mockRequirements, extra };
    return {
      x402Version: 2,
      scheme: "auth-capture",
      resource: { url: "https://example.com/weather", method: "GET" },
      accepted,
      payload: {
        authorization: {
          from: PAYER,
          to: EIP3009_TOKEN_COLLECTOR_ADDRESS,
          value: "1000000",
          validAfter: "0",
          validBefore: String(futureSeconds),
          nonce,
        },
        signature: "0xabcd" as `0x${string}`,
        salt: SALT,
      },
    };
  }

  function buildPermit2Payload(operator: `0x${string}` = CAPTURE_AUTHORIZER) {
    const paymentInfo = buildPaymentInfo(operator);
    const nonce = computePayerAgnosticPaymentInfoHash(84532, paymentInfo);
    const extra = {
      ...mockRequirements.extra,
      captureAuthorizer: operator,
      assetTransferMethod: "permit2" as const,
    };
    const accepted = { ...mockRequirements, extra };
    return {
      x402Version: 2,
      scheme: "auth-capture",
      resource: { url: "https://example.com/weather", method: "GET" },
      accepted,
      payload: {
        permit2Authorization: {
          from: PAYER,
          permitted: { token: ASSET, amount: "1000000" },
          spender: PERMIT2_TOKEN_COLLECTOR_ADDRESS,
          nonce: hexToBigInt(nonce).toString(),
          deadline: String(futureSeconds),
        },
        signature: "0xabcd" as `0x${string}`,
        salt: SALT,
      },
    };
  }

  function boundPaymentInfo(operator: `0x${string}` = CAPTURE_AUTHORIZER): PaymentInfoStruct {
    return { ...buildPaymentInfo(operator), salt: BOUND_SALT };
  }

  function boundExtra(overrides: Record<string, unknown> = {}) {
    return {
      ...mockRequirements.extra,
      receiverAuthorizer: RECEIVER_AUTHORIZER,
      ...overrides,
    };
  }

  function buildBoundEip3009Payload(
    operator: `0x${string}` = CAPTURE_AUTHORIZER,
    extraOverrides: Record<string, unknown> = {},
  ) {
    const paymentInfo = boundPaymentInfo(operator);
    const nonce = computePayerAgnosticPaymentInfoHash(84532, paymentInfo);
    const extra = boundExtra({ captureAuthorizer: operator, ...extraOverrides });
    const accepted = { ...mockRequirements, extra };
    return {
      x402Version: 2,
      scheme: "auth-capture",
      resource: { url: "https://example.com/weather", method: "GET" },
      accepted,
      payload: {
        authorization: {
          from: PAYER,
          to: EIP3009_TOKEN_COLLECTOR_ADDRESS,
          value: "1000000",
          validAfter: "0",
          validBefore: String(futureSeconds),
          nonce,
        },
        signature: "0xabcd" as `0x${string}`,
        salt: BOUND_SALT,
        saltNonce: SALT_NONCE,
      },
    };
  }

  function buildChargeEip3009Payload(
    operator: `0x${string}` = CAPTURE_AUTHORIZER,
    extraOverrides: Record<string, unknown> = {},
  ) {
    const envelope = buildBoundEip3009Payload(operator, {
      paymentFlow: "authorization",
      ...extraOverrides,
    });
    return {
      ...envelope,
      payload: {
        ...envelope.payload,
        amount: "1000000",
        feeAmount: "0",
        feeReceiver: FEE_RECIPIENT,
        authorizerSignature: "0xabcd" as `0x${string}`,
      },
    };
  }

  function buildChargePermit2Payload(
    operator: `0x${string}` = CAPTURE_AUTHORIZER,
    extraOverrides: Record<string, unknown> = {},
  ) {
    const paymentInfo = boundPaymentInfo(operator);
    const nonce = computePayerAgnosticPaymentInfoHash(84532, paymentInfo);
    const extra = boundExtra({
      captureAuthorizer: operator,
      assetTransferMethod: "permit2",
      paymentFlow: "authorization",
      ...extraOverrides,
    });
    const accepted = { ...mockRequirements, extra };
    return {
      x402Version: 2,
      scheme: "auth-capture",
      resource: { url: "https://example.com/weather", method: "GET" },
      accepted,
      payload: {
        permit2Authorization: {
          from: PAYER,
          permitted: { token: ASSET, amount: "1000000" },
          spender: PERMIT2_TOKEN_COLLECTOR_ADDRESS,
          nonce: hexToBigInt(nonce).toString(),
          deadline: String(futureSeconds),
        },
        signature: "0xabcd" as `0x${string}`,
        salt: BOUND_SALT,
        saltNonce: SALT_NONCE,
        amount: "1000000",
        feeAmount: "0",
        feeReceiver: FEE_RECIPIENT,
        authorizerSignature: "0xabcd" as `0x${string}`,
      },
    };
  }

  function buildCapturePayload(overrides: Record<string, unknown> = {}) {
    const extra = boundExtra();
    const accepted = { ...mockRequirements, extra };
    return {
      x402Version: 2,
      accepted,
      payload: {
        type: "capture",
        paymentInfo: boundPaymentInfo(),
        saltNonce: SALT_NONCE,
        amount: "500000",
        feeAmount: "0",
        feeReceiver: FEE_RECIPIENT,
        expectedCapturableAmount: "1000000",
        expectedRefundableAmount: "0",
        authorizerSignature: "0xabcd",
        ...overrides,
      },
    };
  }

  function delegatedSigner() {
    return {
      address: RECEIVER_AUTHORIZER,
      signTypedData: vi.fn().mockResolvedValue("0xabcd" as `0x${string}`),
    };
  }

  describe("settle — builder-code dataSuffix", () => {
    const BUILDER_SUFFIX = "0xdeadbeef" as const;

    function mockBuilderCodeContext() {
      return {
        getExtension: vi.fn().mockImplementation((key: string) => {
          if (key === BUILDER_CODE_KEY) {
            return {
              key: BUILDER_CODE_KEY,
              buildDataSuffix: vi.fn().mockReturnValue(BUILDER_SUFFIX),
            };
          }
          return undefined;
        }),
      };
    }

    it("should append builder-code dataSuffix on collect authorize", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      await scheme.settle(buildEip3009Payload(), mockRequirements, mockBuilderCodeContext());

      expect(mockSigner.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({
          functionName: "authorize",
          dataSuffix: BUILDER_SUFFIX,
        }),
      );
    });

    it("should include builder-code dataSuffix in custom-operator simulation", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({ paymentInfo });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const envelope = buildEip3009Payload(CUSTOM_OPERATOR);
      const requirements = customOperatorRequirements();
      const context = mockBuilderCodeContext();
      const verification = await scheme.verify(envelope, requirements, context);
      const result = await scheme.settle(envelope, requirements, context);

      expect(verification.isValid).toBe(true);
      expect(result.success).toBe(true);
      for (const call of mockSigner.simulateCalls.mock.calls) {
        const simulation = call[0] as {
          calls: readonly { data?: `0x${string}`; functionName?: string }[];
        };
        const forwarded = simulation.calls.find(item => item.data && !item.functionName);
        expect(forwarded?.data?.endsWith(BUILDER_SUFFIX.slice(2))).toBe(true);
      }
      expect(mockSigner.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({ dataSuffix: BUILDER_SUFFIX }),
      );
    });

    it("should reject a custom operator that changes behavior for suffixed calldata", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        rejectDataSuffix: BUILDER_SUFFIX,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
        mockBuilderCodeContext(),
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
      expect(mockSigner.writeContract).not.toHaveBeenCalled();
    });

    it("should append builder-code dataSuffix on lifecycle capture and remainder void", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildCapturePayload({ voidAuthorizerSignature: "0xabcd" });
      await scheme.settle(envelope, envelope.accepted, mockBuilderCodeContext());

      expect(mockSigner.writeContract).toHaveBeenCalledTimes(2);
      for (const call of mockSigner.writeContract.mock.calls) {
        expect(call[0]).toEqual(
          expect.objectContaining({
            dataSuffix: BUILDER_SUFFIX,
          }),
        );
      }
      const names = mockSigner.writeContract.mock.calls.map(
        (call: [{ functionName: string }]) => call[0].functionName,
      );
      expect(names).toEqual(["capture", "void"]);
    });
  });

  describe("settle — paymentFlow routing", () => {
    it("should default to authorize when paymentFlow is absent (escrow)", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      await scheme.settle(buildEip3009Payload(), mockRequirements);

      expect(mockSigner.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "authorize" }),
      );
    });

    it("should call charge when paymentFlow is authorization", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildChargeEip3009Payload();
      await scheme.settle(envelope, envelope.accepted);

      expect(mockSigner.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "charge" }),
      );
    });

    it("should verify authorization charge payloads that include charge-completion fields", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const eip3009 = buildChargeEip3009Payload();
      expect(await scheme.verify(eip3009, eip3009.accepted).then(r => r.isValid)).toBe(true);
      const permit2 = buildChargePermit2Payload(CAPTURE_AUTHORIZER, {
        assetTransferMethod: "permit2",
      });
      expect(await scheme.verify(permit2, permit2.accepted).then(r => r.isValid)).toBe(true);
    });

    it("should call authorize when paymentFlow is escrow", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const reqs = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, paymentFlow: "escrow" as const },
      };
      await scheme.settle(buildEip3009Payload(), reqs);

      expect(mockSigner.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "authorize" }),
      );
    });

    it("should reject autoCapture: true", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const reqs = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, autoCapture: true },
      };
      const result = await scheme.verify(buildEip3009Payload(), reqs);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_unsupported_payment_flow");
    });
  });

  describe("settle — target address", () => {
    it("should target the canonical AuthCaptureEscrow address when captureAuthorizer is an EOA", async () => {
      // Default mock: only the payer has code, so captureAuthorizer is an EOA.
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      await scheme.settle(buildEip3009Payload(), mockRequirements);

      expect(mockSigner.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({ address: AUTH_CAPTURE_ESCROW_ADDRESS }),
      );
    });

    it("should route authorize × eip3009 × custom operator via the captureAuthorizer with the literal escrow ABI and 4 args", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({ paymentInfo });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const reqs = customOperatorRequirements();
      await scheme.settle(buildEip3009Payload(CUSTOM_OPERATOR), reqs);

      const call = mockSigner.writeContract.mock.calls[0][0];
      expect(call.address).toBe(getAddress(CUSTOM_OPERATOR));
      expect(call.functionName).toBe("authorize");
      expect(call.args).toHaveLength(4);
      expect(call.args[2]).toBe(EIP3009_TOKEN_COLLECTOR_ADDRESS);
      expect(call.gas).toBe(DEFAULT_CUSTOM_OPERATOR_AUTHORIZE_GAS_LIMIT);
    });

    it("should route charge × eip3009 × custom operator via the captureAuthorizer with the 6-arg ABI", async () => {
      const paymentInfo = boundPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({ paymentInfo, functionName: "charge" });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const envelope = buildChargeEip3009Payload(CUSTOM_OPERATOR, {
        operatorType: "custom",
      });
      await scheme.settle(envelope, envelope.accepted);

      const call = mockSigner.writeContract.mock.calls[0][0];
      expect(call.address).toBe(getAddress(CUSTOM_OPERATOR));
      expect(call.functionName).toBe("charge");
      expect(call.args).toHaveLength(6);
      expect(call.args[2]).toBe(EIP3009_TOKEN_COLLECTOR_ADDRESS);
      expect(call.args[4]).toBe(0n);
      expect(call.args[5]).toBe(FEE_RECIPIENT);
      expect(call.gas).toBe(DEFAULT_CUSTOM_OPERATOR_AUTHORIZE_GAS_LIMIT);
    });

    it("should route authorize × permit2 × custom operator via the captureAuthorizer with the permit2 collector", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        tokenCollector: PERMIT2_TOKEN_COLLECTOR_ADDRESS,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const reqs = {
        ...customOperatorRequirements(),
        extra: {
          ...customOperatorRequirements().extra,
          assetTransferMethod: "permit2" as const,
        },
      };
      await scheme.settle(buildPermit2Payload(CUSTOM_OPERATOR), reqs);

      const call = mockSigner.writeContract.mock.calls[0][0];
      expect(call.address).toBe(getAddress(CUSTOM_OPERATOR));
      expect(call.functionName).toBe("authorize");
      expect(call.args).toHaveLength(4);
      expect(call.args[2]).toBe(PERMIT2_TOKEN_COLLECTOR_ADDRESS);
    });

    it("should forward raw ERC-6492 collectorData while verifying its inner signature", async () => {
      const wrappedSignature = serializeErc6492Signature({
        address: "0xca11bde05977b3631167028862be2a173976ca11",
        data: "0xdeadbeef",
        signature: "0xabcd",
      });
      const envelope = buildEip3009Payload(CUSTOM_OPERATOR);
      envelope.payload.signature = wrappedSignature;
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({ paymentInfo });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());

      const result = await scheme.settle(envelope, customOperatorRequirements());

      expect(result.success).toBe(true);
      const call = mockSigner.writeContract.mock.calls[0]![0];
      expect(call.args[3]).toBe(wrappedSignature);
      const simulation = mockSigner.simulateCalls.mock.calls[0]![0] as {
        calls: readonly { data?: `0x${string}`; functionName?: string }[];
      };
      const forwarded = simulation.calls.find(item => item.data && !item.functionName);
      expect(forwarded?.data).toBeDefined();
      const decoded = decodeFunctionData({
        abi: ESCROW_ABI_WITH_ERRORS,
        data: forwarded!.data!,
      });
      expect(decoded.args?.[3]).toBe(wrappedSignature);
    });

    it("should route charge × permit2 × custom operator via the captureAuthorizer with 6 args + permit2 collector", async () => {
      const paymentInfo = boundPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        functionName: "charge",
        tokenCollector: PERMIT2_TOKEN_COLLECTOR_ADDRESS,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const envelope = buildChargePermit2Payload(CUSTOM_OPERATOR, {
        operatorType: "custom",
      });
      await scheme.settle(envelope, envelope.accepted);

      const call = mockSigner.writeContract.mock.calls[0][0];
      expect(call.address).toBe(getAddress(CUSTOM_OPERATOR));
      expect(call.functionName).toBe("charge");
      expect(call.args).toHaveLength(6);
      expect(call.args[2]).toBe(PERMIT2_TOKEN_COLLECTOR_ADDRESS);
    });

    it("should preflight custom collect via simulateCalls with a gas cap", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({ paymentInfo });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      await scheme.verify(buildEip3009Payload(CUSTOM_OPERATOR), customOperatorRequirements());

      expect(mockSigner.simulateCalls).toHaveBeenCalledWith(
        expect.objectContaining({
          account: FACILITATOR_EOA,
          calls: expect.arrayContaining([
            expect.objectContaining({
              to: getAddress(CUSTOM_OPERATOR),
              gas: DEFAULT_CUSTOM_OPERATOR_AUTHORIZE_GAS_LIMIT,
            }),
          ]),
        }),
      );
    });

    it("should pass EIP3009_TOKEN_COLLECTOR as the tokenCollector arg for eip3009", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      await scheme.settle(buildEip3009Payload(), mockRequirements);

      const call = mockSigner.writeContract.mock.calls[0][0];
      expect(call.args[2]).toBe(EIP3009_TOKEN_COLLECTOR_ADDRESS);
    });

    it("should pass PERMIT2_TOKEN_COLLECTOR as the tokenCollector arg for permit2", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const reqs = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, assetTransferMethod: "permit2" as const },
      };
      await scheme.settle(buildPermit2Payload(), reqs);

      const call = mockSigner.writeContract.mock.calls[0][0];
      expect(call.args[2]).toBe(PERMIT2_TOKEN_COLLECTOR_ADDRESS);
    });
  });

  describe("verify/settle — wire payload shape", () => {
    it("should reject lifecycle-shaped objects with an unknown type on verify and settle", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = {
        x402Version: 2,
        accepted: mockRequirements,
        payload: { type: "not-a-real-lifecycle" },
      };

      const verifyResult = await scheme.verify(envelope, mockRequirements);
      expect(verifyResult.isValid).toBe(false);
      expect(verifyResult.invalidReason).toBe(Errors.ErrInvalidPayloadType);

      const settleResult = await scheme.settle(envelope, mockRequirements);
      expect(settleResult.success).toBe(false);
      expect(settleResult.errorReason).toBe(Errors.ErrInvalidPayloadType);
      expect(settleResult.transaction).toBe("");
    });

    it("should reject non-object wire payloads on verify and settle", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = {
        x402Version: 2,
        accepted: mockRequirements,
        payload: "not-json",
      };

      const verifyResult = await scheme.verify(envelope, mockRequirements);
      expect(verifyResult.isValid).toBe(false);
      expect(verifyResult.invalidReason).toBe(Errors.ErrInvalidPayloadFormat);

      const settleResult = await scheme.settle(envelope, mockRequirements);
      expect(settleResult.success).toBe(false);
      expect(settleResult.errorReason).toBe(Errors.ErrInvalidPayloadFormat);
    });

    const eip3009 = (authorization: Record<string, unknown>) => {
      const envelope = buildEip3009Payload();
      const payload = envelope.payload;
      return {
        ...envelope,
        payload: { ...payload, authorization: { ...payload.authorization, ...authorization } },
      };
    };
    const permit2 = (permit2Authorization: Record<string, unknown>) => {
      const envelope = buildPermit2Payload();
      const payload = envelope.payload;
      return {
        ...envelope,
        payload: {
          ...payload,
          permit2Authorization: { ...payload.permit2Authorization, ...permit2Authorization },
        },
      };
    };
    const charge = (fields: Record<string, unknown>) => {
      const envelope = buildChargeEip3009Payload();
      return { ...envelope, payload: { ...envelope.payload, ...fields } };
    };
    const captureInfo = (fields: Record<string, unknown>) =>
      buildCapturePayload({ paymentInfo: { ...boundPaymentInfo(), ...fields } });
    const refund = (fields: Record<string, unknown>) =>
      buildCapturePayload({ type: "refund", feeAmount: undefined, ...fields });

    it.each([
      ["authorization.from", eip3009({ from: "0x1234" })],
      ["authorization.from checksum", eip3009({ from: ASSET.replace("CbD", "cbD") })],
      ["authorization.to", eip3009({ to: undefined })],
      ["authorization.value", eip3009({ value: "abc" })],
      ["authorization.validAfter", eip3009({ validAfter: "soon" })],
      ["authorization.validBefore", eip3009({ validBefore: "9999999999.5" })],
      ["authorization.nonce", eip3009({ nonce: "0x00" })],
      ["permit2 from", permit2({ from: "0x1234" })],
      ["permitted.token", permit2({ permitted: { token: "0x1234", amount: "1000000" } })],
      ["permitted.amount", permit2({ permitted: { token: ASSET, amount: "1e6" } })],
      ["permit2 spender", permit2({ spender: "0x1234" })],
      ["permit2 nonce", permit2({ nonce: "0xnope" })],
      ["permit2 deadline", permit2({ deadline: "9999999999.5" })],
      ["collect salt", charge({ salt: "0xnope" })],
      ["collect saltNonce", charge({ saltNonce: `0x${"22".repeat(33)}` })],
      ["charge amount", charge({ amount: "abc" })],
      ["charge feeAmount", charge({ feeAmount: "abc" })],
      ["charge feeReceiver", charge({ feeReceiver: "0x1234" })],
      ["paymentInfo.payer", captureInfo({ payer: "0x1234" })],
      ["paymentInfo.operator", captureInfo({ operator: "0x1234" })],
      ["paymentInfo.receiver", captureInfo({ receiver: "0x1234" })],
      ["paymentInfo.token", captureInfo({ token: "0x1234" })],
      ["paymentInfo.feeReceiver", captureInfo({ feeReceiver: "0x1234" })],
      ["paymentInfo.maxAmount", captureInfo({ maxAmount: "abc" })],
      ["paymentInfo.maxAmount above uint120", captureInfo({ maxAmount: (2n ** 120n).toString() })],
      ["paymentInfo.preApprovalExpiry", captureInfo({ preApprovalExpiry: 1.5 })],
      ["paymentInfo.preApprovalExpiry above uint48", captureInfo({ preApprovalExpiry: 2 ** 48 })],
      ["paymentInfo.authorizationExpiry", captureInfo({ authorizationExpiry: 1.5 })],
      ["paymentInfo.refundExpiry", captureInfo({ refundExpiry: 1.5 })],
      ["paymentInfo.minFeeBps", captureInfo({ minFeeBps: -1 })],
      ["paymentInfo.maxFeeBps", captureInfo({ maxFeeBps: 1.5 })],
      ["paymentInfo.salt", captureInfo({ salt: "0xnope" })],
      ["empty paymentInfo.salt", captureInfo({ salt: "0x" })],
      ["missing paymentInfo", buildCapturePayload({ paymentInfo: undefined })],
      ["capture saltNonce", buildCapturePayload({ saltNonce: "0xnope" })],
      ["void saltNonce", buildCapturePayload({ type: "void", saltNonce: "0xnope" })],
      ["refund saltNonce", refund({ saltNonce: "0xnope" })],
      ["capture amount", buildCapturePayload({ amount: "abc" })],
      ["capture feeAmount", buildCapturePayload({ feeAmount: "-1" })],
      ["capture feeReceiver", buildCapturePayload({ feeReceiver: "0x1234" })],
      ["capture expectedCapturableAmount", buildCapturePayload({ expectedCapturableAmount: "x" })],
      ["capture expectedRefundableAmount", buildCapturePayload({ expectedRefundableAmount: "x" })],
      ["refund amount", refund({ amount: "abc" })],
      ["refund expectedCapturableAmount", refund({ expectedCapturableAmount: "x" })],
      ["refund expectedRefundableAmount", refund({ expectedRefundableAmount: "x" })],
    ])("should reject a malformed %s on verify and settle", async (_, envelope) => {
      const scheme = new AuthCaptureEvmScheme(mockSigner, { refundFunding: true });

      const verifyResult = await scheme.verify(envelope, envelope.accepted);
      expect(verifyResult.isValid).toBe(false);
      expect(verifyResult.invalidReason).toBe(Errors.ErrInvalidPayloadFormat);

      const settleResult = await scheme.settle(envelope, envelope.accepted);
      expect(settleResult.success).toBe(false);
      expect(settleResult.errorReason).toBe(Errors.ErrInvalidPayloadFormat);
      expect(mockSigner.writeContract).not.toHaveBeenCalled();
    });

    it.each([
      ["a malformed accepted.amount", {}, "abc", Errors.ErrAmountMismatch],
      [
        "an amount above uint120",
        { value: (2n ** 120n).toString() },
        (2n ** 120n).toString(),
        Errors.ErrAmountMismatch,
      ],
      [
        "a validBefore above uint48",
        { validBefore: (2n ** 48n).toString() },
        "1000000",
        Errors.ErrInvalidDeadlineOrdering,
      ],
    ])(
      "should reject %s on verify and keep a pending settlement on settle",
      async (_, authorization, amount, reason) => {
        const envelope = eip3009(authorization);
        const malformed = { ...envelope, accepted: { ...envelope.accepted, amount } };
        const store = new InMemoryPendingSettlementStore();
        const scheme = new AuthCaptureEvmScheme(mockSigner, { pendingSettlementStore: store });

        const verifyResult = await scheme.verify(malformed, envelope.accepted);
        expect(verifyResult.isValid).toBe(false);
        expect(verifyResult.invalidReason).toBe(reason);

        await store.set(envelope.payload.signature, MOCK_TX_HASH);
        const settleResult = await scheme.settle(malformed, envelope.accepted);
        expect(settleResult.success).toBe(false);
        expect(settleResult.errorReason).toBe(Errors.ErrSettlementPending);
        expect(await store.get(envelope.payload.signature)).toBe(MOCK_TX_HASH);
      },
    );

    it("should reject an undecodable ERC-6492 signature on verify and settle", async () => {
      const envelope = buildEip3009Payload();
      envelope.payload.signature = `0x1234${"6492".repeat(16)}`;
      const scheme = new AuthCaptureEvmScheme(mockSigner);

      const verifyResult = await scheme.verify(envelope, envelope.accepted);
      expect(verifyResult.isValid).toBe(false);
      expect(verifyResult.invalidReason).toBe(Errors.ErrInvalidAuthCaptureSignature);

      const settleResult = await scheme.settle(envelope, envelope.accepted);
      expect(settleResult.success).toBe(false);
      expect(settleResult.errorReason).toBe(Errors.ErrInvalidAuthCaptureSignature);
    });
  });

  describe("verify — invariants", () => {
    it("should reject when extra is missing required fields", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const bad = {
        ...mockRequirements,
        extra: { name: "USDC", version: "2" } as unknown as typeof mockRequirements.extra,
      };
      const result = await scheme.verify(buildEip3009Payload(), bad);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_extra");
    });

    it("should reject charge when receiverAuthorizer is absent", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const requirements = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, paymentFlow: "authorization" as const },
      };
      const result = await scheme.verify(buildEip3009Payload(), requirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_missing_receiver_authorizer");
    });

    it("should verify raw charge intent but reject settle without authorizer-signed fields", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildBoundEip3009Payload(CAPTURE_AUTHORIZER, {
        paymentFlow: "authorization",
      });
      const verification = await scheme.verify(envelope, envelope.accepted);
      expect(verification.isValid).toBe(true);

      const settlement = await scheme.settle(envelope, envelope.accepted);
      expect(settlement.success).toBe(false);
      expect(settlement.errorReason).toBe("invalid_auth_capture_evm_payload_format");
    });

    it("should reject when refundDeadline is not after captureDeadline", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const bad = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, refundDeadline: captureDeadline - 1 },
      };
      const result = await scheme.verify(buildEip3009Payload(), bad);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_deadline_ordering");
    });

    it("should reject when payload method does not match assetTransferMethod", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const reqs = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, assetTransferMethod: "permit2" as const },
      };
      const result = await scheme.verify(buildEip3009Payload(), reqs);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_payload_method_mismatch");
    });

    it("should reject when EIP-3009 payload.to is not the canonical collector", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      payload.payload.authorization.to =
        "0x9999999999999999999999999999999999999999" as `0x${string}`;
      const result = await scheme.verify(payload, mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_token_collector_mismatch");
    });

    it("should reject when Permit2 payload.spender is not the canonical collector", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const reqs = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, assetTransferMethod: "permit2" as const },
      };
      const payload = buildPermit2Payload();
      payload.payload.permit2Authorization.spender =
        "0x9999999999999999999999999999999999999999" as `0x${string}`;
      const result = await scheme.verify(payload, reqs);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_token_collector_mismatch");
    });

    it("should reject when Permit2 token does not match requirements.asset", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const reqs = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, assetTransferMethod: "permit2" as const },
      };
      const payload = buildPermit2Payload();
      payload.payload.permit2Authorization.permitted.token =
        "0x9999999999999999999999999999999999999999" as `0x${string}`;
      const result = await scheme.verify(payload, reqs);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_token_mismatch");
    });

    it("should reject when authorization.value does not match requirements.amount", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      payload.payload.authorization.value = "999999";
      const result = await scheme.verify(payload, mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_amount_mismatch");
    });

    it("should reject when EIP-3009 validBefore is in the past", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      payload.payload.authorization.validBefore = String(Math.floor(Date.now() / 1000) - 60);
      const result = await scheme.verify(payload, mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_authorization_expired");
    });

    it("should reject when EIP-3009 validAfter is in the future", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      payload.payload.authorization.validAfter = String(Math.floor(Date.now() / 1000) + 3600);
      const result = await scheme.verify(payload, mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_authorization_not_yet_valid");
    });

    it("should reject unsupported assetTransferMethod", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const reqs = {
        ...mockRequirements,
        extra: {
          ...mockRequirements.extra,
          assetTransferMethod: "allowance" as unknown as "eip3009",
        },
      };
      const result = await scheme.verify(buildEip3009Payload(), reqs);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(
        "invalid_auth_capture_evm_unsupported_asset_transfer_method",
      );
    });

    it("should reject when payload.accepted.network differs from requirements.network", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      payload.accepted = { ...payload.accepted, network: "eip155:8453" };
      const result = await scheme.verify(payload, mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_network_mismatch");
    });

    it("should reject invalid signature", async () => {
      // Payer has code, so strict verification takes the ERC-1271 path; a
      // non-magic return means the smart account rejected the signature.
      mockSigner.readContract.mockImplementation(async (args: { functionName: string }) =>
        args.functionName === "isValidSignature" ? "0x00000000" : BigInt("1000000000"),
      );
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_signature");
    });

    it("should report an undeployed smart wallet whose signature cannot be checked", async () => {
      // No code at the payer and a non-ECDSA signature without an ERC-6492 envelope.
      mockSigner.getCode.mockImplementation(async () => "0x");
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrUndeployedSmartWallet);
    });

    it("should run signature verification through the strict primitive (getCode + isValidSignature)", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      await scheme.verify(buildEip3009Payload(), mockRequirements);

      expect(mockSigner.getCode).toHaveBeenCalledWith(
        expect.objectContaining({ address: getAddress(PAYER) }),
      );
      expect(mockSigner.readContract).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "isValidSignature" }),
      );
      // The weaker signer.verifyTypedData path (ECDSA fallback on EIP-1271
      // failure) must not be used — it diverges from on-chain SignatureChecker.
      expect(mockSigner.verifyTypedData).not.toHaveBeenCalled();
    });

    it("should reject when simulation reverts and balance is sufficient", async () => {
      mockSimulationRevert(new Error("execution reverted"));
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should surface insufficient_balance when simulation fails and balance is short", async () => {
      mockSimulationRevert(new Error("execution reverted"), BigInt("1"));
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_insufficient_balance");
    });

    it("should reject when preApprovalExpiry exceeds captureDeadline", async () => {
      // maxTimeoutSeconds = 60s, but captureDeadline only 5s in the future →
      // preApprovalExpiry (now + 60) > captureDeadline. Mirrors the on-chain
      // _validatePayment ordering check.
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const tightCaptureDeadline = Math.floor(Date.now() / 1000) + 30;
      const reqs = {
        ...mockRequirements,
        extra: {
          ...mockRequirements.extra,
          captureDeadline: tightCaptureDeadline,
          refundDeadline: tightCaptureDeadline + 86400,
        },
      };
      // Build payload with a fresh preApprovalExpiry that exceeds captureDeadline
      const futureSecondsLocal = Math.floor(Date.now() / 1000) + 3600;
      const paymentInfo: PaymentInfoStruct = {
        operator: CAPTURE_AUTHORIZER,
        payer: PAYER,
        receiver: PAY_TO,
        token: ASSET,
        maxAmount: "1000000",
        preApprovalExpiry: futureSecondsLocal,
        authorizationExpiry: tightCaptureDeadline,
        refundExpiry: tightCaptureDeadline + 86400,
        minFeeBps: 0,
        maxFeeBps: 100,
        feeReceiver: FEE_RECIPIENT,
        salt: SALT,
      };
      const nonce = computePayerAgnosticPaymentInfoHash(84532, paymentInfo);
      const payload = {
        x402Version: 2,
        scheme: "auth-capture",
        resource: { url: "https://example.com", method: "GET" },
        accepted: { ...reqs },
        payload: {
          authorization: {
            from: PAYER,
            to: EIP3009_TOKEN_COLLECTOR_ADDRESS,
            value: "1000000",
            validAfter: "0",
            validBefore: String(futureSecondsLocal),
            nonce,
          },
          signature: "0xabcd" as `0x${string}`,
          salt: SALT,
        },
      };
      const result = await scheme.verify(payload, reqs);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_deadline_ordering");
    });
  });

  describe("verify — nonce binding (regression for payer-agnostic-hash design)", () => {
    it("should reject when salt is mutated after signing", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      // Tamper with salt — wire nonce was computed against SALT, not this new value
      payload.payload.salt =
        "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef" as `0x${string}`;
      const result = await scheme.verify(payload, mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_nonce_mismatch");
    });

    it("should reject when extra.captureAuthorizer is mutated after signing", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const tampered = {
        ...mockRequirements,
        extra: {
          ...mockRequirements.extra,
          captureAuthorizer: "0x9999999999999999999999999999999999999999" as `0x${string}`,
        },
      };
      const result = await scheme.verify(buildEip3009Payload(), tampered);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_operator_not_admitted");
    });

    it("should reject when requirements.amount is mutated after signing (Permit2)", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildPermit2Payload();
      payload.payload.permit2Authorization.permitted.amount = "999999";
      const reqs = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, assetTransferMethod: "permit2" as const },
      };
      const result = await scheme.verify(payload, reqs);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_amount_mismatch");
    });
  });

  describe("verify — ERC-6492 counterfactual payers", () => {
    const FACTORY = "0x7777777777777777777777777777777777777777" as `0x${string}`;

    /**
     * A counterfactual payer's signature cannot be checked locally, so these tests make the
     * payer read as undeployed and rely on the escrow simulation as the only signature check.
     *
     * @returns An EIP-3009 envelope whose signature is an ERC-6492 envelope naming `FACTORY`.
     */
    function buildCounterfactualPayload() {
      const envelope = buildEip3009Payload();
      envelope.payload.signature = serializeErc6492Signature({
        address: FACTORY,
        data: "0xdeadbeef",
        signature: "0xabcd",
      });
      return envelope;
    }

    beforeEach(() => {
      mockSigner.getCode.mockImplementation(async () => "0x");
    });

    it("should accept a counterfactual payer whose factory is allowlisted", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner, {
        eip6492AllowedFactories: [FACTORY],
      });

      const result = await scheme.verify(buildCounterfactualPayload(), mockRequirements);

      expect(result.isValid).toBe(true);
      expect(result.payer).toBe(PAYER);
      // Deferred to the escrow simulation, never to a local ERC-1271 call.
      const readFunctions = mockSigner.readContract.mock.calls.map(
        (call: [{ functionName: string }]) => call[0].functionName,
      );
      expect(readFunctions).toContain("authorize");
      expect(readFunctions).not.toContain("isValidSignature");
    });

    it("should match allowlist entries case-insensitively and ignore surrounding space", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner, {
        eip6492AllowedFactories: [` ${FACTORY.toUpperCase()} `],
      });

      const result = await scheme.verify(buildCounterfactualPayload(), mockRequirements);

      expect(result.isValid).toBe(true);
    });

    it("should reject a counterfactual payer whose factory is not allowlisted", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner, {
        eip6492AllowedFactories: ["0x8888888888888888888888888888888888888888"],
      });

      const result = await scheme.verify(buildCounterfactualPayload(), mockRequirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_erc6492_factory_not_allowed");
    });

    it("should reject a counterfactual payer when no allowlist is configured", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);

      const result = await scheme.verify(buildCounterfactualPayload(), mockRequirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_erc6492_factory_not_allowed");
    });

    it("should reject an allowlisted counterfactual payer when the simulation reverts", async () => {
      mockSimulationRevert(new Error("execution reverted"));
      const scheme = new AuthCaptureEvmScheme(mockSigner, {
        eip6492AllowedFactories: [FACTORY],
      });

      const result = await scheme.verify(buildCounterfactualPayload(), mockRequirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should settle an allowlisted counterfactual payer forwarding the wrapper intact", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner, {
        eip6492AllowedFactories: [FACTORY],
      });
      const envelope = buildCounterfactualPayload();

      const result = await scheme.settle(envelope, mockRequirements);

      expect(result.success).toBe(true);
      const call = mockSigner.writeContract.mock.calls[0]![0];
      expect(call.functionName).toBe("authorize");
      expect(call.args[3]).toBe(envelope.payload.signature);
      // No separate deployment transaction: the token collector deploys via Multicall3.
      expect(mockSigner.sendTransaction).not.toHaveBeenCalled();
    });

    it("should verify a deployed wallet locally even when its signature stays wrapped", async () => {
      mockSigner.getCode.mockImplementation(async ({ address }: { address: `0x${string}` }) =>
        address.toLowerCase() === PAYER.toLowerCase() ? DEPLOYED_BYTECODE : "0x",
      );
      const scheme = new AuthCaptureEvmScheme(mockSigner);

      const result = await scheme.verify(buildCounterfactualPayload(), mockRequirements);

      expect(result.isValid).toBe(true);
      const isValidSignatureCall = mockSigner.readContract.mock.calls.find(
        (call: [{ functionName: string }]) => call[0].functionName === "isValidSignature",
      );
      // The inner signature is what ERC-1271 sees; the wrapper is stripped onchain.
      expect(isValidSignatureCall?.[0].args?.[1]).toBe("0xabcd");
    });
  });

  describe("verify — typed simulation revert decoding", () => {
    /**
     * Build a viem ContractFunctionExecutionError that wraps a real
     * ContractFunctionRevertedError encoded from the named custom error.
     * Mirrors what viem produces when the chain reverts with a known error
     * declared in the call's ABI.
     */
    function buildRevertError(errorName: string): Error {
      const errorAbi = [{ type: "error" as const, name: errorName, inputs: [] }];
      const data = encodeErrorResult({ abi: errorAbi, errorName });
      const inner = new ContractFunctionRevertedError({
        abi: errorAbi,
        data,
        functionName: "authorize",
      });
      return new ContractFunctionExecutionError(inner, {
        abi: errorAbi,
        functionName: "authorize",
        args: [],
      });
    }

    it("should decode AfterPreApprovalExpiry → authorization_expired", async () => {
      mockSimulationRevert(buildRevertError("AfterPreApprovalExpiry"));
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_authorization_expired");
    });

    it("should decode PaymentAlreadyCollected → payment_already_collected", async () => {
      mockSimulationRevert(buildRevertError("PaymentAlreadyCollected"));
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_payment_already_collected");
    });

    it("should decode FeeBpsOutOfRange → fee_bps_out_of_range", async () => {
      mockSimulationRevert(buildRevertError("FeeBpsOutOfRange"));
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_fee_bps_out_of_range");
    });

    it("should decode InvalidFeeReceiver → invalid_fee_receiver", async () => {
      mockSimulationRevert(buildRevertError("InvalidFeeReceiver"));
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_fee_receiver");
    });

    it("should decode TokenCollectionFailed → token_collection_failed", async () => {
      mockSimulationRevert(buildRevertError("TokenCollectionFailed"));
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_token_collection_failed");
    });

    it("should fall through unknown reverts to generic simulation_failed", async () => {
      mockSimulationRevert(buildRevertError("SomeUnmappedError"));
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should fall through plain Error (not BaseError) to simulation_failed", async () => {
      mockSimulationRevert(new Error("RPC went sideways"));
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });
  });

  describe("settle — charge fee args (ABI 6-arg correctness)", () => {
    it("should pass feeAmount and feeReceiver as args[4] and args[5] for charge", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildChargeEip3009Payload();
      await scheme.settle(envelope, envelope.accepted);

      const call = mockSigner.writeContract.mock.calls[0][0];
      expect(call.functionName).toBe("charge");
      expect(call.args.length).toBe(6);
      expect(call.args[4]).toBe(0n);
      expect(call.args[5]).toBe(FEE_RECIPIENT);
    });

    it("should pass 4 args for authorize (no feeAmount/feeReceiver)", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      await scheme.settle(buildEip3009Payload(), mockRequirements);
      const call = mockSigner.writeContract.mock.calls[0][0];
      expect(call.functionName).toBe("authorize");
      expect(call.args.length).toBe(4);
    });

    it("should use v1.0 feeBps wire and collectors when extra.authCaptureEscrow pins v1.0", async () => {
      const paymentInfo = boundPaymentInfo();
      const nonce = computePayerAgnosticPaymentInfoHash(
        84532,
        paymentInfo,
        AUTH_CAPTURE_ESCROW_V1_0_ADDRESS,
      );
      const extra = boundExtra({
        authCaptureEscrow: AUTH_CAPTURE_ESCROW_V1_0_ADDRESS,
        paymentFlow: "authorization",
      });
      const accepted = { ...mockRequirements, extra };
      const envelope = {
        x402Version: 2,
        scheme: "auth-capture",
        resource: { url: "https://example.com/weather", method: "GET" },
        accepted,
        payload: {
          authorization: {
            from: PAYER,
            to: EIP3009_TOKEN_COLLECTOR_V1_0_ADDRESS,
            value: "1000000",
            validAfter: "0",
            validBefore: String(futureSeconds),
            nonce,
          },
          signature: "0xabcd" as `0x${string}`,
          salt: BOUND_SALT,
          saltNonce: SALT_NONCE,
          amount: "1000000",
          feeBps: 0,
          feeReceiver: FEE_RECIPIENT,
          authorizerSignature: "0xabcd" as `0x${string}`,
        },
      };
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      await scheme.settle(envelope, accepted);

      const call = mockSigner.writeContract.mock.calls[0][0];
      expect(call.address).toBe(AUTH_CAPTURE_ESCROW_V1_0_ADDRESS);
      expect(call.functionName).toBe("charge");
      expect(call.args[2]).toBe(EIP3009_TOKEN_COLLECTOR_V1_0_ADDRESS);
      expect(call.args[4]).toBe(0);
    });
  });

  describe("getExtra", () => {
    it("should advertise a captureAuthorizer from getAddresses when unconfigured", () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const extra = scheme.getExtra("eip155:8453");
      expect(extra).toBeDefined();
      expect(mockSigner.getAddresses()).toContain(extra?.captureAuthorizer);
    });

    it("should return undefined for an empty signer set", () => {
      const scheme = new AuthCaptureEvmScheme([]);
      expect(scheme.getExtra("eip155:8453")).toBeUndefined();
    });

    it("should advertise grouped fee terms and operators when simulateCalls is wired", () => {
      const signerWithSim = { ...mockSigner, simulateCalls: vi.fn() };
      const scheme = new AuthCaptureEvmScheme(signerWithSim, {
        feeTerms: { feeRecipient: FEE_RECIPIENT, minFeeBps: 100, maxFeeBps: 100 },
        operators: [{ address: "*", operatorType: "custom" }],
        authorizerSigner: delegatedSigner(),
        resolveCallerIdentity: () => "caller-1",
        delegatedAuthStorage: new InMemoryAuthCaptureDelegatedAuthStorage(),
        onStorageError: vi.fn(),
      });
      const extra = scheme.getExtra("eip155:8453");
      expect(extra).toMatchObject({
        receiverAuthorizer: getAddress(RECEIVER_AUTHORIZER),
        feeRecipient: FEE_RECIPIENT,
        minFeeBps: 100,
        maxFeeBps: 100,
        operators: [{ address: "*", operatorType: "custom" }],
      });
      expect(signerWithSim.getAddresses()).toContain(extra?.captureAuthorizer);
    });

    describe("captureAuthorizers pool", () => {
      const ADDR_A = "0x1111111111111111111111111111111111111111" as `0x${string}`;
      const ADDR_B = "0x2222222222222222222222222222222222222222" as `0x${string}`;
      const ADDR_C = "0x3333333333333333333333333333333333333333" as `0x${string}`;
      const signerAt = (address: `0x${string}`) => ({
        ...mockSigner,
        getAddresses: () => [address] as readonly `0x${string}`[],
      });
      const signers = [signerAt(ADDR_A), signerAt(ADDR_B), signerAt(ADDR_C)];

      it("advertises only configured pool members", () => {
        const scheme = new AuthCaptureEvmScheme(signers, { captureAuthorizers: [ADDR_B] });
        for (let i = 0; i < 10; i++) {
          expect(scheme.getExtra("eip155:8453")?.captureAuthorizer).toBe(getAddress(ADDR_B));
        }
      });

      it("still submits from signer addresses outside the pool", () => {
        const scheme = new AuthCaptureEvmScheme(signers, { captureAuthorizers: [ADDR_B] });
        expect(scheme.getSigners("eip155:8453")).toEqual([ADDR_A, ADDR_B, ADDR_C]);
      });

      it("uses selectCaptureAuthorizer and falls back to a pool member for a stranger", () => {
        const select = vi.fn().mockReturnValueOnce(ADDR_C).mockReturnValue(ADDR_A.toLowerCase());
        const scheme = new AuthCaptureEvmScheme(signers, {
          captureAuthorizers: [ADDR_B, ADDR_C],
          selectCaptureAuthorizer: select,
        });
        expect(scheme.getExtra("eip155:8453")?.captureAuthorizer).toBe(getAddress(ADDR_C));
        expect(select).toHaveBeenCalledWith("eip155:8453", [
          getAddress(ADDR_B),
          getAddress(ADDR_C),
        ]);
        expect([getAddress(ADDR_B), getAddress(ADDR_C)]).toContain(
          scheme.getExtra("eip155:8453")?.captureAuthorizer,
        );
      });

      it("deduplicates the pool", () => {
        const select = vi.fn();
        const scheme = new AuthCaptureEvmScheme(signers, {
          captureAuthorizers: [ADDR_A, ADDR_A.toLowerCase() as `0x${string}`],
          selectCaptureAuthorizer: select,
        });
        expect(scheme.getExtra("eip155:8453")?.captureAuthorizer).toBe(getAddress(ADDR_A));
        expect(select).not.toHaveBeenCalled();
      });

      it("rejects a pool address no signer holds", () => {
        expect(
          () =>
            new AuthCaptureEvmScheme(signers, {
              captureAuthorizers: [ADDR_A, "0x4444444444444444444444444444444444444444"],
            }),
        ).toThrow("is not one of the signers' addresses");
      });

      it.each([zeroAddress, "not-an-address"])("rejects the invalid pool address %s", bad => {
        expect(
          () => new AuthCaptureEvmScheme(signers, { captureAuthorizers: [bad as `0x${string}`] }),
        ).toThrow("empty or zero address");
      });
    });

    it("should omit operators from getExtra when simulateCalls is unavailable", () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner, {
        operators: [{ address: "*", operatorType: "custom" }],
      });
      const extra = scheme.getExtra("eip155:8453");
      expect(extra).not.toHaveProperty("operators");
      expect(mockSigner.getAddresses()).toContain(extra?.captureAuthorizer);
    });
  });

  describe("delegated receiver authorizer", () => {
    const CALLER = "caller-1";
    const paymentInfoHash = () =>
      computePaymentInfoHash(84532, boundPaymentInfo(), AUTH_CAPTURE_ESCROW_ADDRESS);

    function unsigned<T extends { payload: Record<string, unknown> }>(envelope: T): T {
      const payload = { ...envelope.payload };
      delete payload.authorizerSignature;
      return { ...envelope, payload };
    }

    function makeDelegated(
      overrides: {
        identity?: string | undefined;
        storage?: AuthCaptureDelegatedAuthStorage;
        refundFunding?: boolean;
        pendingSettlementStore?: PendingSettlementStore;
      } = {},
    ) {
      const storage = overrides.storage ?? new InMemoryAuthCaptureDelegatedAuthStorage();
      const signer = delegatedSigner();
      const resolveCallerIdentity = vi
        .fn()
        .mockResolvedValue("identity" in overrides ? overrides.identity : CALLER);
      const onStorageError = vi.fn();
      const scheme = new AuthCaptureEvmScheme(mockSigner, {
        authorizerSigner: signer,
        resolveCallerIdentity,
        delegatedAuthStorage: storage,
        onStorageError,
        refundFunding: overrides.refundFunding ?? true,
        pendingSettlementStore: overrides.pendingSettlementStore,
      });
      return { scheme, storage, signer, resolveCallerIdentity, onStorageError };
    }

    function bindRow(
      storage: AuthCaptureDelegatedAuthStorage,
      callerIdentity = CALLER,
      expiresAt = refundDeadline,
    ) {
      return storage.bind({
        network: "eip155:84532",
        paymentInfoHash: paymentInfoHash(),
        callerIdentity,
        expiresAt,
      });
    }

    /** Report `pre` from `paymentState` until a transaction is written, then `post`. */
    function mockPaymentStates(
      pre: { capturableAmount: bigint; refundableAmount: bigint },
      post: { capturableAmount: bigint; refundableAmount: bigint },
    ) {
      let written = false;
      mockSigner.writeContract.mockImplementation(async () => {
        written = true;
        return MOCK_TX_HASH;
      });
      mockSigner.readContract.mockImplementation(async (args: { functionName: string }) => {
        if (args.functionName === "isValidSignature") return ERC1271_MAGIC_VALUE;
        if (args.functionName === "getTokenStore") return TOKEN_STORE;
        if (args.functionName === "paymentState") {
          return { hasCollectedPayment: true, ...(written ? post : pre) };
        }
        return INITIAL_BALANCE;
      });
    }

    const CHARGED = { capturableAmount: 0n, refundableAmount: BigInt("1000000") };

    function lifecycleEnvelope(payload: Record<string, unknown>) {
      return buildCapturePayload({ authorizerSignature: undefined, ...payload });
    }

    describe("configuration", () => {
      const fullDelegation = {
        authorizerSigner: delegatedSigner(),
        resolveCallerIdentity: () => CALLER,
        delegatedAuthStorage: new InMemoryAuthCaptureDelegatedAuthStorage(),
        onStorageError: vi.fn(),
      };

      it("requires the full delegation quartet together", () => {
        expect(
          () => new AuthCaptureEvmScheme(mockSigner, { authorizerSigner: delegatedSigner() }),
        ).toThrow("authorizerSigner requires resolveCallerIdentity");
        expect(
          () => new AuthCaptureEvmScheme(mockSigner, { resolveCallerIdentity: () => CALLER }),
        ).toThrow("facilitator-delegated receiver authorization requires authorizerSigner");
        expect(
          () =>
            new AuthCaptureEvmScheme(mockSigner, {
              authorizerSigner: delegatedSigner(),
              resolveCallerIdentity: () => CALLER,
            }),
        ).toThrow("authorizerSigner requires delegatedAuthStorage");
        expect(
          () =>
            new AuthCaptureEvmScheme(mockSigner, {
              ...fullDelegation,
              onStorageError: undefined,
            }),
        ).toThrow("authorizerSigner requires onStorageError");
        expect(
          () =>
            new AuthCaptureEvmScheme(mockSigner, {
              delegatedAuthStorage: new InMemoryAuthCaptureDelegatedAuthStorage(),
            }),
        ).toThrow("facilitator-delegated receiver authorization requires authorizerSigner");
      });

      it("rejects a delegatedAuthStorage that does not implement the interface", () => {
        expect(
          () =>
            new AuthCaptureEvmScheme(mockSigner, {
              ...fullDelegation,
              delegatedAuthStorage: {} as AuthCaptureDelegatedAuthStorage,
            }),
        ).toThrow("delegatedAuthStorage must implement");
      });

      it("does not advertise receiverAuthorizer when delegation is not configured", () => {
        const extra = new AuthCaptureEvmScheme(mockSigner).getExtra("eip155:8453");
        expect(extra).not.toHaveProperty("receiverAuthorizer");
      });
    });

    describe("charge", () => {
      it("verifies an unsigned charge without resolving identity or binding", async () => {
        const { scheme, storage, resolveCallerIdentity } = makeDelegated();
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.verify(envelope, envelope.accepted);
        expect(result.isValid).toBe(true);
        expect(resolveCallerIdentity).not.toHaveBeenCalled();
        expect(await storage.get("eip155:84532", paymentInfoHash())).toBeUndefined();
      });

      it("rejects an unsigned charge when no delegated authorizer is configured", async () => {
        const scheme = new AuthCaptureEvmScheme(mockSigner);
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.verify(envelope, envelope.accepted);
        expect(result.isValid).toBe(false);
        expect(result.invalidReason).toBe(Errors.ErrAuthorizerSignature);
      });

      it("signs the Charge digest, binds the caller until refundDeadline, then broadcasts", async () => {
        const { scheme, storage, signer, resolveCallerIdentity } = makeDelegated();
        mockPaymentStates({ capturableAmount: 0n, refundableAmount: 0n }, CHARGED);
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(true);
        expect(signer.signTypedData).toHaveBeenCalledWith(
          expect.objectContaining({ primaryType: "Charge" }),
        );
        expect(resolveCallerIdentity).toHaveBeenCalledWith(
          expect.objectContaining({ step: "charge", paymentInfoHash: paymentInfoHash() }),
        );
        expect(await storage.get("eip155:84532", paymentInfoHash())).toMatchObject({
          callerIdentity: CALLER,
          expiresAt: refundDeadline,
        });
        expect(mockSigner.writeContract).toHaveBeenCalledWith(
          expect.objectContaining({ functionName: "charge" }),
        );
      });

      it("does not bind a charge that cannot be refunded through this facilitator", async () => {
        const { scheme, storage } = makeDelegated({ refundFunding: false });
        mockPaymentStates({ capturableAmount: 0n, refundableAmount: 0n }, CHARGED);
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(true);
        expect(await storage.get("eip155:84532", paymentInfoHash())).toBeUndefined();
      });

      it.each([
        ["unauthenticated", undefined],
        ["empty identity", ""],
      ])("refuses to sign or broadcast for an %s caller", async (_name, identity) => {
        const { scheme, signer } = makeDelegated({ identity });
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(false);
        expect(result.errorReason).toBe(Errors.ErrUnauthenticatedAuthorizerRequest);
        expect(signer.signTypedData).not.toHaveBeenCalled();
        expect(mockSigner.writeContract).not.toHaveBeenCalled();
      });

      it("treats a throwing identity resolver as unauthenticated", async () => {
        const { scheme, resolveCallerIdentity } = makeDelegated();
        resolveCallerIdentity.mockRejectedValue(new Error("auth backend down"));
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.errorReason).toBe(Errors.ErrUnauthenticatedAuthorizerRequest);
        expect(mockSigner.writeContract).not.toHaveBeenCalled();
      });

      it("fails closed with no broadcast when another identity already holds the binding", async () => {
        const { scheme, storage } = makeDelegated();
        await bindRow(storage, "someone-else");
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.errorReason).toBe(Errors.ErrUnauthenticatedAuthorizerRequest);
        expect(mockSigner.writeContract).not.toHaveBeenCalled();
        expect((await storage.get("eip155:84532", paymentInfoHash()))?.callerIdentity).toBe(
          "someone-else",
        );
      });

      it("fails closed with no broadcast when the binding store is unavailable", async () => {
        const storage = new InMemoryAuthCaptureDelegatedAuthStorage();
        vi.spyOn(storage, "bind").mockRejectedValue(new Error("db down"));
        const { scheme } = makeDelegated({ storage });
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(false);
        expect(result.errorReason).toBe(Errors.ErrDelegatedAuthUnavailable);
        expect(mockSigner.writeContract).not.toHaveBeenCalled();
      });

      it("reverts the binding it created when the broadcast is rejected", async () => {
        const { scheme, storage } = makeDelegated();
        mockSigner.writeContract.mockRejectedValue(new Error("insufficient funds for gas"));
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(false);
        expect(await storage.get("eip155:84532", paymentInfoHash())).toBeUndefined();
      });

      it("reverts the binding it created when the transaction reverts onchain", async () => {
        const { scheme, storage } = makeDelegated();
        mockSigner.waitForTransactionReceipt.mockResolvedValue({ status: "reverted" });
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(false);
        expect(result.errorReason).toBe(Errors.ErrTransactionReverted);
        expect(await storage.get("eip155:84532", paymentInfoHash())).toBeUndefined();
      });

      it("keeps the binding when the receipt wait times out", async () => {
        const { scheme, storage } = makeDelegated();
        mockSigner.waitForTransactionReceipt.mockRejectedValue(new Error("receipt timeout"));
        const envelope = unsigned(buildChargeEip3009Payload());
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(false);
        expect(await storage.get("eip155:84532", paymentInfoHash())).toMatchObject({
          callerIdentity: CALLER,
        });
      });

      it("does not delete a pre-existing binding when a same-identity retry reverts", async () => {
        const { scheme, storage } = makeDelegated();
        await bindRow(storage);
        mockSigner.waitForTransactionReceipt.mockResolvedValue({ status: "reverted" });
        const envelope = unsigned(buildChargeEip3009Payload());
        await scheme.settle(envelope, envelope.accepted);
        expect(await storage.get("eip155:84532", paymentInfoHash())).toBeDefined();
      });

      it("binds an authorize settle for a delegated operator", async () => {
        const { scheme, storage } = makeDelegated();
        const envelope = buildBoundEip3009Payload();
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(true);
        expect(await storage.get("eip155:84532", paymentInfoHash())).toMatchObject({
          callerIdentity: CALLER,
        });
      });
    });

    describe("lifecycle", () => {
      it("signs and settles an unsigned capture for the bound caller", async () => {
        const { scheme, storage, signer, resolveCallerIdentity } = makeDelegated();
        await bindRow(storage);
        const envelope = lifecycleEnvelope({});
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(true);
        expect(resolveCallerIdentity).toHaveBeenCalledWith(
          expect.objectContaining({ step: "capture" }),
        );
        expect(signer.signTypedData).toHaveBeenCalledWith(
          expect.objectContaining({ primaryType: "Capture" }),
        );
        const names = mockSigner.writeContract.mock.calls.map(
          (call: [{ functionName: string }]) => call[0].functionName,
        );
        expect(names).toEqual(["capture"]);
      });

      it("reconciles a retried delegated capture even when the facilitator signs differently", async () => {
        const pendingSettlementStore = new InMemoryPendingSettlementStore();
        const { scheme, storage, signer } = makeDelegated({ pendingSettlementStore });
        await bindRow(storage);
        const envelope = lifecycleEnvelope({});

        mockSigner.waitForTransactionReceipt.mockRejectedValueOnce(new Error("rpc timeout"));
        const first = await scheme.settle(envelope, envelope.accepted);
        expect(first.errorReason).toBe(Errors.ErrSettlementPending);
        expect(first.transaction).toBe(MOCK_TX_HASH);

        signer.signTypedData.mockResolvedValue("0xbeef" as `0x${string}`);
        const retry = await scheme.settle(envelope, envelope.accepted);
        expect(retry.success).toBe(true);
        expect(retry.transaction).toBe(MOCK_TX_HASH);
        expect(mockSigner.writeContract).toHaveBeenCalledTimes(1);
      });

      it("verifies an unsigned capture for the bound caller and rejects everyone else", async () => {
        const { scheme, storage } = makeDelegated();
        const envelope = lifecycleEnvelope({});

        const unbound = await scheme.verify(envelope, envelope.accepted);
        expect(unbound.invalidReason).toBe(Errors.ErrUnauthenticatedAuthorizerRequest);

        await bindRow(storage, "someone-else");
        const mismatch = await scheme.verify(envelope, envelope.accepted);
        expect(mismatch.invalidReason).toBe(Errors.ErrUnauthenticatedAuthorizerRequest);

        await storage.delete("eip155:84532", paymentInfoHash());
        await bindRow(storage);
        const match = await scheme.verify(envelope, envelope.accepted);
        expect(match.isValid).toBe(true);
      });

      it("rejects an unauthenticated caller before touching the binding store", async () => {
        const { scheme, storage } = makeDelegated({ identity: undefined });
        await bindRow(storage);
        const envelope = lifecycleEnvelope({});
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.errorReason).toBe(Errors.ErrUnauthenticatedAuthorizerRequest);
        expect(mockSigner.writeContract).not.toHaveBeenCalled();
      });

      it("rejects a malformed unsigned payload before resolving the caller", async () => {
        const { scheme, resolveCallerIdentity } = makeDelegated();
        const envelope = lifecycleEnvelope({
          paymentInfo: { ...boundPaymentInfo(), salt: "0xnope" },
        });

        const result = await scheme.settle(envelope, envelope.accepted);

        expect(result.success).toBe(false);
        expect(result.errorReason).toBe(Errors.ErrInvalidPayloadFormat);
        expect(resolveCallerIdentity).not.toHaveBeenCalled();
      });

      it("treats an expired binding as absent", async () => {
        const { scheme, storage } = makeDelegated();
        await bindRow(storage, CALLER, Math.floor(Date.now() / 1000) - 1);
        const envelope = lifecycleEnvelope({});
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.errorReason).toBe(Errors.ErrUnauthenticatedAuthorizerRequest);
        expect(mockSigner.writeContract).not.toHaveBeenCalled();
      });

      it("reports the binding store being unavailable instead of unauthenticated", async () => {
        const storage = new InMemoryAuthCaptureDelegatedAuthStorage();
        vi.spyOn(storage, "get").mockRejectedValue(new Error("db down"));
        const { scheme } = makeDelegated({ storage });
        const envelope = lifecycleEnvelope({});
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.errorReason).toBe(Errors.ErrDelegatedAuthUnavailable);
        expect(mockSigner.writeContract).not.toHaveBeenCalled();
      });

      it("signs both legs of a capture that voids the remainder", async () => {
        const { scheme, storage, signer } = makeDelegated();
        await bindRow(storage);
        const envelope = lifecycleEnvelope({ voidRemainder: true });
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(true);
        expect(signer.signTypedData.mock.calls.map(call => call[0].primaryType)).toEqual([
          "Capture",
          "Void",
        ]);
        const names = mockSigner.writeContract.mock.calls.map(
          (call: [{ functionName: string }]) => call[0].functionName,
        );
        expect(names).toEqual(["capture", "void"]);
      });

      it("signs an unsigned void and releases the binding once nothing is left", async () => {
        const { scheme, storage, signer } = makeDelegated();
        await bindRow(storage);
        mockPaymentStates(
          { capturableAmount: BigInt("1000000"), refundableAmount: 0n },
          { capturableAmount: 0n, refundableAmount: 0n },
        );
        const envelope = {
          ...buildCapturePayload(),
          payload: { type: "void", paymentInfo: boundPaymentInfo(), saltNonce: SALT_NONCE },
        };
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(true);
        expect(signer.signTypedData).toHaveBeenCalledWith(
          expect.objectContaining({ primaryType: "Void" }),
        );
        expect(await storage.get("eip155:84532", paymentInfoHash())).toBeUndefined();
      });

      it("keeps the binding after a capture that leaves a refundable balance", async () => {
        const { scheme, storage } = makeDelegated();
        await bindRow(storage);
        const envelope = lifecycleEnvelope({});
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(true);
        expect(await storage.get("eip155:84532", paymentInfoHash())).toBeDefined();
      });

      it("does not release the binding when the lifecycle settle fails", async () => {
        const { scheme, storage } = makeDelegated();
        await bindRow(storage);
        mockSigner.writeContract.mockRejectedValue(new Error("insufficient funds for gas"));
        const envelope = lifecycleEnvelope({
          amount: "1000000",
          expectedCapturableAmount: "1000000",
        });
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(false);
        expect(await storage.get("eip155:84532", paymentInfoHash())).toBeDefined();
      });

      it("reports a failing early delete to onStorageError without failing the settle", async () => {
        const { scheme, storage, onStorageError } = makeDelegated();
        await bindRow(storage);
        vi.spyOn(storage, "delete").mockRejectedValue(new Error("db down"));
        mockPaymentStates(
          { capturableAmount: BigInt("1000000"), refundableAmount: 0n },
          { capturableAmount: 0n, refundableAmount: 0n },
        );
        const envelope = lifecycleEnvelope({ voidRemainder: true });
        const result = await scheme.settle(envelope, envelope.accepted);
        expect(result.success).toBe(true);
        expect(onStorageError).toHaveBeenCalled();
      });
    });
  });

  describe("constructor and getSigners", () => {
    it("should accept a single signer and return its addresses", () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      expect(scheme.getSigners("eip155:84532")).toEqual([FACILITATOR_EOA]);
    });

    it("should accept an array of signers and return the union", () => {
      const signerB = createMockSigner([SUBMITTER_B]);
      const scheme = new AuthCaptureEvmScheme([mockSigner, signerB]);
      expect(scheme.getSigners("eip155:84532")).toEqual([FACILITATOR_EOA, SUBMITTER_B]);
    });
  });

  describe("multi-signer submitter selection", () => {
    function createThreeSigners() {
      return MULTI_SUBMITTERS.map(address => createMockSigner([address]));
    }

    it("should verify and settle from addresses[2], not addresses[0]", async () => {
      const signers = createThreeSigners();
      const scheme = new AuthCaptureEvmScheme(signers);
      const payload = buildEip3009Payload(SUBMITTER_C);
      const requirements = { ...payload.accepted };

      const verified = await scheme.verify(payload, requirements);
      expect(verified.isValid).toBe(true);

      const settled = await scheme.settle(payload, requirements);
      expect(settled.success).toBe(true);
      expect(signers[2]!.writeContract).toHaveBeenCalled();
      expect(signers[0]!.writeContract).not.toHaveBeenCalled();

      const simulateAccount = signers[2]!.readContract.mock.calls.find(
        (call: [{ functionName: string; account?: string }]) =>
          call[0].functionName === "authorize",
      )?.[0].account;
      expect(simulateAccount).toBe(SUBMITTER_C);
    });

    it("should reject a captureAuthorizer outside the signer set", async () => {
      const scheme = new AuthCaptureEvmScheme(createThreeSigners());
      const outsider = "0x9999999999999999999999999999999999999999" as `0x${string}`;
      const result = await scheme.verify(buildEip3009Payload(outsider), {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, captureAuthorizer: outsider },
      });
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_operator_not_admitted");
    });

    it("should match a lowercase advertised address to a checksummed signer", async () => {
      const scheme = new AuthCaptureEvmScheme(createThreeSigners());
      const lowercase = SUBMITTER_C.toLowerCase() as `0x${string}`;
      const payload = buildEip3009Payload(lowercase);
      const result = await scheme.verify(payload, payload.accepted);
      expect(result.isValid).toBe(true);
    });

    it("should settle a lifecycle capture from the paymentInfo.operator signer", async () => {
      const signers = createThreeSigners();
      const scheme = new AuthCaptureEvmScheme(signers);
      const envelope = buildCapturePayload({
        paymentInfo: boundPaymentInfo(SUBMITTER_C),
      });
      envelope.accepted = {
        ...envelope.accepted,
        extra: boundExtra({ captureAuthorizer: SUBMITTER_C }),
      };
      const result = await scheme.settle(envelope, envelope.accepted);
      expect(result.success).toBe(true);
      expect(signers[2]!.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "capture" }),
      );
      expect(signers[0]!.writeContract).not.toHaveBeenCalled();
    });

    it("should snapshot the custom-path submitter and fail when that balance drops", async () => {
      const signers = createThreeSigners();
      mockSigner = signers[0]!;
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        facilitatorAddress: FACILITATOR_EOA,
        facilitatorDelta: -1n,
      });
      const scheme = new AuthCaptureEvmScheme(signers, customOperatorConfig());
      const result = await scheme.verify(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
      expect(signers[0]!.simulateCalls).toHaveBeenCalledWith(
        expect.objectContaining({ account: FACILITATOR_EOA }),
      );
    });

    it("should settle custom collect from the first signer", async () => {
      const signers = createThreeSigners();
      mockSigner = signers[0]!;
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        facilitatorAddress: FACILITATOR_EOA,
      });
      const scheme = new AuthCaptureEvmScheme(signers, customOperatorConfig());
      const result = await scheme.settle(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );
      expect(result.success).toBe(true);
      expect(signers[0]!.writeContract).toHaveBeenCalled();
      expect(signers[2]!.writeContract).not.toHaveBeenCalled();
      expect(signers[0]!.simulateCalls).toHaveBeenCalledWith(
        expect.objectContaining({ account: FACILITATOR_EOA }),
      );
    });
  });

  describe("custom operator — simulateCalls outcome checks", () => {
    it("should verify happy authorize with event, state, token deltas, and gas under the limit", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({ paymentInfo });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.verify(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );
      expect(result.isValid).toBe(true);
    });

    it("should reject when simulated gasUsed exceeds the custom gas limit", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        gasUsed: DEFAULT_CUSTOM_OPERATOR_AUTHORIZE_GAS_LIMIT + 1n,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.verify(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
      expect(mockSigner.writeContract).not.toHaveBeenCalled();
    });

    it("should reject when the forwarded call succeeds but emits no escrow-address log", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({ paymentInfo, logs: [] });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.verify(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should reject authorize-then-void style final paymentState", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        postState: {
          hasCollectedPayment: false,
          capturableAmount: 0n,
          refundableAmount: 0n,
        },
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.verify(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should reject token delta mismatch", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        tokenStoreDelta: 0n,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.verify(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should reject a simulated gas-token facilitator drop", async () => {
      const { payload, requirements } = arcGasTokenCollect({
        facilitatorDelta: -1n,
        settledFacilitatorDelta: 0n,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.verify(payload, requirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should reject when facilitator balance decreases", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        facilitatorDelta: -1n,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.verify(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should reject custom collect when simulateCalls is missing", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.verify(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should fail settle when the mined receipt lacks the escrow event", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({ paymentInfo, receiptLogs: [] });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should fail settle when mined token deltas differ from simulation", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        settledTokenStoreDelta: BigInt("999999"),
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
      expect(result.transaction).toBe(MOCK_TX_HASH);
    });

    it("should fail settle when the mined call spends facilitator payment tokens", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        settledFacilitatorDelta: -1n,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should settle a gas-token facilitator drop with no transfer out of the facilitator", async () => {
      for (const network of ["eip155:5042", "eip155:5042002"] as const) {
        const { payload, requirements } = arcGasTokenCollect({
          network,
          settledFacilitatorDelta: -ARC_TX_FEE_UNITS,
        });
        const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
        const result = await scheme.settle(payload, requirements);

        expect(result.success).toBe(true);
        expect(result.transaction).toBe(MOCK_TX_HASH);
      }
    });

    it("should settle when another facilitator fee lands between the balance reads", async () => {
      const { payload, requirements } = arcGasTokenCollect({
        settledFacilitatorDelta: -(ARC_TX_FEE_UNITS * 2n),
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(MOCK_TX_HASH);
    });

    it("should reject a gas-token receipt that transfers the payment token out of the facilitator", async () => {
      const paymentInfo = { ...buildPaymentInfo(CUSTOM_OPERATOR), token: ARC_GAS_TOKEN };
      const chainId = 5042002;
      const { payload, requirements } = arcGasTokenCollect({
        settledFacilitatorDelta: -ARC_TX_FEE_UNITS,
        receiptLogs: [
          makeEscrowEventLog(
            "PaymentAuthorized",
            paymentInfo,
            COLLECT_AMOUNT,
            EIP3009_TOKEN_COLLECTOR_ADDRESS,
            chainId,
          ),
          makeTransferLog(ARC_GAS_TOKEN, FACILITATOR_EOA, PAY_TO, 1n),
        ],
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should reject a gas-token receipt that sends native USDC out of the facilitator", async () => {
      const paymentInfo = { ...buildPaymentInfo(CUSTOM_OPERATOR), token: ARC_GAS_TOKEN };
      const chainId = 5042002;
      const { payload, requirements } = arcGasTokenCollect({
        settledFacilitatorDelta: -ARC_TX_FEE_UNITS,
        receiptLogs: [
          makeEscrowEventLog(
            "PaymentAuthorized",
            paymentInfo,
            COLLECT_AMOUNT,
            EIP3009_TOKEN_COLLECTOR_ADDRESS,
            chainId,
          ),
          makeTransferLog(ARC_SYSTEM_LOG_EMITTER, FACILITATOR_EOA, PAY_TO, 1n),
        ],
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should reject a non-gas token drop on a gas-token network", async () => {
      const { payload, requirements } = arcGasTokenCollect({
        token: ASSET,
        settledFacilitatorDelta: -1n,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should reject any facilitator drop on a network with no gas token", async () => {
      const paymentInfo = buildPaymentInfo(CUSTOM_OPERATOR);
      installCustomOperatorSimulation({
        paymentInfo,
        settledFacilitatorDelta: -1n,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(
        buildEip3009Payload(CUSTOM_OPERATOR),
        customOperatorRequirements(),
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should keep the exact payer debit when the gas-token fee is allowed", async () => {
      const { payload, requirements } = arcGasTokenCollect({
        settledFacilitatorDelta: -ARC_TX_FEE_UNITS,
        settledPayerDelta: -1000001n,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
    });

    it("should settle a shared payer balance that drops by the payment plus an unrelated fee", async () => {
      mockSigner = createMockSigner([PAYER]);
      const { payload, requirements } = arcGasTokenCollect({
        settledFacilitatorDelta: 0n,
        settledPayerDelta: -(COLLECT_AMOUNT + ARC_TX_FEE_UNITS),
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(MOCK_TX_HASH);
    });

    it("should reject a shared payer receipt that transfers more than the payment", async () => {
      mockSigner = createMockSigner([PAYER]);
      const paymentInfo = { ...buildPaymentInfo(CUSTOM_OPERATOR), token: ARC_GAS_TOKEN };
      const { payload, requirements } = arcGasTokenCollect({
        settledFacilitatorDelta: 0n,
        settledPayerDelta: -(COLLECT_AMOUNT + ARC_TX_FEE_UNITS),
        receiptLogs: [
          makeEscrowEventLog(
            "PaymentAuthorized",
            paymentInfo,
            COLLECT_AMOUNT,
            EIP3009_TOKEN_COLLECTOR_ADDRESS,
            5042002,
          ),
          makeTransferLog(ARC_GAS_TOKEN, PAYER, TOKEN_STORE, COLLECT_AMOUNT + 1n),
        ],
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
      expect(result.transaction).toBe(MOCK_TX_HASH);
    });

    it("should settle a shared token-store balance that drops by an unrelated fee", async () => {
      mockSigner = createMockSigner([TOKEN_STORE]);
      const { payload, requirements } = arcGasTokenCharge({
        facilitatorAddress: TOKEN_STORE,
        settledTokenStoreDelta: -ARC_TX_FEE_UNITS,
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(MOCK_TX_HASH);
    });

    it("should reject a shared token-store receipt that transfers the payment token out", async () => {
      mockSigner = createMockSigner([TOKEN_STORE]);
      const paymentInfo = { ...boundPaymentInfo(CUSTOM_OPERATOR), token: ARC_GAS_TOKEN };
      const { payload, requirements } = arcGasTokenCharge({
        facilitatorAddress: TOKEN_STORE,
        settledTokenStoreDelta: -ARC_TX_FEE_UNITS,
        receiptLogs: [
          makeEscrowEventLog(
            "PaymentCharged",
            paymentInfo,
            COLLECT_AMOUNT,
            EIP3009_TOKEN_COLLECTOR_ADDRESS,
            5042002,
            {
              feeAmount: 0,
              feeReceiver: FEE_RECIPIENT,
            },
          ),
          makeTransferLog(ARC_GAS_TOKEN, TOKEN_STORE, PAY_TO, 1n),
        ],
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
      expect(result.transaction).toBe(MOCK_TX_HASH);
    });

    it("should settle a shared receiver balance that keeps the credit minus an unrelated fee", async () => {
      mockSigner = createMockSigner([PAY_TO]);
      const paymentInfo = { ...boundPaymentInfo(CUSTOM_OPERATOR), token: ARC_GAS_TOKEN };
      const { payload, requirements } = arcGasTokenCharge({
        facilitatorAddress: PAY_TO,
        facilitatorDelta: COLLECT_AMOUNT,
        settledFacilitatorDelta: COLLECT_AMOUNT - ARC_TX_FEE_UNITS,
        receiptLogs: [
          makeEscrowEventLog(
            "PaymentCharged",
            paymentInfo,
            COLLECT_AMOUNT,
            EIP3009_TOKEN_COLLECTOR_ADDRESS,
            5042002,
            {
              feeAmount: 0,
              feeReceiver: FEE_RECIPIENT,
            },
          ),
          makeTransferLog(ARC_GAS_TOKEN, TOKEN_STORE, PAY_TO, COLLECT_AMOUNT),
        ],
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(MOCK_TX_HASH);
    });

    it("should reject a shared receiver receipt that credits less than the charge", async () => {
      mockSigner = createMockSigner([PAY_TO]);
      const paymentInfo = { ...boundPaymentInfo(CUSTOM_OPERATOR), token: ARC_GAS_TOKEN };
      const { payload, requirements } = arcGasTokenCharge({
        facilitatorAddress: PAY_TO,
        facilitatorDelta: COLLECT_AMOUNT,
        settledFacilitatorDelta: COLLECT_AMOUNT - ARC_TX_FEE_UNITS,
        receiptLogs: [
          makeEscrowEventLog(
            "PaymentCharged",
            paymentInfo,
            COLLECT_AMOUNT,
            EIP3009_TOKEN_COLLECTOR_ADDRESS,
            5042002,
            {
              feeAmount: 0,
              feeReceiver: FEE_RECIPIENT,
            },
          ),
          makeTransferLog(ARC_GAS_TOKEN, TOKEN_STORE, PAY_TO, COLLECT_AMOUNT - 1n),
        ],
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, customOperatorConfig());
      const result = await scheme.settle(payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_simulation_failed");
      expect(result.transaction).toBe(MOCK_TX_HASH);
    });
  });

  describe("verify — operator types and salt binding", () => {
    it("should reject operatorType policy", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const reqs = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, operatorType: "policy" },
      };
      const result = await scheme.verify(buildEip3009Payload(), reqs);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_unsupported_operator_type");
    });

    it("should reject custom operators that are not allowlisted", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const reqs = {
        ...mockRequirements,
        extra: {
          ...mockRequirements.extra,
          captureAuthorizer: CUSTOM_OPERATOR,
          operatorType: "custom" as const,
        },
      };
      const result = await scheme.verify(buildEip3009Payload(CUSTOM_OPERATOR), reqs);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_operator_not_admitted");
    });

    it("should reject a bound extra without saltNonce", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const reqs = {
        ...mockRequirements,
        extra: {
          ...mockRequirements.extra,
          receiverAuthorizer: "0x1111111111111111111111111111111111111111" as `0x${string}`,
        },
      };
      const result = await scheme.verify(buildEip3009Payload(), reqs);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_payload_format");
    });

    it("should reject a lifecycle payload for delegated without a receiver authorizer", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = {
        x402Version: 2,
        accepted: mockRequirements,
        payload: {
          type: "void",
          paymentInfo: buildPaymentInfo(),
          saltNonce: SALT,
          authorizerSignature: "0xabcd" as `0x${string}`,
        },
      };
      const result = await scheme.verify(payload, mockRequirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_lifecycle_not_relayed");
    });

    it("should accept a bound collect payload with matching saltNonce", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildBoundEip3009Payload();
      const result = await scheme.verify(payload, payload.accepted);
      expect(result.isValid).toBe(true);
    });

    it("should reject a bound collect payload whose salt does not match saltNonce", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildBoundEip3009Payload();
      payload.payload.salt = SALT;
      const result = await scheme.verify(payload, payload.accepted);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_salt_binding_mismatch");
    });
  });

  describe("verify — collect envelope rules", () => {
    it("should reject collect verification after captureDeadline passes", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date((captureDeadline + 10) * 1000));
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const result = await scheme.verify(buildEip3009Payload(), mockRequirements);
      vi.useRealTimers();
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_capture_deadline_expired");
    });

    it("should reject bound collect payloads that omit saltNonce", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildBoundEip3009Payload();
      const collect = { ...payload.payload };
      delete collect.saltNonce;
      const result = await scheme.verify({ ...payload, payload: collect }, payload.accepted);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_payload_format");
    });

    it("should reject escrow collect payloads that carry charge-completion signatures", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      const result = await scheme.verify(
        {
          ...payload,
          payload: { ...payload.payload, authorizerSignature: "0xabcd" as `0x${string}` },
        },
        payload.accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_payload_format");
    });

    it("should reject unbound collect payloads that include saltNonce", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      const result = await scheme.verify(
        {
          ...payload,
          payload: { ...payload.payload, saltNonce: SALT_NONCE },
        },
        payload.accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_payload_format");
    });

    it("should reject EIP-3009 collect routed to the wrong token collector", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      const wrongCollector = "0x0000000000000000000000000000000000000001" as `0x${string}`;
      const result = await scheme.verify(
        {
          ...payload,
          payload: {
            ...payload.payload,
            authorization: { ...payload.payload.authorization, to: wrongCollector },
          },
        },
        payload.accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_token_collector_mismatch");
    });

    it("should reject collect when maxTimeoutSeconds exceeds the captureDeadline window", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const accepted = {
        ...mockRequirements,
        maxTimeoutSeconds: 999_999,
        extra: {
          ...mockRequirements.extra,
          captureDeadline: futureSeconds + 100,
          refundDeadline: futureSeconds + 200,
        },
      };
      const result = await scheme.verify(buildEip3009Payload(), accepted);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_deadline_ordering");
    });

    it("should reject collect when EIP-3009 validBefore is inside the safety margin", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      const soon = String(Math.floor(Date.now() / 1000) + 3);
      const result = await scheme.verify(
        {
          ...payload,
          payload: {
            ...payload.payload,
            authorization: { ...payload.payload.authorization, validBefore: soon },
          },
        },
        payload.accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_authorization_expired");
    });

    it("should reject collect when refundDeadline precedes captureDeadline", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const extra = {
        ...mockRequirements.extra,
        captureDeadline: futureSeconds + 10_000,
        refundDeadline: futureSeconds + 5000,
      };
      const accepted = { ...mockRequirements, extra };
      const result = await scheme.verify(buildEip3009Payload(), accepted);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_deadline_ordering");
    });

    it("should reject permit2 requirements paired with an EIP-3009 collect payload", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const accepted = {
        ...mockRequirements,
        extra: { ...mockRequirements.extra, assetTransferMethod: "permit2" as const },
      };
      const result = await scheme.verify(buildEip3009Payload(), accepted);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_payload_method_mismatch");
    });

    it("should reject collect when the signed authorization value does not match requirements.amount", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      const result = await scheme.verify(
        {
          ...payload,
          payload: {
            ...payload.payload,
            authorization: { ...payload.payload.authorization, value: "500000" },
          },
        },
        payload.accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_amount_mismatch");
    });

    it("should reject authorization charge with both feeBps and feeAmount on the wire", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildChargeEip3009Payload();
      const result = await scheme.verify(
        {
          ...envelope,
          payload: { ...envelope.payload, feeBps: 0, feeAmount: "0" },
        },
        envelope.accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_payload_format");
    });

    it("should reject authorization charge when submitted fee is out of range", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildChargeEip3009Payload();
      const result = await scheme.verify(
        {
          ...envelope,
          payload: { ...envelope.payload, feeAmount: "999999" },
        },
        envelope.accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_fee_bps_out_of_range");
    });

    it("should reject authorization charge when the charge amount exceeds the signed permit", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildChargeEip3009Payload();
      const result = await scheme.verify(
        {
          ...envelope,
          payload: { ...envelope.payload, amount: "2000000" },
        },
        envelope.accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_amount_mismatch");
    });

    it("should reject EIP-3009 collect when validAfter is still in the future", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const payload = buildEip3009Payload();
      const futureValidAfter = String(Math.floor(Date.now() / 1000) + 3600);
      const result = await scheme.verify(
        {
          ...payload,
          payload: {
            ...payload.payload,
            authorization: { ...payload.payload.authorization, validAfter: futureValidAfter },
          },
        },
        payload.accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_authorization_not_yet_valid");
    });
  });

  describe("verify/settle — lifecycle payloads", () => {
    it("should reject capture when paymentState balances do not match the signed expectations", async () => {
      mockSigner.readContract.mockImplementation(async (args: { functionName: string }) => {
        if (args.functionName === "isValidSignature") return ERC1271_MAGIC_VALUE;
        if (args.functionName === "paymentState") {
          return {
            hasCollectedPayment: true,
            capturableAmount: BigInt("400000"),
            refundableAmount: 0n,
          };
        }
        return BigInt("1000000000");
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildCapturePayload();
      const result = await scheme.verify(envelope, envelope.accepted);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_unexpected_payment_state");
    });

    it("should retry stale paymentState reads before capture verify", async () => {
      let paymentStateCalls = 0;
      mockSigner.readContract.mockImplementation(async (args: { functionName: string }) => {
        if (args.functionName === "isValidSignature") return ERC1271_MAGIC_VALUE;
        if (args.functionName === "paymentState") {
          paymentStateCalls += 1;
          if (paymentStateCalls === 1) {
            return {
              hasCollectedPayment: false,
              capturableAmount: 0n,
              refundableAmount: 0n,
            };
          }
          return {
            hasCollectedPayment: true,
            capturableAmount: BigInt("1000000"),
            refundableAmount: 0n,
          };
        }
        return BigInt("1000000000");
      });

      vi.useFakeTimers();
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildCapturePayload();
      const verifyPromise = scheme.verify(envelope, envelope.accepted);
      await vi.advanceTimersByTimeAsync(200);
      const result = await verifyPromise;
      vi.useRealTimers();

      expect(result.isValid).toBe(true);
      expect(paymentStateCalls).toBe(2);
    });

    it("should reject voidAuthorizerSignature on a full capture", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildCapturePayload({
        amount: "1000000",
        voidAuthorizerSignature: "0xabcd",
      });
      const result = await scheme.verify(envelope, envelope.accepted);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_void_remainder_full_capture");
    });

    it("should reject voidAuthorizerSignature on a void payload", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const extra = boundExtra();
      const accepted = { ...mockRequirements, extra };
      const result = await scheme.verify(
        {
          x402Version: 2,
          accepted,
          payload: {
            type: "void",
            paymentInfo: boundPaymentInfo(),
            saltNonce: SALT_NONCE,
            authorizerSignature: "0xabcd",
            voidAuthorizerSignature: "0xabcd",
          },
        },
        accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_void_authorizer_signature");
    });

    it("should settle capture then void when voidAuthorizerSignature is present", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildCapturePayload({ voidAuthorizerSignature: "0xabcd" });
      const result = await scheme.settle(envelope, envelope.accepted);
      expect(result.success).toBe(true);
      expect(result.amount).toBe("500000");
      const names = mockSigner.writeContract.mock.calls.map(
        (call: [{ functionName: string }]) => call[0].functionName,
      );
      expect(names).toEqual(["capture", "void"]);
    });

    it("should keep the capture transaction when the trailing void fails on RPC", async () => {
      const captureTx = "0xcafe000000000000000000000000000000000000000000000000000000000001";
      mockSigner.writeContract.mockImplementation(
        async ({ functionName }: { functionName: string }) => {
          if (functionName === "void") throw new Error("Transaction receipt timeout after 60s");
          return captureTx as `0x${string}`;
        },
      );
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildCapturePayload({ voidAuthorizerSignature: "0xabcd" });

      const result = await scheme.settle(envelope, envelope.accepted);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(captureTx);
      expect(result.amount).toBe("500000");
    });

    it("should keep the capture transaction when the trailing void reverts", async () => {
      const captureTx = "0xcafe000000000000000000000000000000000000000000000000000000000002";
      mockSigner.writeContract.mockResolvedValue(captureTx as `0x${string}`);
      mockSigner.waitForTransactionReceipt.mockImplementation(async () =>
        mockSigner.writeContract.mock.calls.length > 1
          ? { status: "reverted" }
          : { status: "success" },
      );
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildCapturePayload({ voidAuthorizerSignature: "0xabcd" });

      const result = await scheme.settle(envelope, envelope.accepted);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(captureTx);
    });

    it("should reject delegated refunds when refundFunding is not configured", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const extra = boundExtra();
      const accepted = { ...mockRequirements, extra };
      const result = await scheme.verify(
        {
          x402Version: 2,
          accepted,
          payload: {
            type: "refund",
            paymentInfo: boundPaymentInfo(),
            saltNonce: SALT_NONCE,
            amount: "100000",
            expectedCapturableAmount: "0",
            expectedRefundableAmount: "1000000",
            authorizerSignature: "0xabcd",
          },
        },
        accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_refund_funding_unavailable");
    });

    it("should verify lifecycle capture against v1.0 feeBps wire fields", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const extra = boundExtra({ authCaptureEscrow: AUTH_CAPTURE_ESCROW_V1_0_ADDRESS });
      const accepted = { ...mockRequirements, extra };
      const result = await scheme.verify(
        {
          x402Version: 2,
          accepted,
          payload: {
            type: "capture",
            paymentInfo: boundPaymentInfo(),
            saltNonce: SALT_NONCE,
            amount: "500000",
            feeBps: 0,
            feeReceiver: FEE_RECIPIENT,
            expectedCapturableAmount: "1000000",
            expectedRefundableAmount: "0",
            authorizerSignature: "0xabcd",
          },
        },
        accepted,
      );
      expect(result.isValid).toBe(true);
    });

    it("should reject lifecycle refund after refundDeadline expires", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner, { refundFunding: true });
      const expired = Math.floor(Date.now() / 1000) - 60;
      const extra = boundExtra({ refundDeadline: expired });
      const accepted = { ...mockRequirements, extra };
      const paymentInfo = { ...boundPaymentInfo(), refundExpiry: expired };
      const result = await scheme.verify(
        {
          x402Version: 2,
          accepted,
          payload: {
            type: "refund",
            paymentInfo,
            saltNonce: SALT_NONCE,
            amount: "100000",
            expectedCapturableAmount: "0",
            expectedRefundableAmount: "1000000",
            authorizerSignature: "0xabcd",
          },
        },
        accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_refund_deadline_expired");
    });

    it("should reject lifecycle capture amounts above onchain capturable balance", async () => {
      mockSigner.readContract.mockImplementation(async (args: { functionName: string }) => {
        if (args.functionName === "isValidSignature") return ERC1271_MAGIC_VALUE;
        if (args.functionName === "paymentState") {
          return {
            hasCollectedPayment: true,
            capturableAmount: BigInt("100000"),
            refundableAmount: 0n,
          };
        }
        return BigInt("1000000000");
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildCapturePayload({
        amount: "500000",
        expectedCapturableAmount: "100000",
      });
      const result = await scheme.verify(envelope, envelope.accepted);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_amount_mismatch");
    });

    it("should reject lifecycle refunds above onchain refundable balance", async () => {
      mockSigner.readContract.mockImplementation(async (args: { functionName: string }) => {
        if (args.functionName === "isValidSignature") return ERC1271_MAGIC_VALUE;
        if (args.functionName === "paymentState") {
          return {
            hasCollectedPayment: true,
            capturableAmount: 0n,
            refundableAmount: BigInt("100000"),
          };
        }
        return BigInt("1000000000");
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, { refundFunding: true });
      const extra = boundExtra();
      const accepted = { ...mockRequirements, extra };
      const result = await scheme.verify(
        {
          x402Version: 2,
          accepted,
          payload: {
            type: "refund",
            paymentInfo: boundPaymentInfo(),
            saltNonce: SALT_NONCE,
            amount: "500000",
            expectedCapturableAmount: "0",
            expectedRefundableAmount: "100000",
            authorizerSignature: "0xabcd",
          },
        },
        accepted,
      );
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_refund_exceeds_capture");
    });

    it("should verify a void lifecycle payload when capturable balance remains", async () => {
      mockSigner.readContract.mockImplementation(async (args: { functionName: string }) => {
        if (args.functionName === "isValidSignature") return ERC1271_MAGIC_VALUE;
        if (args.functionName === "paymentState") {
          return {
            hasCollectedPayment: true,
            capturableAmount: BigInt("500000"),
            refundableAmount: 0n,
          };
        }
        return BigInt("1000000000");
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const extra = boundExtra();
      const accepted = { ...mockRequirements, extra };
      const result = await scheme.verify(
        {
          x402Version: 2,
          accepted,
          payload: {
            type: "void",
            paymentInfo: boundPaymentInfo(),
            saltNonce: SALT_NONCE,
            authorizerSignature: "0xabcd",
          },
        },
        accepted,
      );
      expect(result.isValid).toBe(true);
    });

    it("should reject lifecycle capture when submitted absolute fee is out of range", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildCapturePayload({ feeAmount: "999999" });
      const result = await scheme.verify(envelope, envelope.accepted);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_auth_capture_evm_fee_bps_out_of_range");
    });

    it("should fail lifecycle capture settle when fee wire does not match v1.1 deployment", async () => {
      const scheme = new AuthCaptureEvmScheme(mockSigner);
      const envelope = buildCapturePayload({ feeAmount: undefined, feeBps: 0 });
      const result = await scheme.settle(envelope, envelope.accepted);
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_auth_capture_evm_payload_format");
    });

    it("should settle a refund through the operator refund collector when funding is configured", async () => {
      mockSigner.readContract.mockImplementation(async (args: { functionName: string }) => {
        if (args.functionName === "isValidSignature") return ERC1271_MAGIC_VALUE;
        if (args.functionName === "paymentState") {
          return {
            hasCollectedPayment: true,
            capturableAmount: 0n,
            refundableAmount: BigInt("1000000"),
          };
        }
        return BigInt("1000000000");
      });
      const scheme = new AuthCaptureEvmScheme(mockSigner, { refundFunding: true });
      const extra = boundExtra();
      const accepted = { ...mockRequirements, extra };
      const envelope = {
        x402Version: 2,
        accepted,
        payload: {
          type: "refund" as const,
          paymentInfo: boundPaymentInfo(),
          saltNonce: SALT_NONCE,
          amount: "250000",
          expectedCapturableAmount: "0",
          expectedRefundableAmount: "1000000",
          authorizerSignature: "0xabcd" as `0x${string}`,
        },
      };
      const result = await scheme.settle(envelope, accepted);
      expect(result.success).toBe(true);
      const call = mockSigner.writeContract.mock.calls[0][0];
      expect(call.functionName).toBe("refund");
      expect(call.args[2]).toBe(OPERATOR_REFUND_COLLECTOR_ADDRESS);
    });
  });
});

describe("auth-capture paymentState reads", () => {
  describe("normalizePaymentState", () => {
    it("should parse flat object shapes from viem", () => {
      expect(
        normalizePaymentState({
          hasCollectedPayment: true,
          capturableAmount: 10000n,
          refundableAmount: 0n,
        }),
      ).toEqual({
        hasCollectedPayment: true,
        capturableAmount: 10000n,
        refundableAmount: 0n,
      });
    });

    it("should parse tuple arrays", () => {
      expect(normalizePaymentState([true, 10000n, 0n])).toEqual({
        hasCollectedPayment: true,
        capturableAmount: 10000n,
        refundableAmount: 0n,
      });
    });

    it("should unwrap nested state objects", () => {
      expect(
        normalizePaymentState({
          state: { hasCollectedPayment: false, capturableAmount: 1n, refundableAmount: 2n },
        }),
      ).toEqual({
        hasCollectedPayment: false,
        capturableAmount: 1n,
        refundableAmount: 2n,
      });
    });

    it("should return undefined for unrecognized values", () => {
      expect(normalizePaymentState(null)).toBeUndefined();
      expect(normalizePaymentState({})).toBeUndefined();
      expect(normalizePaymentState([true])).toBeUndefined();
    });
  });

  describe("readPaymentStateForBalances", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function createSigner(readImpl: () => Promise<unknown>): FacilitatorEvmSigner {
      return {
        readContract: vi.fn().mockImplementation(readImpl),
      } as unknown as FacilitatorEvmSigner;
    }

    it("should return immediately when balances match", async () => {
      const signer = createSigner(async () => ({
        hasCollectedPayment: true,
        capturableAmount: 10000n,
        refundableAmount: 0n,
      }));

      const result = await readPaymentStateForBalances(
        signer,
        "0x1234567890123456789012345678901234567890123456789012345678901234",
        10000n,
        0n,
      );

      expect(result).toEqual({
        state: {
          hasCollectedPayment: true,
          capturableAmount: 10000n,
          refundableAmount: 0n,
        },
        readFailed: false,
        attempts: 1,
      });
      expect(signer.readContract).toHaveBeenCalledTimes(1);
    });

    it("should retry stale zero balances until RPC catches up", async () => {
      let calls = 0;
      const signer = createSigner(async () => {
        calls += 1;
        if (calls === 1) {
          return { hasCollectedPayment: false, capturableAmount: 0n, refundableAmount: 0n };
        }
        return { hasCollectedPayment: true, capturableAmount: 10000n, refundableAmount: 0n };
      });

      const resultPromise = readPaymentStateForBalances(
        signer,
        "0x1234567890123456789012345678901234567890123456789012345678901234",
        10000n,
        0n,
      );
      await vi.advanceTimersByTimeAsync(PAYMENT_STATE_RETRY_DELAYS_MS[0]!);
      const result = await resultPromise;

      expect(result.state?.capturableAmount).toBe(10000n);
      expect(result.readFailed).toBe(false);
      expect(result.attempts).toBe(2);
      expect(signer.readContract).toHaveBeenCalledTimes(2);
    });

    it("should retry stale zero balances after charge until RPC catches up", async () => {
      let calls = 0;
      const signer = createSigner(async () => {
        calls += 1;
        if (calls === 1) {
          return { hasCollectedPayment: false, capturableAmount: 0n, refundableAmount: 0n };
        }
        return { hasCollectedPayment: true, capturableAmount: 0n, refundableAmount: 10000n };
      });

      const resultPromise = readPaymentStateForBalances(
        signer,
        "0x1234567890123456789012345678901234567890123456789012345678901234",
        0n,
        10000n,
      );
      await vi.advanceTimersByTimeAsync(PAYMENT_STATE_RETRY_DELAYS_MS[0]!);
      const result = await resultPromise;

      expect(result.state?.refundableAmount).toBe(10000n);
      expect(result.readFailed).toBe(false);
      expect(result.attempts).toBe(2);
      expect(signer.readContract).toHaveBeenCalledTimes(2);
    });

    it("should stop retrying when balances genuinely mismatch", async () => {
      const signer = createSigner(async () => ({
        hasCollectedPayment: true,
        capturableAmount: 5000n,
        refundableAmount: 0n,
      }));

      const result = await readPaymentStateForBalances(
        signer,
        "0x1234567890123456789012345678901234567890123456789012345678901234",
        10000n,
        0n,
      );

      expect(result.state?.capturableAmount).toBe(5000n);
      expect(result.readFailed).toBe(false);
      expect(result.attempts).toBe(1);
      expect(signer.readContract).toHaveBeenCalledTimes(1);
    });

    it("should exhaust retries when reads keep failing", async () => {
      const signer = createSigner(async () => {
        throw new Error("rpc down");
      });

      const resultPromise = readPaymentStateForBalances(
        signer,
        "0x1234567890123456789012345678901234567890123456789012345678901234",
        10000n,
        0n,
      );
      await vi.advanceTimersByTimeAsync(
        PAYMENT_STATE_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0),
      );
      const result = await resultPromise;

      expect(result.readFailed).toBe(true);
      expect(result.state).toBeUndefined();
      expect(result.attempts).toBe(PAYMENT_STATE_MAX_ATTEMPTS);
      expect(signer.readContract).toHaveBeenCalledTimes(PAYMENT_STATE_MAX_ATTEMPTS);
    });
  });

  describe("readPaymentStateOnce", () => {
    it("should return undefined when readContract throws", async () => {
      const signer = {
        readContract: vi.fn().mockRejectedValue(new Error("rpc down")),
      } as unknown as FacilitatorEvmSigner;

      await expect(
        readPaymentStateOnce(
          signer,
          "0x1234567890123456789012345678901234567890123456789012345678901234",
        ),
      ).resolves.toBeUndefined();
    });
  });
});

describe("facilitatorAddresses and selectSubmitter", () => {
  const addrA = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as `0x${string}`;
  const addrB = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as `0x${string}`;
  const addrC = "0xcccccccccccccccccccccccccccccccccccccccc" as `0x${string}`;

  function stubSigner(addresses: readonly `0x${string}`[]): FacilitatorEvmSigner {
    return { getAddresses: () => addresses } as FacilitatorEvmSigner;
  }

  it("should flatten and dedupe addresses across members", () => {
    const signers = [stubSigner([addrA, addrB]), stubSigner([addrB, addrC])];
    expect(facilitatorAddresses(signers)).toEqual([addrA, addrB, addrC]);
  });

  it("should return the owning signer", () => {
    const owner = stubSigner([addrB]);
    const other = stubSigner([addrA]);
    expect(selectSubmitter([other, owner], addrB)).toBe(owner);
  });

  it("should match across checksum and lowercase", () => {
    const owner = stubSigner([getAddress(addrB)]);
    expect(selectSubmitter([owner], addrB.toLowerCase() as `0x${string}`)).toBe(owner);
  });

  it("should return undefined for an unknown address", () => {
    expect(selectSubmitter([stubSigner([addrA])], addrB)).toBeUndefined();
  });
});
