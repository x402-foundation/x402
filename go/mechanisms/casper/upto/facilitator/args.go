package facilitator

import (
	"errors"
	"fmt"
	"math/big"
	"regexp"

	"github.com/make-software/casper-go-sdk/v2/types"
	"github.com/make-software/casper-go-sdk/v2/types/clvalue"
	"github.com/make-software/casper-go-sdk/v2/types/key"

	"github.com/x402-foundation/x402/go/v2/mechanisms/casper/internal/chainstate"
)

// buildSettleArgs builds the runtime args of x402UptoPermit2Proxy.settle, in
// the order and CL types of the proxy's entry point. Addresses become Key
// CLValues: tag 00 is Key::Account and tag 01 is Key::Hash.
func buildSettleArgs(v *verified, settlementAmount *big.Int) (types.Args, error) {
	if v.permittedAmount == nil || v.nonce == nil || settlementAmount == nil {
		return nil, errors.New("settle args: missing amount or nonce")
	}
	keys := make(map[string]key.Key, 4)
	for name, address := range map[string][33]byte{
		"token": v.token, "owner": v.from, "to": v.to, "facilitator": v.facilitator,
	} {
		k, err := key.NewKeyFromBytes(address[:])
		if err != nil {
			return nil, fmt.Errorf("settle args: invalid %s address: %w", name, err)
		}
		keys[name] = k
	}

	args := types.Args{}
	args.AddArgument("token", clvalue.NewCLKey(keys["token"])).
		AddArgument("amount", *clvalue.NewCLUInt256(v.permittedAmount)).
		AddArgument("nonce", *clvalue.NewCLUInt256(v.nonce)).
		AddArgument("deadline", *clvalue.NewCLUInt64(v.deadline)).
		AddArgument("owner", clvalue.NewCLKey(keys["owner"])).
		AddArgument("public_key", clvalue.NewCLPublicKey(v.publicKey)).
		AddArgument("signature", chainstate.CLListU8(v.signature[:])).
		AddArgument("settlement_amount", *clvalue.NewCLUInt256(settlementAmount)).
		AddArgument("to", clvalue.NewCLKey(keys["to"])).
		AddArgument("facilitator", clvalue.NewCLKey(keys["facilitator"])).
		AddArgument("valid_after", *clvalue.NewCLUInt64(v.validAfter))
	return args, nil
}

// userErrorPattern matches casper-types' Display of ApiError::User.
var userErrorPattern = regexp.MustCompile(`User error: (\d+)\b`)

// revertReasons maps proxy (4023x), Permit2 (4050x and 21001 paused) and CEP-18
// (6000x) user errors to error reasons, per spec §On-Chain Reverts.
var revertReasons = map[string]string{
	"40230": ErrInvalidPayload,
	"40231": ErrSettlementExceedsAmount,
	"40232": ErrFacilitatorMismatch,
	"40233": ErrPermit2NotYetValid,
	"40500": ErrPermit2DeadlineExpired,
	"40501": ErrPermit2InvalidSignature,
	"40502": ErrPermit2InvalidSignature,
	"40503": ErrPermit2InvalidNonce,
	"40507": ErrSettlementExceedsAmount,
	"21001": ErrPermit2Paused,
	"60001": ErrInsufficientFunds,
	"60002": ErrPermit2AllowanceRequired,
	"60003": ErrSelfPayment,
}

// revertReason returns the reason for a user error listed in spec
// §On-Chain Reverts; listed is false for any other execution failure.
func revertReason(errorMessage string) (reason string, listed bool) {
	if m := userErrorPattern.FindStringSubmatch(errorMessage); m != nil {
		reason, listed = revertReasons[m[1]]
	}
	return reason, listed
}

// mapRevert maps an executed transaction's error message to an error reason.
// Any failure other than a listed user error is invalid_transaction_state.
func mapRevert(errorMessage string) string {
	if reason, ok := revertReason(errorMessage); ok {
		return reason
	}
	return ErrInvalidTransactionState
}
