package ledger

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

const (
	choiceContextData  = `{"values":{"amulet-rules":{"tag":"AV_ContractId","value":"00rules"}}}`
	disclosedContracts = `[{"templateId":"t","contractId":"00rules","createdEventBlob":"YmxvYg==","synchronizerId":"global-domain::1220sync"}]`
	factoryAnswer      = `{"factoryId":"00factory","transferKind":"direct","choiceContext":{"choiceContextData":` +
		choiceContextData + `,"disclosedContracts":` + disclosedContracts + `}}`
)

var resolveRequest = TransferFactoryRequest{
	Sender:           testParty,
	Receiver:         "merchant::1220m",
	Amount:           "1.0000000000",
	Instrument:       canton.InstrumentID{Admin: holdingAdmin, ID: "Amulet"},
	InputHoldingCids: []string{"h1"},
	Meta:             Meta{"x402.memo": "m"},
}

// newTestScan is a Scan client whose backoff pauses are recorded instead of slept.
func newTestScan(t *testing.T, cfg ScanConfig) (*ScanClient, *[]time.Duration) {
	t.Helper()
	s := NewScanClient(cfg)
	pauses := &[]time.Duration{}
	s.sleep = func(ctx context.Context, d time.Duration) error {
		*pauses = append(*pauses, d)
		return ctx.Err()
	}
	return s, pauses
}

