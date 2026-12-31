package ledger

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"math"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The expected values below were read from Node (v22, v24 and v26 agree).

func TestJSTrim(t *testing.T) {
	jsSpace := map[rune]bool{0x09: true, 0x0A: true, 0x0B: true, 0x0C: true, 0x0D: true, 0x20: true, 0xA0: true,
		0x1680: true, 0x2028: true, 0x2029: true, 0x202F: true, 0x205F: true, 0x3000: true, 0xFEFF: true}
	for r := rune(0x2000); r <= 0x200A; r++ {
		jsSpace[r] = true
	}
	for r := rune(0); r <= 0xFFFF; r++ {
		if r >= 0xD800 && r <= 0xDFFF {
			continue
		}
		assert.Equal(t, jsSpace[r], jsTrim(string(r)) == "", "U+%04X", r)
	}
	assert.Equal(t, "a b", jsTrim(string(rune(0xFEFF))+"\u3000 a b\n\u2029"))
}

func TestJSPositive(t *testing.T) {
	for s, want := range map[string]bool{
		"5.0": true, "0.0000000000": false, "0": false, "": false, " ": false, " 5 ": true,
		"\u00a05": true, string(rune(0xFEFF)) + "5": true, "\u00855": false, "\u20005": true, "\u180e5": false, "5\u200b": false,
		"0x1A": true, "0X1a": true, "0x1A ": true, "-0x1": false, "+0x1": false, "0x": false, "0x0000": false,
		"0xFFFFFFFFFFFFFFFFFFFF": true, "0b101": true, "0b0": false, "0o7": true, "0o0": false, "0b2": false, "0x1p3": false,
		"1e3": true, "1e-400": false, "9e-324": true, "1e400": true, "-1e400": false, "0.0000000001": true,
		"Infinity": true, "+Infinity": true, "-Infinity": false, "infinity": false, "NaN": false,
		".5": true, "5.": true, ".": false, "+": false, "-": false, "-0": false, "+5": true, "1_000": false,
		"1e": false, "e5": false, "0.0e5": false, "00012": true, "5e+2": true, "5E-2": true, "1.2.3": false, "\u0661": false,
	} {
		assert.Equal(t, want, jsPositive(s), "%q", s)
	}
}

func TestDecodeBase64Lenient(t *testing.T) {
	url := "AwoRGB8mLTQ7QklQV15lbHN6gYiPlp2kq7K5wMfO1dw"
	key := "030a11181f262d343b424950575e656c737a81888f969da4abb2b9c0c7ced5dc"
	insert := func(s string) string { return url[:10] + s + url[10:] }
	for _, tc := range []struct{ in, want string }{
		{url, key},
		{url + "=", key},
		{url + "==", key},
		{insert(" \n\t"), key},
		{insert("!."), key},
		{url[:8] + "=" + url[8:], "030a11181f26"},
		{url + "A", key + "00"},
		{url + "AA", key + "00"},
		{url[:42], key[:62]},
		{"", ""},
		{"Q", ""},
		{"QQ", "41"},
		{"QUJD", "414243"},
		{"QUJDR", "414243"},
		{"QUJDRA", "41424344"},
		{"-_-_", "fbffbf"},
		{"+/+/", "fbffbf"},
		// Node reads a UTF-16 code unit by its low byte: U+0141 is 'A', U+013D
		// and a surrogate D83D are '=', U+FFFD and U+00E9 are skipped.
		{insert(string(rune(0x0141))), "030a11181f262d3010ed0925415d7995b1cdea06223e5a7692aecae7031f3b5770"},
		{insert(string(rune(0x013D))), "030a11181f262d"},
		{insert(string(rune(0x1F600))), "030a11181f262d"},
		{insert(string(rune(0xFFFD))), key},
		{insert(string(rune(0xE9))), key},
	} {
		assert.Equal(t, tc.want, hex.EncodeToString(decodeBase64Lenient(tc.in)), "%q", tc.in)
	}
}

