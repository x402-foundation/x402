// Package ledger is the Canton JSON Ledger API v2 and Scan client of the exact
// scheme: holdings, interactive prepare and execute, completion and update
// reads, party and topology-key reads, and the transfer-factory resolve.
package ledger

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

const (
	holdingInterfaceID = "#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding"
	holdingViewSuffix  = ":Splice.Api.Token.HoldingV1:Holding"
)

// obj is a JSON object in a request body.
type obj = map[string]any

// Config is the participant connection.
type Config struct {
	// ParticipantURL is the JSON Ledger API base URL.
	ParticipantURL string
	// Token is a static bearer; TokenProvider, when set, is called per request instead.
	Token         string
	TokenProvider TokenProvider
	// UserID is the ledger user that prepares, executes and reads completions.
	UserID string
	// SynchronizerID is the synchronizer to prepare on and read topology keys from.
	SynchronizerID string
	// Timeout bounds each request; zero means 10 s.
	Timeout time.Duration
	// HTTPClient defaults to http.DefaultClient.
	HTTPClient *http.Client
}

// Client is a JSON Ledger API v2 client. It is safe for concurrent use.
type Client struct {
	cfg        Config
	transport  transport
	readWindow time.Duration
	sleep      func(context.Context, time.Duration) error
}

// NewClient returns a client for cfg.
func NewClient(cfg Config) *Client {
	return &Client{
		cfg:        cfg,
		transport:  newTransport(cfg.HTTPClient, cfg.Timeout),
		readWindow: completionsReadWindow,
		sleep:      sleepContext,
	}
}

func (c *Client) headers(ctx context.Context, h http.Header) error {
	tok, err := bearer(ctx, c.cfg.Token, c.cfg.TokenProvider)
	if err != nil {
		return err
	}
	h.Set("Authorization", "Bearer "+tok)
	h.Set("Content-Type", "application/json")
	return nil
}

func (c *Client) request(ctx context.Context, method, path string, body any) (any, error) {
	return c.transport.do(ctx, method, c.cfg.ParticipantURL, path, body, c.headers)
}

// getLedgerEnd is the current ledger end. A missing or non-numeric offset is
// an error, never 0, which would search the oldest snapshot.
func (c *Client) getLedgerEnd(ctx context.Context) (int64, error) {
	res, err := c.request(ctx, http.MethodGet, "/v2/state/ledger-end", nil)
	if err != nil {
		return 0, err
	}
	offset, ok := jsNumber(get(res, "offset"))
	if !ok || math.IsInf(offset, 0) {
		return 0, invalidResponse("getLedgerEnd: participant returned no numeric offset")
	}
	if !isInteger(offset) || offset < -(1<<63) || offset >= 1<<63 {
		return 0, invalidResponse("getLedgerEnd: participant returned an offset that is not an int64")
	}
	return int64(offset), nil
}

// ReadHoldingsV1 reads party's unlocked, positive holdings of one instrument
// at the current ledger end. Holdings are queried by the HoldingV1 interface
// and read from its view, so one read serves Canton Coin and registry tokens.
func (c *Client) ReadHoldingsV1(ctx context.Context, party string, instrument canton.InstrumentID) ([]Holding, error) {
	end, err := c.getLedgerEnd(ctx)
	if err != nil {
		return nil, err
	}
	// eventFormat, not the top-level filter and verbose that Canton 3.6 rejects.
	res, err := c.request(ctx, http.MethodPost, "/v2/state/active-contracts", obj{
		"eventFormat": obj{
			"filtersByParty": obj{party: obj{"cumulative": []obj{{
				"identifierFilter": obj{"InterfaceFilter": obj{"value": obj{
					"interfaceId":             holdingInterfaceID,
					"includeInterfaceView":    true,
					"includeCreatedEventBlob": false,
				}}},
			}}}},
			"verbose": false,
		},
		"activeAtOffset": end,
	})
	if err != nil {
		return nil, err
	}
	events, err := createdEvents(res)
	if err != nil {
		return nil, err
	}
	var holdings []Holding
	for _, event := range events {
		view, err := holdingView(event)
		if err != nil {
			return nil, err
		}
		amount, ok := get(view, "amount").(string)
		if !ok {
			amount = "0"
		}
		cid, _ := get(event, "contractId").(string)
		instrumentID := get(view, "instrumentId")
		if cid != "" && get(view, "lock") == nil && jsPositive(amount) &&
			get(view, "owner") == party &&
			get(instrumentID, "admin") == instrument.Admin &&
			get(instrumentID, "id") == instrument.ID {
			holdings = append(holdings, Holding{ContractID: cid, Amount: amount})
		}
	}
	return holdings, nil
}

