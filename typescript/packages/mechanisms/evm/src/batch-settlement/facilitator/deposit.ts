import {
  FacilitatorContext,
  Network,
  PaymentPayload,
  PaymentRequirements,
  VerifyResponse,
  SettleResponse,
} from "@x402/core/types";
import { InMemoryPendingSettlementStore, PendingSettlementStore } from "@x402/core/facilitator";
import { getAddress, parseErc6492Signature, isAddressEqual, type Log } from "viem";
import { FacilitatorEvmSigner } from "../../signer";
import type { Erc20ApprovalGasSponsoringSigner } from "../../exact/extensions";
import {
  BatchSettlementAssetTransferMethod,
  BatchSettlementDepositPayload,
  ChannelState,
} from "../types";
import { batchSettlementABI, erc20BalanceOfABI } from "../abi";
import { BATCH_SETTLEMENT_ADDRESS } from "../constants";
import { finalHashFromTwoRequestSend, getEvmChainId, truncateErrorMessage } from "../../utils";
import { multicall } from "../../multicall";
import * as Errors from "../errors";
import {
  waitAndReturnSettleResponse,
  withPendingSettlementStore,
} from "../../shared/settleReceipt";
import {
  findChannelEvents,
  parseRequirementsAmount,
  readChannelState,
  receiptLogsUnavailableResponse,
  toChannelStateExtra,
  toContractChannelConfig,
  validateChannelConfig,
  verifyBatchSettlementVoucherTypedData,
} from "./utils";
import { withdrawalPendingResponse } from "./voucher";
import {
  buildEip3009DepositCollectorData,
  getEip3009DepositCollectorAddress,
  verifyEip3009DepositAuthorization,
  type Erc3009CounterfactualDeployment,
} from "./deposit-eip3009";
import {
  buildDepositTransaction,
  getPermit2DepositCollectorAddress,
  resolvePermit2DepositBranch,
  verifyPermit2DepositAuthorization,
} from "./deposit-permit2";
import {
  bindDelegatedAuthForDeposit,
  checkDelegatedChannelBinding,
  depositMayHaveLanded,
  depositOpenToken,
  revertDelegatedBinding,
  type DelegatedDepositBinding,
} from "./delegatedAuth";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;

/**
 * Verifies a deposit payload (authorization + voucher) without executing any
 * onchain transaction.
 *
 * Performs the following validations:
 * - Token in channelConfig matches the payment requirements asset.
 * - Deposit authorization is valid for the selected transfer method.
 * - Accompanying voucher signature is valid (ECDSA or ERC-1271).
 * - Payer has sufficient token balance for the deposit.
 * - Resulting `maxClaimableAmount` does not exceed effective balance (existing + deposit).
 *
 * @param signer - Facilitator signer for onchain reads and signature verification.
 * @param payment - Full payment envelope containing optional extensions.
 * @param payload - The full deposit payload including channelConfig, amount, authorization, and voucher.
 * @param requirements - Server payment requirements (asset, EIP-712 domain info, timeout, etc.).
 * @param context - Optional facilitator extension context.
 * @param allowedFactories - Allowlisted ERC-6492 factory addresses for counterfactual deposits.
 * @returns A {@link VerifyResponse} with channel state in `extra` on success.
 */
export async function verifyDeposit(
  signer: FacilitatorEvmSigner,
  payment: PaymentPayload,
  payload: BatchSettlementDepositPayload,
  requirements: PaymentRequirements,
  context?: FacilitatorContext,
  allowedFactories: string[] = [],
): Promise<VerifyResponse> {
  const result = await verifyDepositPreState(
    signer,
    payment,
    payload,
    requirements,
    context,
    allowedFactories,
  );
  if ("isValid" in result) {
    return result;
  }
  return {
    isValid: true,
    payer: payload.channelConfig.payer,
    extra: toChannelStateExtra(payload.voucher.channelId, result.preState),
  };
}

/**
 * Runs the {@link verifyDeposit} checks and returns the pre-deposit channel state on success.
 *
 * @param signer - Facilitator signer for onchain reads and signature verification.
 * @param payment - Full payment envelope containing optional extensions.
 * @param payload - The full deposit payload including channelConfig, amount, authorization, and voucher.
 * @param requirements - Server payment requirements (asset, EIP-712 domain info, timeout, etc.).
 * @param context - Optional facilitator extension context.
 * @param allowedFactories - Allowlisted ERC-6492 factory addresses for counterfactual deposits.
 * @returns The pre-deposit channel state, or a failed {@link VerifyResponse}.
 */
