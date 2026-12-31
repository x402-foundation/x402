package canton

import (
	"math/big"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var (
	bom = string(rune(0xfeff))
	nel = string(rune(0x85))
	nbs = string(rune(0xa0))
	ems = string(rune(0x2003))
)

func TestAtomicToDecimalCC(t *testing.T) {
	ok := map[string]string{
		"1":                     "0.0000000001",
		"0":                     "0.0000000000",
		"10000000000":           "1.0000000000",
		"100000000":             "0.0100000000",
		"007":                   "0.0000000007",
		"0000000000000":         "0.0000000000",
		"12345678901234567890":  "1234567890.1234567890",
		" 42\t\n":               "0.0000000042",
		bom + "5" + bom:         "0.0000000005",
		nbs + ems + "5\r\v\f":   "0.0000000005",
		strings.Repeat("9", 40): strings.Repeat("9", 30) + "." + strings.Repeat("9", 10),
	}
	for in, want := range ok {
		got, err := AtomicToDecimalCC(in)
		require.NoError(t, err, "%q", in)
		assert.Equal(t, want, got, "%q", in)
	}
	for _, in := range []string{"", " ", "-1", "+1", "1.5", "1e3", "0x10", "1_000", nel + "5", "5" + nel, "\xef\xbc\x91"} {
		_, err := AtomicToDecimalCC(in)
		assert.Error(t, err, "%q", in)
	}
	_, err := AtomicToDecimalCC("abc")
	assert.EqualError(t, err, `invalid CC atomic amount: "abc"`)
}

func TestWireAmountToLedgerDecimal(t *testing.T) {
	got, err := WireAmountToLedgerDecimal(SchemeExact, "100000000")
	require.NoError(t, err)
	assert.Equal(t, "0.0100000000", got)

	got, err = WireAmountToLedgerDecimal("upto", "not atomic")
	require.NoError(t, err)
	assert.Equal(t, "not atomic", got)

	_, err = WireAmountToLedgerDecimal(SchemeExact, "0.01")
	assert.Error(t, err)
}

func TestCanonicalAmount(t *testing.T) {
	cases := map[string]string{
		"0.02":                "0.0200000000",
		"1":                   "1.0000000000",
		"0.0200000000":        "0.0200000000",
		"0.0100000000":        "0.0100000000",
		"5.":                  "5.0000000000",
		"007.5":               "007.5000000000",
		"123456789.123456789": "123456789.1234567890",
		"1.00000000001":       "1.00000000001",
		" 0.02 ":              "0.0200000000",
		bom + "0.02":          "0.0200000000",
		"abc":                 "abc",
		"0x02":                "0x02",
		" abc ":               " abc ",
		".5":                  ".5",
		"1.2.3":               "1.2.3",
		"-1":                  "-1",
		"":                    "",
		nel + "1":             nel + "1",
	}
	for in, want := range cases {
		assert.Equal(t, want, CanonicalAmount(in), "%q", in)
	}
	assert.Equal(t, CanonicalAmount("0.02"), CanonicalAmount("0.0200000000"))
	assert.Equal(t, CanonicalAmount("5"), CanonicalAmount("5.0000000000"))
}

func TestLedgerDecimalToAtomic(t *testing.T) {
	ok := map[string]string{
		"0.0100000000":                          "100000000",
		"1":                                     "10000000000",
		"1.5":                                   "15000000000",
		"0":                                     "0",
		"0.0000000001":                          "1",
		"007.0":                                 "70000000000",
		"99999999999999999999999999.9999999999": "999999999999999999999999999999999999",
	}
	for in, want := range ok {
		got, valid := LedgerDecimalToAtomic(in)
		require.True(t, valid, "%q", in)
		w, _ := new(big.Int).SetString(want, 10)
		assert.Zero(t, w.Cmp(got), "%q", in)
	}
	for _, in := range []string{"", "0.00000000001", "5.", ".5", " 1", "1 ", "-1", "+1", "1e3", "1.2.3", "abc"} {
		got, valid := LedgerDecimalToAtomic(in)
		assert.False(t, valid, "%q", in)
		assert.Nil(t, got)
	}
}

func TestTrimJS(t *testing.T) {
	ws := []rune{0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff}
	for r := rune(0x2000); r <= 0x200a; r++ {
		ws = append(ws, r)
	}
	for _, r := range ws {
		assert.Equal(t, "x", trimJS(string(r)+"x"+string(r)), "U+%04X", r)
	}
	for _, r := range []rune{0x85, 0x180e, 0x200b, 0x1c, 0x1f} {
		s := string(r) + "x"
		assert.Equal(t, s, trimJS(s), "U+%04X", r)
	}
}