// createdEvents takes the created events of an active-contracts answer: a list,
// or an object with contractEntries; each entry nested or flat.
func createdEvents(res any) ([]any, error) {
	var entries []any
	switch res := res.(type) {
	case nil:
		return nil, invalidResponse("active-contracts returned null")
	case []any:
		entries = res
	case map[string]any:
		switch list := res["contractEntries"].(type) {
		case nil, string:
			// No entries; a string iterates as characters, none of them an entry.
		case []any:
			entries = list
		default:
			return nil, invalidResponse("active-contracts returned unreadable contractEntries")
		}
	}
	var events []any
	for _, entry := range entries {
		if entry == nil {
			return nil, invalidResponse("active-contracts returned a null entry")
		}
		created := get(get(get(entry, "contractEntry"), "JsActiveContract"), "createdEvent")
		if created == nil {
			created = get(entry, "createdEvent")
		}
		if truthy(created) {
			events = append(events, created)
		}
	}
	return events, nil
}

// holdingView is the HoldingV1 interface view of a created event, nil when it has none.
func holdingView(event any) (any, error) {
	switch views := get(event, "interfaceViews").(type) {
	case nil:
		return nil, nil
	case []any:
		for _, v := range views {
			id, ok := get(v, "interfaceId").(string)
			if !ok {
				return nil, invalidResponse("active-contracts returned an interface view without an interfaceId")
			}
			if strings.HasSuffix(id, holdingViewSuffix) {
				return get(v, "viewValue"), nil
			}
		}
		return nil, nil
	default:
		return nil, invalidResponse("active-contracts returned unreadable interfaceViews")
	}
}

type prepareBody struct {
	VerboseHashing               bool              `json:"verboseHashing"`
	PackageIDSelectionPreference []string          `json:"packageIdSelectionPreference"`
	UserID                       string            `json:"userId"`
	CommandID                    string            `json:"commandId"`
	ActAs                        []string          `json:"actAs"`
	SynchronizerID               string            `json:"synchronizerId"`
	Commands                     []commandEnvelope `json:"commands"`
	DisclosedContracts           json.RawMessage   `json:"disclosedContracts,omitempty"`
}

type commandEnvelope struct {
	ExerciseCommand ExerciseCommand `json:"ExerciseCommand"`
}

// InteractiveSubmissionPrepare builds, without submitting, the transaction for
// an external party and returns the base64 PreparedTransaction. Its hash is
// not returned: the signer recomputes it from these bytes.
func (c *Client) InteractiveSubmissionPrepare(ctx context.Context, req PrepareRequest) (string, error) {
	commands := make([]commandEnvelope, len(req.Commands))
	for i, cmd := range req.Commands {
		commands[i] = commandEnvelope{ExerciseCommand: cmd}
	}
	res, err := c.request(ctx, http.MethodPost, "/v2/interactive-submission/prepare", prepareBody{
		// The participant refuses a prepare without packageIdSelectionPreference.
		PackageIDSelectionPreference: []string{},
		UserID:                       c.cfg.UserID,
		CommandID:                    req.CommandID,
		ActAs:                        req.ActAs,
		SynchronizerID:               c.cfg.SynchronizerID,
		Commands:                     commands,
		DisclosedContracts:           req.DisclosedContracts,
	})
	if err != nil {
		return "", err
	}
	prepared, _ := get(res, "preparedTransaction").(string)
	hash, _ := get(res, "preparedTransactionHash").(string)
	if prepared == "" || hash == "" {
		return "", invalidResponse("interactive-submission/prepare returned incomplete response")
	}
	return prepared, nil
}

type executeBody struct {
	PreparedTransaction  string              `json:"preparedTransaction"`
	HashingSchemeVersion string              `json:"hashingSchemeVersion"`
	PartySignatures      partySignatures     `json:"partySignatures"`
	SubmissionID         string              `json:"submissionId"`
	DeduplicationPeriod  deduplicationPeriod `json:"deduplicationPeriod"`
}

type partySignatures struct {
	Signatures []partySignature `json:"signatures"`
}

type partySignature struct {
	Party      string      `json:"party"`
	Signatures []signature `json:"signatures"`
}

type signature struct {
	Format               string `json:"format"`
	Signature            string `json:"signature"`
	SigningAlgorithmSpec string `json:"signingAlgorithmSpec"`
	SignedBy             string `json:"signedBy"`
}

type deduplicationPeriod struct {
	Empty struct{} `json:"Empty"`
}