async function verifyDepositPreState(
  signer: FacilitatorEvmSigner,
  payment: PaymentPayload,
  payload: BatchSettlementDepositPayload,
  requirements: PaymentRequirements,
  context: FacilitatorContext | undefined,
  allowedFactories: string[],
): Promise<VerifyResponse | { preState: ChannelState }> {
  const payer = payload.channelConfig.payer;
  const chainId = getEvmChainId(requirements.network);
  const configErr = validateChannelConfig(
    payload.channelConfig,
    payload.voucher.channelId,
    requirements,
  );
  if (configErr) {
    return { isValid: false, invalidReason: configErr, payer };
  }

  const transferMethod = resolveDepositTransferMethod(payload, requirements);
  if (transferMethod === "permit2" && !payload.deposit.authorization.permit2Authorization) {
    return { isValid: false, invalidReason: Errors.ErrInvalidPayloadType, payer };
  }

  // erc3009Counterfactual is non-null when the ERC-3009 deposit is from an undeployed
  // ERC-6492 wallet with an allowlisted factory; its inner signature is validated by the
  // deploy+deposit simulation below rather than a direct (no-code) signature check.
  let erc3009Counterfactual: Erc3009CounterfactualDeployment | null = null;
  if (transferMethod === "permit2") {
    const methodErr = await verifyPermit2DepositAuthorization(
      signer,
      payment,
      payload,
      requirements,
      chainId,
      context,
    );
    if (methodErr) {
      return methodErr;
    }
  } else {
    const result = await verifyEip3009DepositAuthorization(
      signer,
      payload,
      requirements,
      chainId,
      allowedFactories,
    );
    if (result.response) {
      return result.response;
    }
    erc3009Counterfactual = result.counterfactual;
  }

  const shared = await verifySharedDepositState(signer, payload, requirements);
  if (!shared.ok) {
    return shared.response;
  }

  const { depositAmount, preState } = shared;

  const execution = await resolveDepositExecution(signer, payment, payload, requirements, context);
  if ("isValid" in execution) {
    return execution;
  }

  if (erc3009Counterfactual) {
    // Counterfactual ERC-6492 wallet: the payer has no code yet, so a plain deposit()
    // eth_call would revert (no code → isValidSignature reverts). Simulate factory-deploy +
    // deposit atomically in one Multicall3 eth_call so the inner signature is validated
    // against the just-deployed wallet — mirroring how settle deploys then deposits.
    const simulationSucceeded = await simulateCounterfactualErc3009Deposit(
      signer,
      erc3009Counterfactual,
      payload,
      depositAmount,
      execution,
    );
    if (!simulationSucceeded) {
      return { isValid: false, invalidReason: Errors.ErrDepositSimulationFailed, payer };
    }
  } else if (!execution.skipDirectSimulation) {
    try {
      await signer.readContract({
        address: getAddress(BATCH_SETTLEMENT_ADDRESS),
        abi: batchSettlementABI,
        functionName: "deposit",
        args: [
          toContractChannelConfig(payload.channelConfig),
          depositAmount,
          execution.collector,
          execution.collectorData,
        ],
      });
    } catch (e) {
      return {
        isValid: false,
        invalidReason: Errors.ErrDepositSimulationFailed,
        invalidMessage: e instanceof Error ? e.message : String(e),
        payer,
      };
    }
  }

  return { preState };
}

/**
 * Verifies channel, voucher, balance, and cumulative amount invariants.
 *
 * @param signer - Facilitator signer for reads and voucher verification.
 * @param payload - Batch deposit payload.
 * @param requirements - Payment requirements for the request.
 * @returns Shared channel state on success, or a verification failure.
 */
async function verifySharedDepositState(
  signer: FacilitatorEvmSigner,
  payload: BatchSettlementDepositPayload,
  requirements: PaymentRequirements,
): Promise<
  | {
      ok: true;
      chainId: number;
      depositAmount: bigint;
      payer: `0x${string}`;
      preState: ChannelState;
    }
  | { ok: false; response: VerifyResponse }
