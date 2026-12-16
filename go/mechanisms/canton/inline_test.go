package canton

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var (
	testRaw  = []byte("a prepared-transaction stand-in, \xcf\x80\xce\xbb\xce\xbb\xce\xac bytes")
	testHash = strings.Repeat("ab", 32)
	testSig  = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 64))
)

// zlibFixture is a mainnet prepared transaction wrapped as a payload with
// zlib's gzip at level 9, the encoding other clients send.
type zlibFixture struct {
	Fixture string                 `json:"fixture"`
	SHA256  string                 `json:"sha256"`
	Payload map[string]interface{} `json:"payload"`
}

func loadFixtures(t testing.TB) []zlibFixture {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "zlib_payloads.json"))
	require.NoError(t, err)
	var rows []zlibFixture
	require.NoError(t, json.Unmarshal(b, &rows))
	require.Len(t, rows, 4)
	return rows
}

func b64Decode(t testing.TB, v interface{}) []byte {
	t.Helper()
	s, ok := v.(string)
	require.True(t, ok)
	b, err := base64.StdEncoding.DecodeString(s)
	require.NoError(t, err)
	return b
}

func encodeGzip(t testing.TB, raw []byte) []byte {
	t.Helper()
	gz, err := EncodeInlinePayload(raw)
	require.NoError(t, err)
	return gz
}

func rawDeflate(t testing.TB, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w, err := flate.NewWriter(&buf, flate.BestCompression)
	require.NoError(t, err)
	_, err = w.Write(raw)
	require.NoError(t, err)
	require.NoError(t, w.Close())
	return buf.Bytes()
}

// member frames a deflate body as a gzip member with the given FLG and trailer.
func member(flg byte, body []byte, crc, size uint32) []byte {
	out := []byte{0x1f, 0x8b, 0x08, flg, 0, 0, 0, 0, 0, 0xff}
	out = append(out, body...)
	out = binary.LittleEndian.AppendUint32(out, crc)
	return binary.LittleEndian.AppendUint32(out, size)
}

func validPayload(t testing.TB, raw []byte) map[string]interface{} {
	t.Helper()
	p, err := EncodeInlinePaymentPayload(raw, SignedPrepared{PreparedTxHashHex: testHash, SignatureB64: testSig})
	require.NoError(t, err)
	return p.ToMap()
}

func with(payload map[string]interface{}, key string, value interface{}) map[string]interface{} {
	out := make(map[string]interface{}, len(payload))
	for k, v := range payload {
		out[k] = v
	}
	out[key] = value
	return out
}

func without(payload map[string]interface{}, key string) map[string]interface{} {
	out := with(payload, key, nil)
	delete(out, key)
	return out
}

func codecReason(t *testing.T, input []byte, opts InlineDecodeOptions) string {
	t.Helper()
	_, err := DecodeInlinePayload(input, opts)
	var ce *InlineCodecError
	require.ErrorAs(t, err, &ce)
	return ce.Reason
}

func payloadRefusal(t *testing.T, payload map[string]interface{}, opts InlineDecodeOptions) *InlinePayloadError {
	t.Helper()
	_, err := DecodeInlinePaymentPayload(payload, opts)
	var pe *InlinePayloadError
	require.ErrorAs(t, err, &pe)
	return pe
}

func TestInlineCodecRoundTrip(t *testing.T) {
	out, err := DecodeInlinePayload(encodeGzip(t, testRaw), InlineDecodeOptions{})
	require.NoError(t, err)
	assert.Equal(t, testRaw, out)
}

func TestEncodeInlinePayloadHeader(t *testing.T) {
	gz := encodeGzip(t, testRaw)
	// Magic, deflate, no flags, zero mtime, XFL 2 (best compression).
	assert.Equal(t, []byte{0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0x02}, gz[:9])
	assert.Equal(t, gz, encodeGzip(t, testRaw), "deterministic")
}

