/**
 * EIP-7851 marker check for the exact EVM facilitator.
 */

/**
 * Returns true when `code` is the EIP-7851 marker `0xef0101 || delegate`: 23 bytes, an account
 * whose ECDSA key is disabled. EIP-8151 makes ecrecover return empty output for it, so a signature
 * by the account's legacy key can recover to it off chain and still be rejected on chain.
 *
 * The EIP-7702 delegation designator is `0xef0100 || delegate`. An `0xef0100` account keeps its
 * ECDSA key, so it is never reported here, even when its delegate refuses the signature.
 *
 * @param code - The payer's code from eth_getCode, if it was read.
 * @returns Whether the payer carries the EIP-7851 marker.
 */
export function isEip7851Code(code: string | undefined): boolean {
  if (!code) return false;
  const hex = code.toLowerCase();
  return hex.length === 2 + 46 && hex.startsWith("0xef0101");
}

/**
 * Returns true when a reverted EIP-3009 transfer failed its signature check. Besides the texts
 * parseEip3009TransferError maps to ErrInvalidSignature, it covers the custom errors of
 * OpenZeppelin ECDSA (ECDSAInvalidSignature) and Permit2 style checks (InvalidContractSignature).
 * None of these says why, so the caller checks the payer's code.
 *
 * @param error - The error the simulation threw.
 * @returns Whether the revert is signature related.
 */
export function isSignatureClassRevert(error: unknown): boolean {
  if (error === undefined || error === null) return false;
  const msg = error instanceof Error ? error.message : String(error);
  return /invalid.*signature|SignerMismatch|InvalidSignature/i.test(msg);
}

/**
 * Returns true when a reverted call carried no revert data, which a delegate without
 * isValidSignature produces. viem reports it as The contract function "..." reverted. with the
 * raw data "0x" or none, and nodes and test doubles as a bare "execution reverted". A revert
 * that carries a reason or a custom error signature is not empty.
 *
 * @param error - The error the simulation threw.
 * @returns Whether the revert carried no data.
 */
export function emptyRevertData(error: unknown): boolean {
  if (error === undefined || error === null) return false;
  let sawRevert = false;
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 10; depth++) {
    const e = current as { name?: unknown; raw?: unknown; cause?: unknown };
    if (typeof e.raw === "string") return e.raw === "" || e.raw === "0x";
    if (e.name === "ContractFunctionRevertedError") sawRevert = true;
    current = e.cause;
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (sawRevert) {
    // viem names the error ContractFunctionRevertedError and leaves raw undefined when the RPC
    // returns the revert text without data. The message then still carries the reason.
    return !/reverted with the following (reason|signature)/i.test(msg);
  }
  if (/reverted with the following (reason|signature)/i.test(msg)) return false;
  if (/execution reverted:?\s*(0x[0-9a-f]+|\S)/i.test(msg)) {
    return /execution reverted:?\s*0x(\s|$)/i.test(msg);
  }
  return /execution reverted/i.test(msg) || /\breverted\.?\s*$/im.test(msg);
}