> {
  const { deposit, voucher } = payload;
  const config = payload.channelConfig;
  const payer = config.payer;
  const chainId = getEvmChainId(requirements.network);

  const price = parseRequirementsAmount(requirements.amount);
  if (price === undefined) {
    return {
      ok: false,
      response: {
        isValid: false,
        invalidReason: Errors.ErrInvalidDepositPayload,
        invalidMessage: "invalid requirements amount",
        payer,
      },
    };
  }

  const voucherOk = await verifyBatchSettlementVoucherTypedData(
    signer,
    {
      channelId: voucher.channelId,
      maxClaimableAmount: voucher.maxClaimableAmount,
      payerAuthorizer: config.payerAuthorizer,
      payer: config.payer,
      signature: voucher.signature,
    },
    chainId,
  );
  if (!voucherOk) {
    return {
      ok: false,
      response: { isValid: false, invalidReason: Errors.ErrInvalidVoucherSignature, payer },
    };
  }

  const mcResults = await multicall(signer.readContract.bind(signer), [
    {
      address: getAddress(BATCH_SETTLEMENT_ADDRESS),
      abi: batchSettlementABI,
      functionName: "channels",
      args: [voucher.channelId],
    },
    {
      address: getAddress(requirements.asset),
      abi: erc20BalanceOfABI,
      functionName: "balanceOf",
      args: [getAddress(payer)],
    },
    {
      address: getAddress(BATCH_SETTLEMENT_ADDRESS),
      abi: batchSettlementABI,
      functionName: "pendingWithdrawals",
      args: [voucher.channelId],
    },
    {
      address: getAddress(BATCH_SETTLEMENT_ADDRESS),
      abi: batchSettlementABI,
      functionName: "refundNonce",
      args: [voucher.channelId],
    },
  ]);

  const [chRes, balRes, wdRes, rnRes] = mcResults;
  if (
    chRes.status === "failure" ||
    balRes.status === "failure" ||
    wdRes.status === "failure" ||
    rnRes.status === "failure"
  ) {
    return {
      ok: false,
      response: { isValid: false, invalidReason: Errors.ErrRpcReadFailed, payer },
    };
  }

  const [chBalance, chTotalClaimed] = chRes.result as [bigint, bigint];
  const payerBalance = balRes.result as bigint;
  const [, wdInitiatedAt] = wdRes.result as [bigint, bigint];
  const refundNonceVal = rnRes.result as bigint;
  const depositAmount = BigInt(deposit.amount);
  const preState: ChannelState = {
    balance: chBalance,
    totalClaimed: chTotalClaimed,
    withdrawRequestedAt: Number(wdInitiatedAt),
    refundNonce: refundNonceVal,
  };

  if (preState.withdrawRequestedAt !== 0) {
    return { ok: false, response: withdrawalPendingResponse(voucher.channelId, payer, preState) };
  }

  if (payerBalance < depositAmount) {
    return {
      ok: false,
      response: { isValid: false, invalidReason: Errors.ErrInsufficientBalance, payer },
    };
  }

  const effectiveBalance = chBalance + depositAmount;
  const maxClaimableAmount = BigInt(voucher.maxClaimableAmount);

  if (maxClaimableAmount > effectiveBalance) {
    return {
      ok: false,
      response: { isValid: false, invalidReason: Errors.ErrCumulativeExceedsBalance, payer },
    };
  }

  // The voucher must advance the claimed total by at least this request's price.
  if (maxClaimableAmount < chTotalClaimed + price || maxClaimableAmount <= chTotalClaimed) {
    return {
      ok: false,
      response: { isValid: false, invalidReason: Errors.ErrCumulativeAmountBelowClaimed, payer },
    };
  }

  return {
    ok: true,
    chainId,
    depositAmount,
    payer,
    preState,
  };
}

/**
 * Returns the unique-per-payload key used to key the `PendingSettlementStore`
 * for a deposit settle: the payer's authorization signature (ERC-3009 or
 * Permit2, whichever the payload carries). Returns `undefined` when no
 * signature is available (malformed payload), disabling the
 * pending-settlement fast path for that call. The normal broadcast path
 * still runs and surfaces the appropriate validation error.
 *
 * @param payload - Batch deposit payload.
 * @param transferMethod - The resolved asset transfer method.
 * @param network - CAIP-2 network identifier.
 * @returns The pending-settlement store key scoped to `(network, channelId, signature)`, or `undefined`.
 */