// interactiveSubmissionExecute submits a prepared transaction with its
// signatures. The route is asynchronous: an empty updateId means the outcome
// arrives on the completion stream.
func (c *Client) interactiveSubmissionExecute(ctx context.Context, body executeBody) (string, error) {
	res, err := c.request(ctx, http.MethodPost, "/v2/interactive-submission/execute", body)
	if err != nil {
		return "", err
	}
	if res == nil {
		return "", invalidResponse("interactive-submission/execute returned null")
	}
	updateID := get(res, "updateId")
	if !truthy(updateID) {
		return "", nil
	}
	s, ok := updateID.(string)
	if !ok {
		return "", invalidResponse("interactive-submission/execute returned a non-string updateId")
	}
	return s, nil
}

// isPartyLocal reports whether this participant hosts party. Only then does it
// see every transaction of the party, so only then is an absence meaningful.
func (c *Client) isPartyLocal(ctx context.Context, party string) (bool, error) {
	res, err := c.request(ctx, http.MethodGet, "/v2/parties/"+encodeURIComponent(party), nil)
	if err != nil {
		return false, err
	}
	if res == nil {
		return false, invalidResponse("parties returned null")
	}
	switch details := get(res, "partyDetails").(type) {
	case nil:
		return false, nil
	case []any:
		for _, d := range details {
			if d == nil {
				return false, invalidResponse("parties returned a null party detail")
			}
			if get(d, "party") == party && get(d, "isLocal") == true {
				return true, nil
			}
		}
		return false, nil
	default:
		return false, invalidResponse("parties returned unreadable partyDetails")
	}
}

// findCommandUpdateID is the updateId of the transaction party submitted with
// commandID after beginExclusive, "" when there is none up to the current
// ledger end. A command id is visible to its submitting party only.
func (c *Client) findCommandUpdateID(ctx context.Context, party, commandID string, beginExclusive int64) (string, error) {
	end, err := c.getLedgerEnd(ctx)
	if err != nil {
		return "", err
	}
	if end <= beginExclusive {
		return "", nil
	}
	res, err := c.request(ctx, http.MethodPost, "/v2/updates", obj{
		"beginExclusive": beginExclusive,
		"endInclusive":   end,
		"updateFormat": obj{"includeTransactions": obj{
			"eventFormat": obj{
				"filtersByParty": obj{party: obj{"cumulative": []obj{{
					"identifierFilter": obj{"WildcardFilter": obj{"value": obj{"includeCreatedEventBlob": false}}},
				}}}},
				"verbose": false,
			},
			"transactionShape": "TRANSACTION_SHAPE_ACS_DELTA",
		}},
	})
	if err != nil {
		return "", err
	}
	updates, ok := res.([]any)
	if !ok {
		return "", invalidResponse("/v2/updates returned no update list")
	}
	for _, u := range updates {
		if u == nil {
			return "", invalidResponse("/v2/updates returned a null update")
		}
	}
	for _, u := range updates {
		tx := get(get(get(u, "update"), "Transaction"), "value")
		if updateID, ok := get(tx, "updateId").(string); ok && updateID != "" && get(tx, "commandId") == commandID {
			return updateID, nil
		}
	}
	return "", nil
}

// GetPartySigningKeys reads party's Ed25519 signing keys from the topology of
// the configured synchronizer; the participant need not host the party. No
// keys (an unknown party, or a participant without the route) means the
// signature cannot be verified, never that it may be accepted.
func (c *Client) GetPartySigningKeys(ctx context.Context, party string) ([]ed25519.PublicKey, error) {
	path := "/v2/jose/jwks/synchronizer/" + encodeURIComponent(c.cfg.SynchronizerID) + "/party/" + encodeURIComponent(party)
	res, err := c.request(ctx, http.MethodGet, path, nil)
	if err != nil {
		return nil, err
	}
	var entries []any
	switch res := res.(type) {
	case nil, []any:
		// null has no keys, and on a list keys is a method, not a key list.
		return nil, invalidResponse("jwks returned no key set")
	case map[string]any:
		switch list := res["keys"].(type) {
		case nil, string:
			// No keys; a string iterates as characters, none of them a key.
		case []any:
			entries = list
		default:
			return nil, invalidResponse("jwks returned unreadable keys")
		}
	}
	var keys []ed25519.PublicKey
	for _, k := range entries {
		if k == nil {
			return nil, invalidResponse("jwks returned a null key")
		}
		// Pin the curve: an OKP key of another curve must not reach an Ed25519 verify.
		x, ok := get(k, "x").(string)
		if get(k, "kty") != "OKP" || get(k, "crv") != "Ed25519" || !ok {
			continue
		}
		if raw := decodeBase64Lenient(x); len(raw) == ed25519.PublicKeySize {
			keys = append(keys, ed25519.PublicKey(raw))
		}
	}
	return keys, nil
}