func TestResolveTransferFactoryRequest(t *testing.T) {
	ctx := context.Background()

	t.Run("resolves Canton Coin on the SV registry root", func(t *testing.T) {
		srv := newFakeServer(t, ok(factoryAnswer))
		scan, _ := newTestScan(t, ScanConfig{ScanURL: srv.URL})
		before := time.Now().Truncate(time.Millisecond)
		f, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		after := time.Now()
		require.NoError(t, err)
		assert.Equal(t, "00factory", f.FactoryID)

		req := srv.recorded()[0]
		assert.Equal(t, http.MethodPost, req.Method)
		assert.Equal(t, "/registry/transfer-instruction/v1/transfer-factory", req.URI)
		assert.Equal(t, "application/json", req.Header.Get("Accept"))
		assert.Equal(t, "application/json", req.Header.Get("Content-Type"))
		assert.Empty(t, req.Header.Get("Authorization"))

		var sent struct {
			ChoiceArguments struct {
				Transfer struct {
					RequestedAt   string `json:"requestedAt"`
					ExecuteBefore string `json:"executeBefore"`
				} `json:"transfer"`
			} `json:"choiceArguments"`
		}
		require.NoError(t, json.Unmarshal(req.Body, &sent))
		requestedAt, executeBefore := sent.ChoiceArguments.Transfer.RequestedAt, sent.ChoiceArguments.Transfer.ExecuteBefore
		requested, err := time.Parse("2006-01-02T15:04:05.000Z", requestedAt)
		require.NoError(t, err)
		deadline, err := time.Parse("2006-01-02T15:04:05.000Z", executeBefore)
		require.NoError(t, err)
		assert.False(t, requested.Before(before) || requested.After(after), "requestedAt is now")
		assert.Equal(t, time.Hour, deadline.Sub(requested))
		assert.Equal(t, `{"choiceArguments":{"expectedAdmin":"dso::1220admin","transfer":{"sender":"`+testParty+`",`+
			`"receiver":"merchant::1220m","amount":"1.0000000000","instrumentId":{"admin":"dso::1220admin","id":"Amulet"},`+
			`"requestedAt":"`+requestedAt+`","executeBefore":"`+executeBefore+`","inputHoldingCids":["h1"],`+
			`"meta":{"values":{"x402.memo":"m"}}},"extraArgs":{"context":{"values":{}},"meta":{"values":{}}}},"excludeDebugFields":true}`,
			string(req.Body))
	})

	t.Run("no holdings and no meta are sent empty", func(t *testing.T) {
		srv := newFakeServer(t, ok(factoryAnswer))
		scan, _ := newTestScan(t, ScanConfig{ScanURL: srv.URL})
		_, err := scan.ResolveTransferFactory(ctx, TransferFactoryRequest{Instrument: resolveRequest.Instrument})
		require.NoError(t, err)
		assert.Contains(t, string(srv.recorded()[0].Body), `"inputHoldingCids":[],"meta":{"values":{}}}`)
	})

	t.Run("resolves a registry token on its registrar's registry, without the Scan token", func(t *testing.T) {
		registry := newFakeServer(t, ok(factoryAnswer))
		sv := newFakeServer(t, ok(factoryAnswer))
		scan, _ := newTestScan(t, ScanConfig{ScanURL: sv.URL, Token: "SCAN", TokenRegistries: map[string]string{holdingAdmin: registry.URL}})
		_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		require.NoError(t, err)
		req := registry.recorded()[0]
		assert.Equal(t, "/api/token-standard/v0/registrars/dso%3A%3A1220admin/registry/transfer-instruction/v1/transfer-factory", req.URI)
		assert.Empty(t, req.Header.Get("Authorization"))
		assert.Empty(t, sv.recorded())
	})

	t.Run("a registry on an SV base receives the Scan token", func(t *testing.T) {
		sv := newFakeServer(t, ok(factoryAnswer))
		fallback := newFakeServer(t, ok(factoryAnswer))
		for _, registry := range []string{sv.URL, fallback.URL} {
			scan, _ := newTestScan(t, ScanConfig{ScanURL: sv.URL, FallbackURLs: []string{fallback.URL}, Token: "SCAN",
				TokenRegistries: map[string]string{holdingAdmin: registry}})
			_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
			require.NoError(t, err)
		}
		for _, req := range append(sv.recorded(), fallback.recorded()...) {
			assert.Equal(t, "Bearer SCAN", req.Header.Get("Authorization"))
			assert.Contains(t, req.URI, "/api/token-standard/v0/registrars/")
		}
	})

	t.Run("an empty or another admin's registry entry resolves on the SV Scan", func(t *testing.T) {
		registry := newFakeServer(t, ok(factoryAnswer))
		sv := newFakeServer(t, ok(factoryAnswer))
		for _, registries := range []map[string]string{{holdingAdmin: ""}, {"other::1220": registry.URL}} {
			scan, _ := newTestScan(t, ScanConfig{ScanURL: sv.URL, TokenRegistries: registries})
			_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
			require.NoError(t, err)
		}
		assert.Len(t, sv.to(transferFactoryPath), 2)
		assert.Empty(t, registry.recorded())
	})

	t.Run("sends the Scan token to every SV base", func(t *testing.T) {
		sv := newFakeServer(t, reply(http.StatusServiceUnavailable, ""))
		fallback := newFakeServer(t, ok(factoryAnswer))
		scan, _ := newTestScan(t, ScanConfig{ScanURL: sv.URL, FallbackURLs: []string{fallback.URL}, Token: "SCAN"})
		_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		require.NoError(t, err)
		for _, req := range append(sv.recorded(), fallback.recorded()...) {
			assert.Equal(t, "Bearer SCAN", req.Header.Get("Authorization"))
		}
	})

	t.Run("a token provider is asked per request and wins over the static token", func(t *testing.T) {
		srv := newFakeServer(t, ok(factoryAnswer))
		scan, _ := newTestScan(t, ScanConfig{ScanURL: srv.URL, Token: "STATIC", TokenProvider: func(context.Context) (string, error) { return "P", nil }})
		_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		require.NoError(t, err)
		assert.Equal(t, "Bearer P", srv.recorded()[0].Header.Get("Authorization"))
	})

	t.Run("a failing token provider is a transport error, retried", func(t *testing.T) {
		srv := newFakeServer(t, ok(factoryAnswer))
		scan, pauses := newTestScan(t, ScanConfig{ScanURL: srv.URL, TokenProvider: func(context.Context) (string, error) { return "", errors.New("down") }})
		_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		requireCode(t, err, CodeTransportError)
		assert.Len(t, *pauses, 3)
		assert.Empty(t, srv.recorded())
	})

	t.Run("refuses Canton Coin on a validator scan-proxy", func(t *testing.T) {
		srv := newFakeServer(t, ok(factoryAnswer))
		for _, flavor := range []ScanFlavor{ScanFlavorValidator, "other"} {
			scan, _ := newTestScan(t, ScanConfig{ScanURL: srv.URL, Flavor: flavor})
			_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
			requireCode(t, err, CodeUnsupported)
		}
		assert.Empty(t, srv.recorded())
	})

	t.Run("a validator scan-proxy still resolves a registry token", func(t *testing.T) {
		registry := newFakeServer(t, ok(factoryAnswer))
		scan, _ := newTestScan(t, ScanConfig{ScanURL: "http://validator.invalid", Flavor: ScanFlavorValidator,
			TokenRegistries: map[string]string{holdingAdmin: registry.URL}})
		_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		require.NoError(t, err)
	})

	t.Run("an explicit sv flavor resolves Canton Coin", func(t *testing.T) {
		srv := newFakeServer(t, ok(factoryAnswer))
		scan, _ := newTestScan(t, ScanConfig{ScanURL: srv.URL, Flavor: ScanFlavorSV})
		_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		require.NoError(t, err)
	})
}