func TestDecodeInlinePayloadRefusals(t *testing.T) {
	gz := encodeGzip(t, testRaw)
	body := gz[gzipHeaderBytes : len(gz)-gzipTrailerBytes]
	crc, size := crc32.ChecksumIEEE(testRaw), uint32(len(testRaw))
	badCM := bytes.Clone(gz)
	badCM[2] = 0x07

	cases := []struct {
		name   string
		input  []byte
		opts   InlineDecodeOptions
		reason string
	}{
		{"over the compressed cap", gz, InlineDecodeOptions{MaxCompressedBytes: len(gz) - 1},
			fmt.Sprintf("compressed size %d exceeds the %d-byte cap", len(gz), len(gz)-1)},
		{"over the default compressed cap", make([]byte, DefaultMaxCompressedBytes+1), InlineDecodeOptions{},
			"compressed size 8193 exceeds the 8192-byte cap"},
		{"too short", make([]byte, 4), InlineDecodeOptions{}, "too short to be a gzip member"},
		{"one byte short of a frame", gz[:17], InlineDecodeOptions{}, "too short to be a gzip member"},
		{"bad first magic byte", append([]byte{0x00}, gz[1:]...), InlineDecodeOptions{}, "not a gzip member (bad magic)"},
		{"bad second magic byte", append([]byte{0x1f, 0x8c}, gz[2:]...), InlineDecodeOptions{}, "not a gzip member (bad magic)"},
		{"not deflate", badCM, InlineDecodeOptions{}, "unsupported compression method"},
		{"empty body", member(0, nil, 0, 0), InlineDecodeOptions{}, "not a single well-formed gzip member"},
		{"truncated deflate stream", member(0, body[:len(body)-3], crc, size), InlineDecodeOptions{},
			"not a single well-formed gzip member"},
		{"trailing byte after the member", append(bytes.Clone(gz), 0x00), InlineDecodeOptions{},
			"bytes after the deflate stream (not a single gzip member)"},
		{"junk between the stream and a valid trailer", member(0, append(bytes.Clone(body), "JUNKJUNK"...), crc, size),
			InlineDecodeOptions{}, "bytes after the deflate stream (not a single gzip member)"},
		{"two members", append(bytes.Clone(gz), gz...), InlineDecodeOptions{},
			"bytes after the deflate stream (not a single gzip member)"},
		{"ISIZE disagrees", member(0, body, crc, size+1), InlineDecodeOptions{},
			"gzip trailer length does not match the output"},
		{"ISIZE off by 64 KiB", member(0, body, crc, size+1<<16), InlineDecodeOptions{},
			"gzip trailer length does not match the output"},
		{"CRC32 disagrees", member(0, body, crc^1, size), InlineDecodeOptions{},
			"gzip trailer checksum does not match the output"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.reason, codecReason(t, tc.input, tc.opts))
		})
	}
}

func TestDecodeInlinePayloadTamperedBody(t *testing.T) {
	gz := encodeGzip(t, testRaw)
	for i := gzipHeaderBytes; i < len(gz)-gzipTrailerBytes; i++ {
		in := bytes.Clone(gz)
		in[i] ^= 0xff
		_, err := DecodeInlinePayload(in, InlineDecodeOptions{})
		var ce *InlineCodecError
		assert.ErrorAs(t, err, &ce, "byte %d", i)
	}
}

func TestDecodeInlinePayloadHeaderFlags(t *testing.T) {
	gz := encodeGzip(t, testRaw)
	for bit := 0; bit < 8; bit++ {
		in := bytes.Clone(gz)
		in[3] = 1 << bit
		_, err := DecodeInlinePayload(in, InlineDecodeOptions{})
		if bit == 0 {
			assert.NoError(t, err, "FTEXT carries no length and is allowed")
			continue
		}
		var ce *InlineCodecError
		require.ErrorAs(t, err, &ce, "flag bit %d", bit)
		assert.Equal(t, "gzip header carries disallowed optional fields", ce.Reason)
	}
}

func TestDecodeInlinePayloadDecompressedCap(t *testing.T) {
	bomb := encodeGzip(t, make([]byte, 100_000))
	assert.Equal(t, "decompressed size exceeds the 1024-byte cap",
		codecReason(t, bomb, InlineDecodeOptions{MaxDecompressedBytes: 1024}))
	assert.Equal(t, "decompressed size exceeds the 65536-byte cap",
		codecReason(t, bomb, InlineDecodeOptions{}))

	atCap := make([]byte, DefaultMaxDecompressedBytes)
	out, err := DecodeInlinePayload(encodeGzip(t, atCap), InlineDecodeOptions{})
	require.NoError(t, err)
	assert.Len(t, out, DefaultMaxDecompressedBytes)
	assert.Equal(t, "decompressed size exceeds the 65536-byte cap",
		codecReason(t, encodeGzip(t, make([]byte, DefaultMaxDecompressedBytes+1)), InlineDecodeOptions{}))
}

