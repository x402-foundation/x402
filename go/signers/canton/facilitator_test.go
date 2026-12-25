package canton

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402canton "github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
)

// keyLookup is a SigningKeyLookup that records the parties it was asked for.
type keyLookup struct {
	keys    [][]byte
	err     error
	parties []string
}

func (l *keyLookup) fetch(_ context.Context, party string) ([][]byte, error) {
	l.parties = append(l.parties, party)
	return l.keys, l.err
}

func spki(t *testing.T, pub any) []byte {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(pub)
	require.NoError(t, err)
	return der
}

// signedFixture is a fixture the payer signed with key.
func signedFixture(t *testing.T, key testKey, f fixture) x402canton.VerifySignatureRequest {
	t.Helper()
	s, err := NewClientSigner(ClientSignerConfig{Party: testPayer, PrivateKeyPEM: key.pem})
	require.NoError(t, err)
	signed, err := s.SignPrepared(context.Background(), f.raw)
	require.NoError(t, err)
	return x402canton.VerifySignatureRequest{
		PreparedTransactionBytes: f.raw,
		ClaimedPreparedTxHash:    signed.PreparedTxHashHex,
		SignatureB64:             signed.SignatureB64,
		Payer:                    testPayer,
		HashingSchemeVersion:     signed.HashingSchemeVersion,
	}
}

func TestVerifySignatureRoundTrip(t *testing.T) {
	key := newTestKey(t)
	for _, f := range readFixtures(t) {
		t.Run(f.File, func(t *testing.T) {
			lookup := &keyLookup{keys: [][]byte{key.pub}}
			s := NewFacilitatorSigner(FacilitatorSignerConfig{FetchPayerSigningKeys: lookup.fetch})
			res, err := s.VerifySignature(context.Background(), signedFixture(t, key, f))
			require.NoError(t, err)
			assert.Equal(t, x402canton.VerifySignatureResult{Verified: true, PreparedTxHashHex: f.Hash, SigningKey: key.pub, PublishedProtocolKeys: 1}, res)
			assert.Equal(t, []string{testPayer}, lookup.parties)
		})
	}
}