func TestResolveTransferFactoryRetries(t *testing.T) {
	ctx := context.Background()
	requirePauses := func(t *testing.T, pauses []time.Duration, n int) {
		t.Helper()
		require.Len(t, pauses, n)
		for i, p := range pauses {
			low := time.Duration(400<<(i%3)) * time.Millisecond
			assert.True(t, p >= low && p < low+150*time.Millisecond, "pause %d is %v", i, p)
		}
	}

	t.Run("retries a transient error 3 times, then fails over", func(t *testing.T) {
		sv := newFakeServer(t, reply(http.StatusServiceUnavailable, ""))
		fallback := newFakeServer(t, ok(factoryAnswer))
		scan, pauses := newTestScan(t, ScanConfig{ScanURL: sv.URL, FallbackURLs: []string{fallback.URL}})
		f, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		require.NoError(t, err)
		assert.Equal(t, "00factory", f.FactoryID)
		assert.Len(t, sv.recorded(), 4)
		assert.Len(t, fallback.recorded(), 1)
		requirePauses(t, *pauses, 3)
	})

	t.Run("recovers on a retry", func(t *testing.T) {
		sv := newFakeServer(t, sequence(reply(http.StatusTooManyRequests, ""), ok(factoryAnswer)))
		scan, pauses := newTestScan(t, ScanConfig{ScanURL: sv.URL})
		_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		require.NoError(t, err)
		assert.Len(t, sv.recorded(), 2)
		requirePauses(t, *pauses, 1)
	})

	for _, status := range []int{400, 401, 403, 404, 409, 422} {
		t.Run(http.StatusText(status)+" is neither retried nor failed over", func(t *testing.T) {
			sv := newFakeServer(t, reply(status, "nope"))
			fallback := newFakeServer(t, ok(factoryAnswer))
			scan, pauses := newTestScan(t, ScanConfig{ScanURL: sv.URL, FallbackURLs: []string{fallback.URL}})
			_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
			e := requireCode(t, err, CodeHTTPError)
			assert.Equal(t, status, e.Status)
			assert.Equal(t, fmt.Sprintf("POST /registry/transfer-instruction/v1/transfer-factory returned HTTP %d", status), e.Message)
			assert.Len(t, sv.recorded(), 1)
			assert.Empty(t, fallback.recorded())
			assert.Empty(t, *pauses)
		})
	}

	t.Run("the last error is returned when every base fails", func(t *testing.T) {
		sv := newFakeServer(t, reply(http.StatusServiceUnavailable, ""))
		fallback := newFakeServer(t, reply(http.StatusBadGateway, ""))
		scan, pauses := newTestScan(t, ScanConfig{ScanURL: sv.URL, FallbackURLs: []string{fallback.URL}})
		_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		assert.Equal(t, http.StatusBadGateway, requireCode(t, err, CodeHTTPError).Status)
		assert.Len(t, sv.recorded(), 4)
		assert.Len(t, fallback.recorded(), 4)
		requirePauses(t, *pauses, 6)
	})

	for name, tc := range map[string]struct {
		handler http.HandlerFunc
		code    string
	}{
		"a timeout":            {hang, CodeTimeout},
		"a dropped connection": {dropConnection, CodeTransportError},
		"an unreadable answer": {ok(`{"factoryId":`), CodeTransportError},
	} {
		t.Run(name+" is retried with its own code", func(t *testing.T) {
			sv := newFakeServer(t, tc.handler)
			scan, pauses := newTestScan(t, ScanConfig{ScanURL: sv.URL, Timeout: 50 * time.Millisecond})
			_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
			requireCode(t, err, tc.code)
			assert.Len(t, sv.recorded(), 4)
			assert.Len(t, *pauses, 3)
		})
	}

	t.Run("a registry has no fallback", func(t *testing.T) {
		registry := newFakeServer(t, reply(http.StatusServiceUnavailable, ""))
		sv := newFakeServer(t, ok(factoryAnswer))
		scan, _ := newTestScan(t, ScanConfig{ScanURL: sv.URL, FallbackURLs: []string{sv.URL + "/2"},
			TokenRegistries: map[string]string{holdingAdmin: registry.URL}})
		_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		requireCode(t, err, CodeHTTPError)
		assert.Len(t, registry.recorded(), 4)
		assert.Empty(t, sv.recorded())
	})

	t.Run("fallbacks skip empty entries and the primary base", func(t *testing.T) {
		sv := newFakeServer(t, reply(http.StatusServiceUnavailable, ""))
		fallback := newFakeServer(t, ok(factoryAnswer))
		scan, _ := newTestScan(t, ScanConfig{ScanURL: sv.URL, FallbackURLs: []string{"", sv.URL, fallback.URL}})
		_, err := scan.ResolveTransferFactory(ctx, resolveRequest)
		require.NoError(t, err)
		assert.Len(t, sv.recorded(), 4)
		assert.Len(t, fallback.recorded(), 1)
	})

	t.Run("a cancelled call stops retrying", func(t *testing.T) {
		sv := newFakeServer(t, ok(factoryAnswer))
		scan, pauses := newTestScan(t, ScanConfig{ScanURL: sv.URL})
		cancelled, cancel := context.WithCancel(ctx)
		cancel()
		_, err := scan.ResolveTransferFactory(cancelled, resolveRequest)
		assert.ErrorIs(t, err, context.Canceled)
		assert.Len(t, *pauses, 1)
		assert.Empty(t, sv.recorded())
	})

	t.Run("the backoff is 400 ms doubling plus under 150 ms of jitter", func(t *testing.T) {
		for attempt := range 3 {
			low := time.Duration(400<<attempt) * time.Millisecond
			for range 50 {
				d := scanBackoff(attempt)
				assert.True(t, d >= low && d < low+150*time.Millisecond, "attempt %d: %v", attempt, d)
			}
		}
	})
}