func TestDecodeInlinePayloadAtCompressedCap(t *testing.T) {
	gz := encodeGzip(t, testRaw)
	out, err := DecodeInlinePayload(gz, InlineDecodeOptions{MaxCompressedBytes: len(gz)})
	require.NoError(t, err)
	assert.Equal(t, testRaw, out)
}

func TestDecodeInlinePayloadAcceptsAnyDeflate(t *testing.T) {
	for _, level := range []int{flate.NoCompression, flate.BestSpeed, flate.HuffmanOnly} {
		var buf bytes.Buffer
		w, err := flate.NewWriter(&buf, level)
		require.NoError(t, err)
		_, _ = w.Write(testRaw)
		require.NoError(t, w.Close())
		out, err := DecodeInlinePayload(member(0, buf.Bytes(), crc32.ChecksumIEEE(testRaw), uint32(len(testRaw))), InlineDecodeOptions{})
		require.NoError(t, err, "level %d", level)
		assert.Equal(t, testRaw, out)
	}
}

func TestDecodeInlinePaymentPayloadRoundTrip(t *testing.T) {
	d, err := DecodeInlinePaymentPayload(validPayload(t, testRaw), InlineDecodeOptions{})
	require.NoError(t, err)
	assert.Equal(t, testRaw, d.PreparedTransactionBytes)
	assert.Equal(t, testHash, d.ClaimedPreparedTxHash)
	assert.Equal(t, testSig, d.SignatureB64)
	assert.Equal(t, HashingSchemeVersionV2, d.HashingSchemeVersion)

	d, err = DecodeInlinePaymentPayload(without(validPayload(t, testRaw), "hashingSchemeVersion"), InlineDecodeOptions{})
	require.NoError(t, err)
	assert.Equal(t, HashingSchemeVersionV2, d.HashingSchemeVersion, "absent means V2")
}

func TestDecodeInlinePaymentPayloadMissingProof(t *testing.T) {
	valid := validPayload(t, testRaw)
	assert.Equal(t, "payload is not an object", payloadRefusal(t, nil, InlineDecodeOptions{}).Reason)

	for _, field := range []string{"preparedTransaction", "preparedTxHash", "signature"} {
		for name, payload := range map[string]map[string]interface{}{
			"absent":     without(valid, field),
			"empty":      with(valid, field, ""),
			"null":       with(valid, field, nil),
			"number":     with(valid, field, 1.0),
			"object":     with(valid, field, map[string]interface{}{}),
			"bytes-like": with(valid, field, []interface{}{"AA=="}),
		} {
			pe := payloadRefusal(t, payload, InlineDecodeOptions{})
			assert.Equal(t, ErrMissingProof, pe.Code, "%s %s", field, name)
			assert.Equal(t, field+" is missing or not a string", pe.Reason)
		}
	}

	// Presence is checked first, in field order, before any other rule.
	pe := payloadRefusal(t, map[string]interface{}{"preparedTransaction": "!!", "signature": testSig}, InlineDecodeOptions{})
	assert.Equal(t, "invalid_exact_canton_missing_proof: preparedTxHash is missing or not a string", pe.Error())
	pe = payloadRefusal(t, map[string]interface{}{}, InlineDecodeOptions{})
	assert.Equal(t, "preparedTransaction is missing or not a string", pe.Reason)
}

