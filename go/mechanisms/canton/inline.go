package canton

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"io"
	"strings"
)

const (
	gzipHeaderBytes  = 10
	gzipTrailerBytes = 8
	// gzipFlagRejectMask refuses FHCRC, FEXTRA, FNAME, FCOMMENT and the
	// reserved bits; only FTEXT may be set, so the body starts at a fixed offset.
	gzipFlagRejectMask = 0xfe
)

// InlineDecodeOptions overrides the decode bounds. Zero fields take the defaults.
type InlineDecodeOptions struct {
	// MaxCompressedBytes caps the gzip member.
	MaxCompressedBytes int
	// MaxDecompressedBytes caps what inflating may produce.
	MaxDecompressedBytes int
	// MaxPreparedTransactionB64Chars caps the base64 text; it defaults to the
	// base64 length of MaxCompressedBytes.
	MaxPreparedTransactionB64Chars int
}

func (o InlineDecodeOptions) maxCompressed() int {
	if o.MaxCompressedBytes != 0 {
		return o.MaxCompressedBytes
	}
	return DefaultMaxCompressedBytes
}

func (o InlineDecodeOptions) maxDecompressed() int {
	if o.MaxDecompressedBytes != 0 {
		return o.MaxDecompressedBytes
	}
	return DefaultMaxDecompressedBytes
}

func (o InlineDecodeOptions) maxB64Chars() int {
	if o.MaxPreparedTransactionB64Chars != 0 {
		return o.MaxPreparedTransactionB64Chars
	}
	return (o.maxCompressed() + 2) / 3 * 4
}

// DecodedInlinePayload is a structurally valid inline payload.
type DecodedInlinePayload struct {
	// PreparedTransactionBytes is the decompressed prepared transaction.
	PreparedTransactionBytes []byte
	// ClaimedPreparedTxHash is unverified: recompute the hash from the bytes,
	// compare, then verify the signature over it.
	ClaimedPreparedTxHash string
	SignatureB64          string
	HashingSchemeVersion  string
}

// EncodeInlinePayload gzips prepared transaction bytes at the best
// compression level, with no optional header fields and a zero mtime.
func EncodeInlinePayload(raw []byte) ([]byte, error) {
	var buf bytes.Buffer
	w, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		return nil, err
	}
	if _, err := w.Write(raw); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// DecodeInlinePayload decodes exactly one gzip member within both size caps.
// It inflates the raw deflate body itself, requires the inflater to consume
// the whole body and checks ISIZE and CRC32 against the output. Errors are
// *InlineCodecError.
func DecodeInlinePayload(input []byte, opts InlineDecodeOptions) ([]byte, error) {
	maxCompressed, maxDecompressed := opts.maxCompressed(), opts.maxDecompressed()
	if len(input) > maxCompressed {
		return nil, codecError(fmt.Sprintf("compressed size %d exceeds the %d-byte cap", len(input), maxCompressed))
	}
	if len(input) < gzipHeaderBytes+gzipTrailerBytes {
		return nil, codecError("too short to be a gzip member")
	}
	if input[0] != 0x1f || input[1] != 0x8b {
		return nil, codecError("not a gzip member (bad magic)")
	}
	if input[2] != 0x08 {
		return nil, codecError("unsupported compression method")
	}
	if input[3]&gzipFlagRejectMask != 0 {
		return nil, codecError("gzip header carries disallowed optional fields")
	}
	body := bytes.NewReader(input[gzipHeaderBytes : len(input)-gzipTrailerBytes])
	trailer := input[len(input)-gzipTrailerBytes:]

	// One byte past the cap proves an overflow; ISIZE never sizes anything.
	// flate reads byte by byte and stops at the end of the deflate stream, so
	// what is left in body was not consumed.
	out, err := io.ReadAll(io.LimitReader(flate.NewReader(body), int64(maxDecompressed)+1))
	if err != nil {
		return nil, codecError("not a single well-formed gzip member")
	}
	if len(out) > maxDecompressed {
		return nil, codecError(fmt.Sprintf("decompressed size exceeds the %d-byte cap", maxDecompressed))
	}
	if body.Len() != 0 {
		return nil, codecError("bytes after the deflate stream (not a single gzip member)")
	}
	if uint64(len(out)) != uint64(binary.LittleEndian.Uint32(trailer[4:])) {
		return nil, codecError("gzip trailer length does not match the output")
	}
	if crc32.ChecksumIEEE(out) != binary.LittleEndian.Uint32(trailer[:4]) {
		return nil, codecError("gzip trailer checksum does not match the output")
	}
	return out, nil
}

