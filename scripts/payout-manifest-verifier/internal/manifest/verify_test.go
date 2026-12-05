package manifest

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func vectorInput(t testing.TB, id string) Input {
	t.Helper()
	data, err := os.ReadFile("../../testdata/manifest-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var suite struct {
		Vectors []struct {
			ID    string `json:"id"`
			Input Input  `json:"input"`
		} `json:"vectors"`
	}
	if err := json.Unmarshal(data, &suite); err != nil {
		t.Fatal(err)
	}
	for _, v := range suite.Vectors {
		if v.ID == id {
			return v.Input
		}
	}
	t.Fatalf("missing vector %s", id)
	return Input{}
}

func checkResult(t *testing.T, input Input, outcome, reason string) (Result, State) {
	t.Helper()
	before, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	got, state, err := Verify(input)
	if err != nil {
		t.Fatal(err)
	}
	if got.Outcome != outcome || !reflect.DeepEqual(got.Reason, optional(reason)) {
		t.Fatalf("got %+v, want %s (%s)", got, outcome, reason)
	}
	after, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("Verify mutated its input")
	}
	return got, state
}

// The public fixture seed signs additional manifests; it is not a wallet key.
func resign(t *testing.T, input *Input) {
	t.Helper()
	m, err := parse(*input.ManifestText)
	if err != nil {
		t.Fatal(err)
	}
	delete(m.object, "sig")
	seed := sha256.Sum256([]byte("x402-payto-manifest/test-vectors/v1/ed25519/A"))
	key := ed25519.NewKeyFromSeed(seed[:])
	sig := ed25519.Sign(key, append([]byte(domainSeparator), canonical(m)...))
	m.object["sig"] = value{kind: 's', text: base64.RawURLEncoding.EncodeToString(sig)}
	text := string(canonical(m))
	input.ManifestText = &text
}

func TestStateUpdatesOnlyAfterAuthenticationAndFloors(t *testing.T) {
	for _, id := range []string{"tampered-entry", "wrong-key", "origin-mismatch", "no-key-record", "unknown-alg", "duplicate-key", "rollback-v5-warm", "rollback-v5-cold-pinned", "rollback-v5-cold-web-only", "absent"} {
		t.Run(id, func(t *testing.T) {
			input := vectorInput(t, id)
			_, state, err := Verify(input)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(state, input.Client) {
				t.Fatal("rejected or unchecked input changed state")
			}
			if state.HighestSeen != nil {
				*state.HighestSeen++
				if *state.HighestSeen == *input.Client.HighestSeen {
					t.Fatal("returned state aliases caller state")
				}
			}
		})
	}
	for _, id := range []string{"valid-v7-cold-dns-floor", "valid-v7-warm-advance", "valid-v7-pinned", "complete-absent-excluded-cold", "incomplete-absent-not-listed"} {
		t.Run(id, func(t *testing.T) {
			input := vectorInput(t, id)
			_, state, err := Verify(input)
			if err != nil {
				t.Fatal(err)
			}
			if state.HighestSeen == nil || *state.HighestSeen != 7 {
				t.Fatal("authenticated sequence was not retained")
			}
			if !reflect.DeepEqual(state.PinnedFloor, input.Client.PinnedFloor) {
				t.Fatal("changed pinned floor")
			}
		})
	}
}

