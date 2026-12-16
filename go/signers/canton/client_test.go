package canton

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402canton "github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
)

const (
	holdingIface       = "pkg:Splice.Api.Token.HoldingV1:Holding"
	transferFactory    = "/registry/transfer-instruction/v1/transfer-factory"
	choiceContextData  = `{"values":{"amulet-rules":{"tag":"AV_ContractId","value":"00rules"}}}`
	disclosedContracts = `[{"templateId":"pkg:Splice.AmuletRules:AmuletRules","contractId":"00rules","createdEventBlob":"YmxvYg==","synchronizerId":"global-domain::1220sync"}]`
	factoryAnswer      = `{"factoryId":"00factory","transferKind":"direct","choiceContext":{"choiceContextData":` + choiceContextData + `,"disclosedContracts":` + disclosedContracts + `}}`
	prepareAnswer      = `{"preparedTransaction":"AAEC","preparedTransactionHash":"aGFzaA=="}`
)

var commandIDPattern = regexp.MustCompile(`^x402-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func holdings(pairs ...string) []ledger.Holding {
	var out []ledger.Holding
	for i := 0; i < len(pairs); i += 2 {
		out = append(out, ledger.Holding{ContractID: pairs[i], Amount: pairs[i+1]})
	}
	return out
}

func TestSelectInputHoldings(t *testing.T) {
	for _, tc := range []struct {
		name     string
		holdings []ledger.Holding
		want     string
		chosen   []string
		err      string
	}{
		{name: "picks the smallest single holding that covers the amount", holdings: holdings("a", "5", "b", "10", "c", "3"), want: "4", chosen: []string{"a"}},
		{name: "treats an exactly-equal holding as covering", holdings: holdings("a", "10.0000000000"), want: "10.0000000000", chosen: []string{"a"}},
		{name: "accumulates largest-first when no single holding covers the amount", holdings: holdings("a", "0.9999999999", "b", "0.9999999999"), want: "1.0000000000", chosen: []string{"a", "b"}},
		{name: "selects on exact decimal precision", holdings: holdings("short", "1234567.8901234560", "ok", "1234567.8901234568"), want: "1234567.8901234565", chosen: []string{"ok"}},

		{name: "a tie for the smallest cover keeps the first", holdings: holdings("a", "7", "b", "5", "c", "5"), want: "4", chosen: []string{"b"}},
		{name: "accumulation stops once covered", holdings: holdings("a", "1", "b", "3", "c", "2"), want: "4.5", chosen: []string{"b", "c"}},
		{name: "equal amounts accumulate in holdings order", holdings: holdings("a", "1", "b", "2", "c", "2"), want: "4.5", chosen: []string{"b", "c", "a"}},
		{name: "short funds select every holding, largest first", holdings: holdings("a", "1", "b", "2"), want: "10", chosen: []string{"b", "a"}},
		{name: "no holdings select none", want: "1"},
		{name: "precisions are compared at the finest scale", holdings: holdings("a", "2", "b", "1.99999999999"), want: "1.999999999995", chosen: []string{"a"}},
		{name: "an empty whole or fraction reads as zero", holdings: holdings("a", "5.", "b", ".5"), want: "0.5", chosen: []string{"b"}},
		{name: "a repeated contract id keeps its first place and its last amount", holdings: holdings("a", "1", "b", "4", "a", "4"), want: "3.5", chosen: []string{"a"}},
		{name: "a zero amount takes the smallest holding", holdings: holdings("a", "2", "b", "1"), want: "0", chosen: []string{"b"}},

		{name: "an exponent amount is refused", holdings: holdings("a", "1e3"), want: "1", err: `holding a has amount "1e3", not a decimal`},
		{name: "a signed amount is refused", holdings: holdings("a", "+5"), want: "1", err: `holding a has amount "+5", not a decimal`},
		{name: "a hex amount is refused", holdings: holdings("a", "0x10"), want: "1", err: `holding a has amount "0x10", not a decimal`},
		{name: "a padded amount is refused", holdings: holdings("a", " 5"), want: "1", err: `holding a has amount " 5", not a decimal`},
		{name: "a malformed transfer amount is refused first", holdings: holdings("a", "x"), want: "1.2.3", err: `transfer amount "1.2.3" is not a decimal`},
		{name: "a negative transfer amount is refused", holdings: holdings("a", "5"), want: "-1", err: `transfer amount "-1" is not a decimal`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			chosen, err := selectInputHoldings(tc.holdings, tc.want)
			if tc.err != "" {
				require.EqualError(t, err, tc.err)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.chosen, chosen)
		})
	}
}

func TestDeadline(t *testing.T) {
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC).UnixMilli()
	last := time.Date(9999, 12, 31, 23, 59, 59, 999e6, time.UTC).UnixMilli()
	first := time.Date(0, time.January, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	for _, tc := range []struct {
		name    string
		nowMs   int64
		seconds float64
		want    string
	}{
		{name: "whole seconds", nowMs: now, seconds: 60, want: "2026-12-16T10:01:00.000Z"},
		{name: "a fraction is truncated to the millisecond", nowMs: now, seconds: 0.0019, want: "2026-12-16T10:00:00.001Z"},
		{name: "truncation is toward zero before the epoch", nowMs: 0, seconds: -0.0015, want: "1969-12-31T23:59:59.999Z"},
		{name: "the last millisecond of 9999", nowMs: last, want: "9999-12-31T23:59:59.999Z"},
		{name: "the first millisecond of year 0", nowMs: first, want: "0000-01-01T00:00:00.000Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := deadline(tc.nowMs, tc.seconds)
			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
	for _, tc := range []struct {
		name    string
		nowMs   int64
		seconds float64
	}{
		{name: "NaN", nowMs: now, seconds: math.NaN()},
		{name: "+Inf", nowMs: now, seconds: math.Inf(1)},
		{name: "-Inf", nowMs: now, seconds: math.Inf(-1)},
		{name: "past the year 9999", nowMs: last + 1},
		{name: "before the year 0", nowMs: first - 1},
		{name: "eight thousand years ahead", nowMs: now, seconds: 8000 * 366 * 86400},
		{name: "beyond any timestamp", nowMs: now, seconds: 1e300},
	} {
		t.Run(tc.name+" is refused", func(t *testing.T) {
			_, err := deadline(tc.nowMs, tc.seconds)
			require.ErrorContains(t, err, "puts the deadline out of range")
		})
	}
}

func TestNewClientSigner(t *testing.T) {
	key := newTestKey(t)
	s, err := NewClientSigner(ClientSignerConfig{Party: testPayer, PrivateKeyPEM: key.pem})
	require.NoError(t, err)
	assert.Equal(t, testPayer, s.Party())
	assert.Equal(t, key.pub, s.key.Public())

	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	ecDER, err := x509.MarshalPKCS8PrivateKey(ecKey)
	require.NoError(t, err)
	pemOf := func(typ string, der []byte) string {
		return string(pem.EncodeToMemory(&pem.Block{Type: typ, Bytes: der}))
	}
	for name, tc := range map[string]struct{ pem, err string }{
		"no PEM block":               {pem: "not a key", err: "private key is not a PKCS8 PEM block"},
		"another block type":         {pem: pemOf("EC PRIVATE KEY", ecDER), err: "private key is not a PKCS8 PEM block"},
		"a body that is not DER":     {pem: pemOf("PRIVATE KEY", []byte("junk")), err: "parse private key"},
		"a key of another algorithm": {pem: pemOf("PRIVATE KEY", ecDER), err: "private key is *ecdsa.PrivateKey, not Ed25519"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := NewClientSigner(ClientSignerConfig{Party: testPayer, PrivateKeyPEM: tc.pem})
			require.ErrorContains(t, err, tc.err)
		})
	}
}

// holdingEntry is an active-contracts entry with a HoldingV1 view.
func holdingEntry(cid, owner string, instrument x402canton.InstrumentID, amount string, locked bool) string {
	view := map[string]any{"owner": owner, "instrumentId": instrument, "amount": amount, "lock": nil}
	if locked {
		view["lock"] = map[string]any{"holders": []string{instrument.Admin}}
	}
	b, _ := json.Marshal(map[string]any{"contractEntry": map[string]any{"JsActiveContract": map[string]any{
		"createdEvent": map[string]any{
			"contractId":     cid,
			"templateId":     "pkg:Splice.Amulet:Amulet",
			"interfaceViews": []any{map[string]any{"interfaceId": holdingIface, "viewValue": view}},
		},
	}}})
	return string(b)
}

var (
	amulet = x402canton.InstrumentID{Admin: testAdmin, ID: "Amulet"}
	usdcx  = x402canton.InstrumentID{Admin: testRegistrar, ID: "USDCx"}
)

// ledgerRoutes answer as the payer's participant under /ledger: h-cover is the
// only unlocked holding of the payer that covers 1 CC alone.
func ledgerRoutes(instrument x402canton.InstrumentID) routes {
	acs := "[" + strings.Join([]string{
		holdingEntry("h-small", testPayer, instrument, "0.5", false),
		holdingEntry("h-locked", testPayer, instrument, "1.1", true),
		holdingEntry("h-other-owner", testMerchant, instrument, "1.2", false),
		holdingEntry("h-other-instrument", testPayer, x402canton.InstrumentID{Admin: testAdmin, ID: "Other"}, "1.3", false),
		holdingEntry("h-cover", testPayer, instrument, "1.5", false),
		holdingEntry("h-big", testPayer, instrument, "5.0", false),
	}, ",") + "]"
	return routes{
		"GET /ledger/v2/state/ledger-end":                ok(`{"offset":7}`),
		"POST /ledger/v2/state/active-contracts":         ok(acs),
		"POST /ledger/v2/interactive-submission/prepare": ok(prepareAnswer),
		"POST /scan" + transferFactory:                   ok(factoryAnswer),
	}
}

var fixedNow = time.Date(2026, 12, 16, 10, 0, 0, 123456789, time.UTC)

func newTestClientSigner(t *testing.T, srv *fakeServer, scan ledger.ScanConfig) *ClientSigner {
	t.Helper()
	scan.ScanURL = srv.URL + "/scan"
	s, err := NewClientSigner(ClientSignerConfig{
		Ledger:        ledger.Config{ParticipantURL: srv.URL + "/ledger", Token: ledgerToken, UserID: testUser, SynchronizerID: testSync},
		Scan:          scan,
		Party:         testPayer,
		PrivateKeyPEM: newTestKey(t).pem,
	})
	require.NoError(t, err)
	s.now = func() time.Time { return fixedNow }
	return s
}

func transferRequest(memo string) x402canton.PrepareTransferRequest {
	return x402canton.PrepareTransferRequest{
		Receiver:             testMerchant,
		Amount:               "1.0000000000",
		InstrumentID:         amulet,
		ExecuteBeforeSeconds: 60.5,
		Memo:                 memo,
	}
}

// commandID takes the commandId out of a prepare body, so the rest compares exactly.
func commandID(t *testing.T, body []byte) (string, string) {
	t.Helper()
	var fields map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(body, &fields))
	var id string
	require.NoError(t, json.Unmarshal(fields["commandId"], &id))
	fields["commandId"] = json.RawMessage(`"<commandId>"`)
	rest, err := json.Marshal(fields)
	require.NoError(t, err)
	return id, string(rest)
}

func TestPrepareTransfer(t *testing.T) {
	ctx := context.Background()

	for _, tc := range []struct {
		name, memo, meta string
	}{
		{name: "with a memo", memo: "order-42", meta: `{"values":{"x402.memo":"order-42"}}`},
		{name: "without a memo", meta: `{"values":{}}`},
	} {
		t.Run("sends the prepare "+tc.name, func(t *testing.T) {
			srv := newFakeServer(t, ledgerRoutes(amulet))
			s := newTestClientSigner(t, srv, ledger.ScanConfig{})

			raw, err := s.PrepareTransfer(ctx, transferRequest(tc.memo))
			require.NoError(t, err)
			assert.Equal(t, []byte{0, 1, 2}, raw)

			var order []string
			for _, r := range srv.recorded() {
				order = append(order, r.Method+" "+r.Path)
			}
			assert.Equal(t, []string{
				"GET /ledger/v2/state/ledger-end",
				"POST /ledger/v2/state/active-contracts",
				"POST /scan" + transferFactory,
				"POST /ledger/v2/interactive-submission/prepare",
			}, order)

			assert.Contains(t, string(srv.to("/ledger/v2/state/active-contracts")[0].Body), `"filtersByParty":{"`+testPayer+`":`)

			var resolve struct {
				ChoiceArguments struct {
					Transfer struct {
						InputHoldingCids []string        `json:"inputHoldingCids"`
						Meta             json.RawMessage `json:"meta"`
					} `json:"transfer"`
				} `json:"choiceArguments"`
			}
			require.NoError(t, json.Unmarshal(srv.to("/scan")[0].Body, &resolve))
			assert.Equal(t, []string{"h-cover"}, resolve.ChoiceArguments.Transfer.InputHoldingCids)
			assert.JSONEq(t, tc.meta, string(resolve.ChoiceArguments.Transfer.Meta))

			id, body := commandID(t, srv.to("/ledger/v2/interactive-submission/prepare")[0].Body)
			assert.Regexp(t, commandIDPattern, id)
			assert.JSONEq(t, `{
				"verboseHashing": false,
				"packageIdSelectionPreference": [],
				"userId": "user-1",
				"commandId": "<commandId>",
				"actAs": ["`+testPayer+`"],
				"synchronizerId": "global-domain::1220sync",
				"commands": [{"ExerciseCommand": {
					"templateId": "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferFactory",
					"contractId": "00factory",
					"choice": "TransferFactory_Transfer",
					"choiceArgument": {
						"expectedAdmin": "`+testAdmin+`",
						"transfer": {
							"sender": "`+testPayer+`",
							"receiver": "`+testMerchant+`",
							"amount": "1.0000000000",
							"instrumentId": {"admin": "`+testAdmin+`", "id": "Amulet"},
							"requestedAt": "2026-12-16T09:59:58.123Z",
							"executeBefore": "2026-12-16T10:01:00.623Z",
							"inputHoldingCids": ["h-cover"],
							"meta": `+tc.meta+`
						},
						"extraArgs": {"context": `+choiceContextData+`, "meta": {"values": {}}}
					}
				}}],
				"disclosedContracts": `+disclosedContracts+`
			}`, body)
		})
	}

	t.Run("each prepare has its own command id", func(t *testing.T) {
		srv := newFakeServer(t, ledgerRoutes(amulet))
		s := newTestClientSigner(t, srv, ledger.ScanConfig{})
		for range 2 {
			_, err := s.PrepareTransfer(ctx, transferRequest(""))
			require.NoError(t, err)
		}
		prepares := srv.to("/ledger/v2/interactive-submission/prepare")
		first, _ := commandID(t, prepares[0].Body)
		second, _ := commandID(t, prepares[1].Body)
		assert.NotEqual(t, first, second)
	})

	t.Run("a factory without context or disclosures leaves both out", func(t *testing.T) {
		rt := ledgerRoutes(amulet)
		rt["POST /scan"+transferFactory] = ok(`{"factoryId":"00factory","choiceContext":{}}`)
		srv := newFakeServer(t, rt)
		_, err := newTestClientSigner(t, srv, ledger.ScanConfig{}).PrepareTransfer(ctx, transferRequest(""))
		require.NoError(t, err)
		body := string(srv.to("/ledger/v2/interactive-submission/prepare")[0].Body)
		assert.NotContains(t, body, "disclosedContracts")
		assert.Contains(t, body, `"extraArgs":{"meta":{"values":{}}}`)
	})

	// The ledger token never reaches Scan; a Scan token goes to Scan only.
	for _, scanToken := range []string{"", "SCAN-ONLY"} {
		t.Run("scan token "+scanToken, func(t *testing.T) {
			srv := newFakeServer(t, ledgerRoutes(amulet))
			_, err := newTestClientSigner(t, srv, ledger.ScanConfig{Token: scanToken}).PrepareTransfer(ctx, transferRequest(""))
			require.NoError(t, err)
			scanCalls, ledgerCalls := srv.to("/scan"), srv.to("/ledger")
			require.NotEmpty(t, scanCalls)
			require.Len(t, ledgerCalls, 3)
			want := ""
			if scanToken != "" {
				want = "Bearer " + scanToken
			}
			for _, r := range scanCalls {
				assert.Equal(t, want, r.Header.Get("Authorization"))
			}
			for _, r := range ledgerCalls {
				assert.Equal(t, "Bearer "+ledgerToken, r.Header.Get("Authorization"))
			}
		})
	}

	t.Run("a registry instrument resolves on its token registry", func(t *testing.T) {
		rt := ledgerRoutes(usdcx)
		registryPath := "/registry/api/token-standard/v0/registrars/" + strings.ReplaceAll(testRegistrar, ":", "%3A") + transferFactory
		rt["POST "+registryPath] = ok(factoryAnswer)
		srv := newFakeServer(t, rt)
		s := newTestClientSigner(t, srv, ledger.ScanConfig{Token: "SCAN-ONLY", TokenRegistries: map[string]string{testRegistrar: srv.URL + "/registry"}})
		req := transferRequest("")
		req.InstrumentID = usdcx
		_, err := s.PrepareTransfer(ctx, req)
		require.NoError(t, err)
		assert.Empty(t, srv.to("/scan"))
		resolves := srv.to("/registry")
		require.Len(t, resolves, 1)
		assert.Empty(t, resolves[0].Header.Get("Authorization"))
		assert.Contains(t, string(srv.to("/ledger/v2/interactive-submission/prepare")[0].Body), `"instrumentId":{"admin":"`+testRegistrar+`","id":"USDCx"}`)
	})

	for _, tc := range []struct {
		name   string
		route  string
		answer http.HandlerFunc
		req    func(*x402canton.PrepareTransferRequest)
		err    string
		last   string
	}{
		{name: "a failed ledger end", route: "GET /ledger/v2/state/ledger-end", answer: reply(http.StatusServiceUnavailable, `{}`),
			err: "returned HTTP 503", last: "/ledger/v2/state/ledger-end"},
		{name: "an unreadable holding amount", route: "POST /ledger/v2/state/active-contracts",
			answer: ok("[" + holdingEntry("h-exp", testPayer, amulet, "1e3", false) + "]"),
			err:    `holding h-exp has amount "1e3", not a decimal`, last: "/ledger/v2/state/active-contracts"},
		{name: "a refused resolve", route: "POST /scan" + transferFactory, answer: reply(http.StatusBadRequest, `{}`),
			err: "returned HTTP 400", last: "/scan"},
		{name: "a deadline out of range", req: func(r *x402canton.PrepareTransferRequest) { r.ExecuteBeforeSeconds = math.Inf(1) },
			err: "puts the deadline out of range", last: "/scan"},
		{name: "a refused prepare", route: "POST /ledger/v2/interactive-submission/prepare", answer: reply(http.StatusBadRequest, `{}`),
			err: "returned HTTP 400", last: "/ledger/v2/interactive-submission/prepare"},
		{name: "a prepared transaction that is not base64", route: "POST /ledger/v2/interactive-submission/prepare",
			answer: ok(`{"preparedTransaction":"@@@","preparedTransactionHash":"aGFzaA=="}`),
			err:    "prepare returned a preparedTransaction that is not base64", last: "/ledger/v2/interactive-submission/prepare"},
	} {
		t.Run(tc.name+" stops the prepare", func(t *testing.T) {
			rt := ledgerRoutes(amulet)
			if tc.route != "" {
				rt[tc.route] = tc.answer
			}
			srv := newFakeServer(t, rt)
			req := transferRequest("")
			if tc.req != nil {
				tc.req(&req)
			}
			_, err := newTestClientSigner(t, srv, ledger.ScanConfig{}).PrepareTransfer(ctx, req)
			require.ErrorContains(t, err, tc.err)
			all := srv.recorded()
			assert.True(t, strings.HasPrefix(all[len(all)-1].Path, tc.last), "last request %s", all[len(all)-1].Path)
		})
	}
}

func TestSignPrepared(t *testing.T) {
	ctx := context.Background()
	key := newTestKey(t)
	s, err := NewClientSigner(ClientSignerConfig{Party: testPayer, PrivateKeyPEM: key.pem})
	require.NoError(t, err)

	for _, f := range readFixtures(t) {
		t.Run(f.File, func(t *testing.T) {
			signed, err := s.SignPrepared(ctx, f.raw)
			require.NoError(t, err)
			assert.Equal(t, f.Hash, signed.PreparedTxHashHex)
			assert.Equal(t, x402canton.HashingSchemeVersionV2, signed.HashingSchemeVersion)

			sig, err := base64.StdEncoding.DecodeString(signed.SignatureB64)
			require.NoError(t, err)
			require.Len(t, sig, ed25519.SignatureSize)
			hash, err := hex.DecodeString(f.Hash)
			require.NoError(t, err)
			assert.True(t, ed25519.Verify(key.pub, hash, sig), "the signature covers the raw 32-byte hash")

			again, err := s.SignPrepared(ctx, f.raw)
			require.NoError(t, err)
			assert.Equal(t, signed, again)
		})
	}

	for name, raw := range map[string][]byte{
		"no bytes":                 nil,
		"bytes that do not decode": {0xff, 0xff},
	} {
		t.Run(name+" is not signed", func(t *testing.T) {
			_, err := s.SignPrepared(ctx, raw)
			require.Error(t, err)
		})
	}
}

func TestPrepareTransferKeepsLedgerErrors(t *testing.T) {
	rt := ledgerRoutes(amulet)
	rt["POST /ledger/v2/interactive-submission/prepare"] = reply(http.StatusBadRequest, `{"code":"INVALID_ARGUMENT"}`)
	srv := newFakeServer(t, rt)
	_, err := newTestClientSigner(t, srv, ledger.ScanConfig{}).PrepareTransfer(context.Background(), transferRequest(""))
	var e *ledger.Error
	require.True(t, errors.As(err, &e))
	assert.Equal(t, ledger.CodeHTTPError, e.Code)
	assert.Equal(t, http.StatusBadRequest, e.Status)
}
