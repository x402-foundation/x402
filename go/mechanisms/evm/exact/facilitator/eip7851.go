package facilitator

import (
	"regexp"
	"strings"

	"github.com/ethereum/go-ethereum/ethclient"
)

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
// (InvalidContractSignature). A revert with no data, which a delegate without isValidSignature
// produces, is detected separately by emptyRevertData. None of these says why, so the caller
// checks the payer's code.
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

var (
	emptyRevertText  = regexp.MustCompile(`(?i)execution reverted:?\s*(0x)?\s*$`)
	revertDataInText = regexp.MustCompile(`(?i)execution reverted:?\s*0x([0-9a-f]*)`)
)

// emptyRevertData reports whether a reverted call carried no revert data, which a delegate without
// isValidSignature produces. When the RPC error carries the revert data (geth code 3), the data
// decides. Otherwise the message decides: a bare "execution reverted", or "execution reverted: 0x"
// with nothing after it. A revert that carries a reason or a custom error is not empty.
func emptyRevertData(err error) bool {
	if err == nil {
		return false
	}
	if data, ok := ethclient.RevertErrorData(err); ok {
		return len(data) == 0
	}
	msg := strings.TrimSpace(err.Error())
	if m := revertDataInText.FindStringSubmatch(msg); m != nil {
		return m[1] == ""
	}
	return emptyRevertText.MatchString(msg)
}