func TestFloorOrderingAndBoundaries(t *testing.T) {
	for _, tt := range []struct {
		name            string
		highest, pinned uint64
		min             string
		reason          string
	}{
		{"highest first", 8, 9, "10", "below-highest-seen"},
		{"pinned second", 7, 8, "9", "below-pinned-floor"},
		{"dns third", 7, 7, "8", "below-dns-min"},
		{"equal allowed", 7, 7, "7", ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			input := vectorInput(t, "valid-v7-warm")
			input.Client = State{HighestSeen: &tt.highest, PinnedFloor: &tt.pinned}
			for key, records := range input.DNS {
				input.DNS[key][0] = strings.Replace(records[0], "min=7", "min="+tt.min, 1)
			}
			outcome := "refused-rollback"
			if tt.reason == "" {
				outcome = "verified"
			}
			checkResult(t, input, outcome, tt.reason)
		})
	}
	for _, sequence := range []string{"0", "9007199254740991"} {
		t.Run(sequence, func(t *testing.T) {
			input := vectorInput(t, "valid-v7-cold-dns-floor")
			text := strings.Replace(*input.ManifestText, `"sequence":7`, `"sequence":`+sequence, 1)
			input.ManifestText = &text
			for key, records := range input.DNS {
				input.DNS[key][0] = strings.Replace(records[0], "; min=7", "", 1)
			}
			resign(t, &input)
			_, state := checkResult(t, input, "not-checked-cold-floor", "")
			want, _ := unsignedInteger(sequence)
			if state.HighestSeen == nil || *state.HighestSeen != want {
				t.Fatal("boundary sequence not retained")
			}
		})
	}
}

func TestFallbackPreservesEveryBinding(t *testing.T) {
	for _, id := range []string{"rollback-v5-warm-no-floor", "unknown-version", "unknown-alg"} {
		for _, binding := range []Binding{"", BindingVerified, BindingMismatch, BindingMalformed, BindingAbsent, BindingUnchecked} {
			t.Run(id+"/"+string(binding), func(t *testing.T) {
				input := vectorInput(t, id)
				input.PayoutProof = binding
				got, state, err := Verify(input)
				if err != nil {
					t.Fatal(err)
				}
				want := binding
				if want == "" {
					want = BindingUnchecked
				}
				if got.Binding != want || got.Outcome != "not-checked" || got.Rollback != "not-checked" {
					t.Fatalf("fallback changed: %+v", got)
				}
				if !reflect.DeepEqual(state, input.Client) {
					t.Fatal("fallback changed state")
				}
			})
		}
	}
}

func TestManifestCannotLiftPayoutProofMismatch(t *testing.T) {
	for _, tt := range []struct {
		id, outcome, rollback string
	}{
		{"valid-v7-warm", "binding-mismatch", "checked"},
		{"valid-v7-cold-dns-floor", "binding-mismatch", "not-checked-cold-floor"},
		{"tampered-entry", "refused-signature", "not-checked"},
		{"complete-absent-excluded", "excluded", "checked"},
		{"incomplete-absent-not-listed", "not-listed", "checked"},
		{"absent", "absent", "not-checked"},
	} {
		t.Run(tt.id, func(t *testing.T) {
			input := vectorInput(t, tt.id)
			input.PayoutProof = BindingMismatch
			got, _, err := Verify(input)
			if err != nil {
				t.Fatal(err)
			}
			if got.Outcome != tt.outcome || got.Binding != BindingMismatch || got.Rollback != tt.rollback {
				t.Fatalf("got %+v", got)
			}
		})
	}
}

func TestUnknownVersionDoesNotRequireV1Fields(t *testing.T) {
	input := vectorInput(t, "valid-v7-warm")
	text := `{"v":2}`
	input.ManifestText = &text
	input.PayoutProof = BindingVerified
	got, state := checkResult(t, input, "not-checked", "unsupported-version")
	if got.Binding != BindingVerified || got.Rollback != "not-checked" || !reflect.DeepEqual(state, input.Client) {
		t.Fatalf("unexpected fallback or state: %+v %+v", got, state)
	}
}

func TestSelectorGrammar(t *testing.T) {
	for _, tt := range []struct{ selector, outcome, reason string }{
		{"s_1", "verified", ""},
		{"K1", "refused-origin", "kid-outside-origin"},
		{"s1\\n", "refused-origin", "kid-outside-origin"},
	} {
		t.Run(tt.selector, func(t *testing.T) {
			input := vectorInput(t, "valid-v7-warm")
			text := strings.Replace(*input.ManifestText, "s1._x402key", tt.selector+"._x402key", 1)
			input.ManifestText = &text
			if tt.outcome == "verified" {
				for name, records := range input.DNS {
					delete(input.DNS, name)
					input.DNS[strings.Replace(name, "s1._x402key", tt.selector+"._x402key", 1)] = records
				}
				resign(t, &input)
			}
			checkResult(t, input, tt.outcome, tt.reason)
		})
	}
}

