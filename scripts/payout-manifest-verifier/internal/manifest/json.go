package manifest

import (
	"encoding/json"
	"errors"
	"io"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const maxSafeInteger = 1<<53 - 1
const maxManifestBytes = 64 * 1024
const maxDepth = 32

var (
	errJSON      = errors.New("invalid-json")
	errDuplicate = errors.New("duplicate-key")
	errSchema    = errors.New("schema")
	errTooLarge  = errors.New("too-large")
)

// value preserves JSON types and number tokens without float64 conversion.
type value struct {
	kind    byte
	text    string
	number  uint64
	boolean bool
	object  map[string]value
	array   []value
}

func parse(text string) (value, error) {
	if len(text) > maxManifestBytes {
		return value{}, errTooLarge
	}
	if !utf8.ValidString(text) || !json.Valid([]byte(text)) || !validSurrogates(text) {
		return value{}, errJSON
	}
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber()
	v, err := readValue(decoder, 0)
	if err != nil {
		return value{}, err
	}
	if _, err = decoder.Token(); !errors.Is(err, io.EOF) {
		return value{}, errJSON
	}
	return v, nil
}

// encoding/json replaces lone UTF-16 surrogates with U+FFFD. Reject them before
// decoding so signatures cannot authenticate a different string from the input.
func validSurrogates(text string) bool {
	for i := 0; i < len(text); i++ {
		if text[i] != '\\' {
			continue
		}
		i++
		if text[i] != 'u' {
			continue
		}
		n, err := strconv.ParseUint(text[i+1:i+5], 16, 16)
		if err != nil {
			return false
		}
		i += 4
		if n >= 0xdc00 && n <= 0xdfff {
			return false
		}
		if n < 0xd800 || n > 0xdbff {
			continue
		}
		if i+6 >= len(text) || text[i+1:i+3] != "\\u" {
			return false
		}
		low, err := strconv.ParseUint(text[i+3:i+7], 16, 16)
		if err != nil || low < 0xdc00 || low > 0xdfff {
			return false
		}
		i += 6
	}
	return true
}

func readValue(decoder *json.Decoder, depth int) (value, error) {
	if depth > maxDepth {
		return value{}, errJSON
	}
	token, err := decoder.Token()
	if err != nil {
		return value{}, errJSON
	}
	switch t := token.(type) {
	case nil:
		return value{kind: 'n'}, nil
	case bool:
		return value{kind: 'b', boolean: t}, nil
	case string:
		return value{kind: 's', text: t}, nil
	case json.Number:
		n, ok := unsignedInteger(string(t))
		if !ok {
			return value{}, errSchema
		}
		return value{kind: 'i', number: n}, nil
	case json.Delim:
		v := value{kind: byte(t)}
		if t == '{' {
			v.object = make(map[string]value)
		}
		for decoder.More() {
			var key string
			if t == '{' {
				keyToken, err := decoder.Token()
				if err != nil {
					return value{}, errJSON
				}
				var ok bool
				key, ok = keyToken.(string)
				if !ok {
					return value{}, errJSON
				}
				if _, exists := v.object[key]; exists {
					return value{}, errDuplicate
				}
			}
			child, err := readValue(decoder, depth+1)
			if err != nil {
				return value{}, err
			}
			if t == '{' {
				v.object[key] = child
			} else {
				v.array = append(v.array, child)
			}
		}
		if _, err := decoder.Token(); err != nil {
			return value{}, errJSON
		}
		return v, nil
	default:
		return value{}, errJSON
	}
}

func unsignedInteger(text string) (uint64, bool) {
	if text == "" || len(text) > 16 || (len(text) > 1 && text[0] == '0') {
		return 0, false
	}
	for _, c := range text {
		if c < '0' || c > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseUint(text, 10, 64)
	return n, err == nil && n <= maxSafeInteger
}

// canonical implements RFC 8785 for the profile's safe-integer value space.
func canonical(v value) []byte {
	var out strings.Builder
	writeCanonical(&out, v)
	return []byte(out.String())
}

func writeCanonical(out *strings.Builder, v value) {
	switch v.kind {
	case 'n':
		out.WriteString("null")
	case 'b':
		out.WriteString(strconv.FormatBool(v.boolean))
	case 'i':
		out.WriteString(strconv.FormatUint(v.number, 10))
	case 's':
		writeString(out, v.text)
	case '[':
		out.WriteByte('[')
		for i, child := range v.array {
			if i > 0 {
				out.WriteByte(',')
			}
			writeCanonical(out, child)
		}
		out.WriteByte(']')
	case '{':
		keys := make([]string, 0, len(v.object))
		for key := range v.object {
			keys = append(keys, key)
		}
		sort.Slice(keys, func(i, j int) bool {
			return slices.Compare(utf16.Encode([]rune(keys[i])), utf16.Encode([]rune(keys[j]))) < 0
		})
		out.WriteByte('{')
		for i, key := range keys {
			if i > 0 {
				out.WriteByte(',')
			}
			writeString(out, key)
			out.WriteByte(':')
			writeCanonical(out, v.object[key])
		}
		out.WriteByte('}')
	}
}

func writeString(out *strings.Builder, text string) {
	const hex = "0123456789abcdef"
	out.WriteByte('"')
	for _, c := range text {
		switch c {
		case '"', '\\':
			out.WriteByte('\\')
			out.WriteRune(c)
		case '\b':
			out.WriteString(`\b`)
		case '\t':
			out.WriteString(`\t`)
		case '\n':
			out.WriteString(`\n`)
		case '\f':
			out.WriteString(`\f`)
		case '\r':
			out.WriteString(`\r`)
		default:
			if c < 0x20 {
				out.WriteString(`\u00`)
				out.WriteByte(hex[c>>4])
				out.WriteByte(hex[c&15])
			} else {
				out.WriteRune(c)
			}
		}
	}
	out.WriteByte('"')
}
