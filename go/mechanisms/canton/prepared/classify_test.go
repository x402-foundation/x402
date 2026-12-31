package prepared

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

func TestClassifyMismatch(t *testing.T) {
	for msg, code := range map[string]string{
		"amount differs":                               canton.ErrAmountMismatch,
		"receiver differs":                             canton.ErrMerchantMismatch,
		"instrument differs":                           canton.ErrInstrumentIDMismatch,
		"memo differs":                                 canton.ErrMemoMismatch,
		"no input holding":                             canton.ErrInsufficientInputs,
		"executeBefore already in the past":            canton.ErrExpired,
		"something else":                               canton.ErrMalformedPayload,
		"AMOUNT and receiver":                          canton.ErrAmountMismatch,
		"max_record_time is wrong":                     canton.ErrExpired,
		"min_ledger_effective_time":                    canton.ErrExpired,
		"has expired":                                  canton.ErrExpired,
		"\u212a and \u0130nstrument and rece\u0130ver": canton.ErrMalformedPayload,
		"\u0130NSTRUMENT":                              canton.ErrMalformedPayload,
		"INSTRUMENT":                                   canton.ErrInstrumentIDMismatch,
	} {
		require.Equal(t, code, ClassifyMismatch(msg), msg)
	}
}

func TestReasonCode(t *testing.T) {
	err := mismatchError("amount (got 1)")
	require.Equal(t, canton.ErrAmountMismatch, ReasonCode(err))
	require.Equal(t, canton.ErrAmountMismatch, ReasonCode(fmt.Errorf("verify: %w", err)))
	require.Equal(t, canton.ErrMalformedPayload, ReasonCode(errors.New("other")))
	require.Equal(t, canton.ErrMalformedPayload, ReasonCode(decodeError("amount")), "a decode error is malformed whatever it says")
}

// A mismatch message quotes text the payer chose, which the classification
// reads too. These are the codes such text gives at each place a message
// quotes it: JSON quoting can create a keyword, U+0130 can hide one.
func TestClassifyPayerText(t *testing.T) {
	ok := okTransfer()
	exp := simpleExpect()
	spots := map[string]func(text string) ([]byte, Expectation){
		"choice": func(s string) ([]byte, Expectation) {
			return buildPrepared(preparedOpts{transferOpts: ok, secondChoice: s, secondArg: vRecord()}), exp
		},
		"node id": func(s string) ([]byte, Expectation) {
			return wrapTx([][]byte{honestRoot(ok, s), cat(st(1, s), ln(1001, nil))}, []string{"0"}, metadata(mdOpts{})), exp
		},
		"root id": func(s string) ([]byte, Expectation) {
			return wrapTx([][]byte{honestRoot(ok)}, []string{s}, metadata(mdOpts{})), exp
		},
		"child id": func(s string) ([]byte, Expectation) {
			return wrapTx([][]byte{honestRoot(ok, s)}, []string{"0"}, metadata(mdOpts{})), exp
		},
		"sender": func(s string) ([]byte, Expectation) {
			o := ok
			o.sender = s
			return wrapTx([][]byte{honestRoot(o)}, []string{"0"}, metadata(mdOpts{})), exp
		},
		"synchronizer": func(s string) ([]byte, Expectation) {
			return wrapTx([][]byte{honestRoot(ok)}, []string{"0"}, metadata(mdOpts{sync: s})), pin(exp, "sync::1220aaaa")
		},
		"party": func(s string) ([]byte, Expectation) {
			return wrapTx([][]byte{honestRoot(ok, "1"), crNode(crOpts{id: "1", arg: vRecord(lv{"owner", vParty(s)})})}, []string{"0"}, metadata(mdOpts{})), exp
		},
		"submitter": func(s string) ([]byte, Expectation) {
			return wrapTx([][]byte{honestRoot(ok)}, []string{"0"}, metadata(mdOpts{actAs: []string{s}})), exp
		},
	}
	for _, tt := range []struct {
		text string
		code string
	}{
		{"Amount_X", canton.ErrAmountMismatch},
		{"x\x1amount", canton.ErrAmountMismatch}, // quoted as x\u001amount
		{"re\rceiver", canton.ErrMalformedPayload},
		{"\reCEIVER", canton.ErrMerchantMismatch}, // quoted as \receiver
		{"rece\u0130ver", canton.ErrMalformedPayload},
		{"INSTRUMENT", canton.ErrInstrumentIDMismatch},
		{"\u0130nstrument", canton.ErrMalformedPayload},
		{"MeMo", canton.ErrMemoMismatch},
		{"input holding", canton.ErrInsufficientInputs},
		{"\x1expire", canton.ErrExpired}, // quoted as \u001expire
		{"record_time", canton.ErrExpired},
		{"plain", canton.ErrMalformedPayload},
	} {
		for name, build := range spots {
			t.Run(fmt.Sprintf("%s %q", name, tt.text), func(t *testing.T) {
				raw, e := build(tt.text)
				_, err := AssertTransferMatches(raw, e)
				require.Equal(t, tt.code, ReasonCode(err), err.Error())
			})
		}
	}
}

