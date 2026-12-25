package prepared

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

// Error refuses a prepared transaction. Code is the reason code a
// facilitator answers with.
type Error struct {
	Code string
	// Mismatch reports a transaction that decodes but does not match the
	// expectation; Code is then ClassifyMismatch of the message. Otherwise
	// the bytes are malformed or the settlement path is not proven.
	Mismatch bool
	msg      string
}

func (e *Error) Error() string {
	return e.msg
}

// ReasonCode returns the reason code of an error from this package, and
// ErrMalformedPayload for any other error.
func ReasonCode(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return canton.ErrMalformedPayload
}

// ClassifyMismatch maps a mismatch message to a reason code by the first of
// its keywords found, case-insensitively. A message quotes the values that
// differ, so the code can depend on them as well as on the check.
func ClassifyMismatch(message string) string {
	m := jsToLower(message)
	switch {
	case strings.Contains(m, "amount"):
		return canton.ErrAmountMismatch
	case strings.Contains(m, "receiver"):
		return canton.ErrMerchantMismatch
	case strings.Contains(m, "instrument"):
		return canton.ErrInstrumentIDMismatch
	case strings.Contains(m, "memo"):
		return canton.ErrMemoMismatch
	case strings.Contains(m, "input holding"):
		return canton.ErrInsufficientInputs
	}
	for _, k := range []string{"expire", "executebefore", "record_time", "effective_time", "already in the past"} {
		if strings.Contains(m, k) {
			return canton.ErrExpired
		}
	}
	return canton.ErrMalformedPayload
}

func decodeError(msg string) error {
	return &Error{Code: canton.ErrMalformedPayload, msg: "preparedTransaction: " + msg}
}

func decodeErrorf(format string, a ...any) error {
	return decodeError(fmt.Sprintf(format, a...))
}

func mismatchError(msg string) error {
	return &Error{Code: ClassifyMismatch(msg), Mismatch: true, msg: msg}
}

func mismatchErrorf(format string, a ...any) error {
	return mismatchError(fmt.Sprintf(format, a...))
}

// The helpers below give messages JavaScript string semantics: a message
// quotes values the payer chose, and its code depends on how they read.

// jsToLower lowercases as String.prototype.toLowerCase does where the result
// can be ASCII: U+0130 becomes "i" and a combining dot above, not "i".
func jsToLower(s string) string {
	return strings.ToLower(strings.ReplaceAll(s, "\u0130", "i\u0307"))
}

