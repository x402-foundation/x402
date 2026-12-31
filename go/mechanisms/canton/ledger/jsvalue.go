package ledger

// JavaScript semantics the reference client applies to the JSON it reads, so
// that the same answer leads to the same decision.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
)

var utf8BOM = []byte{0xEF, 0xBB, 0xBF}

// parseJSON parses a body as Response.json() does: one leading BOM is
// dropped, numbers stay json.Number and the last of duplicate keys wins.
func parseJSON(b []byte) (any, error) {
	b = bytes.TrimPrefix(b, utf8BOM)
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	if len(bytes.TrimLeft(b[dec.InputOffset():], " \t\r\n")) > 0 {
		return nil, errors.New("unexpected data after the JSON value")
	}
	return v, nil
}

// encodeJSON encodes v without HTML escaping, as JSON.stringify does.
func encodeJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'}), nil
}

// get reads o[key] as optional chaining does: only an object has properties.
func get(o any, key string) any {
	m, _ := o.(map[string]any)
	return m[key]
}

// truthy is JavaScript truthiness of a JSON value.
func truthy(v any) bool {
	switch v := v.(type) {
	case nil:
		return false
	case bool:
		return v
	case string:
		return v != ""
	case json.Number:
		n, _ := jsNumber(v)
		return n != 0
	default:
		return true
	}
}

// jsNumber is the value of a JSON number as JavaScript reads it: out of range
// becomes ±Inf, below range 0.
func jsNumber(v any) (float64, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	f, err := strconv.ParseFloat(string(n), 64)
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return 0, false
	}
	return f, true
}

func isInteger(f float64) bool {
	return !math.IsInf(f, 0) && f == math.Trunc(f)
}

// jsNumberString prints an integral number as JavaScript does.
func jsNumberString(f float64) string {
	if math.Abs(f) < 1e21 {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	return strconv.FormatFloat(f, 'g', -1, 64)
}

// jsTrim trims what String.prototype.trim does: WhiteSpace and LineTerminator.
func jsTrim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		switch r {
		case '\t', '\n', '\v', '\f', '\r', ' ', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
			return true
		}
		return r >= 0x2000 && r <= 0x200A
	})
}

var jsDecimalLiteral = regexp.MustCompile(`^(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)

// jsPositive reports whether Number(s) > 0 in JavaScript.
func jsPositive(s string) bool {
	s = jsTrim(s)
	if base := radixPrefix(s); base != 0 {
		v, err := strconv.ParseUint(s[2:], base, 64)
		return (err == nil && v > 0) || errors.Is(err, strconv.ErrRange)
	}
	if strings.HasPrefix(s, "-") {
		return false
	}
	s = strings.TrimPrefix(s, "+")
	if s == "Infinity" {
		return true
	}
	if !jsDecimalLiteral.MatchString(s) {
		return false
	}
	f, _ := strconv.ParseFloat(s, 64)
	return f > 0
}

// radixPrefix is the base of a 0x, 0o or 0b literal, else 0.
func radixPrefix(s string) int {
	if len(s) < 2 || s[0] != '0' {
		return 0
	}
	switch s[1] {
	case 'x', 'X':
		return 16
	case 'o', 'O':
		return 8
	case 'b', 'B':
		return 2
	}
	return 0
}

// encodeURIComponent escapes s as JavaScript's encodeURIComponent does.
func encodeURIComponent(s string) string {
	var b strings.Builder
	for i := range len(s) {
		c := s[i]
		if ('A' <= c && c <= 'Z') || ('a' <= c && c <= 'z') || ('0' <= c && c <= '9') ||
			strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// decodeBase64Lenient decodes as Node's Buffer.from(s, "base64url") does: both
// alphabets, other characters skipped, decoding stops at the first '='. Node
// reads each UTF-16 code unit by its low byte, and so does this.
func decodeBase64Lenient(s string) []byte {
	var out []byte
	var prev byte
	n := 0
	for _, unit := range utf16.Encode([]rune(s)) {
		c := byte(unit)
		if c == '=' {
			break
		}
		v, ok := base64Sextet(c)
		if !ok {
			continue
		}
		switch n % 4 {
		case 1:
			out = append(out, prev<<2|v>>4)
		case 2:
			out = append(out, prev<<4|v>>2)
		case 3:
			out = append(out, prev<<6|v)
		}
		prev = v
		n++
	}
	return out
}

func base64Sextet(c byte) (byte, bool) {
	switch {
	case 'A' <= c && c <= 'Z':
		return c - 'A', true
	case 'a' <= c && c <= 'z':
		return c - 'a' + 26, true
	case '0' <= c && c <= '9':
		return c - '0' + 52, true
	case c == '+' || c == '-':
		return 62, true
	case c == '/' || c == '_':
		return 63, true
	}
	return 0, false
}

// truncateUTF16 keeps the first n UTF-16 code units of s, as slice(0, n) does.
func truncateUTF16(s string, n int) string {
	units := 0
	for i, r := range s {
		w := 1
		if r > 0xFFFF {
			w = 2
		}
		if units+w > n {
			return s[:i]
		}
		units += w
	}
	return s
}