func TestEncodeURIComponent(t *testing.T) {
	for in, want := range map[string]string{
		"payer::1220ab":           "payer%3A%3A1220ab",
		"global-domain::1220sync": "global-domain%3A%3A1220sync",
		"A-Z_a.z~0!9*'()":         "A-Z_a.z~0!9*'()",
		"a b/c?d#e&f=g+h":         "a%20b%2Fc%3Fd%23e%26f%3Dg%2Bh",
		"\u00e9\u20ac\U0001F600":  "%C3%A9%E2%82%AC%F0%9F%98%80",
		"%":                       "%25",
		"":                        "",
	} {
		assert.Equal(t, want, encodeURIComponent(in), in)
	}
}

func TestTruncateUTF16(t *testing.T) {
	emoji := string(rune(0x1F600))
	assert.Equal(t, "ab"+emoji+"c", truncateUTF16("ab"+emoji+"cd\u00e9", 5))
	// JavaScript keeps half of the pair here; a Go string cannot hold it.
	assert.Equal(t, "ab", truncateUTF16("ab"+emoji+"cd", 3))
	assert.Equal(t, "abc", truncateUTF16("abc", 5))
	assert.Equal(t, "", truncateUTF16("abc", 0))
}

func TestFormatTimestamp(t *testing.T) {
	for ms, want := range map[int64]string{
		0:               "1970-01-01T00:00:00.000Z",
		1765880000123:   "2025-12-16T10:13:20.123Z",
		1765880000999:   "2025-12-16T10:13:20.999Z",
		253402300799999: "9999-12-31T23:59:59.999Z",
	} {
		assert.Equal(t, want, FormatTimestamp(time.UnixMilli(ms)))
	}
	berlin := time.FixedZone("CET", 3600)
	assert.Equal(t, "2025-12-16T10:13:20.123Z", FormatTimestamp(time.UnixMilli(1765880000123).Add(999*time.Microsecond).In(berlin)))
}

func TestParseJSON(t *testing.T) {
	v, err := parseJSON([]byte(string(rune(0xFEFF)) + ` {"a":{"x":1},"a":{"y":2},"n":12.50} `))
	require.NoError(t, err)
	assert.Equal(t, map[string]any{"a": map[string]any{"y": json.Number("2")}, "n": json.Number("12.50")}, v)
	for _, bad := range []string{"", " ", `{"a":1} x`, `[1]]`, `{}{}`, `{"a":}`, string(rune(0xFEFF)) + string(rune(0xFEFF)) + "{}"} {
		_, err := parseJSON([]byte(bad))
		assert.Error(t, err, "%q", bad)
	}
}

func TestEncodeJSON(t *testing.T) {
	b, err := encodeJSON(map[string]string{"m": "a<b&c>"})
	require.NoError(t, err)
	assert.Equal(t, `{"m":"a<b&c>"}`, string(b))
}

func TestTruthy(t *testing.T) {
	for _, v := range []any{nil, false, "", json.Number("0"), json.Number("-0"), json.Number("0.0"), json.Number("1e-400")} {
		assert.False(t, truthy(v), "%v", v)
	}
	for _, v := range []any{true, "x", json.Number("2"), json.Number("-1"), map[string]any{}, []any{}} {
		assert.True(t, truthy(v), "%v", v)
	}
}

func TestJSNumber(t *testing.T) {
	n, ok := jsNumber(json.Number("1e400"))
	assert.True(t, ok)
	assert.True(t, math.IsInf(n, 1))
	_, ok = jsNumber("1")
	assert.False(t, ok)
	_, ok = jsNumber(json.Number("one"))
	assert.False(t, ok)
	for f, want := range map[float64]string{9: "9", -3: "-3", 1 << 60: "1152921504606847000", 1e21: "1e+21"} {
		assert.Equal(t, want, jsNumberString(f))
	}
}

func TestSleepContext(t *testing.T) {
	assert.NoError(t, sleepContext(context.Background(), time.Millisecond))
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	assert.ErrorIs(t, sleepContext(cancelled, time.Hour), context.Canceled)
}