func TestVerifySignature(t *testing.T) {
	key, other := newTestKey(t), newTestKey(t)
	fixtures := readFixtures(t)
	signed := signedFixture(t, key, fixtures[0])
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	sig, err := base64.StdEncoding.DecodeString(signed.SignatureB64)
	require.NoError(t, err)
	tampered := append([]byte(nil), sig...)
	tampered[0] ^= 0xff
	hash := signed.ClaimedPreparedTxHash

	type request = x402canton.VerifySignatureRequest
	type edit = func(*request)
	claim := func(h string) edit { return func(r *request) { r.ClaimedPreparedTxHash = h } }
	sign := func(b64 string) edit { return func(r *request) { r.SignatureB64 = b64 } }
	transaction := func(raw []byte) edit { return func(r *request) { r.PreparedTransactionBytes = raw } }
	scheme := func(v string) edit { return func(r *request) { r.HashingSchemeVersion = v } }

	for _, tc := range []struct {
		name      string
		edit      edit
		keys      [][]byte
		verified  bool
		keyCount  int
		readsKeys bool
	}{
		{name: "the hash the payer signed", verified: true, keyCount: 1, readsKeys: true},
		{name: "the hash with its 1220 multihash prefix", edit: claim("1220" + hash), verified: true, keyCount: 1, readsKeys: true},
		{name: "the hash in upper case", edit: claim(strings.ToUpper(hash)), verified: true, keyCount: 1, readsKeys: true},
		{name: "the hash within whitespace", edit: claim(" \t\ufeff" + hash + "\u3000\n"), verified: true, keyCount: 1, readsKeys: true},
		{name: "a DER SubjectPublicKeyInfo key", keys: [][]byte{spki(t, key.pub)}, verified: true, keyCount: 1, readsKeys: true},
		{name: "several keys, the payer's among them", keys: [][]byte{other.pub, key.pub[:31], spki(t, key.pub)}, verified: true, keyCount: 2, readsKeys: true},

		{name: "another hash", edit: claim(strings.Repeat("ab", 32))},
		{name: "the hash of another transaction", edit: claim(fixtures[1].Hash)},
		{name: "bytes of another transaction", edit: transaction(fixtures[1].raw)},
		{name: "bytes that do not decode", edit: transaction([]byte{0xff, 0xff})},
		{name: "a hash trailed by U+0085, which is not trimmed", edit: claim(hash + "\u0085")},
		{name: "a hash one digit short", edit: claim(hash[:63])},
		{name: "a 1220 prefix on a short hash", edit: claim("1220" + hash[:62])},
		{name: "a hash that is not hex", edit: claim(strings.Repeat("zz", 32))},
		{name: "no hash", edit: claim("")},
		{name: "hashing scheme V1", edit: scheme(x402canton.HashingSchemeVersionV1)},
		{name: "no hashing scheme", edit: scheme("")},

		{name: "no published keys", keys: [][]byte{}, readsKeys: true},
		{name: "only unusable keys", keys: [][]byte{key.pub[:31], append(make([]byte, 12), key.pub...), spki(t, &ecKey.PublicKey)}, readsKeys: true},
		{name: "another party's key", keys: [][]byte{other.pub}, readsKeys: true},
		{name: "a tampered signature", edit: sign(base64.StdEncoding.EncodeToString(tampered)), readsKeys: true},
		{name: "a signature one byte short", edit: sign(base64.StdEncoding.EncodeToString(sig[:63])), readsKeys: true},
		{name: "a signature that is not base64", edit: sign("!" + signed.SignatureB64[1:]), readsKeys: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := signed
			if tc.edit != nil {
				tc.edit(&req)
			}
			keys := tc.keys
			if keys == nil {
				keys = [][]byte{key.pub}
			}
			lookup := &keyLookup{keys: keys}
			s := NewFacilitatorSigner(FacilitatorSignerConfig{FetchPayerSigningKeys: lookup.fetch})
			res, err := s.VerifySignature(context.Background(), req)
			require.NoError(t, err)
			assert.Equal(t, tc.verified, res.Verified)
			assert.Equal(t, tc.keyCount, res.PublishedProtocolKeys)
			if tc.verified {
				assert.Equal(t, fixtures[0].Hash, res.PreparedTxHashHex)
				assert.Equal(t, key.pub, res.SigningKey)
			} else {
				assert.Empty(t, res.PreparedTxHashHex)
			}
			// The keys are read only once the hash binds.
			assert.Equal(t, tc.readsKeys, len(lookup.parties) == 1)
		})
	}

	// Unlike a proof that fails, a failed key read is an error: verify then
	// answers unexpected_canton_ledger_error, never signature_invalid, and a
	// pending settlement stays pending.
	t.Run("a failed key read is an error, not a refusal", func(t *testing.T) {
		readErr := errors.New("topology unavailable")
		lookup := &keyLookup{err: readErr}
		s := NewFacilitatorSigner(FacilitatorSignerConfig{FetchPayerSigningKeys: lookup.fetch})
		res, err := s.VerifySignature(context.Background(), signed)
		require.ErrorIs(t, err, readErr)
		assert.Contains(t, err.Error(), testPayer)
		assert.False(t, res.Verified)
	})
}