func TestResolveTransferFactoryAnswer(t *testing.T) {
	ctx := context.Background()
	resolve := func(t *testing.T, answer string) (*TransferFactory, error) {
		t.Helper()
		srv := newFakeServer(t, ok(answer))
		scan, _ := newTestScan(t, ScanConfig{ScanURL: srv.URL})
		return scan.ResolveTransferFactory(ctx, resolveRequest)
	}

	t.Run("passes the choice context and disclosed contracts on as Scan sent them", func(t *testing.T) {
		f, err := resolve(t, factoryAnswer)
		require.NoError(t, err)
		assert.Equal(t, "00factory", f.FactoryID)
		assert.JSONEq(t, choiceContextData, string(f.ChoiceContextData))
		assert.JSONEq(t, disclosedContracts, string(f.DisclosedContracts))
	})

	for name, tc := range map[string]struct {
		answer             string
		context, disclosed string
	}{
		"null fields stay null":              {`{"factoryId":"f","choiceContext":{"choiceContextData":null,"disclosedContracts":null}}`, "null", "null"},
		"absent fields stay absent":          {`{"factoryId":"f","choiceContext":{}}`, "", ""},
		"a string choiceContext has neither": {`{"factoryId":"f","choiceContext":"x"}`, "", ""},
		"a list choiceContext has neither":   {`{"factoryId":"f","choiceContext":[1]}`, "", ""},
		"no transferKind is fine":            {`{"factoryId":"f","choiceContext":{"disclosedContracts":[]}}`, "", "[]"},
	} {
		t.Run(name, func(t *testing.T) {
			f, err := resolve(t, tc.answer)
			require.NoError(t, err)
			assert.Equal(t, "f", f.FactoryID)
			assert.Equal(t, tc.context, string(f.ChoiceContextData))
			assert.Equal(t, tc.disclosed, string(f.DisclosedContracts))
		})
	}

	for name, answer := range map[string]string{
		"no choiceContext":            `{"factoryId":"f"}`,
		"a null choiceContext":        `{"factoryId":"f","choiceContext":null}`,
		"a null answer":               `null`,
		"a list answer":               `[]`,
		"no factoryId":                `{"choiceContext":{}}`,
		"a numeric factoryId":         `{"factoryId":1,"choiceContext":{}}`,
		"keys in another letter case": `{"FactoryId":"f","ChoiceContext":{}}`,
	} {
		t.Run(name+" is an invalid response", func(t *testing.T) {
			_, err := resolve(t, answer)
			requireCode(t, err, CodeInvalidResponse)
		})
	}
}

