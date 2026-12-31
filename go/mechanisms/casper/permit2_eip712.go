package casper

import (
	"fmt"
	"math"
	"math/big"
	"regexp"
	"strconv"

	eip712 "github.com/casper-ecosystem/casper-eip-712/go"
)

// UptoPermit2Types defines the PermitWitnessTransferFrom typed data signed by
// the payer for the upto scheme.
var UptoPermit2Types = eip712.TypeDefinitions{
	"PermitWitnessTransferFrom": {
		{Name: "permitted", Type: "TokenPermissions"},
		{Name: "spender", Type: "address"},
		{Name: "nonce", Type: "uint256"},
		{Name: "deadline", Type: "uint256"},
		{Name: "witness", Type: "Witness"},
	},
	"TokenPermissions": {
		{Name: "token", Type: "address"},
		{Name: "amount", Type: "uint256"},
	},
	"Witness": {
		{Name: "to", Type: "address"},
		{Name: "facilitator", Type: "address"},
		{Name: "validAfter", Type: "uint256"},
	},
}

// UptoPermit2Digest computes the EIP-712 digest of a Permit2
// PermitWitnessTransferFrom authorization under the Permit2 domain for the
// given network. The From field is not part of the digest.
func UptoPermit2Digest(network string, permit2Package [32]byte, auth UptoPermit2Authorization) ([32]byte, error) {
	amount, err := ParseCanonicalU256(auth.Permitted.Amount)
	if err != nil {
		return [32]byte{}, fmt.Errorf("invalid permitted.amount: %w", err)
	}
	nonce, err := ParseCanonicalU256(auth.Nonce)
	if err != nil {
		return [32]byte{}, fmt.Errorf("invalid nonce: %w", err)
	}
	deadline, err := ParseCanonicalU64(auth.Deadline)
	if err != nil {
		return [32]byte{}, fmt.Errorf("invalid deadline: %w", err)
	}
	validAfter, err := ParseCanonicalU64(auth.Witness.ValidAfter)
	if err != nil {
		return [32]byte{}, fmt.Errorf("invalid witness.validAfter: %w", err)
	}
	token, err := eip712.NewAddressFromHex("0x" + auth.Permitted.Token)
	if err != nil {
		return [32]byte{}, fmt.Errorf("invalid permitted.token: %w", err)
	}
	spender, err := eip712.NewAddressFromHex("0x" + auth.Spender)
	if err != nil {
		return [32]byte{}, fmt.Errorf("invalid spender: %w", err)
	}
	to, err := eip712.NewAddressFromHex("0x" + auth.Witness.To)
	if err != nil {
		return [32]byte{}, fmt.Errorf("invalid witness.to: %w", err)
	}
	facilitator, err := eip712.NewAddressFromHex("0x" + auth.Witness.Facilitator)
	if err != nil {
		return [32]byte{}, fmt.Errorf("invalid witness.facilitator: %w", err)
	}

	msg := map[string]interface{}{
		"permitted": map[string]interface{}{
			"token":  token,
			"amount": amount,
		},
		"spender":  spender,
		"nonce":    nonce,
		"deadline": new(big.Int).SetUint64(deadline),
		"witness": map[string]interface{}{
			"to":          to,
			"facilitator": facilitator,
			"validAfter":  new(big.Int).SetUint64(validAfter),
		},
	}

	domain := eip712.BuildDomain("Permit2", "1", network, permit2Package)
	return eip712.HashTypedData(
		domain,
		UptoPermit2Types,
		"PermitWitnessTransferFrom",
		msg,
		&eip712.TypedDataOptions{DomainTypes: eip712.CasperDomainTypes},
	)
}

var canonicalDecimal = regexp.MustCompile(`^(0|[1-9][0-9]*)$`)

// ParseCanonicalU64 parses a canonical decimal string (no sign, no leading
// zeros, no hex) that fits in a u64.
func ParseCanonicalU64(s string) (uint64, error) {
	if !canonicalDecimal.MatchString(s) {
		return 0, fmt.Errorf("%q is not a canonical decimal", s)
	}
	v, err := strconv.ParseUint(s, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%q does not fit in u64 (max %d)", s, uint64(math.MaxUint64))
	}
	return v, nil
}

// ParseCanonicalU256 parses a canonical decimal string (no sign, no leading
// zeros, no hex) that fits in a U256.
func ParseCanonicalU256(s string) (*big.Int, error) {
	if !canonicalDecimal.MatchString(s) {
		return nil, fmt.Errorf("%q is not a canonical decimal", s)
	}
	v, ok := new(big.Int).SetString(s, 10)
	if !ok || v.BitLen() > 256 {
		return nil, fmt.Errorf("%q does not fit in u256", s)
	}
	return v, nil
}
