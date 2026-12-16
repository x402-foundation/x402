import {
  PaymentPayload,
  PaymentRequirements,
  FacilitatorContext,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import { InMemoryPendingSettlementStore, PendingSettlementStore } from "@x402/core/facilitator";
import { getAddress, hashTypedData, Hex } from "viem";
import { authorizationTypes } from "../../constants";
import { FacilitatorEvmSigner } from "../../signer";
import { startAssetContractCheck } from "../../assetCache";
import { getEvmChainId } from "../../utils";
import { ExactEIP3009Payload, isUint256DecimalString } from "../../types";
import * as Errors from "./errors";
import { resolveDataSuffix } from "../../shared/extensions";
import { isContractRevert } from "../../shared/revert";
import { emptyRevertData, isEip7851Code, isSignatureClassRevert } from "./eip7851";
import {
  verifyHashSignatureWithCode,
  classifyErc6492Payer,
  isPlainNonCanonicalEcdsaSignature,
  payerCodeLookupFailureMessage,
  Erc6492Classification,
} from "../../shared/verifySignature";
import {
  diagnoseEip3009SimulationFailure,
  executeTransferWithAuthorization,
  facilitatorCannotCoverTransferGas,
  parseEip3009TransferError,
  simulateEip3009TransferResult,
  verifyEip3009TransferEvent,
} from "./eip3009-utils";
import {
  waitAndReturnSettleResponse,
  withPendingSettlementStore,
} from "../../shared/settleReceipt";

export interface VerifyEIP3009Options {
  /** Run onchain simulation. Defaults to true. */
  simulate?: boolean;
}

export interface EIP3009FacilitatorConfig {
  /**
   * Allowlist of factory contract addresses (hex strings, case-insensitive) that the facilitator
   * will call when deploying an undeployed smart wallet via ERC-6492.
   *
   * A non-empty list enables ERC-4337 smart wallet deployment via EIP-6492. Facilitators must
   * explicitly list every factory they trust to prevent arbitrary transaction injection via
   * attacker-controlled ERC-6492 signature wrappers. An empty or omitted list denies all factory
   * deployment calls.
   *
   * @default []
   */
  eip6492AllowedFactories?: string[];
  /**
   * If enabled, simulates transaction before settling. Defaults to false, ie only simulate during verify.
   *
   * @default false
   */
  simulateInSettle?: boolean;
}

/**
 * Verifies an EIP-3009 payment payload.
 *
 * @param signer - The facilitator signer for contract reads
 * @param payload - The payment payload to verify
 * @param requirements - The payment requirements
 * @param eip3009Payload - The EIP-3009 specific payload
 * @param options - Optional verification options
 * @param allowedFactories - Allowlisted ERC-6492 factory addresses; a counterfactual payment whose
 *   factory is not in this list is rejected here so verify mirrors settle's policy gate.
 * @returns Promise resolving to the verification response. On success it also returns the ERC-6492
 *   classification, so settle can reuse the payer code lookup instead of issuing a second
 *   eth_getCode for the same address.
 */
export async function verifyEIP3009(
  signer: FacilitatorEvmSigner,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  eip3009Payload: ExactEIP3009Payload,
  options?: VerifyEIP3009Options,
  allowedFactories: string[] = [],
): Promise<{ response: VerifyResponse; classification?: Erc6492Classification }> {
  const payer = eip3009Payload.authorization.from;
  let eip6492Deployment:
    | { factoryAddress: `0x${string}`; factoryCalldata: `0x${string}` }
    | undefined;

  // Verify scheme matches
  if (payload.accepted.scheme !== "exact" || requirements.scheme !== "exact") {
    return {
      response: {
        isValid: false,
        invalidReason: Errors.ErrInvalidScheme,
        payer,
      },
    };
  }

  // Get chain configuration
  if (!requirements.extra?.name || !requirements.extra?.version) {
    return {
      response: {
        isValid: false,
        invalidReason: Errors.ErrMissingEip712Domain,
        payer,
      },
    };
  }

  const { name, version } = requirements.extra as { name: string; version: string };
  const erc20Address = getAddress(requirements.asset);

  // Verify network matches
  if (payload.accepted.network !== requirements.network) {
    return {
      response: {
        isValid: false,
        invalidReason: Errors.ErrNetworkMismatch,
        payer,
      },
    };
  }

  // Build typed data for signature verification
  const permitTypedData = {
    types: authorizationTypes,
    primaryType: "TransferWithAuthorization" as const,
    domain: {
      name,
      version,
      chainId: getEvmChainId(requirements.network),
      verifyingContract: erc20Address,
    },
    message: {
      from: eip3009Payload.authorization.from,
      to: eip3009Payload.authorization.to,
      value: BigInt(eip3009Payload.authorization.value),
      validAfter: BigInt(eip3009Payload.authorization.validAfter),
      validBefore: BigInt(eip3009Payload.authorization.validBefore),
      nonce: eip3009Payload.authorization.nonce,
    },
  };

  const signature = eip3009Payload.signature!;

  // Run the asset-contract check concurrently with signature classification.
  const assetCheck = startAssetContractCheck(signer, requirements.network, requirements.asset);

  // Classify the payer: fetch code once, parse ERC-6492 wrapper, determine counterfactual.
  // Using classifyErc6492Payer avoids duplicating this block across eip3009.ts / v1/scheme.ts.
  const classification = await classifyErc6492Payer(signer, signature, payer);
  const {
    isCounterfactual,
    innerSignature,
    eip6492Deployment: classification6492,
    payerCode,
    codeLookupError,
  } = classification;

  // A failed eth_getCode is not an invalid signature. Go and Python report the same
  // lookup failure as failed_to_verify_signature so callers can retry instead of re-signing.
  if (codeLookupError !== undefined) {
    const invalidMessage = payerCodeLookupFailureMessage(codeLookupError);
    return {
      response: {
        isValid: false,
        invalidReason: Errors.ErrFailedToVerifySignature,
        invalidMessage,
        payer,
      },
      classification,
    };
  }

  if (isPlainNonCanonicalEcdsaSignature(signature, classification.isDeployedAtPayer)) {
    return {
      response: {
        isValid: false,
        invalidReason: Errors.ErrInvalidSignatureS,
        payer,
      },
      classification,
    };
  }

  if (classification6492) {
    eip6492Deployment = classification6492;
  }

  if (isCounterfactual) {
    // Counterfactual deposits are deployed by settle via the factory, which is gated by the
    // allowlist. Enforce the same gate here so verify does not return isValid:true for a payment
    // that settle will reject with ErrFactoryNotAllowed (verify must predict settle).
    const factory = classification6492?.factoryAddress;
    const factoryAllowed =
      !!factory && allowedFactories.some(a => a.trim().toLowerCase() === factory.toLowerCase());
    if (!factoryAllowed) {
      return {
        response: {
          isValid: false,
          invalidReason: Errors.ErrFactoryNotAllowed,
          payer,
        },
        classification,
      };
    }
  }

  if (!isCounterfactual) {
    // For deployed addresses (plain EOA, smart contract, 7702 EOA): verify the
    // signature using a strict primitive that mirrors on-chain SignatureChecker
    // semantics — ecrecover when no code, strict EIP-1271 when code is present.
    // No ECDSA fallback for code addresses; that fallback causes pre-verify to
    // accept sigs the on-chain token rejects (empirically confirmed on Base Sepolia).
    // Reuse the bytecode classifyErc6492Payer already fetched. A second eth_getCode here
    // can fail independently and get reported as an invalid signature, or succeed after
    // the first lookup failed and check a payment we already declined.
    let isValid = false;
    try {
      const digest = hashTypedData(permitTypedData);
      isValid = await verifyHashSignatureWithCode(
        signer,
        eip3009Payload.authorization.from,
        payerCode,
        digest,
        innerSignature,
      );
    } catch {
      isValid = false;
    }
    if (!isValid) {
      // For a payer with code this is the account's own ERC-1271 answer. When the payer carries
      // the EIP-7851 marker (0xef0101 || delegate), the legacy key no longer authorizes it, and
      // signing again with that key does not help, so say so instead of invalid signature.
      return {
        response: {
          isValid: false,
          invalidReason: isEip7851Code(payerCode)
            ? Errors.ErrPayerEcdsaDisabled
            : Errors.ErrInvalidSignature,
          payer,
        },
        classification,
      };
    }
  }
  // Counterfactual: skip pre-verify and defer to on-chain simulation/settle which
  // deploys the factory first then atomically validates the signature.

  // Verify payment recipient matches
  if (getAddress(eip3009Payload.authorization.to) !== getAddress(requirements.payTo)) {
    return {
      response: {
        isValid: false,
        invalidReason: Errors.ErrRecipientMismatch,
        payer,
      },
      classification,
    };
  }

  // Verify validBefore is in the future (with 6 second buffer for block time)
  const now = Math.floor(Date.now() / 1000);
  if (BigInt(eip3009Payload.authorization.validBefore) < BigInt(now + 6)) {
    return {
      response: {
        isValid: false,
        invalidReason: Errors.ErrValidBeforeExpired,
        payer,
      },
      classification,
    };
  }

  // Verify validAfter is not in the future
  if (BigInt(eip3009Payload.authorization.validAfter) > BigInt(now)) {
    return {
      response: {
        isValid: false,
        invalidReason: Errors.ErrValidAfterInFuture,
        payer,
      },
      classification,
    };
  }

  if (!isUint256DecimalString(requirements.amount)) {
    return {
      response: {
        isValid: false,
        invalidReason: Errors.ErrInvalidRequiredAmount,
        payer,
      },
      classification,
    };
  }
  if (BigInt(eip3009Payload.authorization.value) !== BigInt(requirements.amount)) {
    return {
      response: {
        isValid: false,
        invalidReason: Errors.ErrAuthorizationValueMismatch,
        payer,
      },
      classification,
    };
  }

  // Reject payments whose asset is an EOA — eth_call on an EOA silently returns
  // empty data without reverting, so simulation would pass but no Transfer event
  // would be emitted, producing a silent no-op settlement.
  const assetReason = await assetCheck.await();
  if (assetReason) {
    return {
      response: { isValid: false, invalidReason: assetReason, payer },
      classification,
    };
  }

  // Transaction simulation
  if (options?.simulate !== false) {
    const { ok, error: simError } = await simulateEip3009TransferResult(
      signer,
      erc20Address,
      eip3009Payload,
      eip6492Deployment,
    );
    if (!ok) {
      const reverted = isContractRevert(simError);
      const mapped = reverted ? parseEip3009TransferError(simError) : undefined;
      let response: VerifyResponse;
      if (mapped && mapped !== Errors.ErrTransactionFailed) {
        response = { isValid: false, invalidReason: mapped, payer };
      } else if (reverted || !simError) {
        // Probe unclassified failures only when the node answered, not after transport errors.
        response = await diagnoseEip3009SimulationFailure(
          signer,
          erc20Address,
          eip3009Payload,
          requirements,
          requirements.amount,
        );
      } else {
        response = { isValid: false, invalidReason: Errors.ErrEip3009SimulationFailed, payer };
      }
      // A signature-class revert, or a revert with no data, from a payer whose code is the
      // EIP-7851 marker is not a bad signature: the legacy key recovers off chain, but ecrecover
      // returns nothing for the account on chain. Report it distinctly. The code is the one
      // classification read. Any other revert (balance, used nonce, expiry, paused token) keeps
      // its own reason.
      //
      // Reaching the simulation means the account's own ERC-1271 check accepted the presented
      // signature (a payer with code whose check fails returns above). The delegate is then not
      // refusing it: an ECDSA only token never asks the account and rejects through ecrecover.
      // That is a scheme limitation, not a signature made with the disabled key.
      if (
        reverted &&
        isEip7851Code(payerCode) &&
        (response.invalidReason === Errors.ErrInvalidSignature ||
          isSignatureClassRevert(simError) ||
          emptyRevertData(simError))
      ) {
        response = { ...response, invalidReason: Errors.ErrPayerValidatedSchemeNoErc1271 };
      }
      // Carry the raw revert text so the concrete reason survives the mapping to a code.
      const rawMessage =
        simError instanceof Error ? simError.message : simError ? String(simError) : undefined;
      return {
        response: rawMessage ? { ...response, invalidMessage: rawMessage } : response,
        classification,
      };
    }
  }

  return {
    response: {
      isValid: true,
      invalidReason: undefined,
      payer,
    },
    classification,
  };
}

/**
 * Waits for the broadcast transaction's receipt (and, when logs are present,
 * verifies its Transfer event), shared by both the normal broadcast path and
 * the pending-settlement reconciliation path in {@link settleEIP3009}.
 * Delegates `PendingSettlementStore` bookkeeping to
 * {@link withPendingSettlementStore}: only a `settlement_pending` outcome
 * (a receipt-wait failure, or a confirmed receipt whose logs couldn't be
 * parsed) is recorded; a confirmed receipt with a mismatched Transfer event
 * is terminal and clears the entry instead.
 *
 * @param signer - The facilitator signer for the receipt wait
 * @param store - Pending-settlement store keyed by the EIP-3009 signature
 * @param pendingKey - The EIP-3009 signature used as the store key
 * @param tx - The broadcast transaction hash to await
 * @param network - The network the transaction was broadcast to
 * @param payer - The payer address
 * @param asset - The ERC-20 asset address (checksummed)
 * @param auth - The authorization fields used to validate the Transfer event
 * @param auth.from - Authorization sender
 * @param auth.to - Authorization recipient
 * @param auth.value - Authorization value (atomic units)
 * @returns Promise resolving to the settlement response
 */
async function awaitEIP3009Settlement(
  signer: FacilitatorEvmSigner,
  store: PendingSettlementStore,
  pendingKey: string,
  tx: `0x${string}`,
  network: PaymentRequirements["network"],
  payer: string,
  asset: `0x${string}`,
  auth: { from: string; to: string; value: string },
): Promise<SettleResponse> {
  return withPendingSettlementStore(
    store,
    pendingKey,
    () =>
      waitAndReturnSettleResponse(signer, tx, network, payer, {
        failedStatusReason: Errors.ErrTransactionFailed,
        validateReceipt: receipt => {
          if (
            receipt.logs != null &&
            !verifyEip3009TransferEvent(receipt.logs, asset, {
              from: getAddress(auth.from),
              to: getAddress(auth.to),
              value: BigInt(auth.value),
            })
          ) {
            return {
              success: false,
              errorReason: Errors.ErrTransferEventMismatch,
              transaction: tx,
              network,
              payer,
            };
          }
          return undefined;
        },
      }),
    Errors.ErrTransactionFailed,
  );
}

/**
 * Settles an EIP-3009 payment by executing transferWithAuthorization.
 *
 * @param signer - The facilitator signer for contract writes
 * @param payload - The payment payload to settle
 * @param requirements - The payment requirements
 * @param eip3009Payload - The EIP-3009 specific payload
 * @param config - Facilitator configuration
 * @param context - Optional facilitator context for extension capabilities
 * @param store - Pending-settlement store. A prior settle attempt for this exact
 *   payload that broadcast a transaction whose receipt wait failed
 *   (settlement_pending) is reconciled against here instead of re-verifying and
 *   re-broadcasting. Defaults to a fresh in-memory store when omitted (no
 *   cross-call sharing).
 * @returns Promise resolving to settlement response
 */
export async function settleEIP3009(
  signer: FacilitatorEvmSigner,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  eip3009Payload: ExactEIP3009Payload,
  config: EIP3009FacilitatorConfig,
  context?: FacilitatorContext,
  store: PendingSettlementStore = new InMemoryPendingSettlementStore(),
): Promise<SettleResponse> {
  const payer = eip3009Payload.authorization.from;
  const signature = eip3009Payload.signature;

  // Fast path: a prior settle attempt for this exact payload already broadcast
  // a transaction whose receipt wait failed (settlement_pending). The resource
  // server's single automatic retry resends the identical payload, so check the
  // pending-settlement store before re-verifying/re-broadcasting — reconcile
  // against the already-broadcast transaction instead of creating a second one.
  if (signature) {
    const cachedTx = await store.get(signature);
    if (cachedTx) {
      // Remove before reconciling (rather than after) so a concurrent retry
      // of the same payload misses here instead of also reconciling: it
      // falls through to the normal broadcast path, which independently
      // rejects it as an on-chain replay (nonce already consumed).
      await store.delete(signature);
      return awaitEIP3009Settlement(
        signer,
        store,
        signature,
        cachedTx as `0x${string}`,
        payload.accepted.network,
        payer,
        getAddress(requirements.asset),
        eip3009Payload.authorization,
      );
    }
  }

  // Re-verify before settling
  const { response: valid, classification } = await verifyEIP3009(
    signer,
    payload,
    requirements,
    eip3009Payload,
    { simulate: config.simulateInSettle ?? false },
    config.eip6492AllowedFactories ?? [],
  );
  if (!valid.isValid) {
    return {
      success: false,
      network: payload.accepted.network,
      transaction: "",
      errorReason: valid.invalidReason ?? Errors.ErrInvalidScheme,
      errorMessage: valid.invalidMessage,
      payer,
    };
  }

  if (!classification) {
    return {
      success: false,
      errorReason: Errors.ErrFailedToParseSignature,
      transaction: "",
      network: payload.accepted.network,
      payer,
    };
  }

  // When the original signature was ERC-6492 wrapped (deployed wallet), use the
  // extracted inner signature for the on-chain transferWithAuthorization call.
  // FiatTokenV2_2's isValidSignature on the deployed contract expects the compact inner signature
  const settlePayload =
    classification.innerSignature && classification.innerSignature !== signature
      ? { ...eip3009Payload, signature: classification.innerSignature }
      : eip3009Payload;

  const asset = getAddress(requirements.asset);
  // Set while the transfer is being sent, so the catch below only re-checks that call's errors.
  let sendingTransfer = false;
  // Hoisted so the catch below can price the exact calldata that was broadcast.
  let dataSuffix: Hex | undefined;

  try {
    const deployment = classification.eip6492Deployment;
    if (deployment) {
      // isDeployedAtPayer comes from the eth_getCode the verify above already issued for this payer.
      // Both reads happen before any deploy transaction, so reusing it does not reintroduce the
      // post-deploy re-read that races RPC state propagation across replicas.
      if (!classification.isDeployedAtPayer) {
        const { factoryAddress, factoryCalldata } = deployment;
        const normalizedFactory = factoryAddress.toLowerCase();
        const isAllowed = (config.eip6492AllowedFactories ?? []).some(
          allowed => allowed.toLowerCase() === normalizedFactory,
        );
        if (!isAllowed) {
          return {
            success: false,
            errorReason: Errors.ErrFactoryNotAllowed,
            transaction: "",
            network: payload.accepted.network,
            payer,
          };
        }

        // Wallet not deployed - attempt deployment
        const deployTx = await signer.sendTransaction({
          to: factoryAddress as Hex,
          data: factoryCalldata as Hex,
        });

        // Wait for deployment and check whether it actually succeeded.
        // A reverted factory tx would silently proceed without this check, misclassifying
        // the downstream transfer failure as an invalid-signature error.
        const deployReceipt = await signer.waitForTransactionReceipt({ hash: deployTx });
        if (deployReceipt.status !== "success") {
          return {
            success: false,
            errorReason: Errors.ErrSmartWalletDeploymentFailed,
            transaction: "",
            network: payload.accepted.network,
            payer,
          };
        }

        // Do NOT re-simulate the transfer here. The single authoritative pre-check is the
        // atomic Multicall3 deploy+transfer simulation that runs in verify (one eth_call,
        // state carried across both sub-calls). A second standalone eth_call after the real
        // deploy tx is unreliable — the read can race the deploy's state propagation across
        // load-balanced RPC nodes — and was producing false `eip6492_deployed_inner_wallet_
        // signature_unsupported` rejections for valid wallets (e.g. Coinbase Smart Wallet).
        // The on-chain transferWithAuthorization below is itself the definitive signature
        // check (the token routes to the wallet's isValidSignature); a genuinely
        // unsupported inner signature reverts there and is classified by the catch block.
      }
    }

    dataSuffix = await resolveDataSuffix(context, {
      paymentPayload: payload,
      paymentRequirements: requirements,
    });

    sendingTransfer = true;
    const tx = await executeTransferWithAuthorization(signer, asset, settlePayload, dataSuffix);
    sendingTransfer = false;

    // Receipt status only proves the tx did not revert.
    // When logs are present, require the expected ERC-20 Transfer event.
    if (signature) {
      return await awaitEIP3009Settlement(
        signer,
        store,
        signature,
        tx,
        payload.accepted.network,
        payer,
        asset,
        eip3009Payload.authorization,
      );
    }
    return await waitAndReturnSettleResponse(signer, tx, payload.accepted.network, payer, {
      failedStatusReason: Errors.ErrTransactionFailed,
      validateReceipt: receipt => {
        if (
          receipt.logs != null &&
          !verifyEip3009TransferEvent(receipt.logs, asset, {
            from: getAddress(eip3009Payload.authorization.from),
            to: getAddress(eip3009Payload.authorization.to),
            value: BigInt(eip3009Payload.authorization.value),
          })
        ) {
          return {
            success: false,
            errorReason: Errors.ErrTransferEventMismatch,
            transaction: tx,
            network: payload.accepted.network,
            payer,
          };
        }
        return undefined;
      },
    });
  } catch (error) {
    let errorReason = parseEip3009TransferError(error);
    // The token reports an ERC-1271 isValidSignature call that ran out of gas as an invalid
    // signature. Gas estimation for the broadcast can be capped below what the payer's check
    // needs, for example by the sender's native balance, while an eth_call is not.
    if (sendingTransfer && errorReason === Errors.ErrInvalidSignature) {
      if (await facilitatorCannotCoverTransferGas(signer, asset, settlePayload, dataSuffix)) {
        // The signer can read the relayer balance, and it is below what the transfer needs.
        errorReason = Errors.ErrFacilitatorInsufficientBalance;
      } else {
        // No proven shortfall. If the same transfer still simulates, the signature is valid
        // and the failure belongs to the transaction.
        const { ok } = await simulateEip3009TransferResult(signer, asset, settlePayload);
        if (ok) {
          errorReason = Errors.ErrTransactionFailed;
        }
      }
    }
    // Runs after the gas re-check above, so a signature check that ran out of gas keeps its
    // transaction failure reason.
    // Same mapping as verify, for the window where verify passed and the payer's code changed
    // before settle: a signature-class failure from a payer that now carries the EIP-7851 marker
    // (0xef0101 || delegate) is reported distinctly. A failed code read keeps the mapped reason.
    if (errorReason === Errors.ErrInvalidSignature || isSignatureClassRevert(error)) {
      try {
        const payerCode = await signer.getCode({
          address: getAddress(eip3009Payload.authorization.from),
        });
        if (isEip7851Code(payerCode)) {
          // Split by the account's own ERC-1271 answer for the presented signature, as verify
          // does: accepted means the delegate is not refusing it, so a token that rejects
          // through ecrecover is a scheme limitation; rejected or a reverted call is ECDSA
          // disabled. A failed check counts as not accepted.
          let accountAccepts = false;
          try {
            accountAccepts = await verifyHashSignatureWithCode(
              signer,
              getAddress(eip3009Payload.authorization.from),
              payerCode,
              hashTypedData({
                types: authorizationTypes,
                primaryType: "TransferWithAuthorization" as const,
                domain: {
                  name: (requirements.extra?.name as string | undefined) ?? "",
                  version: (requirements.extra?.version as string | undefined) ?? "",
                  chainId: getEvmChainId(requirements.network),
                  verifyingContract: getAddress(requirements.asset),
                },
                message: {
                  from: getAddress(eip3009Payload.authorization.from),
                  to: getAddress(eip3009Payload.authorization.to),
                  value: BigInt(eip3009Payload.authorization.value),
                  validAfter: BigInt(eip3009Payload.authorization.validAfter),
                  validBefore: BigInt(eip3009Payload.authorization.validBefore),
                  nonce: eip3009Payload.authorization.nonce,
                },
              }),
              (settlePayload.signature ?? signature) as Hex,
            );
          } catch {
            accountAccepts = false;
          }
          errorReason = accountAccepts
            ? Errors.ErrPayerValidatedSchemeNoErc1271
            : Errors.ErrPayerEcdsaDisabled;
        }
      } catch {
        // keep the mapped reason
      }
    }
    // Preserve the raw revert text alongside the mapped code. The mapper collapses many
    // distinct on-chain reverts into a single reason (e.g. ErrInvalidSignature), so without
    // the original message the true cause is invisible to callers/operators.
    return {
      success: false,
      errorReason,
      errorMessage: error instanceof Error ? error.message : String(error),
      transaction: "",
      network: payload.accepted.network,
      payer,
    };
  }
}
