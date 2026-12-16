package canton

import (
	"fmt"
	"math/big"
	"strings"
)

// AtomicToDecimalCC converts integer atomic units ("10000000000") to a ledger
// Decimal with exactly 10 fractional digits ("1.0000000000").
func AtomicToDecimalCC(atomic string) (string, error) {
	digits := trimJS(atomic)
	if !isDigits(digits) {
		return "", fmt.Errorf("invalid CC atomic amount: %q", atomic)
	}
	d := strings.TrimLeft(digits, "0")
	if len(d) <= CantonCoinDecimals {
		return "0." + strings.Repeat("0", CantonCoinDecimals-len(d)) + d, nil
	}
	return d[:len(d)-CantonCoinDecimals] + "." + d[len(d)-CantonCoinDecimals:], nil
}

// WireAmountToLedgerDecimal converts a wire amount to the ledger Decimal it
// denotes: atomic units under exact, unchanged under any other scheme.
func WireAmountToLedgerDecimal(scheme, wireAmount string) (string, error) {
	if scheme != SchemeExact {
		return wireAmount, nil
	}
	return AtomicToDecimalCC(wireAmount)
}

// CanonicalAmount pads a ledger Decimal's fraction to 10 digits so a short
// form compares equal to the canonical one. A longer fraction is kept, so
// extra precision still mismatches; a non-numeric input is returned as is.
func CanonicalAmount(raw string) string {
	whole, frac, _ := strings.Cut(trimJS(raw), ".")
	if !isDigits(whole) || (frac != "" && !isDigits(frac)) {
		return raw
	}
	if len(frac) < CantonCoinDecimals {
		frac += strings.Repeat("0", CantonCoinDecimals-len(frac))
	}
	return whole + "." + frac
}

// LedgerDecimalToAtomic converts a non-negative ledger Decimal with at most 10
// fractional digits ("0.0100000000") to atomic units.
func LedgerDecimalToAtomic(value string) (*big.Int, bool) {
	whole, frac, hasDot := strings.Cut(value, ".")
	if !isDigits(whole) || (hasDot && !isDigits(frac)) || len(frac) > CantonCoinDecimals {
		return nil, false
	}
	return new(big.Int).SetString(whole+frac+strings.Repeat("0", CantonCoinDecimals-len(frac)), 10)
}

// trimJS trims the whitespace and line terminators ECMAScript's trim does.
// Unlike strings.TrimSpace it trims U+FEFF and keeps U+0085.
func trimJS(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		switch r {
		case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680,
			0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
			return true
		}
		return r >= 0x2000 && r <= 0x200a
	})
}

// isDigits reports a non-empty run of ASCII digits.
func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