func TestDecodeInlinePaymentPayloadMalformed(t *testing.T) {
	valid := validPayload(t, testRaw)
	b64 := func(b []byte) string { return base64.StdEncoding.EncodeToString(b) }
	// 10924 canonical chars decode to 8193 bytes: past the char cap check, over the byte cap.
	atCharCap := b64(make([]byte, 8193))
	require.Len(t, atCharCap, 10924)

	cases := []struct {
		name    string
		payload map[string]interface{}
		opts    InlineDecodeOptions
		reason  string
	}{
		{"preparedTransaction over a custom char cap", valid, InlineDecodeOptions{MaxPreparedTransactionB64Chars: 4},
			"preparedTransaction is " + strconv.Itoa(len(valid["preparedTransaction"].(string))) + " chars, over the 4-char cap"},
		{"preparedTransaction over the default char cap", with(valid, "preparedTransaction", atCharCap+"AAAA"), InlineDecodeOptions{},
			"preparedTransaction is 10928 chars, over the 10924-char cap"},
		{"char cap follows a custom byte cap", with(valid, "preparedTransaction", strings.Repeat("A", 9)), InlineDecodeOptions{MaxCompressedBytes: 6},
			"preparedTransaction is 9 chars, over the 8-char cap"},
		{"preparedTransaction at the char cap", with(valid, "preparedTransaction", atCharCap), InlineDecodeOptions{},
			"inline payload rejected: compressed size 8193 exceeds the 8192-byte cap"},
		{"signature over the cap", with(valid, "signature", strings.Repeat("A", 257)), InlineDecodeOptions{},
			"signature is 257 chars, over the 256-char cap"},
		{"signature at the cap", with(valid, "signature", strings.Repeat("A", 252)+"AB=="), InlineDecodeOptions{},
			"signature is not canonical base64"},
		{"hash over the cap", with(valid, "preparedTxHash", strings.Repeat("a", 129)), InlineDecodeOptions{},
			"preparedTxHash is 129 chars, over the 128-char cap"},
		{"hash counted in UTF-16 units", with(valid, "preparedTxHash", strings.Repeat("\xf0\x9f\x98\x80", 65)), InlineDecodeOptions{},
			"preparedTxHash is 130 chars, over the 128-char cap"},
		{"non-ASCII hash under the cap", with(valid, "preparedTxHash", strings.Repeat("\xc3\xa9", 100)), InlineDecodeOptions{},
			"preparedTxHash is not lower-case hex"},
		{"upper-case hash", with(valid, "preparedTxHash", strings.ToUpper(testHash)), InlineDecodeOptions{},
			"preparedTxHash is not lower-case hex"},
		{"non-hex hash", with(valid, "preparedTxHash", "zz"), InlineDecodeOptions{}, "preparedTxHash is not lower-case hex"},
		{"hash with a newline", with(valid, "preparedTxHash", "ab\n"), InlineDecodeOptions{}, "preparedTxHash is not lower-case hex"},
		{"odd hash", with(valid, "preparedTxHash", "abc"), InlineDecodeOptions{}, "preparedTxHash has an odd number of hex digits"},
		{"unpadded signature", with(valid, "signature", "AQ"), InlineDecodeOptions{}, "signature is not canonical base64"},
		{"signature with non-zero trailing bits", with(valid, "signature", "AR=="), InlineDecodeOptions{}, "signature is not canonical base64"},
		{"url-safe signature", with(valid, "signature", "-_8="), InlineDecodeOptions{}, "signature is not canonical base64"},
		{"signature with a newline", with(valid, "signature", "AQ==\n"), InlineDecodeOptions{}, "signature is not canonical base64"},
		{"V1", with(valid, "hashingSchemeVersion", HashingSchemeVersionV1), InlineDecodeOptions{},
			"HASHING_SCHEME_VERSION_V1 is not supported by this facilitator"},
		{"unknown version", with(valid, "hashingSchemeVersion", "V9"), InlineDecodeOptions{},
			"hashingSchemeVersion is not a known Canton hashing scheme"},
		{"empty version", with(valid, "hashingSchemeVersion", ""), InlineDecodeOptions{},
			"hashingSchemeVersion is not a known Canton hashing scheme"},
		{"null version", with(valid, "hashingSchemeVersion", nil), InlineDecodeOptions{},
			"hashingSchemeVersion is not a known Canton hashing scheme"},
		{"numeric version", with(valid, "hashingSchemeVersion", 2.0), InlineDecodeOptions{},
			"hashingSchemeVersion is not a known Canton hashing scheme"},
		{"non-canonical preparedTransaction", with(valid, "preparedTransaction", "!!!!"), InlineDecodeOptions{},
			"preparedTransaction is not canonical base64"},
		{"preparedTransaction with whitespace", with(valid, "preparedTransaction", valid["preparedTransaction"].(string)+" "), InlineDecodeOptions{},
			"preparedTransaction is not canonical base64"},
		{"not a gzip member", with(valid, "preparedTransaction", b64([]byte("plain bytes"))), InlineDecodeOptions{},
			"inline payload rejected: too short to be a gzip member"},
		{"decompression bomb", with(valid, "preparedTransaction", b64(encodeGzip(t, make([]byte, 1<<20)))), InlineDecodeOptions{},
			"inline payload rejected: decompressed size exceeds the 65536-byte cap"},
		{"custom decompressed cap", valid, InlineDecodeOptions{MaxDecompressedBytes: 8},
			"inline payload rejected: decompressed size exceeds the 8-byte cap"},
		{"decodes to no bytes", validPayload(t, nil), InlineDecodeOptions{}, "preparedTransaction decodes to no bytes"},
		// Rules run in order: the first failing one names the reason.
		{"signature cap before hash format", with(with(valid, "signature", strings.Repeat("A", 300)), "preparedTxHash", "ZZ"),
			InlineDecodeOptions{}, "signature is 300 chars, over the 256-char cap"},
		{"signature encoding before version", with(with(valid, "signature", "AQ"), "hashingSchemeVersion", "V9"),
			InlineDecodeOptions{}, "signature is not canonical base64"},
		{"version before preparedTransaction encoding", with(with(valid, "preparedTransaction", "!!!!"), "hashingSchemeVersion", "V9"),
			InlineDecodeOptions{}, "hashingSchemeVersion is not a known Canton hashing scheme"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pe := payloadRefusal(t, tc.payload, tc.opts)
			assert.Equal(t, ErrMalformedPayload, pe.Code)
			assert.Equal(t, tc.reason, pe.Reason)
		})
	}
}