function depositSettlementCacheKey(
  payload: BatchSettlementDepositPayload,
  transferMethod: BatchSettlementAssetTransferMethod,
  network: string,
): string | undefined {
  const sig =
    transferMethod === "eip3009"
      ? payload.deposit.authorization.erc3009Authorization?.signature
      : payload.deposit.authorization.permit2Authorization?.signature;
  if (!sig) {
    return undefined;
  }
  return `batch-settlement-deposit:${network}:${payload.voucher.channelId.toLowerCase()}:${sig}`;
}

/**
 * Returns whether onchain channel state reflects an already-open channel (top-up)
 * rather than a brand-new channel open.
 *
 * @param state - Onchain channel state read prior to deposit.
 * @returns `true` if any channel state field is non-zero.
 */
export function isChannelAlreadyOpen(state: ChannelState | undefined): boolean {
  if (!state) {
    return false;
  }
  return (
    state.balance > 0n ||
    state.totalClaimed > 0n ||
    state.withdrawRequestedAt !== 0 ||
    state.refundNonce > 0n
  );
}

/**
 * Returns whether a verify response's flat `extra` map reflects an already-open channel.
 *
 * @param extra - `VerifyResponse.extra` from `verifyDeposit`.
 * @returns `true` if any serialized channel state field is non-zero.
 */
export function isVerifyExtraChannelOpen(extra: Record<string, unknown> | undefined): boolean {
  if (!extra) {
    return false;
  }
  for (const key of ["balance", "totalClaimed", "refundNonce"] as const) {
    const val = extra[key];
    if (typeof val === "string" && val.length > 0) {
      try {
        if (BigInt(val) > 0n) {
          return true;
        }
      } catch {
        // ignore malformed values
      }
    }
  }
  const wd = extra.withdrawRequestedAt;
  if (typeof wd === "number" && wd !== 0) {
    return true;
  }
  return false;
}

/**
 * Handles a `PendingSettlementStore` cache hit for {@link settleDeposit}: a
 * prior call already broadcast `cachedTx` (its nonce/signature is now
 * consumed onchain, so re-broadcasting is not an option) but couldn't
 * confirm it before returning `settlement_pending`.
 *
 * @param signer - Facilitator signer used for the receipt wait and channel-state read.
 * @param payment - Full payment envelope containing optional extensions.
 * @param payload - The deposit payload (channelConfig, amount, authorization, voucher).
 * @param requirements - Server payment requirements.
 * @param context - Optional facilitator extension context.
 * @param cachedTx - The previously broadcast transaction hash.
 * @param store - Pending-settlement store to update.
 * @param cacheKey - The key this deposit is cached under.
 * @returns A {@link SettleResponse} reconciled against the cached transaction.
 */
async function reconcilePendingDeposit(
  signer: FacilitatorEvmSigner,
  payment: PaymentPayload,
  payload: BatchSettlementDepositPayload,
  requirements: PaymentRequirements,
  context: FacilitatorContext | undefined,
  cachedTx: `0x${string}`,
  store: PendingSettlementStore,
  cacheKey: string,
): Promise<SettleResponse> {
  const { deposit, voucher } = payload;
  const config = payload.channelConfig;
  const payer = config.payer;

  // Resolve which signer originally broadcast: the erc20-approval-gas-sponsoring
  // branch uses the extension signer; every other branch uses the base signer.
  const execution = await resolveDepositExecution(signer, payment, payload, requirements, context);
  if ("isValid" in execution) {
    const reason = execution.invalidReason ?? Errors.ErrInvalidPayloadType;
    return {
      success: false,
      errorReason: reason,
      errorMessage: execution.invalidMessage ?? reason,
      transaction: "",
      network: requirements.network,
      payer: execution.payer ?? payer,
    };
  }
  const receiptSigner = execution.kind === "erc20Approval" ? execution.extensionSigner : signer;

  return withPendingSettlementStore(store, cacheKey, () =>
    waitAndReturnSettleResponse(receiptSigner, cachedTx, requirements.network, payer, {
      failedStatusReason: Errors.ErrDepositTransactionFailed,
      revertedReason: Errors.ErrTransactionReverted,
      onSuccess: async receipt => {
        const deposited = depositedBalanceFromReceipt(
          receipt,
          voucher.channelId,
          BigInt(deposit.amount),
          cachedTx,
          requirements.network,
          payer,
        );
        if (typeof deposited !== "bigint") {
          return deposited;
        }
        let channelState: { channelId: `0x${string}`; balance: string } = {
          channelId: voucher.channelId,
          balance: deposited.toString(),
        };
        try {
          const state = await readChannelState(signer, voucher.channelId);
          channelState = toChannelStateExtra(voucher.channelId, { ...state, balance: deposited });
        } catch {
          // The event balance is enough. Missing fields stay off the wire.
        }
        return {
          success: true,
          transaction: cachedTx,
          network: requirements.network,
          payer,
          amount: deposit.amount,
          extra: { channelState },
        };
      },
    }),
  );
}