// Without a lookup, keys are read from the participant's JOSE route.
func TestVerifySignatureJOSE(t *testing.T) {
	key := newTestKey(t)
	signed := signedFixture(t, key, readFixtures(t)[0])
	josePath := "/v2/jose/jwks/synchronizer/global-domain%3A%3A1220sync/party/" + strings.ReplaceAll(testPayer, ":", "%3A")
	x := base64.RawURLEncoding.EncodeToString(key.pub)
	newSigner := func(t *testing.T, answer http.HandlerFunc) (*FacilitatorSigner, *fakeServer) {
		t.Helper()
		srv := newFakeServer(t, routes{"GET " + josePath: answer})
		return NewFacilitatorSigner(FacilitatorSignerConfig{
			Ledger: ledger.Config{ParticipantURL: srv.URL, Token: ledgerToken, UserID: testUser, SynchronizerID: testSync},
		}), srv
	}

	t.Run("a published key verifies", func(t *testing.T) {
		s, srv := newSigner(t, ok(`{"keys":[{"kty":"OKP","crv":"X25519","x":"`+x+`"},{"kty":"OKP","crv":"Ed25519","x":"`+x+`"}]}`))
		res, err := s.VerifySignature(context.Background(), signed)
		require.NoError(t, err)
		assert.True(t, res.Verified)
		assert.Equal(t, 1, res.PublishedProtocolKeys)
		requests := srv.recorded()
		require.Len(t, requests, 1)
		assert.Equal(t, "Bearer "+ledgerToken, requests[0].Header.Get("Authorization"))
	})

	t.Run("no published keys is a refusal", func(t *testing.T) {
		s, _ := newSigner(t, ok(`{"keys":[]}`))
		res, err := s.VerifySignature(context.Background(), signed)
		require.NoError(t, err)
		assert.False(t, res.Verified)
	})

	for name, answer := range map[string]http.HandlerFunc{
		"a failed read":  reply(http.StatusServiceUnavailable, `{}`),
		"an unread body": ok(`[]`),
	} {
		t.Run(name+" is an error", func(t *testing.T) {
			s, _ := newSigner(t, answer)
			_, err := s.VerifySignature(context.Background(), signed)
			var e *ledger.Error
			require.ErrorAs(t, err, &e)
		})
	}
}

func TestCanonicalTxHash(t *testing.T) {
	digest := strings.Repeat("0123456789abcdef", 4)
	startsWith1220 := "1220" + digest[4:]
	for _, tc := range []struct {
		name, claimed, want string
	}{
		{name: "a bare digest", claimed: digest, want: digest},
		{name: "a multihash", claimed: "1220" + digest, want: digest},
		{name: "a bare digest that starts with 1220 keeps its prefix", claimed: startsWith1220, want: startsWith1220},
		{name: "upper case", claimed: strings.ToUpper("1220" + digest), want: digest},
		{name: "another 68-digit prefix", claimed: "1221" + digest},
		{name: "66 digits", claimed: "12" + digest},
		{name: "62 digits", claimed: digest[:62]},
		{name: "empty", claimed: ""},
		{name: "a non-ASCII digit", claimed: "\uff10" + digest[1:]},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := canonicalTxHash(tc.claimed)
			assert.Equal(t, tc.want != "", ok)
			assert.Equal(t, tc.want, hex.EncodeToString(got))
		})
	}
}

func TestGetAddresses(t *testing.T) {
	parties := []string{"fac-1::1220aa", "fac-2::1220bb"}
	s := NewFacilitatorSigner(FacilitatorSignerConfig{FacilitatorParties: parties})
	parties[0] = "changed"
	got := s.GetAddresses()
	assert.Equal(t, []string{"fac-1::1220aa", "fac-2::1220bb"}, got)
	got[1] = "changed"
	assert.Equal(t, []string{"fac-1::1220aa", "fac-2::1220bb"}, s.GetAddresses())
}

