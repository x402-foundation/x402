package canton

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"slices"
	"strings"

	x402canton "github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
)

// ed25519SPKIPrefix is the DER SubjectPublicKeyInfo header of an Ed25519
// public key; the 32 key bytes follow it.
var ed25519SPKIPrefix = []byte{0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00}

// SigningKeyLookup reads a party's Ed25519 signing keys, each the raw 32 key
// bytes or their DER SubjectPublicKeyInfo. No keys means the party's
// signature cannot be verified.
type SigningKeyLookup func(ctx context.Context, party string) ([][]byte, error)

// FacilitatorSignerConfig configures NewFacilitatorSigner.
type FacilitatorSignerConfig struct {
	// Ledger is the participant the facilitator relays through.
	Ledger ledger.Config
	// FacilitatorParties are the parties this deployment relays as; a
	// payment's feePayer must be one of them.
	FacilitatorParties []string
	// FetchPayerSigningKeys reads a payer's signing keys. When nil they are
	// read from the participant's JOSE route for Ledger.SynchronizerID; a
	// participant older than Canton 3.5.10 needs a lookup here.
	FetchPayerSigningKeys SigningKeyLookup
}

// FacilitatorSigner implements x402canton.FacilitatorCantonSigner over a
// participant's JSON Ledger API. It is safe for concurrent use.
type FacilitatorSigner struct {
	parties []string
	client  *ledger.Client
	keys    SigningKeyLookup
}

var _ x402canton.FacilitatorCantonSigner = (*FacilitatorSigner)(nil)

// NewFacilitatorSigner returns a facilitator signer for cfg.
func NewFacilitatorSigner(cfg FacilitatorSignerConfig) *FacilitatorSigner {
	client := ledger.NewClient(cfg.Ledger)
	keys := cfg.FetchPayerSigningKeys
	if keys == nil {
		keys = func(ctx context.Context, party string) ([][]byte, error) {
			published, err := client.GetPartySigningKeys(ctx, party)
			if err != nil {
				return nil, err
			}
			out := make([][]byte, len(published))
			for i, k := range published {
				out[i] = k
			}
			return out, nil
		}
	}
	return &FacilitatorSigner{parties: slices.Clone(cfg.FacilitatorParties), client: client, keys: keys}
}

// GetAddresses returns the facilitator parties.
func (s *FacilitatorSigner) GetAddresses() []string {
	return slices.Clone(s.parties)
}

// VerifySignature recomputes the V2 hash of the prepared bytes, requires it to
// equal the claimed hash and verifies the payer's Ed25519 signature over it
// with each of the payer's keys. A proof that fails is Verified false; an
// error means the payer's keys could not be read.
func (s *FacilitatorSigner) VerifySignature(ctx context.Context, req x402canton.VerifySignatureRequest) (x402canton.VerifySignatureResult, error) {
	var refused x402canton.VerifySignatureResult
	if req.HashingSchemeVersion != x402canton.HashingSchemeVersionV2 {
		return refused, nil
	}
	claimed, ok := canonicalTxHash(req.ClaimedPreparedTxHash)
	if !ok {
		return refused, nil
	}
	hash, ok := boundHash(req.PreparedTransactionBytes, claimed)
	if !ok {
		return refused, nil
	}
	published, err := s.keys(ctx, req.Payer)
	if err != nil {
		// A failed read says nothing about the signature, so it is not a
		// refusal: verify answers a ledger error and a pending settlement
		// stays pending.
		return refused, fmt.Errorf("read signing keys of %s: %w", req.Payer, err)
	}
	var keys []ed25519.PublicKey
	for _, k := range published {
		if key, ok := ed25519PublicKey(k); ok {
			keys = append(keys, key)
		}
	}
	if len(keys) == 0 {
		return refused, nil
	}
	sig, ok := signatureBytes(req.SignatureB64)
	if !ok {
		return refused, nil
	}
	for _, key := range keys {
		if ed25519.Verify(key, hash[:], sig) {
			return x402canton.VerifySignatureResult{
				Verified:              true,
				PreparedTxHashHex:     hex.EncodeToString(hash[:]),
				SigningKey:            key,
				PublishedProtocolKeys: len(keys),
			}, nil
		}
	}
	return refused, nil
}

// ExecuteSubmission relays the payer-signed transaction.
func (s *FacilitatorSigner) ExecuteSubmission(ctx context.Context, req x402canton.ExecuteSubmissionRequest) (x402canton.ExecuteResult, error) {
	return s.client.ExecuteSubmission(ctx, req)
}

// LookupSubmission finds the outcome of a relay ExecuteSubmission could not
// read. A failed read is SubmissionUnknown, never an error.
func (s *FacilitatorSigner) LookupSubmission(ctx context.Context, req x402canton.LookupSubmissionRequest) (x402canton.SubmissionLookup, error) {
	return s.client.LookupSubmission(ctx, req), nil
}

// canonicalTxHash reads a claimed hash as the 32-byte digest, hex-encoded
// bare or with the 1220 multihash prefix. The form is told by length, not by
// prefix: a bare digest may itself start with 1220.
func canonicalTxHash(claimed string) ([]byte, bool) {
	s := strings.ToLower(trimJS(claimed))
	if len(s) == 68 && strings.HasPrefix(s, "1220") {
		s = s[4:]
	}
	if len(s) != 64 {
		return nil, false
	}
	b, err := hex.DecodeString(s)
	return b, err == nil
}

// boundHash is the V2 hash of raw when it equals claimed.
func boundHash(raw, claimed []byte) ([32]byte, bool) {
	hash, err := hashV2(raw)
	return hash, err == nil && subtle.ConstantTimeCompare(hash[:], claimed) == 1
}

// ed25519PublicKey reads raw key bytes or their DER SubjectPublicKeyInfo.
func ed25519PublicKey(b []byte) (ed25519.PublicKey, bool) {
	switch {
	case len(b) == ed25519.PublicKeySize:
		return b, true
	case len(b) == len(ed25519SPKIPrefix)+ed25519.PublicKeySize && bytes.HasPrefix(b, ed25519SPKIPrefix):
		return b[len(ed25519SPKIPrefix):], true
	}
	return nil, false
}

func signatureBytes(b64 string) ([]byte, bool) {
	sig, err := base64.StdEncoding.DecodeString(b64)
	return sig, err == nil && len(sig) == ed25519.SignatureSize
}

// trimJS trims what ECMAScript's String.prototype.trim does: unlike
// strings.TrimSpace it trims U+FEFF and keeps U+0085.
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