/**
 * Executes a deposit onchain through the collector for the selected transfer method.
 *
 * The deposit is first verified via {@link verifyDeposit}; if invalid the returned
 * {@link SettleResponse} will have `success: false` with the verification reason.
 *
 * `store` is consulted first (keyed by {@link depositSettlementCacheKey}) to reconcile
 * a previously-broadcast-but-unconfirmed deposit transaction from a prior
 * `settlement_pending` response, instead of re-broadcasting.
 *
 * @param signer - Facilitator signer used to submit the onchain transaction.
 * @param payment - Full payment envelope containing optional extensions.
 * @param payload - The deposit payload (channelConfig, amount, authorization, voucher).
 * @param requirements - Server payment requirements.
 * @param context - Optional facilitator extension context.
 * @param dataSuffix - Optional hex suffix appended to the deposit transaction.
 * @param allowedFactories - Allowlisted ERC-6492 factory addresses for counterfactual deposits.
 * @param store - Pending-settlement store. Defaults to a fresh in-memory store when
 *   omitted (no cross-call sharing).
 * @param delegated - Optional delegated caller-identity binding to persist before broadcast.
 * @returns A {@link SettleResponse} with the transaction hash and updated channel state in `extra`.
 */
export async function settleDeposit(
  signer: FacilitatorEvmSigner,
  payment: PaymentPayload,
  payload: BatchSettlementDepositPayload,
  requirements: PaymentRequirements,
  context?: FacilitatorContext,
  dataSuffix?: `0x${string}`,
  allowedFactories: string[] = [],
  store: PendingSettlementStore = new InMemoryPendingSettlementStore(),
  delegated?: DelegatedDepositBinding,
): Promise<SettleResponse> {
  const { deposit, voucher } = payload;
  const config = payload.channelConfig;
  const payer = config.payer;

  // Pending-settlement fast path: a prior settle for this exact authorization
  // broadcast a transaction but couldn't confirm it in time. Reconcile against
  // that transaction instead of re-broadcasting (which would revert on replay
  // — the authorization's nonce/signature has already been consumed onchain).
  const transferMethod = resolveDepositTransferMethod(payload, requirements);
  const cacheKey = depositSettlementCacheKey(payload, transferMethod, requirements.network);
  if (cacheKey) {
    const cachedTx = await store.get(cacheKey);
    if (cachedTx) {
      if (delegated) {
        const authErr = await checkDelegatedChannelBinding(
          delegated.store,
          voucher.channelId,
          requirements.network,
          delegated.callerIdentity,
          true,
          true,
        );
        if (authErr) {
          return {
            success: false,
            errorReason: authErr,
            errorMessage:
              authErr === Errors.ErrDelegatedSettleUnauthenticated
                ? "delegated deposit reconcile is unauthenticated"
                : authErr,
            transaction: "",
            network: requirements.network,
            payer,
          };
        }
      }
      // Remove before reconciling (rather than after) so a concurrent retry
      // of the same payload misses here instead of also reconciling: it
      // falls through to the normal broadcast path, which independently
      // rejects it as an on-chain replay (nonce already consumed).
      await store.delete(cacheKey);
      const reconciled = await reconcilePendingDeposit(
        signer,
        payment,
        payload,
        requirements,
        context,
        cachedTx as `0x${string}`,
        store,
        cacheKey,
      );
      if (!reconciled.success && delegated && !depositMayHaveLanded(reconciled)) {
        await revertDelegatedBinding(
          delegated,
          voucher.channelId,
          requirements.network,
          depositOpenToken(cacheKey),
        );
      }
      return reconciled;
    }
  }

  const verified = await verifyDepositPreState(
    signer,
    payment,
    payload,
    requirements,
    context,
    allowedFactories,
  );
  if ("isValid" in verified) {
    const reason = verified.invalidReason ?? Errors.ErrInvalidPayloadType;
    return {
      success: false,
      errorReason: reason,
      errorMessage: verified.invalidMessage ?? reason,
      transaction: "",
      network: requirements.network,
      payer: verified.payer,
      ...(reason === Errors.ErrWithdrawalPending
        ? { extra: { channelState: verified.extra } }
        : {}),
    };
  }

  let openToken = "";
  let shouldRevertBinding = false;

  try {
    const execution = await resolveDepositExecution(
      signer,
      payment,
      payload,
      requirements,
      context,
    );
    if ("isValid" in execution) {
      const reason = execution.invalidReason ?? Errors.ErrInvalidPayloadType;
      return {
        success: false,
        errorReason: reason,
        errorMessage: execution.invalidMessage ?? reason,
        transaction: "",
        network: requirements.network,
        payer: execution.payer,
      };
    }

    if (delegated) {
      if (isChannelAlreadyOpen(verified.preState)) {
        const authErr = await checkDelegatedChannelBinding(
          delegated.store,
          voucher.channelId,
          requirements.network,
          delegated.callerIdentity,
          true,
          true,
        );
        if (authErr) {
          return {
            success: false,
            errorReason: authErr,
            errorMessage:
              authErr === Errors.ErrDelegatedSettleUnauthenticated
                ? "delegated deposit settle is unauthenticated"
                : authErr,
            transaction: "",
            network: requirements.network,
            payer,
          };
        }
      } else {
        openToken = depositOpenToken(cacheKey ?? "");
        const bound = await bindDelegatedAuthForDeposit(
          delegated,
          openToken,
          voucher.channelId,
          requirements.network,
          payer,
          config.receiver,
        );
        if (!bound.ok) {
          return bound.response;
        }
        shouldRevertBinding = bound.created;
      }
    }

    // ERC-6492 counterfactual deposit: deploy the undeployed wallet (gated by the factory
    // allowlist) before the deposit, then simulate with the inner signature to catch wallets
    // whose validator is installed lazily.
    if (resolveDepositTransferMethod(payload, requirements) === "eip3009") {
      const deployErr = await deployErc3009CounterfactualIfNeeded(
        signer,
        payload,
        requirements,
        allowedFactories,
      );
      if (deployErr) {
        return deployErr;
      }
    }

    const depositTx = buildDepositTransaction(payload, execution.collectorData, dataSuffix);

    let tx: `0x${string}`;
    let receiptSigner: FacilitatorEvmSigner;
    if (execution.kind === "erc20Approval") {
      const txHashes = await execution.extensionSigner.sendTransactions([
        execution.signedTransaction,
        depositTx,
      ]);
      const finalHash = finalHashFromTwoRequestSend(txHashes);
      if (finalHash === undefined) {
        throw new Error(
          `expected 1 (atomic bundle) or 2 (sequential) tx hashes from extension signer, got ${txHashes.length}`,
        );
      }
      tx = finalHash;
      receiptSigner = execution.extensionSigner;
    } else {
      tx = await signer.writeContract({
        address: getAddress(BATCH_SETTLEMENT_ADDRESS),
        abi: batchSettlementABI,
        functionName: "deposit",
        args: [
          toContractChannelConfig(config),
          BigInt(deposit.amount),
          execution.collector,
          execution.collectorData,
        ],
        dataSuffix,
      });
      receiptSigner = signer;
    }

    const settled = await withPendingSettlementStore(store, cacheKey, () =>
      waitAndReturnSettleResponse(receiptSigner, tx, requirements.network, payer, {
        failedStatusReason: Errors.ErrDepositTransactionFailed,
        revertedReason: Errors.ErrTransactionReverted,
        onSuccess: async receipt => {
          const deposited = depositedBalanceFromReceipt(
            receipt,
            voucher.channelId,
            BigInt(deposit.amount),
            tx,
            requirements.network,
            payer,
          );
          if (typeof deposited !== "bigint") {
            return deposited;
          }
          return {
            success: true,
            transaction: tx,
            network: requirements.network,
            payer,
            amount: deposit.amount,
            extra: {
              channelState: toChannelStateExtra(voucher.channelId, {
                ...verified.preState,
                balance: deposited,
              }),
            },
          };
        },
      }),
    );
    if (settled.success || depositMayHaveLanded(settled)) {
      shouldRevertBinding = false;
    }
    return settled;
  } catch (e) {
    return {
      success: false,
      errorReason: Errors.ErrDepositTransactionFailed,
      errorMessage: truncateErrorMessage(e instanceof Error ? e.message : String(e)),
      transaction: "",
      network: requirements.network,
      payer,
    };
  } finally {
    if (shouldRevertBinding && delegated) {
      await revertDelegatedBinding(delegated, voucher.channelId, requirements.network, openToken);
    }
  }
}

