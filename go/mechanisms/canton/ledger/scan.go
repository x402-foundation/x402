package ledger

import (
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"net/http"
	"slices"
	"time"
)

const (
	scanMaxTransientRetries = 3
	transferFactoryPath     = "/registry/transfer-instruction/v1/transfer-factory"
)

// ScanFlavor tells an SV Scan from a validator's scan-proxy.
type ScanFlavor string

const (
	ScanFlavorSV        ScanFlavor = "sv"
	ScanFlavorValidator ScanFlavor = "validator"
)

// ScanConfig is the Scan and token-registry access that resolves transfer factories.
type ScanConfig struct {
	// ScanURL is the SV Scan base URL.
	ScanURL string
	// Flavor defaults to sv; only an SV Scan resolves Canton Coin factories.
	Flavor ScanFlavor
	// FallbackURLs are further SV Scan bases, tried when ScanURL keeps failing transiently.
	FallbackURLs []string
	// Token is the bearer for SV Scan bases, never sent to a token registry.
	// TokenProvider, when set, is called per request instead. The ledger
	// token is never sent to Scan.
	Token         string
	TokenProvider TokenProvider
	// TokenRegistries maps an instrument admin party to its token registry base URL.
	TokenRegistries map[string]string
	// Timeout bounds each request; zero means 10 s.
	Timeout time.Duration
	// HTTPClient defaults to http.DefaultClient.
	HTTPClient *http.Client
}

// ScanClient resolves transfer factories. It is safe for concurrent use.
type ScanClient struct {
	cfg          ScanConfig
	fallbackURLs []string
	transport    transport
	sleep        func(context.Context, time.Duration) error
}

// NewScanClient returns a Scan client for cfg.
func NewScanClient(cfg ScanConfig) *ScanClient {
	var fallbacks []string
	for _, u := range cfg.FallbackURLs {
		if u != "" && u != cfg.ScanURL {
			fallbacks = append(fallbacks, u)
		}
	}
	return &ScanClient{
		cfg:          cfg,
		fallbackURLs: fallbacks,
		transport:    newTransport(cfg.HTTPClient, cfg.Timeout),
		sleep:        sleepContext,
	}
}

type resolveBody struct {
	ChoiceArguments    TransferChoiceArgument `json:"choiceArguments"`
	ExcludeDebugFields bool                   `json:"excludeDebugFields"`
}

// ResolveTransferFactory resolves the transfer factory, its choice context and
// disclosed contracts for a transfer: on the token registry of the instrument
// admin when one is configured, else on the SV Scan.
func (s *ScanClient) ResolveTransferFactory(ctx context.Context, req TransferFactoryRequest) (*TransferFactory, error) {
	now := time.Now()
	body := resolveBody{
		ChoiceArguments: TransferChoiceArgument{
			ExpectedAdmin: req.Instrument.Admin,
			Transfer: Transfer{
				Sender:        req.Sender,
				Receiver:      req.Receiver,
				Amount:        req.Amount,
				InstrumentID:  req.Instrument,
				RequestedAt:   FormatTimestamp(now),
				ExecuteBefore: FormatTimestamp(now.Add(time.Hour)),
				// A registry refuses an empty holdings list; the SV Scan ignores it.
				InputHoldingCids: req.InputHoldingCids,
				Meta:             req.Meta,
			},
			ExtraArgs: ExtraArgs{Context: json.RawMessage(`{"values":{}}`)},
		},
		ExcludeDebugFields: true,
	}
	path := transferFactoryPath
	bases := append([]string{s.cfg.ScanURL}, s.fallbackURLs...)
	if registry := s.cfg.TokenRegistries[req.Instrument.Admin]; registry != "" {
		path = "/api/token-standard/v0/registrars/" + encodeURIComponent(req.Instrument.Admin) + transferFactoryPath
		bases = []string{registry}
	} else if s.cfg.Flavor != "" && s.cfg.Flavor != ScanFlavorSV {
		return nil, &Error{
			Code:    CodeUnsupported,
			Message: "resolving a transfer factory needs the sv Scan flavor (or a token registry for the instrument admin)",
		}
	}
	res, err := s.post(ctx, path, body, bases)
	if err != nil {
		return nil, err
	}
	return parseTransferFactory(res)
}

func parseTransferFactory(res any) (*TransferFactory, error) {
	choiceContext := get(res, "choiceContext")
	if choiceContext == nil {
		return nil, invalidResponse("transfer-factory returned no choiceContext")
	}
	factoryID, ok := get(res, "factoryId").(string)
	if !ok {
		return nil, invalidResponse("transfer-factory returned no factoryId")
	}
	f := &TransferFactory{FactoryID: factoryID}
	// A choiceContext that is not an object has neither field.
	if fields, ok := choiceContext.(map[string]any); ok {
		var err error
		if f.ChoiceContextData, err = passthrough(fields, "choiceContextData"); err != nil {
			return nil, err
		}
		if f.DisclosedContracts, err = passthrough(fields, "disclosedContracts"); err != nil {
			return nil, err
		}
	}
	return f, nil
}

// passthrough re-encodes fields[key] to send on as is; nil when absent, so
// the key is left out downstream, while null stays null.
func passthrough(fields map[string]any, key string) (json.RawMessage, error) {
	v, ok := fields[key]
	if !ok {
		return nil, nil
	}
	b, err := encodeJSON(v)
	if err != nil {
		return nil, invalidResponse("transfer-factory returned unreadable " + key)
	}
	return b, nil
}

// post sends to each base in turn. A transient error (429, 5xx, timeout,
// transport) is retried up to 3 times with backoff, then the next base is
// tried; any other error ends the call.
func (s *ScanClient) post(ctx context.Context, path string, body any, bases []string) (any, error) {
	var lastErr error
	for _, base := range bases {
		for attempt := 0; ; attempt++ {
			res, err := s.transport.do(ctx, http.MethodPost, base, path, body, s.headers(base))
			if err == nil {
				return res, nil
			}
			lastErr = err
			if !isTransientScanError(err) {
				return nil, err
			}
			if attempt == scanMaxTransientRetries {
				break
			}
			if err := s.sleep(ctx, scanBackoff(attempt)); err != nil {
				return nil, err
			}
		}
	}
	return nil, lastErr
}

// headers attaches the Scan bearer to SV bases only: a registry is another
// origin and must not receive the Scan credential.
func (s *ScanClient) headers(base string) headerFunc {
	return func(ctx context.Context, h http.Header) error {
		h.Set("Accept", "application/json")
		h.Set("Content-Type", "application/json")
		if (s.cfg.Token == "" && s.cfg.TokenProvider == nil) || !s.isSVBase(base) {
			return nil
		}
		tok, err := bearer(ctx, s.cfg.Token, s.cfg.TokenProvider)
		if err != nil {
			return err
		}
		h.Set("Authorization", "Bearer "+tok)
		return nil
	}
}

func (s *ScanClient) isSVBase(base string) bool {
	return base == s.cfg.ScanURL || slices.Contains(s.fallbackURLs, base)
}

func isTransientScanError(err error) bool {
	var e *Error
	if !errors.As(err, &e) {
		return false
	}
	if e.Code == CodeTimeout || e.Code == CodeTransportError {
		return true
	}
	return e.Status == http.StatusTooManyRequests || e.Status >= 500
}

// scanBackoff waits 400 ms doubling per attempt, plus up to 150 ms of jitter.
func scanBackoff(attempt int) time.Duration {
	return time.Duration(400<<attempt+rand.IntN(150)) * time.Millisecond
}
