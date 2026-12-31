// Package manifest verifies the experimental payout manifest profile offline.
// It does not fetch records, verify plain payout proofs, or authorize payments.
package manifest

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/cloudflare/circl/sign/mldsa/mldsa65"
)

const domainSeparator = "x402-payto-manifest:v1\n"

// Binding is the independently supplied or manifest-derived #4524 result.
type Binding string

const (
	BindingVerified  Binding = "verified"
	BindingMismatch  Binding = "mismatch"
	BindingMalformed Binding = "malformed"
	BindingAbsent    Binding = "absent"
	BindingUnchecked Binding = "unchecked"
)

// Request identifies the resource and the payment recipient being checked.
type Request struct {
	Resource string `json:"resource"`
	Network  string `json:"network"`
	PayTo    string `json:"payTo"`
	Asset    string `json:"asset"`
}

// State belongs to one resource origin. Callers persist the returned state and
// serialize concurrent updates for that origin. Nil means no independent floor.
type State struct {
	HighestSeen *uint64 `json:"highest_seen"`
	PinnedFloor *uint64 `json:"pinned_floor"`
}

// Input contains already-joined DNS TXT records and an optional plain payout
// proof result. A nil ManifestText represents an absent manifest, not empty JSON.
type Input struct {
	Request      Request             `json:"request"`
	ManifestText *string             `json:"manifest_text"`
	DNS          map[string][]string `json:"dns"`
	Client       State               `json:"client"`
	PayoutProof  Binding             `json:"payout_proof_4524,omitempty"`
}

// Result preserves both binding and rollback status; neither alone authorizes a payment.
type Result struct {
	Outcome        string  `json:"outcome"`
	Reason         *string `json:"reason"`
	Freshness      *string `json:"freshness"`
	Binding        Binding `json:"binding"`
	Rollback       string  `json:"rollback"`
	RollbackReason *string `json:"rollback_reason"`
}