/**
 * Reads the post-deposit balance from a successful deposit receipt.
 *
 * @param receipt - Successful receipt of the deposit (or approve + deposit bundle) transaction.
 * @param receipt.logs - Receipt logs; `undefined` when the signer dropped them.
 * @param channelId - The deposited channel.
 * @param amount - The deposit amount from the payload.
 * @param tx - The deposit transaction hash.
 * @param network - Network the transaction was broadcast to.
 * @param payer - The payer address.
 * @returns The `Deposited.newBalance`, or a terminal failure.
 */
function depositedBalanceFromReceipt(
  receipt: { logs?: readonly Log[] },
  channelId: `0x${string}`,
  amount: bigint,
  tx: `0x${string}`,
  network: Network,
  payer: `0x${string}`,
): bigint | SettleResponse {
  if (receipt.logs === undefined) {
    return receiptLogsUnavailableResponse(tx, network, payer);
  }
  const deposited = findChannelEvents(receipt.logs, "Deposited", channelId).filter(
    event => event.args.amount === amount,
  );
  const balance = deposited[deposited.length - 1]?.args.newBalance;
  if (balance === undefined) {
    return {
      success: false,
      errorReason: Errors.ErrDepositTransactionFailed,
      errorMessage: "receipt has no Deposited event for the channel and deposit amount",
      transaction: tx,
      network,
      payer,
    };
  }
  return balance;
}

