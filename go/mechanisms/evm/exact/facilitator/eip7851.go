package facilitator

import "strings"

// isEIP7851Code reports whether code is the EIP-7851 marker 0xef0101 || delegate: 23 bytes, an
// account whose ECDSA key is disabled. EIP-8151 makes ecrecover return empty output for it, so a
// signature by the account's legacy key can recover to it off chain and still be rejected on chain.
//
// The EIP-7702 delegation designator is 0xef0100 || delegate. An 0xef0100 account keeps its ECDSA
// key, so it is never reported here, even when its delegate refuses the signature.
func isEIP7851Code(code []byte) bool {
	return len(code) == 23 && code[0] == 0xef && code[1] == 0x01 && code[2] == 0x01
}

// isSignatureClassRevert reports whether a reverted EIP-3009 transfer failed its signature check.
// Besides the texts parseEIP3009TransferError maps to ErrInvalidSignature, it covers the custom
// errors of OpenZeppelin ECDSA (ECDSAInvalidSignature) and Permit2 style checks
// (InvalidContractSignature), and a revert with no data, which a delegate without isValidSignature
// produces. None of these says why, so the caller checks the payer's code.
func isSignatureClassRevert(err error) bool {
	if err == nil {
		return false
	}
	if parseEIP3009TransferError(err) == ErrInvalidSignature {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "ECDSAInvalidSignature") ||
		strings.Contains(msg, "InvalidContractSignature") ||
		strings.Contains(msg, "InvalidSignature")
}