// TestTransferFlow runs the client's ledger and Scan calls against one server:
// the resolved factory feeds the prepare as Scan sent it, and Scan only ever
// sees its own token.
func TestTransferFlow(t *testing.T) {
	ctx := context.Background()
	for _, scanToken := range []string{"", "SCAN-ONLY"} {
		t.Run("scan token "+scanToken, func(t *testing.T) {
			srv := newFakeServer(t, routes{
				"GET /ledger/v2/state/ledger-end":                ok(`{"offset": 7}`),
				"POST /ledger/v2/state/active-contracts":         ok(`[` + nested(holdingEvent("h1", testParty, holdingAdmin, "Amulet", "5.0")) + `]`),
				"POST /ledger/v2/interactive-submission/prepare": ok(`{"preparedTransaction":"AAEC","preparedTransactionHash":"aGFzaA=="}`),
				"POST /scan" + transferFactoryPath:               ok(factoryAnswer),
			}.serve)
			ledger := NewClient(Config{ParticipantURL: srv.URL + "/ledger", Token: "LEDGER-SECRET", UserID: testUser, SynchronizerID: testSync})
			scan := NewScanClient(ScanConfig{ScanURL: srv.URL + "/scan", Token: scanToken})
			instrument := canton.InstrumentID{Admin: holdingAdmin, ID: "Amulet"}

			holdings, err := ledger.ReadHoldingsV1(ctx, testParty, instrument)
			require.NoError(t, err)
			require.Len(t, holdings, 1)
			f, err := scan.ResolveTransferFactory(ctx, TransferFactoryRequest{Sender: testParty, Receiver: "merchant::1220m",
				Amount: "1.0", Instrument: instrument, InputHoldingCids: []string{holdings[0].ContractID}})
			require.NoError(t, err)
			_, err = ledger.InteractiveSubmissionPrepare(ctx, PrepareRequest{
				CommandID: "x402-cmd",
				ActAs:     []string{testParty},
				Commands: []ExerciseCommand{{TemplateID: TransferFactoryTemplateID, ContractID: f.FactoryID, Choice: "TransferFactory_Transfer",
					ChoiceArgument: TransferChoiceArgument{ExpectedAdmin: instrument.Admin, ExtraArgs: ExtraArgs{Context: f.ChoiceContextData}}}},
				DisclosedContracts: f.DisclosedContracts,
			})
			require.NoError(t, err)

			var prepared struct {
				Commands []struct {
					ExerciseCommand struct {
						ContractID     string `json:"contractId"`
						ChoiceArgument struct {
							ExtraArgs struct {
								Context json.RawMessage `json:"context"`
							} `json:"extraArgs"`
						} `json:"choiceArgument"`
					} `json:"ExerciseCommand"`
				} `json:"commands"`
				DisclosedContracts json.RawMessage `json:"disclosedContracts"`
			}
			require.NoError(t, json.Unmarshal(srv.to("/ledger/v2/interactive-submission/prepare")[0].Body, &prepared))
			assert.Equal(t, "00factory", prepared.Commands[0].ExerciseCommand.ContractID)
			assert.JSONEq(t, choiceContextData, string(prepared.Commands[0].ExerciseCommand.ChoiceArgument.ExtraArgs.Context))
			assert.JSONEq(t, disclosedContracts, string(prepared.DisclosedContracts))

			scanCalls, ledgerCalls := srv.to("/scan"), srv.to("/ledger")
			require.NotEmpty(t, scanCalls)
			require.Len(t, ledgerCalls, 3)
			for _, req := range scanCalls {
				want := ""
				if scanToken != "" {
					want = "Bearer " + scanToken
				}
				assert.Equal(t, want, req.Header.Get("Authorization"))
			}
			for _, req := range ledgerCalls {
				assert.Equal(t, "Bearer LEDGER-SECRET", req.Header.Get("Authorization"))
			}
		})
	}
}