func TestDecodeInlinePaymentPayloadErrorText(t *testing.T) {
	valid := validPayload(t, testRaw)
	_, err := DecodeInlinePaymentPayload(with(valid, "preparedTransaction", base64.StdEncoding.EncodeToString([]byte("plain bytes"))), InlineDecodeOptions{})
	assert.EqualError(t, err, "invalid_exact_canton_malformed_payload: inline payload rejected: too short to be a gzip member")
}

func TestEncodeInlinePaymentPayload(t *testing.T) {
	p, err := EncodeInlinePaymentPayload(testRaw, SignedPrepared{PreparedTxHashHex: strings.ToUpper(testHash), SignatureB64: testSig})
	require.NoError(t, err)
	assert.Equal(t, TransferMethod, p.AssetTransferMethod)
	assert.Equal(t, testHash, p.PreparedTxHash, "lower-cased")
	assert.Equal(t, testSig, p.Signature)
	assert.Equal(t, HashingSchemeVersionV2, p.HashingSchemeVersion)
	gz, err := base64.StdEncoding.DecodeString(p.PreparedTransaction)
	require.NoError(t, err)
	assert.Equal(t, encodeGzip(t, testRaw), gz)

	p, err = EncodeInlinePaymentPayload(testRaw, SignedPrepared{PreparedTxHashHex: testHash, SignatureB64: testSig, HashingSchemeVersion: HashingSchemeVersionV1})
	require.NoError(t, err)
	assert.Equal(t, HashingSchemeVersionV1, p.HashingSchemeVersion, "passed through as given")

	for _, hash := range []string{"", "xyz", "abc", "q+/=", "ab ", "\xc3\xa9\xc3\xa9"} {
		_, err := EncodeInlinePaymentPayload(testRaw, SignedPrepared{PreparedTxHashHex: hash, SignatureB64: testSig})
		assert.Error(t, err, "hash %q", hash)
	}
}

func TestInlinePayloadOverJSON(t *testing.T) {
	p, err := EncodeInlinePaymentPayload(testRaw, SignedPrepared{PreparedTxHashHex: testHash, SignatureB64: testSig})
	require.NoError(t, err)
	wire, err := json.Marshal(p)
	require.NoError(t, err)
	var m map[string]interface{}
	require.NoError(t, json.Unmarshal(wire, &m))
	assert.Equal(t, p.ToMap(), m)
	d, err := DecodeInlinePaymentPayload(m, InlineDecodeOptions{})
	require.NoError(t, err)
	assert.Equal(t, testRaw, d.PreparedTransactionBytes)
}

func TestFixtures(t *testing.T) {
	for _, fx := range loadFixtures(t) {
		t.Run(fx.Fixture, func(t *testing.T) {
			d, err := DecodeInlinePaymentPayload(fx.Payload, InlineDecodeOptions{})
			require.NoError(t, err)
			sum := sha256.Sum256(d.PreparedTransactionBytes)
			require.Equal(t, fx.SHA256, hex.EncodeToString(sum[:]))

			payload := validPayload(t, d.PreparedTransactionBytes)
			again, err := DecodeInlinePaymentPayload(payload, InlineDecodeOptions{})
			require.NoError(t, err)
			assert.Equal(t, d.PreparedTransactionBytes, again.PreparedTransactionBytes)

			zlibGz, goGz := b64Decode(t, fx.Payload["preparedTransaction"]), b64Decode(t, payload["preparedTransaction"])
			assert.LessOrEqual(t, len(goGz), DefaultMaxCompressedBytes)
			t.Logf("gzip bytes: zlib level 9 %d, Go best compression %d, cap %d", len(zlibGz), len(goGz), DefaultMaxCompressedBytes)
		})
	}
}