type DepositExecution =
  | {
      kind: "direct";
      collector: `0x${string}`;
      collectorData: `0x${string}`;
      skipDirectSimulation?: boolean;
    }
  | {
      kind: "erc20Approval";
      collector: `0x${string}`;
      collectorData: `0x${string}`;
      signedTransaction: `0x${string}`;
      extensionSigner: Erc20ApprovalGasSponsoringSigner;
      skipDirectSimulation: true;
    };

/**
 * Resolves the collector address and collector data for a deposit payload.
 *
 * @param signer - Facilitator signer for Permit2 allowance reads.
 * @param payment - Full payment envelope containing optional extensions.
 * @param payload - Batch deposit payload.
 * @param requirements - Payment requirements for the request.
 * @param context - Optional facilitator extension context.
 * @returns Execution details, or a verification failure response.
 */
async function resolveDepositExecution(
  signer: FacilitatorEvmSigner,
  payment: PaymentPayload,
  payload: BatchSettlementDepositPayload,
  requirements: PaymentRequirements,
  context?: FacilitatorContext,
): Promise<DepositExecution | VerifyResponse> {
  const transferMethod = resolveDepositTransferMethod(payload, requirements);
  if (transferMethod === "eip3009") {
    // collectorData carries the inner signature (ERC-6492 wrapper stripped). For a deployed
    // wallet the direct deposit() simulation routes to ERC-1271; for an undeployed
    // counterfactual wallet verifyDeposit runs the deploy+deposit Multicall3 simulation
    // instead (see simulateCounterfactualErc3009Deposit).
    return {
      kind: "direct",
      collector: getEip3009DepositCollectorAddress(),
      collectorData: buildEip3009DepositCollectorData(payload),
    };
  }

  const branch = await resolvePermit2DepositBranch(signer, payment, payload, requirements, context);
  if ("isValid" in branch) {
    return branch;
  }

  if (branch.kind === "erc20Approval") {
    return {
      kind: "erc20Approval",
      collector: getPermit2DepositCollectorAddress(),
      collectorData: branch.collectorData,
      signedTransaction: branch.signedTransaction,
      extensionSigner: branch.extensionSigner,
      skipDirectSimulation: true,
    };
  }

  return {
    kind: "direct",
    collector: getPermit2DepositCollectorAddress(),
    collectorData: branch.collectorData,
  };
}

/**
 * Simulates the factory deploy + deposit atomically via a single Multicall3 eth_call.
 *
 * The deposit succeeds only if, after the wallet is deployed in the first sub-call, its
 * isValidSignature accepts the inner ERC-3009 signature carried by the (already-stripped)
 * collector data.
 *
 * @param signer - Facilitator signer used for the Multicall3 read.
 * @param counterfactual - Factory + calldata for the undeployed ERC-6492 wallet.
 * @param payload - Batch deposit payload (provides the channel config).
 * @param depositAmount - Deposit amount in token base units.
 * @param execution - Resolved deposit execution details.
 * @param execution.collector - Collector contract the deposit routes through.
 * @param execution.collectorData - ABI-encoded collector data carrying the inner signature.
 * @returns True when the deposit sub-call would succeed against the just-deployed wallet.
 */
