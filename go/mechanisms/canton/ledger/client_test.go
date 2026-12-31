package ledger

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

func TestRequestsFollowNoRedirect(t *testing.T) {
	target := newFakeServer(t, ok(`{"offset": 42}`))
	srv := newFakeServer(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+r.URL.Path, http.StatusTemporaryRedirect)
	})
	c, _ := newTestClient(t, srv.URL)
	_, err := c.getLedgerEnd(context.Background())
	assert.Equal(t, http.StatusTemporaryRedirect, requireCode(t, err, CodeHTTPError).Status)
	assert.Empty(t, target.recorded())
}

func TestGetLedgerEnd(t *testing.T) {
	ctx := context.Background()

	t.Run("reads the offset with the ledger headers", func(t *testing.T) {
		srv := newFakeServer(t, ok(`{"offset": 42}`))
		c, _ := newTestClient(t, srv.URL)
		end, err := c.getLedgerEnd(ctx)
		require.NoError(t, err)
		assert.Equal(t, int64(42), end)
		req := srv.recorded()[0]
		assert.Equal(t, http.MethodGet, req.Method)
		assert.Equal(t, "/v2/state/ledger-end", req.URI)
		assert.Equal(t, "Bearer LEDGER", req.Header.Get("Authorization"))
		assert.Equal(t, "application/json", req.Header.Get("Content-Type"))
		assert.Empty(t, req.Body)
	})

	for name, tc := range map[string]struct {
		body string
		want int64
		code string
	}{
		"integral float":    {`{"offset": 5.0}`, 5, ""},
		"exponent":          {`{"offset": 1e3}`, 1000, ""},
		"byte order mark":   {"\ufeff{\"offset\": 7}", 7, ""},
		"duplicate key":     {`{"offset": 1, "offset": 8}`, 8, ""},
		"missing":           {`{}`, 0, CodeInvalidResponse},
		"other key case":    {`{"Offset": 3}`, 0, CodeInvalidResponse},
		"string":            {`{"offset": "42"}`, 0, CodeInvalidResponse},
		"null answer":       {`null`, 0, CodeInvalidResponse},
		"list answer":       {`[]`, 0, CodeInvalidResponse},
		"infinite":          {`{"offset": 1e400}`, 0, CodeInvalidResponse},
		"fractional":        {`{"offset": 1.5}`, 0, CodeInvalidResponse},
		"beyond int64":      {`{"offset": 1e19}`, 0, CodeInvalidResponse},
		"not JSON":          {`{"offset":`, 0, CodeTransportError},
		"data after JSON":   {`{"offset": 1} x`, 0, CodeTransportError},
		"two JSON values":   {`{"offset": 1}{}`, 0, CodeTransportError},
		"empty body":        {``, 0, CodeTransportError},
		"second order mark": {"\ufeff\ufeff{\"offset\": 7}", 0, CodeTransportError},
	} {
		t.Run(name, func(t *testing.T) {
			srv := newFakeServer(t, ok(tc.body))
			c, _ := newTestClient(t, srv.URL)
			end, err := c.getLedgerEnd(ctx)
			if tc.code == "" {
				require.NoError(t, err)
				assert.Equal(t, tc.want, end)
				return
			}
			requireCode(t, err, tc.code)
		})
	}

	t.Run("a non-2xx answer is HTTP_ERROR with the start of its body", func(t *testing.T) {
		srv := newFakeServer(t, reply(http.StatusServiceUnavailable, strings.Repeat("é", 2000)))
		c, _ := newTestClient(t, srv.URL)
		_, err := c.getLedgerEnd(ctx)
		e := requireCode(t, err, CodeHTTPError)
		assert.Equal(t, http.StatusServiceUnavailable, e.Status)
		assert.Equal(t, "GET /v2/state/ledger-end returned HTTP 503", e.Message)
		assert.Equal(t, strings.Repeat("é", errorBodyMaxUnits), e.ResponseBody)
	})

	t.Run("an error body that cannot be read is kept empty", func(t *testing.T) {
		srv := newFakeServer(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Length", "100")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte("short"))
		})
		c, _ := newTestClient(t, srv.URL)
		_, err := c.getLedgerEnd(ctx)
		e := requireCode(t, err, CodeHTTPError)
		assert.Equal(t, http.StatusInternalServerError, e.Status)
		assert.Empty(t, e.ResponseBody)
	})

	t.Run("an unreadable answer is TRANSPORT_ERROR", func(t *testing.T) {
		srv := newFakeServer(t, ok(`{"offset":`))
		c, _ := newTestClient(t, srv.URL)
		_, err := c.getLedgerEnd(ctx)
		e := requireCode(t, err, CodeTransportError)
		assert.True(t, strings.HasPrefix(e.Message, "GET /v2/state/ledger-end failed: "), e.Message)
	})

	t.Run("a request past its timeout is TIMEOUT", func(t *testing.T) {
		srv := newFakeServer(t, hang)
		c := NewClient(Config{ParticipantURL: srv.URL, Timeout: 50 * time.Millisecond})
		_, err := c.getLedgerEnd(ctx)
		e := requireCode(t, err, CodeTimeout)
		assert.Equal(t, "GET /v2/state/ledger-end aborted after 50ms", e.Message)
		assert.ErrorIs(t, err, context.DeadlineExceeded)
	})

	t.Run("a body cut by the timeout is TIMEOUT", func(t *testing.T) {
		srv := newFakeServer(t, func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"offset":`))
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		})
		c := NewClient(Config{ParticipantURL: srv.URL, Timeout: 50 * time.Millisecond})
		_, err := c.getLedgerEnd(ctx)
		requireCode(t, err, CodeTimeout)
	})

	t.Run("a dropped connection is TRANSPORT_ERROR", func(t *testing.T) {
		srv := newFakeServer(t, dropConnection)
		c, _ := newTestClient(t, srv.URL)
		_, err := c.getLedgerEnd(ctx)
		requireCode(t, err, CodeTransportError)
	})

	t.Run("an unusable URL is TRANSPORT_ERROR", func(t *testing.T) {
		c := NewClient(Config{ParticipantURL: "http://bad host"})
		_, err := c.getLedgerEnd(ctx)
		requireCode(t, err, CodeTransportError)
	})

	t.Run("a cancelled call is TRANSPORT_ERROR wrapping the cancellation", func(t *testing.T) {
		srv := newFakeServer(t, ok(`{"offset": 1}`))
		c, _ := newTestClient(t, srv.URL)
		cancelled, cancel := context.WithCancel(ctx)
		cancel()
		_, err := c.getLedgerEnd(cancelled)
		requireCode(t, err, CodeTransportError)
		assert.ErrorIs(t, err, context.Canceled)
	})

	t.Run("a token provider is asked on every request and wins over the static token", func(t *testing.T) {
		srv := newFakeServer(t, ok(`{"offset": 1}`))
		n := 0
		c := NewClient(Config{ParticipantURL: srv.URL, Token: "STATIC", TokenProvider: func(context.Context) (string, error) {
			n++
			return fmt.Sprintf("T%d", n), nil
		}})
		for range 2 {
			_, err := c.getLedgerEnd(ctx)
			require.NoError(t, err)
		}
		reqs := srv.recorded()
		assert.Equal(t, "Bearer T1", reqs[0].Header.Get("Authorization"))
		assert.Equal(t, "Bearer T2", reqs[1].Header.Get("Authorization"))
	})

	t.Run("a failing token provider is TRANSPORT_ERROR and sends nothing", func(t *testing.T) {
		srv := newFakeServer(t, ok(`{"offset": 1}`))
		c := NewClient(Config{ParticipantURL: srv.URL, TokenProvider: func(context.Context) (string, error) {
			return "", errors.New("oidc down")
		}})
		_, err := c.getLedgerEnd(ctx)
		e := requireCode(t, err, CodeTransportError)
		assert.Equal(t, "GET /v2/state/ledger-end failed: oidc down", e.Message)
		assert.Empty(t, srv.recorded())
	})
}

const holdingAdmin = "dso::1220admin"

// holdingEvent is a created event with one HoldingV1 view.
func holdingEvent(cid, owner, admin, id, amount string) string {
	return fmt.Sprintf(`{"contractId":%q,"templateId":"0f:Splice.Amulet:Amulet","interfaceViews":[`+
		`{"interfaceId":"0f:Splice.Api.Token.HoldingV1:Holding","viewValue":`+
		`{"owner":%q,"instrumentId":{"admin":%q,"id":%q},"amount":%q}}]}`, cid, owner, admin, id, amount)
}

func activeContract(event string) string {
	return `{"contractEntry":{"JsActiveContract":{"createdEvent":` + event + `}}}`
}

func TestReadHoldingsV1(t *testing.T) {
	ctx := context.Background()
	amulet := canton.InstrumentID{Admin: holdingAdmin, ID: "Amulet"}
	const route = "/v2/state/active-contracts-page"
	read := func(t *testing.T, answer http.HandlerFunc) ([]Holding, *fakeServer, error) {
		t.Helper()
		srv := newFakeServer(t, routes{"POST " + route: answer}.serve)
		c, _ := newTestClient(t, srv.URL)
		holdings, err := c.ReadHoldingsV1(ctx, testParty, amulet)
		return holdings, srv, err
	}
	page := func(contracts string) http.HandlerFunc {
		return ok(`{"activeContracts":[` + contracts + `],"activeAtOffset":9}`)
	}

	good := holdingEvent("h1", testParty, holdingAdmin, "Amulet", "5.0000000000")
	h1 := []Holding{{ContractID: "h1", Amount: "5.0000000000"}}

	t.Run("reads the HoldingV1 interface page by page", func(t *testing.T) {
		second := `{"activeContracts":[` + activeContract(holdingEvent("h2", testParty, holdingAdmin, "Amulet", "0.5")) + `],"nextPageToken":null}`
		holdings, srv, err := read(t, func(w http.ResponseWriter, r *http.Request) {
			var query struct {
				PageToken string `json:"pageToken"`
			}
			assert.NoError(t, json.NewDecoder(r.Body).Decode(&query))
			answer := map[string]string{
				"":   `{"activeContracts":[` + activeContract(good) + `],"nextPageToken":"t1"}`,
				"t1": second,
			}[query.PageToken]
			ok(answer)(w, r)
		})
		require.NoError(t, err)
		assert.Equal(t, []Holding{{"h1", "5.0000000000"}, {"h2", "0.5"}}, holdings)
		eventFormat := `"eventFormat":{"filtersByParty":{"` + testParty + `":{"cumulative":[{"identifierFilter":` +
			`{"InterfaceFilter":{"value":{"interfaceId":"#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding",` +
			`"includeInterfaceView":true,"includeCreatedEventBlob":false}}}}]}},"verbose":false}`
		pages := srv.to(route)
		require.Len(t, pages, 2)
		assert.JSONEq(t, `{`+eventFormat+`}`, string(pages[0].Body))
		assert.JSONEq(t, `{`+eventFormat+`,"pageToken":"t1"}`, string(pages[1].Body))
	})

	for name, tc := range map[string]struct {
		contracts string
		want      []Holding
	}{
		"a holding":                          {activeContract(good), h1},
		"no contracts":                       {``, nil},
		"an entry without an event":          {`{},null`, nil},
		"a locked holding":                   {activeContract(strings.Replace(good, `"amount"`, `"lock":{"holders":[]},"amount"`, 1)), nil},
		"a null lock is unlocked":            {activeContract(strings.Replace(good, `"amount"`, `"lock":null,"amount"`, 1)), h1},
		"a zero amount":                      {activeContract(holdingEvent("h1", testParty, holdingAdmin, "Amulet", "0.0000000000")), nil},
		"an amount that is not a number":     {activeContract(holdingEvent("h1", testParty, holdingAdmin, "Amulet", "five")), nil},
		"a hex amount, as Number() reads it": {activeContract(holdingEvent("h1", testParty, holdingAdmin, "Amulet", "0x1A")), []Holding{{"h1", "0x1A"}}},
		"an amount that is not a string":     {activeContract(strings.Replace(good, `"5.0000000000"`, `5`, 1)), nil},
		"another owner":                      {activeContract(holdingEvent("h1", "other::1220", holdingAdmin, "Amulet", "5.0")), nil},
		"another admin":                      {activeContract(holdingEvent("h1", testParty, "other::1220", "Amulet", "5.0")), nil},
		"another instrument":                 {activeContract(holdingEvent("h1", testParty, holdingAdmin, "USDCx", "5.0")), nil},
		"no contract id":                     {activeContract(strings.Replace(good, `"contractId":"h1",`, ``, 1)), nil},
		"a contract id that is not a string": {activeContract(strings.Replace(good, `"contractId":"h1"`, `"contractId":7`, 1)), nil},
		"no interface views":                 {activeContract(`{"contractId":"h1"}`), nil},
		"only other interface views":         {activeContract(`{"contractId":"h1","interfaceViews":[{"interfaceId":"0f:Splice.Api.Token.MetadataV1:AnyContract","viewValue":{}}]}`), nil},
		"the view is found by its suffix": {activeContract(strings.Replace(good, `"interfaceViews":[`,
			`"interfaceViews":[{"interfaceId":"0f:Splice.Api.Token.MetadataV1:AnyContract","viewValue":{}},`, 1)), h1},
		"views after the holding view are not read": {activeContract(strings.Replace(good, `}}]}`, `}},null]}`, 1)), h1},
	} {
		t.Run(name, func(t *testing.T) {
			holdings, _, err := read(t, page(tc.contracts))
			require.NoError(t, err)
			assert.Equal(t, tc.want, holdings)
		})
	}

	for name, answer := range map[string]http.HandlerFunc{
		"a null answer":                    ok(`null`),
		"an answer without a list":         ok(`{}`),
		"a list as the answer":             ok(`[]`),
		"interfaceViews as an object":      page(activeContract(`{"contractId":"h1","interfaceViews":{}}`)),
		"interfaceViews as a string":       page(activeContract(`{"contractId":"h1","interfaceViews":"v"}`)),
		"a view without an interface id":   page(activeContract(`{"contractId":"h1","interfaceViews":[{"viewValue":{}}]}`)),
		"a null view before the holding":   page(activeContract(strings.Replace(good, `"interfaceViews":[`, `"interfaceViews":[null,`, 1))),
		"a numeric interface id":           page(activeContract(`{"contractId":"h1","interfaceViews":[{"interfaceId":1}]}`)),
		"a bad event after a good holding": page(activeContract(good) + `,` + activeContract(`{"interfaceViews":{}}`)),
	} {
		t.Run(name+" is unreadable", func(t *testing.T) {
			_, _, err := read(t, answer)
			requireCode(t, err, CodeInvalidResponse)
		})
	}

	t.Run("a failed read is an error", func(t *testing.T) {
		_, _, err := read(t, reply(http.StatusBadRequest, ""))
		assert.Equal(t, http.StatusBadRequest, requireCode(t, err, CodeHTTPError).Status)
	})
}

func TestInteractiveSubmissionPrepare(t *testing.T) {
	ctx := context.Background()
	transfer := TransferChoiceArgument{
		ExpectedAdmin: holdingAdmin,
		Transfer: Transfer{
			Sender:           testParty,
			Receiver:         "merchant::1220m",
			Amount:           "1.0000000000",
			InstrumentID:     canton.InstrumentID{Admin: holdingAdmin, ID: "Amulet"},
			RequestedAt:      "2026-12-16T10:00:00.000Z",
			ExecuteBefore:    "2026-12-16T10:01:00.000Z",
			InputHoldingCids: []string{"h1"},
			Meta:             Meta{"x402.memo": "a<b&c"},
		},
		ExtraArgs: ExtraArgs{Context: json.RawMessage(`{"values":{"k":{"tag":"AV_Text","value":"v"}}}`)},
	}
	command := ExerciseCommand{TemplateID: TransferFactoryTemplateID, ContractID: "00factory", Choice: "TransferFactory_Transfer", ChoiceArgument: transfer}
	prepareServer := func(t *testing.T, answer http.HandlerFunc) (*Client, *fakeServer) {
		t.Helper()
		srv := newFakeServer(t, routes{"POST /v2/interactive-submission/prepare": answer}.serve)
		c, _ := newTestClient(t, srv.URL)
		return c, srv
	}
	answer := ok(`{"preparedTransaction":"AAEC","preparedTransactionHash":"aGFzaA=="}`)

	t.Run("sends the body the reference client sends", func(t *testing.T) {
		c, srv := prepareServer(t, answer)
		prepared, err := c.InteractiveSubmissionPrepare(ctx, PrepareRequest{
			CommandID:          "x402-cmd",
			ActAs:              []string{testParty},
			Commands:           []ExerciseCommand{command},
			DisclosedContracts: json.RawMessage(`[{"templateId":"t","contractId":"c","createdEventBlob":"b","synchronizerId":"s"}]`),
		})
		require.NoError(t, err)
		assert.Equal(t, "AAEC", prepared)
		assert.Equal(t, `{"verboseHashing":false,"packageIdSelectionPreference":[],"userId":"user-1","commandId":"x402-cmd",`+
			`"actAs":["`+testParty+`"],"synchronizerId":"global-domain::1220sync","commands":[{"ExerciseCommand":`+
			`{"templateId":"#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferFactory",`+
			`"contractId":"00factory","choice":"TransferFactory_Transfer","choiceArgument":{"expectedAdmin":"dso::1220admin",`+
			`"transfer":{"sender":"`+testParty+`","receiver":"merchant::1220m","amount":"1.0000000000",`+
			`"instrumentId":{"admin":"dso::1220admin","id":"Amulet"},"requestedAt":"2026-12-16T10:00:00.000Z",`+
			`"executeBefore":"2026-12-16T10:01:00.000Z","inputHoldingCids":["h1"],"meta":{"values":{"x402.memo":"a<b&c"}}},`+
			`"extraArgs":{"context":{"values":{"k":{"tag":"AV_Text","value":"v"}}},"meta":{"values":{}}}}}}],`+
			`"disclosedContracts":[{"templateId":"t","contractId":"c","createdEventBlob":"b","synchronizerId":"s"}]}`,
			string(srv.recorded()[0].Body))
	})

	t.Run("absent values are left out or empty, as JSON.stringify leaves them", func(t *testing.T) {
		c, srv := prepareServer(t, answer)
		bare := ExerciseCommand{TemplateID: TransferFactoryTemplateID, ContractID: "f", Choice: "TransferFactory_Transfer",
			ChoiceArgument: TransferChoiceArgument{Transfer: Transfer{}}}
		_, err := c.InteractiveSubmissionPrepare(ctx, PrepareRequest{CommandID: "x402-cmd", ActAs: []string{testParty}, Commands: []ExerciseCommand{bare}})
		require.NoError(t, err)
		body := string(srv.recorded()[0].Body)
		assert.NotContains(t, body, "disclosedContracts")
		assert.NotContains(t, body, `"context"`)
		assert.Contains(t, body, `"inputHoldingCids":[],"meta":{"values":{}}`)
		assert.Contains(t, body, `"extraArgs":{"meta":{"values":{}}}`)
	})

	t.Run("null disclosed contracts stay null", func(t *testing.T) {
		c, srv := prepareServer(t, answer)
		_, err := c.InteractiveSubmissionPrepare(ctx, PrepareRequest{CommandID: "x402-cmd", Commands: []ExerciseCommand{command}, DisclosedContracts: json.RawMessage(`null`)})
		require.NoError(t, err)
		assert.Contains(t, string(srv.recorded()[0].Body), `"disclosedContracts":null`)
	})

	for name, body := range map[string]string{
		"no hash":                     `{"preparedTransaction":"AAEC"}`,
		"no transaction":              `{"preparedTransactionHash":"aGFzaA=="}`,
		"an empty transaction":        `{"preparedTransaction":"","preparedTransactionHash":"aGFzaA=="}`,
		"a non-string":                `{"preparedTransaction":1,"preparedTransactionHash":"aGFzaA=="}`,
		"a null answer":               `null`,
		"a list answer":               `[]`,
		"keys in another letter case": `{"PreparedTransaction":"AAEC","PreparedTransactionHash":"aGFzaA=="}`,
	} {
		t.Run(name+" is an incomplete response", func(t *testing.T) {
			c, _ := prepareServer(t, ok(body))
			_, err := c.InteractiveSubmissionPrepare(ctx, PrepareRequest{CommandID: "x402-cmd", Commands: []ExerciseCommand{command}})
			e := requireCode(t, err, CodeInvalidResponse)
			assert.Equal(t, "interactive-submission/prepare returned incomplete response", e.Message)
		})
	}

	t.Run("a refused prepare is HTTP_ERROR", func(t *testing.T) {
		c, _ := prepareServer(t, reply(http.StatusBadRequest, `{"code":"INVALID_ARGUMENT"}`))
		_, err := c.InteractiveSubmissionPrepare(ctx, PrepareRequest{CommandID: "x402-cmd", Commands: []ExerciseCommand{command}})
		e := requireCode(t, err, CodeHTTPError)
		assert.Equal(t, `{"code":"INVALID_ARGUMENT"}`, e.ResponseBody)
	})

	t.Run("a body that cannot be encoded is TRANSPORT_ERROR", func(t *testing.T) {
		c, srv := prepareServer(t, answer)
		_, err := c.InteractiveSubmissionPrepare(ctx, PrepareRequest{CommandID: "x402-cmd", DisclosedContracts: json.RawMessage(`{`)})
		requireCode(t, err, CodeTransportError)
		assert.Empty(t, srv.recorded())
	})
}

func TestFollows(t *testing.T) {
	ctx := context.Background()
	const connected = `{"synchronizerAlias":"global","synchronizerId":"` + testSync + `"}`
	for name, tc := range map[string]struct {
		body string
		want bool
		code string
	}{
		"connected to the synchronizer":      {`{"connectedSynchronizers":[` + connected + `]}`, true, ""},
		"connected to it among others":       {`{"connectedSynchronizers":[{"synchronizerId":"other::1220"},` + connected + `]}`, true, ""},
		"connected to another one":           {`{"connectedSynchronizers":[{"synchronizerId":"other::1220"}]}`, false, ""},
		"hosted elsewhere or not connected":  {`{"connectedSynchronizers":[]}`, false, ""},
		"entries that are not synchronizers": {`{"connectedSynchronizers":[null,1,"` + testSync + `"]}`, false, ""},
		"an answer without the list":         {`{}`, false, CodeInvalidResponse},
		"a null answer":                      {`null`, false, CodeInvalidResponse},
	} {
		t.Run(name, func(t *testing.T) {
			srv := newFakeServer(t, ok(tc.body))
			c, _ := newTestClient(t, srv.URL)
			follows, err := c.follows(ctx, testParty)
			if tc.code != "" {
				requireCode(t, err, tc.code)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.want, follows)
			assert.Equal(t, "/v2/state/connected-synchronizers?party=payer%3A%3A1220"+strings.Repeat("a", 64), srv.recorded()[0].URI)
		})
	}

	t.Run("a refused read is HTTP_ERROR", func(t *testing.T) {
		srv := newFakeServer(t, reply(http.StatusForbidden, ""))
		c, _ := newTestClient(t, srv.URL)
		_, err := c.follows(ctx, testParty)
		requireCode(t, err, CodeHTTPError)
	})
}

// updateTx is an update carrying a signed transaction.
func updateTx(hash, updateID string) string {
	return `{"update":{"Transaction":{"value":{"transactionHash":"` + hash + `","updateId":"` + updateID + `"}}}}`
}

func TestFindUpdateID(t *testing.T) {
	ctx := context.Background()
	find := func(t *testing.T, end string, updates http.HandlerFunc) (string, *fakeServer, error) {
		t.Helper()
		srv := newFakeServer(t, routes{
			"GET /v2/state/ledger-end": ok(`{"offset": ` + end + `}`),
			"POST /v2/updates":         updates,
		}.serve)
		c, _ := newTestClient(t, srv.URL)
		id, err := c.findUpdateID(ctx, testParty, "ab", 10)
		return id, srv, err
	}

	t.Run("reads the range up to the ledger end and matches the signed hash", func(t *testing.T) {
		id, srv, err := find(t, "30", ok(`[`+updateTx("cd", "1220-a")+`,`+updateTx("ab", "1220-b")+`]`))
		require.NoError(t, err)
		assert.Equal(t, "1220-b", id)
		assert.JSONEq(t, `{"beginExclusive":10,"endInclusive":30,"updateFormat":{"includeTransactions":{"eventFormat":`+
			`{"filtersByParty":{"`+testParty+`":{"cumulative":[{"identifierFilter":{"WildcardFilter":`+
			`{"value":{"includeCreatedEventBlob":false}}}}]}},"verbose":false},"transactionShape":"TRANSACTION_SHAPE_ACS_DELTA"}}}`,
			string(srv.to("/v2/updates")[0].Body))
	})

	for name, tc := range map[string]struct {
		updates string
		want    string
	}{
		"no transaction with the hash":           {`[` + updateTx("cd", "1220-a") + `]`, ""},
		"an empty list":                          {`[]`, ""},
		"a match without an updateId is skipped": {`[` + updateTx("ab", "") + `,` + updateTx("ab", "1220-c") + `]`, "1220-c"},
		"updates other than transactions":        {`[{"update":{"Reassignment":{}}},1,"u",{}]`, ""},
		"the hash under its older name":          {`[{"update":{"Transaction":{"value":{"externalTransactionHash":"ab","updateId":"1220-d"}}}}]`, "1220-d"},
		"a transaction that nobody signed":       {`[{"update":{"Transaction":{"value":{"commandId":"ab","updateId":"1220-e"}}}}]`, ""},
	} {
		t.Run(name, func(t *testing.T) {
			id, _, err := find(t, "30", ok(tc.updates))
			require.NoError(t, err)
			assert.Equal(t, tc.want, id)
		})
	}

	t.Run("nothing recorded since the offset reads no updates", func(t *testing.T) {
		id, srv, err := find(t, "10", ok(`[`+updateTx("ab", "1220-b")+`]`))
		require.NoError(t, err)
		assert.Empty(t, id)
		assert.Empty(t, srv.to("/v2/updates"))
	})

	t.Run("a failed read is an error", func(t *testing.T) {
		_, _, err := find(t, "30", reply(http.StatusInternalServerError, `{"code":"X"}`))
		requireCode(t, err, CodeHTTPError)
	})

	t.Run("an answer that is not a list is an error", func(t *testing.T) {
		_, _, err := find(t, "30", ok(`{"not":"a list"}`))
		e := requireCode(t, err, CodeInvalidResponse)
		assert.Equal(t, "/v2/updates returned no update list", e.Message)
	})

	t.Run("a null update is an error even after a match", func(t *testing.T) {
		_, _, err := find(t, "30", ok(`[`+updateTx("ab", "1220-b")+`,null]`))
		requireCode(t, err, CodeInvalidResponse)
	})

	t.Run("a failed ledger end is an error", func(t *testing.T) {
		srv := newFakeServer(t, reply(http.StatusBadGateway, ""))
		c, _ := newTestClient(t, srv.URL)
		_, err := c.findUpdateID(ctx, testParty, "ab", 10)
		requireCode(t, err, CodeHTTPError)
	})
}

func TestGetPartySigningKeys(t *testing.T) {
	ctx := context.Background()
	key := func(seed byte) []byte {
		k := make([]byte, ed25519.PublicKeySize)
		for i := range k {
			k[i] = seed + byte(i)
		}
		return k
	}
	jwk := func(kty, crv, x string) string {
		return `{"kty":"` + kty + `","crv":"` + crv + `","x":"` + x + `"}`
	}
	k1, k2, k3 := key(1), key(100), key(200)
	x1 := base64.RawURLEncoding.EncodeToString(k1)
	read := func(t *testing.T, body string) ([]ed25519.PublicKey, *fakeServer, error) {
		t.Helper()
		srv := newFakeServer(t, ok(body))
		c, _ := newTestClient(t, srv.URL)
		keys, err := c.GetPartySigningKeys(ctx, testParty)
		return keys, srv, err
	}

	t.Run("reads the party's keys on the configured synchronizer", func(t *testing.T) {
		keys, srv, err := read(t, `{"keys":[`+jwk("OKP", "Ed25519", x1)+`]}`)
		require.NoError(t, err)
		assert.Equal(t, []ed25519.PublicKey{k1}, keys)
		req := srv.recorded()[0]
		assert.Equal(t, http.MethodGet, req.Method)
		assert.Equal(t, "/v2/jose/jwks/synchronizer/global-domain%3A%3A1220sync/party/payer%3A%3A1220"+strings.Repeat("a", 64), req.URI)
	})

	t.Run("keeps only 32-byte Ed25519 OKP keys", func(t *testing.T) {
		keys, _, err := read(t, `{"keys":[`+strings.Join([]string{
			jwk("OKP", "Ed25519", x1),
			jwk("EC", "Ed25519", x1),
			jwk("OKP", "X25519", x1),
			jwk("OKP", "Ed25519", x1[:40]),
			`{"kty":"OKP","crv":"Ed25519"}`,
			`{"kty":"OKP","crv":"Ed25519","x":5}`,
			`"OKP"`,
			`7`,
			jwk("OKP", "Ed25519", base64.URLEncoding.EncodeToString(k2)),
			jwk("OKP", "Ed25519", base64.StdEncoding.EncodeToString(k3)),
		}, ",")+`]}`)
		require.NoError(t, err)
		assert.Equal(t, []ed25519.PublicKey{k1, k2, k3}, keys)
	})

	t.Run("decodes x as leniently as Node does", func(t *testing.T) {
		keys, _, err := read(t, `{"keys":[`+jwk("OKP", "Ed25519", x1[:10]+` \n!`+x1[10:])+`]}`)
		require.NoError(t, err)
		assert.Equal(t, []ed25519.PublicKey{k1}, keys)
	})

	for name, body := range map[string]string{
		"no keys":           `{}`,
		"null keys":         `{"keys":null}`,
		"keys as a string":  `{"keys":"abc"}`,
		"an empty key list": `{"keys":[]}`,
		"a string answer":   `"x"`,
		"a numeric answer":  `5`,
	} {
		t.Run(name+" is no key", func(t *testing.T) {
			keys, _, err := read(t, body)
			require.NoError(t, err)
			assert.Empty(t, keys)
		})
	}

	for name, body := range map[string]string{
		"a null answer":        `null`,
		"a list answer":        `[]`,
		"keys as an object":    `{"keys":{}}`,
		"keys as a number":     `{"keys":1}`,
		"a null key":           `{"keys":[null]}`,
		"a null key after one": `{"keys":[` + jwk("OKP", "Ed25519", x1) + `,null]}`,
	} {
		t.Run(name+" is unreadable", func(t *testing.T) {
			_, _, err := read(t, body)
			requireCode(t, err, CodeInvalidResponse)
		})
	}

	t.Run("a party without keys has none", func(t *testing.T) {
		srv := newFakeServer(t, reply(http.StatusNotFound, `{"code":"PARTY_SIGNING_KEYS_NOT_FOUND","cause":"x"}`))
		c, _ := newTestClient(t, srv.URL)
		keys, err := c.GetPartySigningKeys(ctx, testParty)
		require.NoError(t, err)
		assert.Empty(t, keys)
	})

	t.Run("a failed read is an error, never no keys", func(t *testing.T) {
		srv := newFakeServer(t, reply(http.StatusNotFound, ""))
		c, _ := newTestClient(t, srv.URL)
		keys, err := c.GetPartySigningKeys(ctx, testParty)
		requireCode(t, err, CodeHTTPError)
		assert.Nil(t, keys)
	})
}