func TestDNSRecords(t *testing.T) {
	tests := []struct {
		name            string
		change          func(map[string][]string)
		outcome, reason string
	}{
		{"case and root dot", func(d map[string][]string) {
			for k, v := range d {
				delete(d, k)
				d[strings.ToUpper(k)+"."] = v
				break
			}
		}, "verified", ""},
		{"unrelated invalid record", func(d map[string][]string) {
			for k := range d {
				d[k] = append(d[k], "unrelated TXT")
			}
		}, "verified", ""},
		{"multiple valid", func(d map[string][]string) {
			for k, v := range d {
				d[k] = append(v, v[0])
			}
		}, "not-checked", "no-key-record"},
		{"duplicate field", func(d map[string][]string) {
			for k := range d {
				d[k][0] += "; min=0"
			}
		}, "not-checked", "no-key-record"},
		{"wrong use", func(d map[string][]string) {
			for k := range d {
				d[k][0] = strings.ReplaceAll(d[k][0], "use=payto", "use=other")
			}
		}, "not-checked", "no-key-record"},
		{"multiple uses", func(d map[string][]string) {
			for k := range d {
				d[k][0] = strings.ReplaceAll(d[k][0], "use=payto", "use=other, payto")
			}
		}, "verified", ""},
		{"both key forms", func(d map[string][]string) {
			for k := range d {
				d[k][0] += "; h=sha256:00"
			}
		}, "not-checked", "no-key-record"},
		{"unsafe minimum", func(d map[string][]string) {
			for k := range d {
				d[k][0] = strings.ReplaceAll(d[k][0], "min=7", "min=9007199254740992")
			}
		}, "not-checked", "no-key-record"},
		{"invalid key encoding", func(d map[string][]string) {
			for k := range d {
				d[k][0] = "v=x402key1; alg=Ed25519; k=***"
			}
		}, "refused-signature", "bad-key"},
		{"short key", func(d map[string][]string) {
			for k := range d {
				d[k][0] = "v=x402key1; alg=Ed25519; k=AA"
			}
		}, "refused-signature", "bad-key"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			input := vectorInput(t, "valid-v7-warm")
			tt.change(input.DNS)
			checkResult(t, input, tt.outcome, tt.reason)
		})
	}
}

func TestEd25519HashedKey(t *testing.T) {
	input := vectorInput(t, "valid-v7-warm")
	for name, records := range input.DNS {
		record, ok := parseKeyRecord(records[0])
		if !ok {
			t.Fatal("invalid fixture")
		}
		pub, err := decodeBase64(record.key)
		if err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256(pub)
		input.DNS[name] = []string{"v=x402key1; alg=Ed25519; h=sha256:" + hex.EncodeToString(digest[:]) + "; min=7"}
		text := strings.Replace(*input.ManifestText, `"v":1`, `"v":1,"pub":"`+record.key+`"`, 1)
		input.ManifestText = &text
	}
	resign(t, &input)
	checkResult(t, input, "verified", "")
	text := strings.Replace(*input.ManifestText, `"pub":"`, `"pub":"*`, 1)
	input.ManifestText = &text
	checkResult(t, input, "refused-signature", "key-hash-mismatch")
}

func TestSignedExtensionsAndMembership(t *testing.T) {
	input := vectorInput(t, "valid-v7-warm")
	text := strings.Replace(*input.ManifestText, `"v":1`, `"v":1,"unknown":{"😀":"<>&","n":3},"wallet_note":null`, 1)
	input.ManifestText = &text
	resign(t, &input)
	checkResult(t, input, "verified", "")
	text = strings.Replace(*input.ManifestText, `"n":3`, `"n":4`, 1)
	input.ManifestText = &text
	checkResult(t, input, "refused-signature", "bad-signature")

	input = vectorInput(t, "valid-v7-warm")
	input.Request.Asset = strings.ToUpper(input.Request.Asset)
	checkResult(t, input, "excluded", "")
	input = vectorInput(t, "valid-v7-warm")
	input.Request.Network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
	input.Request.PayTo = "Fq8Xr4d9mVb2LkTzWcN7pQh3sYeJ6uRaG5oKiB1nDxEt"
	checkResult(t, input, "verified", "")
	input.Request.PayTo = strings.ToLower(input.Request.PayTo)
	checkResult(t, input, "excluded", "")
}

