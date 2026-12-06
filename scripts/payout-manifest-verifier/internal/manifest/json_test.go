package manifest

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestStrictJSON(t *testing.T) {
	tests := []struct {
		name, text string
		want       error
	}{
		{"null", `null`, nil}, {"empty object", `{}`, nil}, {"empty array", `[]`, nil},
		{"safe maximum", `9007199254740991`, nil}, {"true", `true`, nil}, {"false", `false`, nil},
		{"surrogate pair", `"\ud83d\ude00"`, nil}, {"escaped slash", `"\\ud800"`, nil},
		{"empty", ``, errJSON}, {"trailing", `{} true`, errJSON}, {"invalid escape", `"\x"`, errJSON},
		{"BOM", "\ufeff{}", errJSON}, {"invalid utf8", "\"\xff\"", errJSON},
		{"high surrogate", `"\ud800"`, errJSON}, {"low surrogate", `"\udc00"`, errJSON},
		{"wrong pair", `"\ud800\u0061"`, errJSON}, {"surrogate key", `{"\ud800":1}`, errJSON},
		{"duplicate", `{"a":1,"a":2}`, errDuplicate},
		{"escaped duplicate", `{"a":1,"\u0061":2}`, errDuplicate},
		{"nested duplicate", `{"x":[{"a":1,"a":2}]}`, errDuplicate},
		{"fraction", `7.0`, errSchema}, {"exponent", `7e0`, errSchema},
		{"negative", `-1`, errSchema}, {"negative zero", `-0`, errSchema},
		{"unsafe", `9007199254740992`, errSchema}, {"overflow", `18446744073709551616`, errSchema},
		{"leading zero", `01`, errJSON}, {"NaN", `NaN`, errJSON},
		{"unknown fractional field", `{"unknown":[1.1]}`, errSchema},
		{"depth limit", strings.Repeat("[", maxDepth+2) + "0" + strings.Repeat("]", maxDepth+2), errJSON},
		{"size limit", `"` + strings.Repeat("a", maxManifestBytes) + `"`, errTooLarge},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := parse(tt.text)
			if !errors.Is(err, tt.want) {
				t.Fatalf("parse: got %v, want %v", err, tt.want)
			}
		})
	}
}

func TestCanonicalJSON(t *testing.T) {
	// RFC 8785 sorts UTF-16 code units, not UTF-8 bytes or Unicode code points.
	tests := []struct{ input, want string }{
		{`{"z":0,"a":[true,false,null,"x"]}`, `{"a":[true,false,null,"x"],"z":0}`},
		{`{"\ue000":1,"\ud83d\ude00":2,"\r":3,"a":4}`, "{\"\\r\":3,\"a\":4,\"😀\":2,\"\ue000\":1}"},
		{`"\u0000\b\t\n\f\r\u001f\"\\\/"`, `"\u0000\b\t\n\f\r\u001f\"\\/"`},
		{`"<>&\u2028\u2029"`, "\"<>&\u2028\u2029\""},
		{` { "\u0061" : "\u00e9", "n":9007199254740991 } `, `{"a":"é","n":9007199254740991}`},
		{`{"__proto__":{"constructor":0}}`, `{"__proto__":{"constructor":0}}`},
	}
	for _, tt := range tests {
		v, err := parse(tt.input)
		if err != nil {
			t.Fatal(err)
		}
		if got := string(canonical(v)); got != tt.want {
			t.Errorf("canonical(%s) = %s, want %s", tt.input, got, tt.want)
		}
	}
}

func TestUnsignedInteger(t *testing.T) {
	for _, text := range []string{"", "00", "01", "+1", "-1", "1.0", "1e0", " 1", "1 ", "9007199254740992", "99999999999999999"} {
		if _, ok := unsignedInteger(text); ok {
			t.Errorf("accepted %q", text)
		}
	}
	for _, text := range []string{"0", "1", "9007199254740991"} {
		if _, ok := unsignedInteger(text); !ok {
			t.Errorf("rejected %q", text)
		}
	}
}

func FuzzStrictJSON(f *testing.F) {
	for _, text := range []string{`{}`, `{"a":1,"a":2}`, `"\ud800"`, `"\ud83d\ude00"`, `{"n":7e0}`, `{"é":[true,null,3]}`} {
		f.Add(text)
	}
	f.Fuzz(func(t *testing.T, text string) {
		v, err := parse(text)
		if err != nil {
			return
		}
		encoded := canonical(v)
		if !json.Valid(encoded) {
			t.Fatalf("invalid canonical JSON: %q", encoded)
		}
		again, err := parse(string(encoded))
		if err != nil {
			t.Fatalf("canonical form rejected: %v", err)
		}
		if string(canonical(again)) != string(encoded) {
			t.Fatal("canonicalization is not idempotent")
		}
	})
}
