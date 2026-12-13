import { PaymentRequirements, VerifyResponse } from "@x402/core/types";
import {
  encodeFunctionData,
  getAddress,
  Hex,
  isAddressEqual,
  parseErc6492Signature,
  parseEventLogs,
  parseSignature,
  type Log,
} from "viem";
import { eip3009ABI } from "../../constants";
import { multicall, ContractCall, RawContractCall } from "../../multicall";
import { FacilitatorEvmSigner } from "../../signer";
import { appendDataSuffix } from "../../shared/extensions";
import { ExactEIP3009Payload } from "../../types";
import * as Errors from "./errors";

const erc20TransferEventAbi = [
  {
    type: "event",
    name: "Transfer",
    anonymous: false,
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
] as const;

export interface Eip6492Deployment {
  factoryAddress: `0x${string}`;
  factoryCalldata: `0x${string}`;
}

/**
 * Outcome of a transfer simulation. `error` is populated only when the underlying `eth_call`
 * threw (revert or transport), letting callers distinguish a contract revert from an RPC failure.
 */
export interface SimulateEip3009Result {
  ok: boolean;
  error?: unknown;
}

/**
 * Simulates transferWithAuthorization via eth_call.
 * Returns true if simulation succeeded, false if it failed.
 *
 * @param signer - EVM signer for contract reads
 * @param erc20Address - ERC-20 token contract address
 * @param payload - EIP-3009 transfer authorization payload
 * @param eip6492Deployment - Optional EIP-6492 factory info for undeployed smart wallets
 *
 * @returns true if simulation succeeded, false if it failed
 */
export async function simulateEip3009Transfer(
  signer: FacilitatorEvmSigner,
  erc20Address: `0x${string}`,
  payload: ExactEIP3009Payload,
  eip6492Deployment?: Eip6492Deployment,
): Promise<boolean> {
  return (await simulateEip3009TransferResult(signer, erc20Address, payload, eip6492Deployment)).ok;
}

/**
 * Like {@link simulateEip3009Transfer} but returns the thrown error (if any) alongside the
 * boolean outcome, so callers can tell a contract revert apart from a transport/RPC failure.
 *
 * @param signer - EVM signer for contract reads
 * @param erc20Address - ERC-20 token contract address
 * @param payload - EIP-3009 transfer authorization payload
 * @param eip6492Deployment - Optional EIP-6492 factory info for undeployed smart wallets
 * @returns The simulation outcome and, on failure via a thrown error, that error.
 */
export async function simulateEip3009TransferResult(
  signer: FacilitatorEvmSigner,
  erc20Address: `0x${string}`,
  payload: ExactEIP3009Payload,
  eip6492Deployment?: Eip6492Deployment,
): Promise<SimulateEip3009Result> {
  const auth = payload.authorization;
  const transferArgs = [
    getAddress(auth.from),
    getAddress(auth.to),
    BigInt(auth.value),
    BigInt(auth.validAfter),
    BigInt(auth.validBefore),
    auth.nonce,
  ] as const;

  if (eip6492Deployment) {
    const { signature: innerSignature } = parseErc6492Signature(payload.signature!);
    const transferCalldata = encodeFunctionData({
      abi: eip3009ABI,
      functionName: "transferWithAuthorization",
      args: [...transferArgs, innerSignature],
    });

    try {
      const results = await multicall(signer.readContract.bind(signer), [
        {
          address: getAddress(eip6492Deployment.factoryAddress),
          callData: eip6492Deployment.factoryCalldata,
        } satisfies RawContractCall,
        {
          address: erc20Address,
          callData: transferCalldata,
        } satisfies RawContractCall,
      ]);

      return { ok: results[1]?.status === "success" };
    } catch (error) {
      return { ok: false, error };
    }
  }

  const sig = payload.signature!;
  const sigLength = sig.startsWith("0x") ? sig.length - 2 : sig.length;
  const isECDSA = sigLength === 130;

  try {
    if (isECDSA) {
      const parsedSig = parseSignature(sig);
      await signer.readContract({
        address: erc20Address,
        abi: eip3009ABI,
        functionName: "transferWithAuthorization",
        args: [
          ...transferArgs,
          parsedSig.v !== undefined ? Number(parsedSig.v) : parsedSig.yParity + 27,
          parsedSig.r,
          parsedSig.s,
        ],
      });
    } else {
      await signer.readContract({
        address: erc20Address,
        abi: eip3009ABI,
        functionName: "transferWithAuthorization",
        args: [...transferArgs, sig],
      });
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * After simulation fails, runs a single diagnostic multicall to determine the most specific error reason.
 * Checks balanceOf, name, version and authorizationState in one RPC round-trip.
 *
 * @param signer - EVM signer used for the payment
 * @param erc20Address - Address of the ERC-20 token contract
 * @param payload - The EIP-3009 transfer authorization payload
 * @param requirements - Payment requirements to validate against
 * @param amountRequired - Required amount for the payment (balance check)
 *
 * @returns Promise resolving to the verification result with validity and optional invalid reason
 */
export async function diagnoseEip3009SimulationFailure(
  signer: FacilitatorEvmSigner,
  erc20Address: `0x${string}`,
  payload: ExactEIP3009Payload,
  requirements: PaymentRequirements,
  amountRequired: string,
): Promise<VerifyResponse> {
  const payer = payload.authorization.from;

  const diagnosticCalls: ContractCall[] = [
    {
      address: erc20Address,
      abi: eip3009ABI,
      functionName: "balanceOf",
      args: [payload.authorization.from],
    },
    {
      address: erc20Address,
      abi: eip3009ABI,
      functionName: "name",
    },
    {
      address: erc20Address,
      abi: eip3009ABI,
      functionName: "version",
    },
    {
      address: erc20Address,
      abi: eip3009ABI,
      functionName: "authorizationState",
      args: [payload.authorization.from, payload.authorization.nonce],
    },
  ];

  try {
    const results = await multicall(signer.readContract.bind(signer), diagnosticCalls);

    const [balanceResult, nameResult, versionResult, authStateResult] = results;

    if (authStateResult.status === "failure") {
      return { isValid: false, invalidReason: Errors.ErrEip3009NotSupported, payer };
    }

    if (authStateResult.status === "success" && authStateResult.result === true) {
      return { isValid: false, invalidReason: Errors.ErrEip3009NonceAlreadyUsed, payer };
    }

    if (
      nameResult.status === "success" &&
      requirements.extra?.name &&
      nameResult.result !== requirements.extra.name
    ) {
      return { isValid: false, invalidReason: Errors.ErrEip3009TokenNameMismatch, payer };
    }

    if (
      versionResult.status === "success" &&
      requirements.extra?.version &&
      versionResult.result !== requirements.extra.version
    ) {
      return { isValid: false, invalidReason: Errors.ErrEip3009TokenVersionMismatch, payer };
    }

    if (balanceResult.status === "success") {
      const balance = balanceResult.result as bigint;
      if (balance < BigInt(amountRequired)) {
        return {
          isValid: false,
          invalidReason: Errors.ErrEip3009InsufficientBalance,
          payer,
        };
      }
    }
  } catch {
    // Diagnostic multicall failed — fall through to generic error
  }

  return { isValid: false, invalidReason: Errors.ErrEip3009SimulationFailed, payer };
}

/**
 * Verifies that the post-settle receipt contains an ERC-20 Transfer event
 * emitted by the expected token contract whose (from, to, value) matches the
 * authorization.
 *
 * @param logs - Receipt logs to search for a matching Transfer
 * @param erc20Address - The ERC-20 token contract that should have emitted the Transfer
 * @param expected - The expected Transfer arguments from the authorization
 * @param expected.from - Expected `from` of the Transfer event
 * @param expected.to - Expected `to` of the Transfer event
 * @param expected.value - Expected `value` of the Transfer event
 * @returns true when a matching Transfer log is present, false otherwise
 */
export function verifyEip3009TransferEvent(
  logs: readonly Log[],
  erc20Address: `0x${string}`,
  expected: { from: `0x${string}`; to: `0x${string}`; value: bigint },
): boolean {
  const transferLogs = parseEventLogs({
    abi: erc20TransferEventAbi,
    eventName: "Transfer",
    logs: logs.filter(log => isAddressEqual(log.address, erc20Address)),
  });
  return transferLogs.some(
    log =>
      isAddressEqual(log.args.from, expected.from) &&
      isAddressEqual(log.args.to, expected.to) &&
      log.args.value === expected.value,
  );
}

/**
 * Maps an EIP-3009 contract revert error to a specific error code.
 * Falls back to ErrTransactionFailed when the revert reason is unknown.
 *
 * @param error - The error thrown during transfer execution
 * @returns A specific error reason string
 */
export function parseEip3009TransferError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  if (/authorization.*(expired|valid before)/i.test(msg) || /AuthorizationExpired/i.test(msg)) {
    return Errors.ErrValidBeforeExpired;
  }
  if (/authorization.*not.*valid|AuthorizationNotYetValid/i.test(msg)) {
    return Errors.ErrValidAfterInFuture;
  }
  if (/authorization.*used|AuthorizationAlreadyUsed|AuthorizationUsedOrCanceled/i.test(msg)) {
    return Errors.ErrEip3009NonceAlreadyUsed;
  }
  // The node rejects the transaction at broadcast with "insufficient funds for gas * price +
  // value" when the facilitator's native balance cannot pay for gas. Checked before the payer
  // balance pattern, which this message would otherwise match. Only this explicit native-gas
  // message is mapped: "gas required exceeds allowance (N)" from eth_estimateGas can also mean
  // the node's RPC gas cap, and "insufficient funds for transfer" is not about gas, so neither
  // establishes the facilitator's balance and both keep their previous classification.
  if (/insufficient funds for gas/i.test(msg)) {
    return Errors.ErrFacilitatorInsufficientBalance;
  }
  if (/transfer.*exceeds.*balance|insufficient.*balance|ERC20InsufficientBalance/i.test(msg)) {
    return Errors.ErrEip3009InsufficientBalance;
  }
  if (/invalid.*signature|SignerMismatch|InvalidSignatureV|InvalidSignatureS/i.test(msg)) {
    return Errors.ErrInvalidSignature;
  }
  return Errors.ErrTransactionFailed;
}

type EcdsaTransferArgs = readonly [
  `0x${string}`,
  `0x${string}`,
  bigint,
  bigint,
  bigint,
  `0x${string}`,
  number,
  `0x${string}`,
  `0x${string}`,
];

type BytesTransferArgs = readonly [
  `0x${string}`,
  `0x${string}`,
  bigint,
  bigint,
  bigint,
  `0x${string}`,
  `0x${string}`,
];

type TransferAuthorizationCall =
  | { kind: "ecdsa"; args: EcdsaTransferArgs }
  | { kind: "bytes"; args: BytesTransferArgs };

/**
 * Builds the `transferWithAuthorization` arguments for the ECDSA or bytes overload.
 *
 * @param payload - EIP-3009 transfer authorization payload
 * @returns The overload and its ABI arguments
 */
function transferAuthorizationCall(payload: ExactEIP3009Payload): TransferAuthorizationCall {
  const { signature } = parseErc6492Signature(payload.signature!);
  const signatureLength = signature.startsWith("0x") ? signature.length - 2 : signature.length;
  const isECDSA = signatureLength === 130;

  const auth = payload.authorization;
  const from = getAddress(auth.from);
  const to = getAddress(auth.to);
  const value = BigInt(auth.value);
  const validAfter = BigInt(auth.validAfter);
  const validBefore = BigInt(auth.validBefore);

  if (isECDSA) {
    const parsedSig = parseSignature(signature);
    const v = parsedSig.v !== undefined ? Number(parsedSig.v) : parsedSig.yParity + 27;
    return {
      kind: "ecdsa",
      args: [from, to, value, validAfter, validBefore, auth.nonce, v, parsedSig.r, parsedSig.s],
    };
  }

  return {
    kind: "bytes",
    args: [from, to, value, validAfter, validBefore, auth.nonce, signature],
  };
}

/**
 * ABI-encodes `transferWithAuthorization`, appending `dataSuffix` when present.
 *
 * @param payload - EIP-3009 transfer authorization payload
 * @param dataSuffix - Optional hex bytes appended after the encoded call
 * @returns Calldata for an uncapped `eth_estimateGas`
 */
function encodeTransferCalldata(payload: ExactEIP3009Payload, dataSuffix?: Hex): Hex {
  const call = transferAuthorizationCall(payload);
  switch (call.kind) {
    case "ecdsa":
      return appendDataSuffix(
        encodeFunctionData({
          abi: eip3009ABI,
          functionName: "transferWithAuthorization",
          args: call.args,
        }),
        dataSuffix,
      );
    case "bytes":
      return appendDataSuffix(
        encodeFunctionData({
          abi: eip3009ABI,
          functionName: "transferWithAuthorization",
          args: call.args,
        }),
        dataSuffix,
      );
    default: {
      const unreachable: never = call;
      return unreachable;
    }
  }
}

/**
 * Maps a thrown settlement error to a reason.
 *
 * A signature-shaped revert is priced with `eth_estimateGas` that sets no fee cap,
 * then compared with the relayer balance at the fee the signer will use. Clients
 * that fill `maxFeePerGas` before estimating make the node cap gas at
 * balance / maxFeePerGas, and an ERC-1271 transfer that runs out of gas inside
 * the token's signature check reverts as an invalid signature. Those reads run
 * only after that revert. An uncapped revert keeps `invalid_exact_evm_signature`.
 *
 * @param signer - Facilitator signer that broadcast the transfer
 * @param erc20Address - ERC-20 token contract address
 * @param payload - EIP-3009 transfer authorization payload
 * @param dataSuffix - Optional hex bytes appended to the transfer calldata
 * @param error - The error thrown by the transfer
 * @returns The settlement error reason
 */
export async function eip3009SettleErrorReason(
  signer: FacilitatorEvmSigner,
  erc20Address: `0x${string}`,
  payload: ExactEIP3009Payload,
  dataSuffix: Hex | undefined,
  error: unknown,
): Promise<string> {
  const mapped = parseEip3009TransferError(error);
  if (mapped !== Errors.ErrInvalidSignature) {
    return mapped;
  }
  const shortfall = await facilitatorCannotCoverTransferGas(
    signer,
    erc20Address,
    payload,
    dataSuffix,
  );
  if (shortfall) {
    return Errors.ErrFacilitatorInsufficientBalance;
  }
  return mapped;
}

/**
 * Reports whether the relayer balance is below the uncapped transfer gas at the signer's fee.
 *
 * @param signer - Facilitator signer that would broadcast the transfer
 * @param erc20Address - ERC-20 token contract address
 * @param payload - EIP-3009 transfer authorization payload
 * @param dataSuffix - Optional hex bytes appended to the transfer calldata
 * @returns True when the uncapped estimate succeeds and the balance cannot cover it
 */
async function facilitatorCannotCoverTransferGas(
  signer: FacilitatorEvmSigner,
  erc20Address: `0x${string}`,
  payload: ExactEIP3009Payload,
  dataSuffix: Hex | undefined,
): Promise<boolean> {
  const estimateCallGas = signer.estimateCallGas;
  const getBalance = signer.getBalance;
  const estimateFeesPerGas = signer.estimateFeesPerGas;
  const relayer = signer.getAddresses()[0];
  if (!estimateCallGas || !getBalance || !estimateFeesPerGas || relayer === undefined) {
    return false;
  }

  try {
    const gas = await estimateCallGas({
      to: erc20Address,
      data: encodeTransferCalldata(payload, dataSuffix),
      account: relayer,
    });
    const [fees, balance] = await Promise.all([
      estimateFeesPerGas(),
      getBalance({ address: relayer }),
    ]);
    return balance < gas * fees.maxFeePerGas;
  } catch {
    // The uncapped call reverted, or the balance or fee read failed. Neither proves a shortfall.
    return false;
  }
}

/**
 * Executes transferWithAuthorization onchain.
 *
 * @param signer - EVM signer for contract writes
 * @param erc20Address - ERC-20 token contract address
 * @param payload - EIP-3009 transfer authorization payload
 * @param dataSuffix - Optional hex bytes to append after the ABI-encoded calldata
 *
 * @returns Transaction hash
 */
export async function executeTransferWithAuthorization(
  signer: FacilitatorEvmSigner,
  erc20Address: `0x${string}`,
  payload: ExactEIP3009Payload,
  dataSuffix?: Hex,
): Promise<Hex> {
  const call = transferAuthorizationCall(payload);
  return signer.writeContract({
    address: erc20Address,
    abi: eip3009ABI,
    functionName: "transferWithAuthorization",
    args: call.args,
    dataSuffix,
  });
}