func TestSchemaFailures(t *testing.T) {
	for _, tt := range []struct{ name, old, replacement string }{
		{"version boolean", `"v":1`, `"v":true`},
		{"missing complete", `"complete":true,`, ``},
		{"null pub", `"v":1`, `"v":1,"pub":null`},
		{"invalid date", `2026-11-17`, `2026-02-31`},
		{"non UTC", `T00:00:00Z`, `T00:00:00+00:00`},
		{"bad CAIP network", `eip155:8453`, `badnetwork`},
		{"bad asset", `eip155:8453/erc20:`, `not-an-asset:`},
		{"wallet sig type", `"address":`, `"wallet_sig":false,"address":`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			input := vectorInput(t, "valid-v7-warm")
			text := strings.Replace(*input.ManifestText, tt.old, tt.replacement, 1)
			input.ManifestText = &text
			checkResult(t, input, "refused-malformed", "schema")
		})
	}
	for _, text := range []string{`null`, `[]`, `{}`, `true`} {
		input := vectorInput(t, "valid-v7-warm")
		input.ManifestText = &text
		checkResult(t, input, "refused-malformed", "schema")
	}
}

func TestCallerErrors(t *testing.T) {
	for _, resource := range []string{"", "/relative", "ftp://api.example.com", "https://u:p@api.example.com", "https://api.example.com:65536", "https://api.example.com:x", "https://é.example"} {
		input := vectorInput(t, "valid-v7-warm")
		input.Request.Resource = resource
		if _, _, err := Verify(input); err == nil {
			t.Errorf("accepted resource %q", resource)
		}
	}
	input := vectorInput(t, "valid-v7-warm")
	input.PayoutProof = "invalid"
	if _, _, err := Verify(input); err == nil {
		t.Fatal("accepted unknown fallback")
	}
	input.PayoutProof = ""
	tooLarge := uint64(maxSafeInteger + 1)
	input.Client.HighestSeen = &tooLarge
	if _, _, err := Verify(input); err == nil {
		t.Fatal("accepted unsafe floor")
	}
}

func TestOriginNormalization(t *testing.T) {
	for _, tt := range []struct{ resource, origin, host string }{
		{"https://API.Example.Com:443/path?q=1", "https://api.example.com", "api.example.com"},
		{"http://API.Example.Com:80/path", "http://api.example.com", "api.example.com"},
		{"https://api.example.com:8443/", "https://api.example.com:8443", "api.example.com"},
		{"https://[::1]:443/path", "https://[::1]", "::1"},
	} {
		origin, host, err := resourceOrigin(tt.resource)
		if err != nil || origin != tt.origin || host != tt.host {
			t.Fatalf("%s: %s %s %v", tt.resource, origin, host, err)
		}
	}
	input := vectorInput(t, "valid-v7-warm")
	input.Request.Resource = "https://API.EXAMPLE.COM:443/path"
	checkResult(t, input, "verified", "")
}

func TestBase64Strictness(t *testing.T) {
	for _, text := range []string{"AB", "AA=", "A A", "AA\r\n", "AA+", "AA/", "A"} {
		if _, err := decodeBase64(text); err == nil {
			t.Errorf("accepted noncanonical base64url %q", text)
		}
	}
	if _, err := decodeBase64("AA"); err != nil {
		t.Fatal(err)
	}
}