// jsQuote quotes s as JSON.stringify does.
func jsQuote(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\u%04x`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

// jsQuoteOptional quotes *s, and gives "undefined" for nil as a template
// literal does.
func jsQuoteOptional(s *string) string {
	if s == nil {
		return "undefined"
	}
	return jsQuote(*s)
}

// jsQuoteList is JSON.stringify of a string array.
func jsQuoteList(ss []string) string {
	q := make([]string, len(ss))
	for i, s := range ss {
		q[i] = jsQuote(s)
	}
	return "[" + strings.Join(q, ",") + "]"
}

// jsonValue brings v to the types encoding/json decodes into an interface{}.
// A value that does not marshal reads as null.
func jsonValue(v any) any {
	switch x := v.(type) {
	case nil, string, bool, float64, []any, map[string]any:
		return v
	case json.Number:
		f, _ := strconv.ParseFloat(string(x), 64)
		return f
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	var out any
	if json.Unmarshal(b, &out) != nil {
		return nil
	}
	return out
}

// jsJSON is JSON.stringify of a decoded JSON value. Object keys come in
// array-index order, then sorted: JavaScript keeps insertion order, which a
// map does not record.
func jsJSON(v any) string {
	switch x := jsonValue(v).(type) {
	case string:
		return jsQuote(x)
	case bool:
		return strconv.FormatBool(x)
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return "null"
		}
		return jsNumber(x)
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			parts[i] = jsJSON(e)
		}
		return "[" + strings.Join(parts, ",") + "]"
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool {
			a, aIndex := arrayIndex(keys[i])
			b, bIndex := arrayIndex(keys[j])
			if aIndex != bIndex {
				return aIndex
			}
			if aIndex {
				return a < b
			}
			return keys[i] < keys[j]
		})
		parts := make([]string, len(keys))
		for i, k := range keys {
			parts[i] = jsQuote(k) + ":" + jsJSON(x[k])
		}
		return "{" + strings.Join(parts, ",") + "}"
	}
	return "null"
}

// arrayIndex reports a key JavaScript orders first, as an array index.
func arrayIndex(k string) (uint64, bool) {
	n, err := strconv.ParseUint(k, 10, 32)
	return n, err == nil && n < math.MaxUint32 && strconv.FormatUint(n, 10) == k
}

// jsString is the JavaScript string conversion of a decoded JSON value.
func jsString(v any) string {
	switch x := jsonValue(v).(type) {
	case nil:
		return "null"
	case string:
		return x
	case bool:
		return strconv.FormatBool(x)
	case float64:
		return jsNumber(x)
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			if e != nil {
				parts[i] = jsString(e)
			}
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

// jsNumber formats f as Number.prototype.toString does.
func jsNumber(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	case f < 0:
		return "-" + jsNumber(-f)
	}
	mantissa, exp, _ := strings.Cut(strconv.FormatFloat(f, 'e', -1, 64), "e")
	digits := strings.Replace(mantissa, ".", "", 1)
	e, _ := strconv.Atoi(exp)
	n, k := e+1, len(digits)
	switch {
	case k <= n && n <= 21:
		return digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return "0." + strings.Repeat("0", -n) + digits
	}
	sign := "+"
	if e < 0 {
		sign, e = "-", -e
	}
	if k == 1 {
		return digits + "e" + sign + strconv.Itoa(e)
	}
	return digits[:1] + "." + digits[1:] + "e" + sign + strconv.Itoa(e)
}

var (
	jsDecimal    = regexp.MustCompile(`^[+-]?(Infinity|(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?)$`)
	jsNonDecimal = regexp.MustCompile(`^0([xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)$`)
)

// jsToNumber converts a string as Number() does.
func jsToNumber(s string) float64 {
	s = strings.TrimFunc(s, isJSSpace)
	switch {
	case s == "":
		return 0
	case jsNonDecimal.MatchString(s):
		base := map[byte]int{'x': 16, 'o': 8, 'b': 2}[s[1]|0x20]
		n, _ := new(big.Int).SetString(s[2:], base)
		f, _ := new(big.Float).SetInt(n).Float64()
		return f
	case !jsDecimal.MatchString(s):
		return math.NaN()
	case strings.HasSuffix(s, "Infinity"):
		if s[0] == '-' {
			return math.Inf(-1)
		}
		return math.Inf(1)
	}
	f, _ := strconv.ParseFloat(s, 64)
	return f
}

// isJSSpace reports the white space and line terminators JavaScript trims.
func isJSSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// jsISOString formats milliseconds since the epoch as Date.toISOString does,
// which throws beyond 8.64e15 ms.
func jsISOString(ms float64) (string, error) {
	if math.IsNaN(ms) || math.Abs(ms) > 8.64e15 {
		return "", decodeError("Invalid time value")
	}
	t := time.UnixMilli(int64(ms)).UTC()
	year := fmt.Sprintf("%04d", t.Year())
	switch {
	case t.Year() > 9999:
		year = fmt.Sprintf("+%06d", t.Year())
	case t.Year() < 0:
		year = fmt.Sprintf("-%06d", -t.Year())
	}
	return fmt.Sprintf("%s-%02d-%02dT%02d:%02d:%02d.%03dZ", year, t.Month(), t.Day(),
		t.Hour(), t.Minute(), t.Second(), t.Nanosecond()/int(time.Millisecond)), nil
}

// jsSliceFrom is String.prototype.slice(start) on s, in UTF-16 units.
func jsSliceFrom(s string, start float64) string {
	u := utf16.Encode([]rune(s))
	n := float64(len(u))
	switch {
	case math.IsNaN(start):
		start = 0
	case start < 0:
		start = math.Max(n+math.Trunc(start), 0)
	default:
		start = math.Min(math.Trunc(start), n)
	}
	return string(utf16.Decode(u[int(start):]))
}