// singleMember decodes with compress/gzip and admits only what the scheme
// does: one member within the caps, no optional header fields, nothing after it.
func singleMember(input []byte) ([]byte, bool) {
	if len(input) > DefaultMaxCompressedBytes || len(input) < 4 || input[3]&gzipFlagRejectMask != 0 {
		return nil, false
	}
	src := bytes.NewReader(input)
	zr, err := gzip.NewReader(src)
	if err != nil {
		return nil, false
	}
	zr.Multistream(false)
	out, err := io.ReadAll(io.LimitReader(zr, DefaultMaxDecompressedBytes+1))
	if err != nil || len(out) > DefaultMaxDecompressedBytes || src.Len() != 0 {
		return nil, false
	}
	return out, true
}

func FuzzDecodeInlinePayload(f *testing.F) {
	gz := encodeGzip(f, testRaw)
	f.Add(gz)
	f.Add(b64Decode(f, loadFixtures(f)[0].Payload["preparedTransaction"]))
	f.Add(append(bytes.Clone(gz), gz...))
	f.Add(encodeGzip(f, make([]byte, DefaultMaxDecompressedBytes)))
	f.Add(encodeGzip(f, make([]byte, DefaultMaxDecompressedBytes+1)))
	f.Add(member(1, rawDeflate(f, testRaw), crc32.ChecksumIEEE(testRaw), uint32(len(testRaw))))
	f.Add(member(0, nil, 0, 0))
	f.Fuzz(func(t *testing.T, input []byte) {
		out, err := DecodeInlinePayload(input, InlineDecodeOptions{})
		want, ok := singleMember(input)
		if !ok {
			var ce *InlineCodecError
			require.ErrorAs(t, err, &ce)
			return
		}
		require.NoError(t, err)
		require.Equal(t, want, out)
	})
}

func FuzzDecodeInlinePaymentPayload(f *testing.F) {
	valid := validPayload(f, testRaw)
	f.Add(valid["preparedTransaction"].(string), testHash, testSig, HashingSchemeVersionV2, true)
	f.Add(loadFixtures(f)[1].Payload["preparedTransaction"].(string), testHash, testSig, HashingSchemeVersionV2, true)
	f.Add(valid["preparedTransaction"].(string), testHash, testSig, "", false)
	f.Add(valid["preparedTransaction"].(string), "AB", "AQ", HashingSchemeVersionV1, true)
	f.Add("", "", "", "", false)
	f.Fuzz(func(t *testing.T, preparedTransaction, preparedTxHash, signature, version string, withVersion bool) {
		payload := map[string]interface{}{
			"preparedTransaction": preparedTransaction,
			"preparedTxHash":      preparedTxHash,
			"signature":           signature,
		}
		if withVersion {
			payload["hashingSchemeVersion"] = version
		}
		d, err := DecodeInlinePaymentPayload(payload, InlineDecodeOptions{})
		missing := preparedTransaction == "" || preparedTxHash == "" || signature == ""
		if err != nil {
			var pe *InlinePayloadError
			require.True(t, errors.As(err, &pe))
			if missing {
				require.Equal(t, ErrMissingProof, pe.Code)
			} else {
				require.Equal(t, ErrMalformedPayload, pe.Code)
			}
			return
		}
		require.False(t, missing)
		require.True(t, !withVersion || version == HashingSchemeVersionV2)
		require.Equal(t, preparedTxHash, d.ClaimedPreparedTxHash)
		require.True(t, isLowerHex(preparedTxHash) && len(preparedTxHash)%2 == 0 && len(preparedTxHash) <= MaxPreparedTxHashChars)
		sig, err := base64.StdEncoding.DecodeString(signature)
		require.NoError(t, err)
		require.Equal(t, signature, base64.StdEncoding.EncodeToString(sig))
		require.NotEmpty(t, d.PreparedTransactionBytes)
		gz, err := base64.StdEncoding.DecodeString(preparedTransaction)
		require.NoError(t, err)
		want, ok := singleMember(gz)
		require.True(t, ok)
		require.Equal(t, want, d.PreparedTransactionBytes)
	})
}