// EncodeInlinePaymentPayload builds the wire payload from the prepared
// transaction bytes and the payer's signature over them. The hash goes out
// lower-cased; a hash that is not hex is refused here rather than at a
// facilitator.
func EncodeInlinePaymentPayload(preparedTransaction []byte, signed SignedPrepared) (*InlinePayload, error) {
	hash := strings.ToLower(signed.PreparedTxHashHex)
	if !isLowerHex(hash) || len(hash)%2 != 0 {
		return nil, fmt.Errorf("preparedTxHash must be hex, got %q; Canton returns this value base64, convert it to hex", signed.PreparedTxHashHex)
	}
	gz, err := EncodeInlinePayload(preparedTransaction)
	if err != nil {
		return nil, err
	}
	version := signed.HashingSchemeVersion
	if version == "" {
		version = DefaultHashingSchemeVersion
	}
	return &InlinePayload{
		AssetTransferMethod:  TransferMethod,
		PreparedTransaction:  base64.StdEncoding.EncodeToString(gz),
		PreparedTxHash:       hash,
		Signature:            signed.SignatureB64,
		HashingSchemeVersion: version,
	}, nil
}

// DecodeInlinePaymentPayload checks an inline payload's presence, canonical
// encodings and bounds, then decompresses the prepared transaction. It does not
// verify the hash or the signature. Errors are *InlinePayloadError: a payload
// without the three proof fields is ErrMissingProof, anything else
// ErrMalformedPayload.
func DecodeInlinePaymentPayload(payload map[string]interface{}, opts InlineDecodeOptions) (*DecodedInlinePayload, error) {
	if payload == nil {
		return nil, &InlinePayloadError{Code: ErrMissingProof, Reason: "payload is not an object"}
	}
	preparedTransaction, err := requireString(payload, "preparedTransaction")
	if err != nil {
		return nil, err
	}
	preparedTxHash, err := requireString(payload, "preparedTxHash")
	if err != nil {
		return nil, err
	}
	signature, err := requireString(payload, "signature")
	if err != nil {
		return nil, err
	}

	if n, limit := utf16Len(preparedTransaction), opts.maxB64Chars(); n > limit {
		return nil, malformed(fmt.Sprintf("preparedTransaction is %d chars, over the %d-char cap", n, limit))
	}
	if n := utf16Len(signature); n > MaxSignatureB64Chars {
		return nil, malformed(fmt.Sprintf("signature is %d chars, over the %d-char cap", n, MaxSignatureB64Chars))
	}
	if n := utf16Len(preparedTxHash); n > MaxPreparedTxHashChars {
		return nil, malformed(fmt.Sprintf("preparedTxHash is %d chars, over the %d-char cap", n, MaxPreparedTxHashChars))
	}
	// One hash, one string: mixed case would let anything keyed on it double-count.
	if !isLowerHex(preparedTxHash) {
		return nil, malformed("preparedTxHash is not lower-case hex")
	}
	if len(preparedTxHash)%2 != 0 {
		return nil, malformed("preparedTxHash has an odd number of hex digits")
	}
	if _, err := decodeCanonicalBase64(signature, "signature"); err != nil {
		return nil, err
	}

	// Absent means V2; null or any other value is refused.
	if version, present := payload["hashingSchemeVersion"]; present && version != HashingSchemeVersionV2 {
		if version == HashingSchemeVersionV1 {
			return nil, malformed("HASHING_SCHEME_VERSION_V1 is not supported by this facilitator")
		}
		return nil, malformed("hashingSchemeVersion is not a known Canton hashing scheme")
	}

	gz, err := decodeCanonicalBase64(preparedTransaction, "preparedTransaction")
	if err != nil {
		return nil, err
	}
	raw, err := DecodeInlinePayload(gz, opts)
	if err != nil {
		return nil, malformed(err.Error())
	}
	if len(raw) == 0 {
		return nil, malformed("preparedTransaction decodes to no bytes")
	}
	return &DecodedInlinePayload{
		PreparedTransactionBytes: raw,
		ClaimedPreparedTxHash:    preparedTxHash,
		SignatureB64:             signature,
		HashingSchemeVersion:     HashingSchemeVersionV2,
	}, nil
}

func requireString(payload map[string]interface{}, field string) (string, error) {
	s, _ := payload[field].(string)
	if s == "" {
		return "", &InlinePayloadError{Code: ErrMissingProof, Reason: field + " is missing or not a string"}
	}
	return s, nil
}

// decodeCanonicalBase64 decodes standard padded base64 and requires the input
// to be the canonical encoding of the result, so one value has one wire form.
func decodeCanonicalBase64(value, field string) ([]byte, error) {
	b, err := base64.StdEncoding.DecodeString(value)
	if err != nil || base64.StdEncoding.EncodeToString(b) != value {
		return nil, malformed(field + " is not canonical base64")
	}
	return b, nil
}

func isLowerHex(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if c := s[i]; (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// utf16Len counts UTF-16 code units: the caps count characters of the JSON
// string, not UTF-8 bytes.
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xffff {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func codecError(reason string) error {
	return &InlineCodecError{Reason: reason}
}

func malformed(reason string) error {
	return &InlinePayloadError{Code: ErrMalformedPayload, Reason: reason}
}