func TestMLDSAKeyEncodings(t *testing.T) {
	input := vectorInput(t, "mldsa65-valid")
	checkResult(t, input, "verified", "")
	m, err := parse(*input.ManifestText)
	if err != nil {
		t.Fatal(err)
	}
	for key := range input.DNS {
		input.DNS[key] = []string{"v=x402key1; alg=ML-DSA-65; k=" + m.object["pub"].text + "; min=7"}
	}
	checkResult(t, input, "verified", "")
	for key := range input.DNS {
		input.DNS[key] = []string{"v=x402key1; alg=ML-DSA-65; k=AA; min=7"}
	}
	checkResult(t, input, "refused-signature", "bad-key")
	input = vectorInput(t, "mldsa65-key-hash-mismatch")
	checkResult(t, input, "refused-signature", "key-hash-mismatch")
	input = vectorInput(t, "mldsa65-tampered")
	checkResult(t, input, "refused-signature", "bad-signature")
}

func TestMalformedSignatureAndMissingPublicKey(t *testing.T) {
	input := vectorInput(t, "valid-v7-warm")
	text := strings.Replace(*input.ManifestText, `"sig":"`, `"sig":"*`, 1)
	input.ManifestText = &text
	checkResult(t, input, "refused-signature", "bad-signature")
	input = vectorInput(t, "valid-v7-warm")
	digest := sha256.Sum256(nil)
	for key := range input.DNS {
		input.DNS[key] = []string{"v=x402key1; alg=Ed25519; h=sha256:" + hex.EncodeToString(digest[:])}
	}
	checkResult(t, input, "refused-signature", "key-hash-mismatch")
}

func TestEntryLimitsAndUTCPrecision(t *testing.T) {
	input := vectorInput(t, "valid-v7-warm")
	text := strings.Replace(*input.ManifestText, "T00:00:00Z", "T00:00:00.123456789Z", 1)
	input.ManifestText = &text
	resign(t, &input)
	checkResult(t, input, "verified", "")
	text = strings.Replace(*input.ManifestText, "T00:00:00.123456789Z", "T0:00:00Z", 1)
	input.ManifestText = &text
	checkResult(t, input, "refused-malformed", "schema")
	for _, count := range []int{0, 256, 257} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			input := vectorInput(t, "valid-v7-warm")
			m, err := parse(*input.ManifestText)
			if err != nil {
				t.Fatal(err)
			}
			entry := m.object["entries"].array[0]
			entries := make([]value, count)
			for i := range entries {
				entries[i] = entry
			}
			m.object["entries"] = value{kind: '[', array: entries}
			text := string(canonical(m))
			input.ManifestText = &text
			if count == 256 {
				resign(t, &input)
				checkResult(t, input, "verified", "")
			} else {
				checkResult(t, input, "refused-malformed", "schema")
			}
		})
	}
}

func TestConcurrentVerificationDoesNotShareState(t *testing.T) {
	input := vectorInput(t, "valid-v7-pinned")
	var workers sync.WaitGroup
	for range 16 {
		workers.Go(func() {
			result, state, err := Verify(input)
			if err != nil || result.Outcome != "verified" {
				t.Errorf("concurrent verification failed: %+v %v", result, err)
				return
			}
			*state.HighestSeen = 0
			*state.PinnedFloor = 0
		})
	}
	workers.Wait()
	if input.Client.HighestSeen != nil || *input.Client.PinnedFloor != 7 {
		t.Fatal("shared input state was mutated")
	}
}

func FuzzVerifyDoesNotTrustUnauthenticatedState(f *testing.F) {
	input := vectorInput(f, "valid-v7-warm")
	f.Add(*input.ManifestText)
	f.Add(`{}`)
	f.Add(`{"sequence":9007199254740991}`)
	f.Fuzz(func(t *testing.T, text string) {
		candidate := input
		candidate.ManifestText = &text
		got, state, err := Verify(candidate)
		if err != nil {
			t.Fatal(err)
		}
		if got.Rollback != "checked" && got.Rollback != "not-checked-cold-floor" && !reflect.DeepEqual(state, candidate.Client) {
			t.Fatal("unauthenticated input changed the sequence floor")
		}
	})
}