var (
	networkPattern   = regexp.MustCompile(`^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$`)
	assetPattern     = regexp.MustCompile(`^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}(/[-.%a-zA-Z0-9]{1,78})?$`)
	selectorPattern  = regexp.MustCompile(`^[a-z0-9_-]{1,63}$`)
	evmPattern       = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	base64Pattern    = regexp.MustCompile(`^[A-Za-z0-9_-]*$`)
	timestampPattern = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$`)
)

// Verify returns a verdict and a new state without modifying the input. Invalid
// caller configuration returns an error; untrusted manifest failures are verdicts.
func Verify(input Input) (Result, State, error) {
	state := cloneState(input.Client)
	if err := validateInput(input); err != nil {
		return Result{}, state, err
	}
	finish := func(outcome, reason, freshness string) (Result, State, error) {
		return result(outcome, reason, freshness, input.PayoutProof), state, nil
	}
	if input.ManifestText == nil {
		return finish("absent", "", "")
	}
	m, err := parse(*input.ManifestText)
	if err != nil {
		return finish("refused-malformed", err.Error(), "")
	}
	if m.kind != '{' || m.object["v"].kind != 'i' {
		return finish("refused-malformed", "schema", "")
	}
	if m.object["v"].number != 1 {
		return finish("not-checked", "unsupported-version", "")
	}
	if !validSchema(m) {
		return finish("refused-malformed", "schema", "")
	}
	f := m.object
	origin, host, err := resourceOrigin(input.Request.Resource)
	if err != nil {
		return Result{}, state, err
	}
	if f["origin"].text != origin {
		return finish("refused-origin", "origin-mismatch", "")
	}
	kid := f["kid"].text
	for _, c := range kid {
		if c > 127 {
			return finish("refused-origin", "kid-outside-origin", "")
		}
	}
	kid = strings.ToLower(kid)
	suffix := "._x402key." + host
	selector, underOrigin := strings.CutSuffix(kid, suffix)
	if !underOrigin || !selectorPattern.MatchString(selector) {
		return finish("refused-origin", "kid-outside-origin", "")
	}
	alg := f["alg"].text
	if alg != "Ed25519" && alg != "ML-DSA-65" {
		return finish("not-checked", "unsupported-alg", "")
	}
	record, ok := discoverKey(input.DNS, kid)
	if !ok {
		return finish("not-checked", "no-key-record", "")
	}
	if record.algorithm != alg {
		return finish("refused-signature", "alg-mismatch", "")
	}
	pub, reason := keyBytes(record, f["pub"].text)
	if reason != "" {
		return finish("refused-signature", reason, "")
	}
	sig, err := decodeBase64(f["sig"].text)
	if err != nil {
		return finish("refused-signature", "bad-signature", "")
	}
	delete(f, "sig")
	message := append([]byte(domainSeparator), canonical(m)...)
	if !verifySignature(alg, pub, sig, message) {
		return finish("refused-signature", "bad-signature", "")
	}
	sequence := f["sequence"].number
	for _, floor := range []struct {
		value  *uint64
		reason string
	}{
		{state.HighestSeen, "below-highest-seen"},
		{state.PinnedFloor, "below-pinned-floor"},
		{record.minimum, "below-dns-min"},
	} {
		if floor.value != nil && sequence < *floor.value {
			return finish("refused-rollback", floor.reason, "")
		}
	}
	freshness := "dns-only"
	if state.HighestSeen != nil {
		freshness = "warm"
	} else if state.PinnedFloor != nil {
		freshness = "pinned"
	}
	// An authenticated, non-rollback manifest advances the floor even when the
	// requested address is absent. Determine freshness before advancing it.
	state.HighestSeen = &sequence
	for _, entry := range f["entries"].array {
		e := entry.object
		if e["network"].text != input.Request.Network || !addressEqual(input.Request.Network, e["address"].text, input.Request.PayTo) {
			continue
		}
		if asset, exists := e["asset"]; exists && asset.text != input.Request.Asset {
			continue
		}
		if freshness == "dns-only" {
			return finish("not-checked-cold-floor", "", freshness)
		}
		return finish("verified", "", freshness)
	}
	if f["complete"].boolean {
		return finish("excluded", "", freshness)
	}
	return finish("not-listed", "", freshness)
}

func validateInput(input Input) error {
	for _, n := range []*uint64{input.Client.HighestSeen, input.Client.PinnedFloor} {
		if n != nil && *n > maxSafeInteger {
			return fmt.Errorf("client floor exceeds the maximum safe integer")
		}
	}
	switch input.PayoutProof {
	case "", BindingVerified, BindingMismatch, BindingMalformed, BindingAbsent, BindingUnchecked:
	default:
		return fmt.Errorf("invalid payout_proof_4524: %q", input.PayoutProof)
	}
	_, _, err := resourceOrigin(input.Request.Resource)
	return err
}

func cloneState(state State) State {
	if state.HighestSeen != nil {
		n := *state.HighestSeen
		state.HighestSeen = &n
	}
	if state.PinnedFloor != nil {
		n := *state.PinnedFloor
		state.PinnedFloor = &n
	}
	return state
}

func resourceOrigin(resource string) (string, string, error) {
	u, err := url.Parse(resource)
	if err != nil {
		return "", "", fmt.Errorf("invalid resource URL: %w", err)
	}
	if (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil || u.Opaque != "" {
		return "", "", fmt.Errorf("resource must be an absolute HTTP(S) URL without credentials")
	}
	host := strings.ToLower(u.Hostname())
	for _, c := range host {
		if c > 127 {
			return "", "", fmt.Errorf("resource host must use ASCII or IDNA ASCII form")
		}
	}
	port := u.Port()
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return "", "", fmt.Errorf("invalid resource port: %w", err)
		}
		port = strconv.FormatUint(n, 10)
	}
	if (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") {
		port = ""
	}
	authority := host
	if strings.Contains(host, ":") {
		authority = "[" + host + "]"
	}
	if port != "" {
		authority = net.JoinHostPort(host, port)
	}
	return u.Scheme + "://" + authority, host, nil
}

func validSchema(m value) bool {
	if m.kind != '{' {
		return false
	}
	f := m.object
	for _, key := range []string{"origin", "issued_at", "alg", "kid", "sig"} {
		if f[key].kind != 's' {
			return false
		}
	}
	if f["v"].kind != 'i' || f["sequence"].kind != 'i' || f["complete"].kind != 'b' || f["entries"].kind != '[' {
		return false
	}
	if pub, ok := f["pub"]; ok && pub.kind != 's' {
		return false
	}
	if !timestampPattern.MatchString(f["issued_at"].text) {
		return false
	}
	if _, err := time.Parse(time.RFC3339Nano, f["issued_at"].text); err != nil {
		return false
	}
	entries := f["entries"].array
	if len(entries) < 1 || len(entries) > 256 {
		return false
	}
	for _, entry := range entries {
		if entry.kind != '{' {
			return false
		}
		e := entry.object
		if e["network"].kind != 's' || !networkPattern.MatchString(e["network"].text) || e["address"].kind != 's' || e["address"].text == "" {
			return false
		}
		if asset, ok := e["asset"]; ok && (asset.kind != 's' || !assetPattern.MatchString(asset.text)) {
			return false
		}
		if sig, ok := e["wallet_sig"]; ok && sig.kind != 's' {
			return false
		}
	}
	return true
}

func addressEqual(network, listed, requested string) bool {
	if strings.HasPrefix(network, "eip155:") {
		return evmPattern.MatchString(listed) && evmPattern.MatchString(requested) && strings.EqualFold(listed, requested)
	}
	return listed == requested
}

type keyRecord struct {
	algorithm string
	key       string
	hash      string
	hashed    bool
	minimum   *uint64
}

func discoverKey(dns map[string][]string, kid string) (keyRecord, bool) {
	var found keyRecord
	count := 0
	for name, records := range dns {
		if !strings.EqualFold(strings.TrimSuffix(name, "."), kid) {
			continue
		}
		for _, text := range records {
			if record, ok := parseKeyRecord(text); ok {
				found = record
				count++
			}
		}
	}
	return found, count == 1
}

func parseKeyRecord(text string) (keyRecord, bool) {
	fields := make(map[string]string)
	for part := range strings.SplitSeq(text, ";") {
		if strings.TrimSpace(part) == "" {
			continue
		}
		key, val, ok := strings.Cut(part, "=")
		if !ok {
			return keyRecord{}, false
		}
		key = strings.ToLower(strings.TrimSpace(key))
		if _, duplicate := fields[key]; duplicate {
			return keyRecord{}, false
		}
		fields[key] = strings.TrimSpace(val)
	}
	key, hasKey := fields["k"]
	hash, hasHash := fields["h"]
	if fields["v"] != "x402key1" || fields["alg"] == "" || hasKey == hasHash {
		return keyRecord{}, false
	}
	if use, exists := fields["use"]; exists {
		allowed := false
		for purpose := range strings.SplitSeq(use, ",") {
			if strings.TrimSpace(purpose) == "payto" {
				allowed = true
			}
		}
		if !allowed {
			return keyRecord{}, false
		}
	}
	record := keyRecord{algorithm: fields["alg"], key: key, hash: hash, hashed: hasHash}
	if min, exists := fields["min"]; exists {
		n, ok := unsignedInteger(min)
		if !ok {
			return keyRecord{}, false
		}
		record.minimum = &n
	}
	return record, true
}

func decodeBase64(text string) ([]byte, error) {
	if !base64Pattern.MatchString(text) {
		return nil, fmt.Errorf("invalid base64url alphabet")
	}
	return base64.RawURLEncoding.Strict().DecodeString(text)
}

func keyBytes(record keyRecord, supplied string) ([]byte, string) {
	if !record.hashed {
		key, err := decodeBase64(record.key)
		if err != nil || len(key) != keyLength(record.algorithm) {
			return nil, "bad-key"
		}
		return key, ""
	}
	if supplied == "" {
		return nil, "key-hash-mismatch"
	}
	key, err := decodeBase64(supplied)
	if err != nil {
		return nil, "key-hash-mismatch"
	}
	digest := sha256.Sum256(key)
	if !strings.HasPrefix(record.hash, "sha256:") || !strings.EqualFold(record.hash[7:], hex.EncodeToString(digest[:])) {
		return nil, "key-hash-mismatch"
	}
	return key, ""
}

func keyLength(algorithm string) int {
	if algorithm == "Ed25519" {
		return ed25519.PublicKeySize
	}
	return mldsa65.PublicKeySize
}

func verifySignature(algorithm string, key, signature, message []byte) bool {
	if algorithm == "Ed25519" {
		return len(key) == ed25519.PublicKeySize && ed25519.Verify(ed25519.PublicKey(key), message, signature)
	}
	var pub mldsa65.PublicKey
	if err := pub.UnmarshalBinary(key); err != nil {
		return false
	}
	return mldsa65.Verify(&pub, message, nil, signature)
}

func optional(text string) *string {
	if text == "" {
		return nil
	}
	return &text
}

func result(outcome, reason, freshness string, fallback Binding) Result {
	r := Result{Outcome: outcome, Reason: optional(reason), Freshness: optional(freshness), Rollback: "not-checked"}
	switch outcome {
	case "verified", "not-checked-cold-floor", "excluded", "not-listed":
		r.Binding = BindingVerified
		if outcome == "excluded" {
			r.Binding = BindingMismatch
		}
		if outcome == "not-listed" {
			r.Binding = BindingAbsent
		}
		r.Rollback = "checked"
		if freshness == "dns-only" {
			r.Rollback = "not-checked-cold-floor"
			r.RollbackReason = optional("no-independent-floor")
		}
	case "refused-rollback":
		r.Binding, r.Rollback, r.RollbackReason = BindingMismatch, "refused", optional(reason)
	case "refused-signature":
		r.Binding, r.RollbackReason = BindingMalformed, optional("signature-not-verified")
	case "refused-origin":
		r.Binding, r.RollbackReason = BindingMalformed, optional("origin-not-verified")
	case "refused-malformed":
		r.Binding, r.RollbackReason = BindingMalformed, optional("malformed")
	case "absent":
		r.Binding, r.RollbackReason = BindingAbsent, optional("no-manifest")
	case "not-checked":
		r.Binding, r.RollbackReason = fallback, optional(reason)
		if r.Binding == "" {
			r.Binding = BindingUnchecked
		}
	}
	if fallback == BindingMismatch {
		r.Binding = BindingMismatch
		if outcome == "verified" || outcome == "not-checked-cold-floor" {
			r.Outcome = "binding-mismatch"
		}
	} else if outcome == "not-listed" || outcome == "refused-signature" || outcome == "refused-origin" || outcome == "refused-malformed" || outcome == "absent" {
		if fallback != "" {
			r.Binding = fallback
		}
	}
	return r
}