async function simulateCounterfactualErc3009Deposit(
  signer: FacilitatorEvmSigner,
  counterfactual: Erc3009CounterfactualDeployment,
  payload: BatchSettlementDepositPayload,
  depositAmount: bigint,
  execution: { collector: `0x${string}`; collectorData: `0x${string}` },
): Promise<boolean> {
  const results = await multicall(signer.readContract.bind(signer), [
    {
      address: counterfactual.factory,
      callData: counterfactual.factoryCalldata,
    },
    {
      address: getAddress(BATCH_SETTLEMENT_ADDRESS),
      abi: batchSettlementABI,
      functionName: "deposit",
      args: [
        toContractChannelConfig(payload.channelConfig),
        depositAmount,
        execution.collector,
        execution.collectorData,
      ],
    },
  ]);
  return results.length >= 2 && results[1].status === "success";
}

/**
 * Deploys an undeployed ERC-6492 wallet before an ERC-3009 deposit.
 *
 * Returns null when no deployment is needed (caller proceeds to deposit), or a terminal
 * {@link SettleResponse} when the factory is disallowed, the deploy reverts, or the deployed
 * wallet rejects the inner signature.
 *
 * @param signer - Facilitator signer used to deploy the wallet and simulate the deposit.
 * @param payload - Batch deposit payload carrying the ERC-6492-wrapped authorization.
 * @param requirements - Server payment requirements (used for the network in error responses).
 * @param allowedFactories - Allowlisted ERC-6492 factory addresses.
 * @returns A terminal {@link SettleResponse} on failure, or null to proceed with the deposit.
 */
async function deployErc3009CounterfactualIfNeeded(
  signer: FacilitatorEvmSigner,
  payload: BatchSettlementDepositPayload,
  requirements: PaymentRequirements,
  allowedFactories: string[],
): Promise<SettleResponse | null> {
  const config = payload.channelConfig;
  const payer = config.payer;
  const auth = payload.deposit.authorization.erc3009Authorization;
  if (!auth) {
    return null;
  }

  const { address: factory, data: factoryCalldata } = parseErc6492Signature(auth.signature);
  const hasDeploymentInfo = !!(
    factory &&
    factoryCalldata &&
    !isAddressEqual(factory, ZERO_ADDRESS)
  );
  if (!hasDeploymentInfo) {
    return null;
  }

  let code: `0x${string}` | undefined;
  try {
    code = await signer.getCode({ address: payer });
  } catch {
    code = undefined;
  }
  if (code && code !== "0x") {
    // Already deployed — nothing to do; proceed with the standard deposit.
    return null;
  }

  const normalizedFactory = factory.toLowerCase();
  if (!allowedFactories.some(a => a.trim().toLowerCase() === normalizedFactory)) {
    return {
      success: false,
      errorReason: Errors.ErrFactoryNotAllowed,
      errorMessage: "factory not in eip6492AllowedFactories allowlist",
      transaction: "",
      network: requirements.network,
      payer,
    };
  }

  const deployTx = await signer.sendTransaction({
    to: factory,
    data: factoryCalldata as `0x${string}`,
  });
  const deployReceipt = await signer.waitForTransactionReceipt({ hash: deployTx });
  if (deployReceipt.status !== "success") {
    return {
      success: false,
      errorReason: Errors.ErrSmartWalletDeploymentFailed,
      transaction: "",
      network: requirements.network,
      payer,
    };
  }

  return null;
}

/**
 * Selects the transfer method from requirements, falling back to payload shape.
 *
 * @param payload - Batch deposit payload.
 * @param requirements - Payment requirements for the request.
 * @returns Selected batch-settlement transfer method.
 */
function resolveDepositTransferMethod(
  payload: BatchSettlementDepositPayload,
  requirements: PaymentRequirements,
): BatchSettlementAssetTransferMethod {
  const hinted = (
    requirements.extra as { assetTransferMethod?: BatchSettlementAssetTransferMethod }
  )?.assetTransferMethod;
  if (hinted) {
    return hinted;
  }
  return payload.deposit.authorization.permit2Authorization ? "permit2" : "eip3009";
}