func TestJSHelpers(t *testing.T) {
	require.Equal(t, `"a\"b\\c\b\f\n\r\t\u0001\u001e`+"\x7f\u2028é"+`"`, jsQuote("a\"b\\c\b\f\n\r\t\x01\x1e\x7f\u2028é"))
	require.Equal(t, "undefined", jsQuoteOptional(nil))
	require.Equal(t, `["a","b"]`, jsQuoteList([]string{"a", "b"}))
	require.Equal(t, "i\u0307nput", jsToLower("\u0130NPUT"))

	for v, want := range map[float64]string{
		0: "0", math.Copysign(0, -1): "0", 1: "1", -1.5: "-1.5", 1e21: "1e+21", 1e20: "100000000000000000000",
		123456789012345680000: "123456789012345680000", 1e-7: "1e-7", 1e-6: "0.000001", 1.5e-7: "1.5e-7",
		2.5e22: "2.5e+22", 0.1: "0.1", math.NaN(): "NaN", math.Inf(1): "Infinity", math.Inf(-1): "-Infinity",
	} {
		require.Equal(t, want, jsNumber(v), "%v", v)
	}

	for in, want := range map[string]float64{
		"": 0, " 12 ": 12, "0x1f": 31, "0O17": 15, "0b101": 5, "1e1": 10, ".5": 0.5, "5.": 5, "-2": -2, "+3": 3,
		"Infinity": math.Inf(1), "-Infinity": math.Inf(-1), "\ufeff\u2028 7\n": 7,
	} {
		require.Equal(t, want, jsToNumber(in), "%q", in)
	}
	for _, in := range []string{"abc", "1,2", "0x", "1_0", "Inf", "1e", "--1", "0x-1", "Infinity2"} {
		require.True(t, math.IsNaN(jsToNumber(in)), "%q", in)
	}

	for ms, want := range map[float64]string{
		0: "1970-01-01T00:00:00.000Z", 1785664446708: "2026-08-02T09:54:06.708Z",
		253402300800000: "+010000-01-01T00:00:00.000Z", 8.64e15: "+275760-09-13T00:00:00.000Z",
		-62198755200000: "-000001-01-01T00:00:00.000Z",
	} {
		got, err := jsISOString(ms)
		require.NoError(t, err)
		require.Equal(t, want, got)
	}
	_, err := jsISOString(8.64e15 + 1)
	require.ErrorContains(t, err, "Invalid time value")
	_, err = jsISOString(math.NaN())
	require.Error(t, err)

	for _, tt := range []struct {
		start float64
		want  string
	}{{math.NaN(), "a😀b"}, {1, "😀b"}, {2, "\ufffdb"}, {-1, "b"}, {-9, "a😀b"}, {9, ""}, {math.Inf(-1), "a😀b"}, {1.9, "😀b"}} {
		require.Equal(t, tt.want, jsSliceFrom("a😀b", tt.start), "%v", tt.start)
	}
}

func TestJSJSON(t *testing.T) {
	type point struct {
		X int `json:"x"`
	}
	for _, tt := range []struct {
		in       any
		json, js string
	}{
		{nil, "null", "null"},
		{"a\nb", `"a\nb"`, "a\nb"},
		{true, "true", "true"},
		{1.5, "1.5", "1.5"},
		{json.Number("12"), "12", "12"},
		{7, "7", "7"},
		{math.NaN(), "null", "NaN"},
		{[]any{1.0, nil, []any{"x", true}, map[string]any{}}, `[1,null,["x",true],{}]`, "1,,x,true,[object Object]"},
		{map[string]any{"b": 1.0, "a": "x", "10": nil, "2": true}, `{"2":true,"10":null,"a":"x","b":1}`, "[object Object]"},
		{[]string{"p"}, `["p"]`, "p"},
		{point{X: 3}, `{"x":3}`, "[object Object]"},
		{func() {}, "null", "null"},
	} {
		require.Equal(t, tt.json, jsJSON(tt.in), "%#v", tt.in)
		require.Equal(t, tt.js, jsString(tt.in), "%#v", tt.in)
	}
}

