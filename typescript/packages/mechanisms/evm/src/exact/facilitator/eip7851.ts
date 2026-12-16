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