func TestExecuteSubmission(t *testing.T) {
	ctx := context.Background()
	key, err := hex.DecodeString("a3f720fa38c341339af9d1e9da65374e50bb7ba5cc5c17b39445b0efe7cc076f")
	require.NoError(t, err)
	req := x402canton.ExecuteSubmissionRequest{
		PreparedTransactionBytes: []byte{0, 1, 2},
		SignatureB64:             "c2ln",
		SigningKey:               key,
		Payer:                    testPayer,
		HashingSchemeVersion:     x402canton.HashingSchemeVersionV2,
		SubmissionID:             "x402-settle-abc",
	}
	newSigner := func(t *testing.T, execute http.HandlerFunc) (*FacilitatorSigner, *fakeServer) {
		t.Helper()
		srv := newFakeServer(t, routes{
			"GET /v2/state/ledger-end":                ok(`{"offset":41}`),
			"POST /v2/interactive-submission/execute": execute,
		})
		return NewFacilitatorSigner(FacilitatorSignerConfig{
			Ledger: ledger.Config{ParticipantURL: srv.URL, Token: ledgerToken, UserID: testUser, SynchronizerID: testSync},
		}), srv
	}

	t.Run("relays the signed transaction", func(t *testing.T) {
		s, srv := newSigner(t, ok(`{"updateId":"upd-1"}`))
		res, err := s.ExecuteSubmission(ctx, req)
		require.NoError(t, err)
		assert.Equal(t, x402canton.ExecuteResult{UpdateID: "upd-1"}, res)
		assert.JSONEq(t, `{
			"userId": "`+testUser+`",
			"preparedTransaction": "AAEC",
			"hashingSchemeVersion": "HASHING_SCHEME_VERSION_V2",
			"partySignatures": {"signatures": [{"party": "`+testPayer+`", "signatures": [{
				"format": "SIGNATURE_FORMAT_CONCAT",
				"signature": "c2ln",
				"signingAlgorithmSpec": "SIGNING_ALGORITHM_SPEC_ED25519",
				"signedBy": "1220ee6e28beea64a00657dc7ccc47f8502d21a2c29a56375456b2c61907758ec45d"
			}]}]},
			"submissionId": "x402-settle-abc",
			"deduplicationPeriod": {"Empty": {}}
		}`, string(srv.to("/v2/interactive-submission/execute")[0].Body))
	})

	for _, tc := range []struct {
		status    int
		duplicate bool
	}{{http.StatusServiceUnavailable, false}, {http.StatusConflict, true}} {
		t.Run(http.StatusText(tc.status)+" is an unknown outcome", func(t *testing.T) {
			s, _ := newSigner(t, reply(tc.status, `{}`))
			_, err := s.ExecuteSubmission(ctx, req)
			var unknown *x402canton.SubmissionOutcomeUnknownError
			require.ErrorAs(t, err, &unknown)
			assert.Equal(t, int64(41), unknown.BeginOffset)
			assert.Equal(t, tc.duplicate, unknown.Duplicate)
		})
	}

	t.Run("a definite refusal is the ledger error", func(t *testing.T) {
		s, _ := newSigner(t, reply(http.StatusBadRequest, `{}`))
		_, err := s.ExecuteSubmission(ctx, req)
		var unknown *x402canton.SubmissionOutcomeUnknownError
		assert.False(t, errors.As(err, &unknown))
		var e *ledger.Error
		require.ErrorAs(t, err, &e)
		assert.Equal(t, http.StatusBadRequest, e.Status)
	})
}

func TestLookupSubmission(t *testing.T) {
	req := x402canton.LookupSubmissionRequest{Payer: testPayer, SubmissionID: "x402-settle-abc", PreparedTxHash: "abc", BeginOffset: 41}
	for _, tc := range []struct {
		name string
		rt   routes
		want x402canton.SubmissionLookup
	}{
		{name: "a settled completion is committed", rt: routes{
			"POST /v2/commands/completions": ok(`[{"completionResponse":{"Completion":{"value":{"submissionId":"x402-settle-abc","updateId":"upd-9","status":{"code":0}}}}}]`),
		}, want: x402canton.SubmissionLookup{Status: x402canton.SubmissionCommitted, UpdateID: "upd-9"}},
		{name: "nothing on a participant following the payer is absent", rt: routes{
			"POST /v2/commands/completions":         ok(`[]`),
			"GET /v2/state/ledger-end":              ok(`{"offset":41}`),
			"GET /v2/state/connected-synchronizers": ok(`{"connectedSynchronizers":[{"synchronizerId":"` + testSync + `"}]}`),
		}, want: x402canton.SubmissionLookup{Status: x402canton.SubmissionAbsent}},
		{name: "a failed read is unknown, not an error", rt: routes{
			"POST /v2/commands/completions": reply(http.StatusServiceUnavailable, `{}`),
			"GET /v2/state/ledger-end":      reply(http.StatusServiceUnavailable, `{}`),
		}, want: x402canton.SubmissionLookup{Status: x402canton.SubmissionUnknown}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := newFakeServer(t, tc.rt)
			s := NewFacilitatorSigner(FacilitatorSignerConfig{
				Ledger: ledger.Config{ParticipantURL: srv.URL, Token: ledgerToken, UserID: testUser, SynchronizerID: testSync},
			})
			got, err := s.LookupSubmission(context.Background(), req)
			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
}