func TestAssertSynchronizerMatches(t *testing.T) {
	s := func(v string) *string { return &v }
	for _, tt := range []struct {
		signed *string
		pin    any
		code   string
	}{
		{s("sync::1220"), "sync::1220", ""},
		{s("sync::1220::35-2"), "sync::1220", ""},
		{s("sync::1220::35-2::1-1"), "sync::1220", canton.ErrMalformedPayload},
		{s("sync::1220::35"), "sync::1220", canton.ErrMalformedPayload},
		{s("sync::1220::-2"), "sync::1220", canton.ErrMalformedPayload},
		{s("sync::1220::3a-2"), "sync::1220", canton.ErrMalformedPayload},
		{s("sync::1220::1-2\n"), "sync::1220", canton.ErrMalformedPayload},
		{s("other::1220"), "sync::1220", canton.ErrMalformedPayload},
		{s("amount::1220"), "sync::1220", canton.ErrAmountMismatch},
		{nil, "sync::1220", canton.ErrMalformedPayload},
		{s(""), "", ""},
		{s("::1-2"), "", ""},
		{s("sync"), "", canton.ErrMalformedPayload},
		// A null pin never matches; on "null::" reading its length fails.
		{s("null::1-2"), nil, canton.ErrMalformedPayload},
		{s("amount"), nil, canton.ErrAmountMismatch},
		{nil, nil, canton.ErrMalformedPayload},
		{s("5::1-2"), 5.0, canton.ErrMalformedPayload},
		{s("true::1-2"), true, canton.ErrMalformedPayload},
		{s("receiver"), 5.0, canton.ErrMerchantMismatch},
		// Arrays and objects compare as JavaScript coerces them.
		{s("a::1-2"), []any{"a"}, ""},
		{s("a,b::1-2"), []any{"a", "b"}, canton.ErrMalformedPayload},
		{s("[object Object]::1-2"), map[string]any{}, canton.ErrMalformedPayload},
		{s("[object Object]::1-2"), map[string]any{"length": 15.0}, ""},
		{s("[object Object]::1-2"), map[string]any{"length": -3.0}, canton.ErrMalformedPayload},
		{s("[object Object]::1-2"), map[string]any{"length": -5.0}, ""},
		{s("[object Object]::1-2"), map[string]any{"length": "1"}, canton.ErrMalformedPayload},
		{s("[object Object]::abc1-2"), map[string]any{"length": "1"}, canton.ErrMalformedPayload},
		{s("[object Object]::1-2"), map[string]any{"length": nil}, canton.ErrMalformedPayload},
		{s("[object Object]::1-2"), map[string]any{"length": true}, canton.ErrMalformedPayload},
		{s("[object Object]::1-2"), map[string]any{"length": []any{15.0}}, canton.ErrMalformedPayload},
		{s("[object Object]::1-2"), map[string]any{"length": map[string]any{}}, canton.ErrMalformedPayload},
	} {
		err := AssertSynchronizerMatches(tt.signed, tt.pin)
		if tt.code == "" {
			require.NoError(t, err, "%v %#v", tt.signed, tt.pin)
			continue
		}
		require.Equal(t, tt.code, ReasonCode(err), "%v %#v: %v", tt.signed, tt.pin, err)
	}

	var pe *Error
	require.ErrorAs(t, AssertSynchronizerMatches(s("null::1-2"), nil), &pe)
	require.False(t, pe.Mismatch, "reading the length of null fails")
	err := AssertSynchronizerMatches(s("x"), map[string]any{"z": "amount", "a": 1.0})
	require.Equal(t, canton.ErrAmountMismatch, ReasonCode(err))
	require.ErrorContains(t, err, `expected {"a":1,"z":"amount"}`, "keys are sorted: a map keeps no insertion order")
}
