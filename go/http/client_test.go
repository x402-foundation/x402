package http

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/types"
)

func TestNewx402HTTPClient(t *testing.T) {
	x402Client := x402.Newx402Client().DisableSpendControls()
	client := Newx402HTTPClient(x402Client)
	if client == nil {
		t.Fatal("Expected client to be created")
	}
	if client.client == nil {
		t.Fatal("Expected composed x402Client")
	}
}

func TestPaymentRoundTripper_OnPaymentRequiredHeaderRetry(t *testing.T) {
	required := types.PaymentRequired{
		X402Version: 2,
		Extensions: map[string]interface{}{
			"sign-in-with-x": map[string]interface{}{"info": map[string]interface{}{"nonce": "abc"}},
		},
		Accepts: []types.PaymentRequirements{
			{Scheme: "exact", Network: "eip155:1"},
		},
	}
	encodedRequired, err := encodePaymentRequiredHeader(required)
	if err != nil {
		t.Fatalf("encodePaymentRequiredHeader() error = %v", err)
	}

	var seenAuthHeader string
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		seenAuthHeader = req.Header.Get("SIGN-IN-WITH-X")
		if seenAuthHeader == "" {
			return stringResponse(http.StatusPaymentRequired, map[string]string{
				"PAYMENT-REQUIRED": encodedRequired,
			}, "")
		}
		return stringResponse(http.StatusOK, nil, "ok")
	})
	client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls()).
		OnPaymentRequired(func(_ context.Context, paymentRequired types.PaymentRequired, _ string) (*PaymentRequiredHookResult, error) {
			if paymentRequired.Extensions["sign-in-with-x"] == nil {
				t.Fatal("paymentRequired missing SIWX extension")
			}
			return &PaymentRequiredHookResult{
				Headers: map[string]string{"SIGN-IN-WITH-X": "signed"},
			}, nil
		})
	rt := &PaymentRoundTripper{
		Transport:  transport,
		x402Client: client,
		retryCount: &sync.Map{},
	}

	req, err := http.NewRequest(http.MethodGet, "https://api.example.com/profile", nil)
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}
	resp, err := rt.RoundTrip(req)
	if err != nil {
		t.Fatalf("RoundTrip() error = %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if seenAuthHeader != "signed" {
		t.Fatalf("SIGN-IN-WITH-X header = %q, want signed", seenAuthHeader)
	}
}

func TestReadLimitedBody(t *testing.T) {
	t.Run("short body", func(t *testing.T) {
		body, err := readLimitedBody(strings.NewReader("response"))
		if err != nil {
			t.Fatalf("readLimitedBody() error = %v", err)
		}
		if string(body) != "response" {
			t.Fatalf("readLimitedBody() body = %q, want response", body)
		}
	})

	t.Run("exact limit", func(t *testing.T) {
		body, err := readLimitedBody(io.LimitReader(testZeroReader{}, maxControlPlaneResponseBytes))
		if err != nil {
			t.Fatalf("readLimitedBody() error = %v", err)
		}
		if int64(len(body)) != maxControlPlaneResponseBytes {
			t.Fatalf("readLimitedBody() length = %d, want %d", len(body), maxControlPlaneResponseBytes)
		}
	})

	t.Run("over limit", func(t *testing.T) {
		body, err := readLimitedBody(io.LimitReader(testZeroReader{}, maxControlPlaneResponseBytes+1))
		if body != nil {
			t.Fatalf("readLimitedBody() body length = %d, want nil", len(body))
		}
		if !errors.Is(err, ErrResponseBodyTooLarge) {
			t.Fatalf("readLimitedBody() error = %v, want ErrResponseBodyTooLarge", err)
		}
	})

	t.Run("reader error", func(t *testing.T) {
		readErr := errors.New("read failed")
		body, err := readLimitedBody(errorReader{err: readErr})
		if body != nil {
			t.Fatalf("readLimitedBody() body length = %d, want nil", len(body))
		}
		if !errors.Is(err, readErr) {
			t.Fatalf("readLimitedBody() error = %v, want %v", err, readErr)
		}
	})
}

type errorReader struct {
	err error
}

func (r errorReader) Read([]byte) (int, error) {
	return 0, r.err
}

func TestPaymentRoundTripper_RejectsOversizedInitial402(t *testing.T) {
	body := &oneShotBody{reader: io.LimitReader(testZeroReader{}, maxControlPlaneResponseBytes+1)}
	rt := &PaymentRoundTripper{
		Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusPaymentRequired,
				Header:     make(http.Header),
				Body:       body,
			}, nil
		}),
		retryCount: &sync.Map{},
	}

	req, err := http.NewRequest(http.MethodGet, "https://api.example.com/data", nil)
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}
	resp, err := rt.RoundTrip(req)
	if resp != nil {
		resp.Body.Close()
		t.Fatalf("RoundTrip() response = %v, want nil", resp)
	}
	if !errors.Is(err, ErrResponseBodyTooLarge) {
		t.Fatalf("RoundTrip() error = %v, want ErrResponseBodyTooLarge", err)
	}
	if !body.closed {
		t.Fatal("response body was not closed")
	}
}

func TestPaymentRoundTripper_RejectsOversizedAuthRetry402(t *testing.T) {
	required := types.PaymentRequired{
		X402Version: 2,
		Extensions: map[string]interface{}{
			"sign-in-with-x": map[string]interface{}{"info": map[string]interface{}{"nonce": "abc"}},
		},
		Accepts: []types.PaymentRequirements{
			{Scheme: "exact", Network: "eip155:1"},
		},
	}
	encodedRequired, err := encodePaymentRequiredHeader(required)
	if err != nil {
		t.Fatalf("encodePaymentRequiredHeader() error = %v", err)
	}

	authBody := &oneShotBody{reader: io.LimitReader(testZeroReader{}, maxControlPlaneResponseBytes+1)}
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.Header.Get("SIGN-IN-WITH-X") == "" {
			return stringResponse(http.StatusPaymentRequired, map[string]string{
				"PAYMENT-REQUIRED": encodedRequired,
			}, "")
		}
		return &http.Response{
			StatusCode: http.StatusPaymentRequired,
			Header:     make(http.Header),
			Body:       authBody,
		}, nil
	})
	client := Newx402HTTPClient(x402.Newx402Client()).
		OnPaymentRequired(func(context.Context, types.PaymentRequired, string) (*PaymentRequiredHookResult, error) {
			return &PaymentRequiredHookResult{
				Headers: map[string]string{"SIGN-IN-WITH-X": "signed"},
			}, nil
		})
	rt := &PaymentRoundTripper{
		Transport:  transport,
		x402Client: client,
		retryCount: &sync.Map{},
	}

	req, err := http.NewRequest(http.MethodGet, "https://api.example.com/profile", nil)
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}
	resp, err := rt.RoundTrip(req)
	if resp != nil {
		resp.Body.Close()
		t.Fatalf("RoundTrip() response = %v, want nil", resp)
	}
	if !errors.Is(err, ErrResponseBodyTooLarge) {
		t.Fatalf("RoundTrip() error = %v, want ErrResponseBodyTooLarge", err)
	}
	if !authBody.closed {
		t.Fatal("auth retry response body was not closed")
	}
}

func TestPaymentRoundTripper_RejectsOversizedPaidRetry402(t *testing.T) {
	scheme := &hookSchemeClient{scheme: "test-scheme"}
	x402Client := x402.Newx402Client().DisableSpendControls()
	x402Client.Register("eip155:1", scheme)

	accepts := []types.PaymentRequirements{{
		Scheme:  "test-scheme",
		Network: "eip155:1",
		Asset:   "USDC",
		Amount:  "100",
		PayTo:   "0xrecipient",
	}}
	encodedRequired := paymentRequiredHeader(t, accepts)
	paidBody := &oneShotBody{reader: io.LimitReader(testZeroReader{}, maxControlPlaneResponseBytes+1)}

	rt := &PaymentRoundTripper{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			if req.Header.Get("PAYMENT-SIGNATURE") == "" {
				return stringResponse(http.StatusPaymentRequired, map[string]string{
					"PAYMENT-REQUIRED": encodedRequired,
				}, "")
			}
			return &http.Response{
				StatusCode: http.StatusPaymentRequired,
				Header:     make(http.Header),
				Body:       paidBody,
			}, nil
		}),
		x402Client: Newx402HTTPClient(x402Client),
		retryCount: &sync.Map{},
	}

	req, err := http.NewRequest(http.MethodGet, "https://api.example.com/data", nil)
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}
	resp, err := rt.RoundTrip(req)
	if resp != nil {
		resp.Body.Close()
		t.Fatalf("RoundTrip() response = %v, want nil", resp)
	}
	if !errors.Is(err, ErrResponseBodyTooLarge) {
		t.Fatalf("RoundTrip() error = %v, want ErrResponseBodyTooLarge", err)
	}
	if !paidBody.closed {
		t.Fatal("paid retry response body was not closed")
	}
}

func TestPaymentRoundTripper_RejectsOversizedRecovery402(t *testing.T) {
	scheme := &hookSchemeClient{scheme: "test-scheme", signalRecover: true}
	x402Client := x402.Newx402Client().DisableSpendControls()
	x402Client.Register("eip155:1", scheme)

	accepts := []types.PaymentRequirements{{
		Scheme:  "test-scheme",
		Network: "eip155:1",
		Asset:   "USDC",
		Amount:  "100",
		PayTo:   "0xrecipient",
	}}
	encodedRequired := paymentRequiredHeader(t, accepts)
	recoveryBody := &oneShotBody{reader: io.LimitReader(testZeroReader{}, maxControlPlaneResponseBytes+1)}
	attempt := 0

	rt := &PaymentRoundTripper{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			attempt++
			if req.Header.Get("PAYMENT-SIGNATURE") == "" {
				return stringResponse(http.StatusPaymentRequired, map[string]string{
					"PAYMENT-REQUIRED": encodedRequired,
				}, "")
			}
			if attempt == 2 {
				return stringResponse(http.StatusPaymentRequired, map[string]string{
					"PAYMENT-REQUIRED": encodedRequired,
				}, "")
			}
			return &http.Response{
				StatusCode: http.StatusPaymentRequired,
				Header:     make(http.Header),
				Body:       recoveryBody,
			}, nil
		}),
		x402Client: Newx402HTTPClient(x402Client),
		retryCount: &sync.Map{},
	}

	req, err := http.NewRequest(http.MethodGet, "https://api.example.com/data", nil)
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}
	resp, err := rt.RoundTrip(req)
	if resp != nil {
		resp.Body.Close()
		t.Fatalf("RoundTrip() response = %v, want nil", resp)
	}
	if !errors.Is(err, ErrResponseBodyTooLarge) {
		t.Fatalf("RoundTrip() error = %v, want ErrResponseBodyTooLarge", err)
	}
	if !recoveryBody.closed {
		t.Fatal("recovery response body was not closed")
	}
	if attempt != 3 {
		t.Fatalf("attempts = %d, want 3", attempt)
	}
}

func TestPaymentRoundTripper_OnPaymentRequiredHookSkippedWithoutHeaders(t *testing.T) {
	required := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{Scheme: "unsupported", Network: "eip155:1"},
		},
	}
	encodedRequired, err := encodePaymentRequiredHeader(required)
	if err != nil {
		t.Fatalf("encodePaymentRequiredHeader() error = %v", err)
	}

	calls := 0
	client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls()).
		OnPaymentRequired(func(context.Context, types.PaymentRequired, string) (*PaymentRequiredHookResult, error) {
			calls++
			return nil, nil
		})
	rt := &PaymentRoundTripper{
		Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return stringResponse(http.StatusPaymentRequired, map[string]string{
				"PAYMENT-REQUIRED": encodedRequired,
			}, "")
		}),
		x402Client: client,
		retryCount: &sync.Map{},
	}

	req, err := http.NewRequest(http.MethodGet, "https://api.example.com/profile", nil)
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}
	resp, err := rt.RoundTrip(req)
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "cannot fulfill V2 payment requirements") {
		t.Fatalf("RoundTrip() error = %v, want payment fallback error", err)
	}
	if calls != 1 {
		t.Fatalf("hook calls = %d, want 1", calls)
	}
}

func TestPaymentRoundTripper_OnPaymentRequiredPassesRequestURL(t *testing.T) {
	required := types.PaymentRequired{
		X402Version: 2,
		Accepts: []types.PaymentRequirements{
			{Scheme: "unsupported", Network: "eip155:1"},
		},
	}
	encodedRequired, err := encodePaymentRequiredHeader(required)
	if err != nil {
		t.Fatalf("encodePaymentRequiredHeader() error = %v", err)
	}

	var receivedURL string
	client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls()).
		OnPaymentRequired(func(_ context.Context, _ types.PaymentRequired, requestURL string) (*PaymentRequiredHookResult, error) {
			receivedURL = requestURL
			return nil, nil
		})
	rt := &PaymentRoundTripper{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			resp, err := stringResponse(http.StatusPaymentRequired, map[string]string{
				"PAYMENT-REQUIRED": encodedRequired,
			}, "")
			if err != nil {
				return nil, err
			}
			resp.Request = req
			return resp, nil
		}),
		x402Client: client,
		retryCount: &sync.Map{},
	}

	req, err := http.NewRequest(http.MethodGet, "https://test.com/resource", nil)
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}
	resp, err := rt.RoundTrip(req)
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "cannot fulfill V2 payment requirements") {
		t.Fatalf("RoundTrip() error = %v, want payment fallback error", err)
	}
	if receivedURL != "https://test.com/resource" {
		t.Fatalf("requestURL = %q, want %q", receivedURL, "https://test.com/resource")
	}
}

func TestPaymentRoundTripper_RegisteredExtensionHookRetry(t *testing.T) {
	required := types.PaymentRequired{
		X402Version: 2,
		Extensions: map[string]interface{}{
			"test-extension": map[string]interface{}{"info": map[string]interface{}{"nonce": "abc"}},
		},
		Accepts: []types.PaymentRequirements{
			{Scheme: "exact", Network: "eip155:1"},
		},
	}
	encodedRequired, err := encodePaymentRequiredHeader(required)
	if err != nil {
		t.Fatalf("encodePaymentRequiredHeader() error = %v", err)
	}

	var seenExtensionHeader string
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		seenExtensionHeader = req.Header.Get("X-EXTENSION-AUTH")
		if seenExtensionHeader == "" {
			return stringResponse(http.StatusPaymentRequired, map[string]string{
				"PAYMENT-REQUIRED": encodedRequired,
			}, "")
		}
		return stringResponse(http.StatusOK, nil, "ok")
	})
	x402Client := x402.Newx402Client().DisableSpendControls().
		RegisterExtension(testHTTPClientExtension{
			key: "test-extension",
			hook: func(_ context.Context, paymentRequired types.PaymentRequired, _ string) (*PaymentRequiredHookResult, error) {
				if paymentRequired.Extensions["test-extension"] == nil {
					t.Fatal("paymentRequired missing test extension")
				}
				return &PaymentRequiredHookResult{
					Headers: map[string]string{"X-EXTENSION-AUTH": "signed"},
				}, nil
			},
		})
	rt := &PaymentRoundTripper{
		Transport:  transport,
		x402Client: Newx402HTTPClient(x402Client),
		retryCount: &sync.Map{},
	}

	req, err := http.NewRequest(http.MethodGet, "https://api.example.com/profile", nil)
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}
	resp, err := rt.RoundTrip(req)
	if err != nil {
		t.Fatalf("RoundTrip() error = %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if seenExtensionHeader != "signed" {
		t.Fatalf("X-EXTENSION-AUTH header = %q, want signed", seenExtensionHeader)
	}
}

func TestPaymentRoundTripper_RegisteredExtensionHookSkippedWithoutDeclaration(t *testing.T) {
	required := types.PaymentRequired{
		X402Version: 2,
		Extensions: map[string]interface{}{
			"other-extension": map[string]interface{}{},
		},
		Accepts: []types.PaymentRequirements{
			{Scheme: "unsupported", Network: "eip155:1"},
		},
	}
	encodedRequired, err := encodePaymentRequiredHeader(required)
	if err != nil {
		t.Fatalf("encodePaymentRequiredHeader() error = %v", err)
	}

	calls := 0
	x402Client := x402.Newx402Client().DisableSpendControls().
		RegisterExtension(testHTTPClientExtension{
			key: "test-extension",
			hook: func(context.Context, types.PaymentRequired, string) (*PaymentRequiredHookResult, error) {
				calls++
				return &PaymentRequiredHookResult{Headers: map[string]string{"X-EXTENSION-AUTH": "signed"}}, nil
			},
		})
	rt := &PaymentRoundTripper{
		Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return stringResponse(http.StatusPaymentRequired, map[string]string{
				"PAYMENT-REQUIRED": encodedRequired,
			}, "")
		}),
		x402Client: Newx402HTTPClient(x402Client),
		retryCount: &sync.Map{},
	}

	req, err := http.NewRequest(http.MethodGet, "https://api.example.com/profile", nil)
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}
	resp, err := rt.RoundTrip(req)
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "cannot fulfill V2 payment requirements") {
		t.Fatalf("RoundTrip() error = %v, want payment fallback error", err)
	}
	if calls != 0 {
		t.Fatalf("extension hook calls = %d, want 0 without matching declaration", calls)
	}
}

func TestEncodePaymentSignatureHeader(t *testing.T) {
	client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls())

	tests := []struct {
		name     string
		payload  x402.PaymentPayload
		expected string
	}{
		{
			name: "v2 payload",
			payload: x402.PaymentPayload{
				X402Version: 2,
				Accepted: x402.PaymentRequirements{
					Scheme:  "exact",
					Network: "eip155:1",
				},
				Payload: map[string]interface{}{"sig": "test"},
			},
			expected: "PAYMENT-SIGNATURE",
		},
		{
			name: "v1 payload",
			payload: x402.PaymentPayload{
				X402Version: 1,
				Accepted: x402.PaymentRequirements{
					Scheme:  "exact",
					Network: "eip155:1",
				},
				Payload: map[string]interface{}{"sig": "test"},
			},
			expected: "X-PAYMENT",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// Marshal payload to bytes
			payloadBytes, err := json.Marshal(tt.payload)
			if err != nil {
				t.Fatalf("Failed to marshal payload: %v", err)
			}

			headers, err := client.EncodePaymentSignatureHeader(payloadBytes)
			if err != nil {
				t.Fatalf("Failed to encode payment signature header: %v", err)
			}
			if _, exists := headers[tt.expected]; !exists {
				t.Errorf("Expected header %s not found", tt.expected)
			}

			// Verify it's base64 encoded JSON
			encoded := headers[tt.expected]
			decoded, err := base64.StdEncoding.DecodeString(encoded)
			if err != nil {
				t.Fatalf("Failed to decode base64: %v", err)
			}

			var decodedPayload x402.PaymentPayload
			if err := json.Unmarshal(decoded, &decodedPayload); err != nil {
				t.Fatalf("Failed to unmarshal JSON: %v", err)
			}

			if decodedPayload.X402Version != tt.payload.X402Version {
				t.Errorf("Version mismatch: got %d, want %d", decodedPayload.X402Version, tt.payload.X402Version)
			}
		})
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

type oneShotBody struct {
	reader     io.Reader
	closed     bool
	closeCalls int
}

type testZeroReader struct{}

func (testZeroReader) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

type failingBody struct {
	readErr    error
	closeErr   error
	closeCalls int
}

func (b *failingBody) Read([]byte) (int, error) {
	if b.readErr != nil {
		return 0, b.readErr
	}
	return 0, io.EOF
}

func (b *failingBody) Close() error {
	b.closeCalls++
	return b.closeErr
}

type blockingBody struct {
	closed     chan struct{}
	closeCalls int
}

func (b *blockingBody) Read([]byte) (int, error) {
	<-b.closed
	return 0, io.ErrClosedPipe
}

func (b *blockingBody) Close() error {
	b.closeCalls++
	close(b.closed)
	return nil
}

func (b *oneShotBody) Read(p []byte) (int, error) {
	if b.closed {
		return 0, errors.New("read after close")
	}
	return b.reader.Read(p)
}

func (b *oneShotBody) Close() error {
	b.closed = true
	b.closeCalls++
	return nil
}

type testHTTPClientExtension struct {
	key  string
	hook PaymentRequiredHook
}

func (e testHTTPClientExtension) Key() string {
	return e.key
}

func (e testHTTPClientExtension) EnrichPaymentPayload(_ context.Context, payload types.PaymentPayload, _ types.PaymentRequired) (types.PaymentPayload, error) {
	return payload, nil
}

func (e testHTTPClientExtension) PaymentRequiredHook() PaymentRequiredHook {
	return e.hook
}

func stringResponse(status int, headers map[string]string, body string) (*http.Response, error) {
	resp := &http.Response{
		StatusCode: status,
		Header:     make(http.Header),
		Body:       io.NopCloser(strings.NewReader(body)),
	}
	for key, value := range headers {
		resp.Header.Set(key, value)
	}
	return resp, nil
}

func TestGetPaymentRequiredResponse(t *testing.T) {
	client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls())

	// Test v2 header format
	requirements := x402.PaymentRequired{
		X402Version: 2,
		Error:       "Payment required",
		Accepts: []x402.PaymentRequirements{
			{
				Scheme:  "exact",
				Network: "eip155:1",
				Asset:   "USDC",
				Amount:  "1000000",
				PayTo:   "0xrecipient",
			},
		},
	}

	reqJSON, _ := json.Marshal(requirements)
	encoded := base64.StdEncoding.EncodeToString(reqJSON)

	headers := map[string]string{
		"PAYMENT-REQUIRED": encoded,
	}

	result, err := client.GetPaymentRequiredResponse(headers, nil)
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if result.X402Version != 2 {
		t.Errorf("Expected version 2, got %d", result.X402Version)
	}
	if len(result.Accepts) != 1 {
		t.Errorf("Expected 1 requirement, got %d", len(result.Accepts))
	}

	// Test v1 body format
	v1Requirements := x402.PaymentRequired{
		X402Version: 1,
		Error:       "Payment required",
		Accepts: []x402.PaymentRequirements{
			{
				Scheme:  "exact",
				Network: "eip155:1",
				Asset:   "USDC",
				Amount:  "1000000",
				PayTo:   "0xrecipient",
			},
		},
	}

	v1Body, _ := json.Marshal(v1Requirements)

	result, err = client.GetPaymentRequiredResponse(map[string]string{}, v1Body)
	if err != nil {
		t.Fatalf("Unexpected error for v1: %v", err)
	}

	if result.X402Version != 1 {
		t.Errorf("Expected version 1, got %d", result.X402Version)
	}

	v1LegacyBody := []byte(`{"x402Version":1,"accepts":[{"scheme":"exact","network":"base-sepolia","maxAmountRequired":"10000","resource":"https://api.example.com/premium-data","payTo":"0xrecipient","maxTimeoutSeconds":60,"asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e"}]}`)
	result, err = client.GetPaymentRequiredResponse(map[string]string{}, v1LegacyBody)
	if err != nil {
		t.Fatalf("Unexpected error for v1 legacy network: %v", err)
	}
	if result.X402Version != 1 || len(result.Accepts) != 1 || result.Accepts[0].Network != "base-sepolia" {
		t.Fatalf("decoded v1 legacy network: %+v", result)
	}

	// Test no payment required found
	_, err = client.GetPaymentRequiredResponse(map[string]string{}, nil)
	if err == nil {
		t.Error("Expected error when no payment required found")
	}
}

func TestGetPaymentSettleResponse(t *testing.T) {
	client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls())

	settleResponse := x402.SettleResponse{
		Success:     true,
		Transaction: "0xtx",
		Payer:       "0xpayer",
		Network:     "eip155:1",
	}

	respJSON, _ := json.Marshal(settleResponse)
	encoded := base64.StdEncoding.EncodeToString(respJSON)

	// Test v2 header
	headers := map[string]string{
		"PAYMENT-RESPONSE": encoded,
	}

	result, err := client.GetPaymentSettleResponse(headers)
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	if !result.Success {
		t.Error("Expected success")
	}
	if result.Transaction != "0xtx" {
		t.Errorf("Expected transaction 0xtx, got %s", result.Transaction)
	}

	// Test v1 header
	headers = map[string]string{
		"X-PAYMENT-RESPONSE": encoded,
	}

	result, err = client.GetPaymentSettleResponse(headers)
	if err != nil {
		t.Fatalf("Unexpected error for v1: %v", err)
	}

	if result.Payer != "0xpayer" {
		t.Errorf("Expected payer 0xpayer, got %s", result.Payer)
	}

	// Test no header found
	_, err = client.GetPaymentSettleResponse(map[string]string{})
	if err == nil {
		t.Error("Expected error when no payment response found")
	}
}

func TestEncodePaymentResponseHeader_ChannelStateOrder(t *testing.T) {
	encoded, err := encodePaymentResponseHeader(x402.SettleResponse{
		Success:     true,
		Payer:       "0xpayer",
		Transaction: "0xtx",
		Network:     "eip155:1",
		Amount:      "1000",
		Extra: map[string]interface{}{
			"channelState": map[string]interface{}{
				"balance":                 "5000",
				"channelId":               "0xchan",
				"chargedCumulativeAmount": "3000",
				"refundNonce":             "1",
				"totalClaimed":            "2000",
				"withdrawRequestedAt":     0,
			},
			"chargedAmount": "1000",
		},
	})
	if err != nil {
		t.Fatalf("encodePaymentResponseHeader: %v", err)
	}

	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	body := string(decoded)
	fields := []string{
		`"channelId":"0xchan"`,
		`"balance":"5000"`,
		`"totalClaimed":"2000"`,
		`"withdrawRequestedAt":0`,
		`"refundNonce":"1"`,
		`"chargedCumulativeAmount":"3000"`,
	}
	last := -1
	for _, field := range fields {
		idx := strings.Index(body, field)
		if idx == -1 {
			t.Fatalf("missing %s in %s", field, body)
		}
		if idx <= last {
			t.Fatalf("field %s out of order in %s", field, body)
		}
		last = idx
	}
}

func TestEncodePaymentResponseHeaderOmitsExtensionResponses(t *testing.T) {
	encoded, err := encodePaymentResponseHeader(x402.SettleResponse{
		Success:            true,
		Transaction:        "0xtx",
		Network:            "eip155:1",
		ExtensionResponses: map[string]interface{}{"bazaar": map[string]interface{}{"status": "accepted"}},
	})
	if err != nil {
		t.Fatalf("encodePaymentResponseHeader: %v", err)
	}

	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if strings.Contains(string(decoded), "extensionResponses") || strings.Contains(string(decoded), "bazaar") {
		t.Fatalf("extension responses leaked into PAYMENT-RESPONSE: %s", decoded)
	}
}

func TestPaymentRoundTripper(t *testing.T) {
	// Create a test server that returns 402 first, then 200
	callCount := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		callCount++

		if callCount == 1 {
			// First call - return 402
			requirements := x402.PaymentRequired{
				X402Version: 2,
				Error:       "Payment required",
				Accepts: []x402.PaymentRequirements{
					{
						Scheme:  "mock",
						Network: "test:1",
						Asset:   "TEST",
						Amount:  "1000",
						PayTo:   "0xtest",
					},
				},
			}

			reqJSON, _ := json.Marshal(requirements)
			encoded := base64.StdEncoding.EncodeToString(reqJSON)

			w.Header().Set("PAYMENT-REQUIRED", encoded)
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = w.Write([]byte("Payment required"))
		} else {
			// Second call - check for payment header and return 200
			if r.Header.Get("PAYMENT-SIGNATURE") == "" {
				t.Error("Expected PAYMENT-SIGNATURE header on retry")
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("Success"))
		}
	}))
	defer server.Close()

	// Create mock scheme client
	mockClient := &mockSchemeClient{
		scheme: "mock",
	}

	// Create x402 client
	x402Client := x402.Newx402Client().DisableSpendControls()
	x402Client.Register("test:1", mockClient)

	// Create HTTP client wrapper
	httpClient := WrapHTTPClientWithPayment(http.DefaultClient, Newx402HTTPClient(x402Client))

	// Make request
	ctx := context.Background()
	req, _ := http.NewRequestWithContext(ctx, "GET", server.URL, nil)
	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Errorf("Expected status 200, got %d", resp.StatusCode)
	}

	body, _ := io.ReadAll(resp.Body)
	if string(body) != "Success" {
		t.Errorf("Expected body 'Success', got %s", string(body))
	}

	if callCount != 2 {
		t.Errorf("Expected 2 calls to server, got %d", callCount)
	}
}

func TestPaymentRoundTripper_ReplaysOneShotBody(t *testing.T) {
	tests := []struct {
		name         string
		authRetry    bool
		wantAttempts int
	}{
		{name: "payment retry", wantAttempts: 2},
		{name: "auth then payment retry", authRetry: true, wantAttempts: 3},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			payload := "streaming request body"
			var bodies []string
			required := types.PaymentRequired{
				X402Version: 2,
				Extensions: map[string]interface{}{
					"sign-in-with-x": map[string]interface{}{"info": map[string]interface{}{"nonce": "abc"}},
				},
				Accepts: []types.PaymentRequirements{{
					Scheme: "mock", Network: "test:1", Asset: "TEST", Amount: "1000", PayTo: "0xtest",
				}},
			}
			requiredHeader, err := encodePaymentRequiredHeader(required)
			if err != nil {
				t.Fatalf("encodePaymentRequiredHeader() error = %v", err)
			}

			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, err := io.ReadAll(r.Body)
				if err != nil {
					t.Errorf("ReadAll(request body) error = %v", err)
				}
				bodies = append(bodies, string(body))
				if r.Header.Get("PAYMENT-SIGNATURE") != "" {
					w.WriteHeader(http.StatusOK)
					return
				}
				w.Header().Set("PAYMENT-REQUIRED", requiredHeader)
				w.WriteHeader(http.StatusPaymentRequired)
			}))
			defer server.Close()

			x402Client := x402.Newx402Client().DisableSpendControls()
			x402Client.Register("test:1", &mockSchemeClient{scheme: "mock"})
			client := Newx402HTTPClient(x402Client)
			if tt.authRetry {
				client.OnPaymentRequired(func(context.Context, types.PaymentRequired, string) (*PaymentRequiredHookResult, error) {
					return &PaymentRequiredHookResult{Headers: map[string]string{"SIGN-IN-WITH-X": "signed"}}, nil
				})
			}

			originalBody := &oneShotBody{reader: strings.NewReader(payload)}
			req, err := http.NewRequest(http.MethodPost, server.URL, originalBody)
			if err != nil {
				t.Fatalf("NewRequest() error = %v", err)
			}
			req.Header.Set("X-Test", "original")
			resp, err := WrapHTTPClientWithPayment(&http.Client{}, client).Do(req)
			if err != nil {
				t.Fatalf("Do() error = %v", err)
			}
			defer resp.Body.Close()

			if len(bodies) != tt.wantAttempts {
				t.Fatalf("request count = %d, want %d", len(bodies), tt.wantAttempts)
			}
			for i, body := range bodies {
				if body != payload {
					t.Errorf("request %d body = %q, want %q", i+1, body, payload)
				}
			}
			if originalBody.closeCalls != 1 {
				t.Errorf("original body close calls = %d, want 1", originalBody.closeCalls)
			}
			if req.Body != originalBody || req.GetBody != nil {
				t.Error("caller request body fields were modified")
			}
			if req.Header.Get("PAYMENT-SIGNATURE") != "" || req.Header.Get("SIGN-IN-WITH-X") != "" {
				t.Errorf("caller request headers were modified: %v", req.Header)
			}
		})
	}
}

func TestPaymentRoundTripper_RequestBodyPreparationErrors(t *testing.T) {
	readErr := errors.New("read failed")
	closeErr := errors.New("close failed")
	tests := []struct {
		name     string
		body     *failingBody
		wantErrs []error
	}{
		{name: "read", body: &failingBody{readErr: readErr}, wantErrs: []error{readErr}},
		{name: "close", body: &failingBody{closeErr: closeErr}, wantErrs: []error{closeErr}},
		{name: "read and close", body: &failingBody{readErr: readErr, closeErr: closeErr}, wantErrs: []error{readErr, closeErr}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			transportCalls := 0
			rt := &PaymentRoundTripper{
				Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
					transportCalls++
					return stringResponse(http.StatusOK, nil, "")
				}),
				retryCount: &sync.Map{},
			}
			req, err := http.NewRequest(http.MethodPost, "https://api.example.com", tt.body)
			if err != nil {
				t.Fatalf("NewRequest() error = %v", err)
			}

			resp, err := rt.RoundTrip(req)
			if resp != nil {
				if resp.Body != nil {
					resp.Body.Close()
				}
				t.Fatalf("response = %v, want nil", resp)
			}
			for _, wantErr := range tt.wantErrs {
				if !errors.Is(err, wantErr) {
					t.Errorf("error = %v, want errors.Is(_, %v)", err, wantErr)
				}
			}
			if transportCalls != 0 {
				t.Errorf("transport calls = %d, want 0", transportCalls)
			}
			if tt.body.closeCalls != 1 {
				t.Errorf("body close calls = %d, want 1", tt.body.closeCalls)
			}
		})
	}
}

func TestPaymentRoundTripper_CancelsRequestBodyBuffering(t *testing.T) {
	transportCalls := 0
	rt := &PaymentRoundTripper{
		Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			transportCalls++
			return stringResponse(http.StatusOK, nil, "")
		}),
		retryCount: &sync.Map{},
	}
	body := &blockingBody{closed: make(chan struct{})}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.example.com", body)
	if err != nil {
		t.Fatalf("NewRequestWithContext() error = %v", err)
	}

	resp, err := rt.RoundTrip(req)
	if resp != nil {
		if resp.Body != nil {
			resp.Body.Close()
		}
		t.Fatalf("response = %v, want nil", resp)
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("error = %v, want context.Canceled", err)
	}
	if transportCalls != 0 {
		t.Errorf("transport calls = %d, want 0", transportCalls)
	}
	if body.closeCalls != 1 {
		t.Errorf("body close calls = %d, want 1", body.closeCalls)
	}
}

func TestPrepareRequestBodyPreservesMetadata(t *testing.T) {
	type contextKey string
	ctx := context.WithValue(context.Background(), contextKey("key"), "value")
	body := &oneShotBody{reader: strings.NewReader("payload")}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.example.com/resource", body)
	if err != nil {
		t.Fatalf("NewRequestWithContext() error = %v", err)
	}
	req.Host = "service.example.com"
	req.ContentLength = 7
	req.TransferEncoding = []string{"identity"}

	prepared, err := prepareRequestBody(req)
	if err != nil {
		t.Fatalf("prepareRequestBody() error = %v", err)
	}
	defer prepared.Body.Close()
	if prepared == req {
		t.Fatal("prepareRequestBody() returned the caller request")
	}
	if prepared.Method != req.Method || prepared.URL.String() != req.URL.String() || prepared.Host != req.Host {
		t.Errorf("request metadata changed: method=%q URL=%q Host=%q", prepared.Method, prepared.URL, prepared.Host)
	}
	if prepared.ContentLength != req.ContentLength || strings.Join(prepared.TransferEncoding, ",") != strings.Join(req.TransferEncoding, ",") {
		t.Errorf("body metadata changed: ContentLength=%d TransferEncoding=%v", prepared.ContentLength, prepared.TransferEncoding)
	}
	if prepared.Context().Value(contextKey("key")) != "value" {
		t.Error("request context was not preserved")
	}
	if req.Body != body || req.GetBody != nil || body.closeCalls != 1 {
		t.Error("caller request body fields or ownership were changed")
	}
}

func TestPrepareRequestBodySkipsReplayableOrEmptyBodies(t *testing.T) {
	requests := []*http.Request{
		{Method: http.MethodGet},
		{Method: http.MethodPost, Body: http.NoBody},
	}
	replayable, err := http.NewRequest(http.MethodPost, "https://api.example.com", strings.NewReader("payload"))
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}
	requests = append(requests, replayable)

	for _, req := range requests {
		prepared, err := prepareRequestBody(req)
		if err != nil {
			t.Errorf("prepareRequestBody() error = %v", err)
		} else if prepared != req {
			t.Error("prepareRequestBody() cloned a replayable or empty request")
		}
	}
}

func TestPaymentRoundTripperNoRetryOn200(t *testing.T) {
	// Server that always returns 200
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("Success"))
	}))
	defer server.Close()

	x402Client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls())
	httpClient := WrapHTTPClientWithPayment(http.DefaultClient, x402Client)

	ctx := context.Background()
	req, _ := http.NewRequestWithContext(ctx, "GET", server.URL, nil)
	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Errorf("Expected status 200, got %d", resp.StatusCode)
	}
}

func TestDoWithPayment(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("Success"))
	}))
	defer server.Close()

	client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls())
	ctx := context.Background()
	req, _ := http.NewRequestWithContext(ctx, "GET", server.URL, nil)

	resp, err := client.DoWithPayment(ctx, req)
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Errorf("Expected status 200, got %d", resp.StatusCode)
	}
}

func TestGetWithPayment(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Errorf("Expected GET, got %s", r.Method)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls())
	ctx := context.Background()

	resp, err := client.GetWithPayment(ctx, server.URL)
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	defer resp.Body.Close()
}

func TestPostWithPayment(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			t.Errorf("Expected POST, got %s", r.Method)
		}
		body, _ := io.ReadAll(r.Body)
		if string(body) != "test body" {
			t.Errorf("Expected 'test body', got %s", string(body))
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls())
	ctx := context.Background()

	resp, err := client.PostWithPayment(ctx, server.URL, strings.NewReader("test body"))
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	defer resp.Body.Close()
}

// Mock scheme client for testing
type mockSchemeClient struct {
	scheme string
}

func (m *mockSchemeClient) Scheme() string {
	return m.scheme
}

func (m *mockSchemeClient) CreatePaymentPayload(ctx context.Context, requirements types.PaymentRequirements, _ x402.PaymentPayloadContext) (types.PaymentPayload, error) {
	return types.PaymentPayload{
		X402Version: 2,
		Payload:     map[string]interface{}{"mock": "payload"},
	}, nil
}

// hookSchemeClient implements both SchemeNetworkClient and PaymentResponseHandler so we
// can drive the round-tripper's auto-dispatch path end-to-end.
type hookSchemeClient struct {
	scheme           string
	settleCalls      int
	correctiveCalls  int
	signalRecover    bool
	settleErr        error
	createPayloadCnt int
}

func (m *hookSchemeClient) Scheme() string { return m.scheme }

func (m *hookSchemeClient) CreatePaymentPayload(ctx context.Context, requirements types.PaymentRequirements, _ x402.PaymentPayloadContext) (types.PaymentPayload, error) {
	m.createPayloadCnt++
	return types.PaymentPayload{
		X402Version: 2,
		Payload:     map[string]interface{}{"voucher": m.createPayloadCnt},
	}, nil
}

func (m *hookSchemeClient) OnPaymentResponse(ctx context.Context, prCtx x402.PaymentResponseContext) (x402.PaymentResponseResult, error) {
	if prCtx.SettleResponse != nil {
		m.settleCalls++
		if m.settleErr != nil {
			return x402.PaymentResponseResult{}, m.settleErr
		}
		return x402.PaymentResponseResult{}, nil
	}
	if prCtx.PaymentRequired != nil {
		m.correctiveCalls++
		return x402.PaymentResponseResult{Recovered: m.signalRecover}, nil
	}
	return x402.PaymentResponseResult{}, nil
}

func paymentRequiredHeader(t *testing.T, accepts []types.PaymentRequirements) string {
	t.Helper()
	pr := types.PaymentRequired{X402Version: 2, Accepts: accepts}
	encoded, err := encodePaymentRequiredHeader(pr)
	if err != nil {
		t.Fatalf("encodePaymentRequired: %v", err)
	}
	return encoded
}

func paymentResponseHeader(t *testing.T, settle x402.SettleResponse) string {
	t.Helper()
	encoded, err := encodePaymentResponseHeader(settle)
	if err != nil {
		t.Fatalf("encodePaymentResponse: %v", err)
	}
	return encoded
}

// TestPaymentRoundTripper_DispatchesOnPaymentResponseOnSuccess verifies that a
// successful retry (200 + PAYMENT-RESPONSE) auto-fires the scheme's hook. User
// code should not need to update local channel state manually.
func TestPaymentRoundTripper_DispatchesOnPaymentResponseOnSuccess(t *testing.T) {
	scheme := &hookSchemeClient{scheme: "test-scheme"}
	x402Client := x402.Newx402Client().DisableSpendControls()
	x402Client.Register("eip155:1", scheme)

	accepts := []types.PaymentRequirements{{
		Scheme:  "test-scheme",
		Network: "eip155:1",
		Asset:   "USDC",
		Amount:  "100",
		PayTo:   "0xrecipient",
	}}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("PAYMENT-SIGNATURE") == "" {
			w.Header().Set("PAYMENT-REQUIRED", paymentRequiredHeader(t, accepts))
			w.WriteHeader(http.StatusPaymentRequired)
			return
		}
		w.Header().Set("PAYMENT-RESPONSE", paymentResponseHeader(t, x402.SettleResponse{
			Success:     true,
			Transaction: "0xtx",
			Network:     "eip155:1",
			Extra:       map[string]interface{}{"channelId": "0xabc", "balance": "999"},
		}))
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	httpClient := WrapHTTPClientWithPayment(&http.Client{}, Newx402HTTPClient(x402Client))
	req, _ := http.NewRequestWithContext(context.Background(), "GET", server.URL, nil)
	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	if scheme.settleCalls != 1 {
		t.Fatalf("expected OnPaymentResponse(settle) once, got %d", scheme.settleCalls)
	}
	if scheme.correctiveCalls != 0 {
		t.Fatalf("did not expect corrective dispatch, got %d", scheme.correctiveCalls)
	}
}

func TestPaymentRoundTripper_PassesDeliveredToPaymentResponseHooks(t *testing.T) {
	accepts := []types.PaymentRequirements{{
		Scheme:  "test-scheme",
		Network: "eip155:1",
		Asset:   "USDC",
		Amount:  "100",
		PayTo:   "0xrecipient",
	}}

	for _, tt := range []struct {
		name          string
		paidStatus    int
		paidHeader    string
		wantDelivered bool
	}{
		{
			name:          "2xx settle response",
			paidStatus:    http.StatusOK,
			paidHeader:    "PAYMENT-RESPONSE",
			wantDelivered: true,
		},
		{
			name:          "non-2xx settle response",
			paidStatus:    http.StatusInternalServerError,
			paidHeader:    "PAYMENT-RESPONSE",
			wantDelivered: false,
		},
		{
			name:          "corrective 402",
			paidStatus:    http.StatusPaymentRequired,
			paidHeader:    "PAYMENT-REQUIRED",
			wantDelivered: false,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			scheme := &hookSchemeClient{scheme: "test-scheme"}
			x402Client := x402.Newx402Client().DisableSpendControls()
			x402Client.Register("eip155:1", scheme)
			var delivered []*bool
			x402Client.OnPaymentResponse(func(_ context.Context, prCtx x402.PaymentResponseContext) (x402.PaymentResponseResult, error) {
				delivered = append(delivered, prCtx.Delivered)
				return x402.PaymentResponseResult{}, nil
			})

			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("PAYMENT-SIGNATURE") == "" {
					w.Header().Set("PAYMENT-REQUIRED", paymentRequiredHeader(t, accepts))
					w.WriteHeader(http.StatusPaymentRequired)
					return
				}
				switch tt.paidHeader {
				case "PAYMENT-RESPONSE":
					w.Header().Set(tt.paidHeader, paymentResponseHeader(t, x402.SettleResponse{
						Success:     true,
						Transaction: "0xtx",
						Network:     "eip155:1",
					}))
				default:
					w.Header().Set(tt.paidHeader, paymentRequiredHeader(t, accepts))
				}
				w.WriteHeader(tt.paidStatus)
			}))
			defer server.Close()

			httpClient := WrapHTTPClientWithPayment(&http.Client{}, Newx402HTTPClient(x402Client))
			req, _ := http.NewRequestWithContext(context.Background(), "GET", server.URL, nil)
			resp, err := httpClient.Do(req)
			if err != nil {
				t.Fatalf("Do: %v", err)
			}
			defer resp.Body.Close()

			if len(delivered) != 1 || delivered[0] == nil {
				t.Fatalf("expected one hook call with Delivered set, got %v", delivered)
			}
			if *delivered[0] != tt.wantDelivered {
				t.Fatalf("Delivered = %v, want %v", *delivered[0], tt.wantDelivered)
			}
		})
	}
}

func TestPaymentRoundTripper_PropagatesPaymentResponseHookErrors(t *testing.T) {
	accepts := []types.PaymentRequirements{{
		Scheme:  "test-scheme",
		Network: "eip155:1",
		Asset:   "USDC",
		Amount:  "100",
		PayTo:   "0xrecipient",
	}}

	for _, tt := range []struct {
		name       string
		corrective bool
	}{
		{name: "first paid response"},
		{name: "corrective response", corrective: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			hookErr := errors.New("payment response hook failed")
			scheme := &hookSchemeClient{
				scheme:        "test-scheme",
				signalRecover: tt.corrective,
				settleErr:     hookErr,
			}
			x402Client := x402.Newx402Client().DisableSpendControls()
			x402Client.Register("eip155:1", scheme)

			responseBody := &oneShotBody{reader: strings.NewReader("response")}
			attempt := 0
			transport := roundTripFunc(func(*http.Request) (*http.Response, error) {
				attempt++
				if attempt == 1 || tt.corrective && attempt == 2 {
					return stringResponse(http.StatusPaymentRequired, map[string]string{
						"PAYMENT-REQUIRED": paymentRequiredHeader(t, accepts),
					}, "")
				}

				resp := &http.Response{
					StatusCode: http.StatusOK,
					Header:     make(http.Header),
					Body:       responseBody,
				}
				resp.Header.Set("PAYMENT-RESPONSE", paymentResponseHeader(t, x402.SettleResponse{
					Success:     true,
					Transaction: "0xtx",
					Network:     "eip155:1",
				}))
				return resp, nil
			})
			rt := &PaymentRoundTripper{
				Transport:  transport,
				x402Client: Newx402HTTPClient(x402Client),
				retryCount: &sync.Map{},
			}
			req, err := http.NewRequest(http.MethodGet, "https://api.example.com/resource", nil)
			if err != nil {
				t.Fatalf("NewRequest() error = %v", err)
			}

			resp, err := rt.RoundTrip(req)
			if !errors.Is(err, hookErr) {
				if resp != nil && resp.Body != nil {
					resp.Body.Close()
				}
				t.Fatalf("RoundTrip() error = %v, want %v", err, hookErr)
			}
			if resp != nil {
				resp.Body.Close()
				t.Fatalf("RoundTrip() response = %v, want nil", resp)
			}
			if !responseBody.closed {
				t.Fatal("response body was not closed")
			}
			if responseBody.closeCalls != 1 {
				t.Fatalf("response body close calls = %d, want 1", responseBody.closeCalls)
			}
		})
	}
}

// TestPaymentRoundTripper_RetriesOnceWhenHookSignalsRecovered verifies the
// corrective-recovery path: scheme returns Recovered=true on a 402 + PAYMENT-REQUIRED,
// transport rebuilds the payload and retries one more time.
func TestPaymentRoundTripper_RetriesOnceWhenHookSignalsRecovered(t *testing.T) {
	scheme := &hookSchemeClient{scheme: "test-scheme", signalRecover: true}
	x402Client := x402.Newx402Client().DisableSpendControls()
	x402Client.Register("eip155:1", scheme)

	accepts := []types.PaymentRequirements{{
		Scheme:  "test-scheme",
		Network: "eip155:1",
		Asset:   "USDC",
		Amount:  "100",
		PayTo:   "0xrecipient",
	}}

	payload := "recoverable streaming request"
	var bodies []string
	var attempt int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempt++
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("ReadAll(request body) error = %v", err)
		}
		bodies = append(bodies, string(body))
		paymentSig := r.Header.Get("PAYMENT-SIGNATURE")
		switch {
		case paymentSig == "":
			// Initial 402 — no payment yet.
			w.Header().Set("PAYMENT-REQUIRED", paymentRequiredHeader(t, accepts))
			w.WriteHeader(http.StatusPaymentRequired)
		case attempt == 2:
			// First paid attempt — corrective 402 carrying PAYMENT-REQUIRED.
			w.Header().Set("PAYMENT-REQUIRED", paymentRequiredHeader(t, accepts))
			w.WriteHeader(http.StatusPaymentRequired)
		default:
			// Recovery retry — succeed.
			w.Header().Set("PAYMENT-RESPONSE", paymentResponseHeader(t, x402.SettleResponse{
				Success:     true,
				Transaction: "0xtx",
				Network:     "eip155:1",
			}))
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer server.Close()

	httpClient := WrapHTTPClientWithPayment(&http.Client{}, Newx402HTTPClient(x402Client))
	originalBody := &oneShotBody{reader: strings.NewReader(payload)}
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, server.URL, originalBody)
	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected final 200, got %d", resp.StatusCode)
	}
	if scheme.correctiveCalls != 1 {
		t.Fatalf("expected one corrective dispatch, got %d", scheme.correctiveCalls)
	}
	if scheme.settleCalls != 1 {
		t.Fatalf("expected one settle dispatch on recovery retry, got %d", scheme.settleCalls)
	}
	if scheme.createPayloadCnt < 2 {
		t.Fatalf("expected payload to be rebuilt at least twice (retry + recovery), got %d", scheme.createPayloadCnt)
	}
	if attempt != 3 {
		t.Fatalf("expected exactly 3 server attempts (initial + retry + recovery), got %d", attempt)
	}
	for i, body := range bodies {
		if body != payload {
			t.Errorf("request %d body = %q, want %q", i+1, body, payload)
		}
	}
	if originalBody.closeCalls != 1 {
		t.Errorf("original body close calls = %d, want 1", originalBody.closeCalls)
	}
}

// TestPaymentRoundTripper_NoRecoveryWhenHookDeclines ensures that a corrective 402
// without recovery propagates as-is — no extra retries, no infinite loops.
func TestPaymentRoundTripper_NoRecoveryWhenHookDeclines(t *testing.T) {
	scheme := &hookSchemeClient{scheme: "test-scheme", signalRecover: false}
	x402Client := x402.Newx402Client().DisableSpendControls()
	x402Client.Register("eip155:1", scheme)

	accepts := []types.PaymentRequirements{{
		Scheme:  "test-scheme",
		Network: "eip155:1",
		Asset:   "USDC",
		Amount:  "100",
		PayTo:   "0xrecipient",
	}}

	var attempt int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempt++
		w.Header().Set("PAYMENT-REQUIRED", paymentRequiredHeader(t, accepts))
		w.WriteHeader(http.StatusPaymentRequired)
	}))
	defer server.Close()

	httpClient := WrapHTTPClientWithPayment(&http.Client{}, Newx402HTTPClient(x402Client))
	req, _ := http.NewRequestWithContext(context.Background(), "GET", server.URL, nil)
	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusPaymentRequired {
		t.Fatalf("expected 402, got %d", resp.StatusCode)
	}
	if scheme.correctiveCalls != 1 {
		t.Fatalf("expected corrective hook fire once, got %d", scheme.correctiveCalls)
	}
	if attempt != 2 {
		t.Fatalf("expected initial + 1 paid retry, got %d attempts", attempt)
	}
}

// TestWrapHTTPClientWithPayment_DoesNotMutateInput is a regression test for
// the bug where WrapHTTPClientWithPayment mutated the input *http.Client's
// Transport in place. When called with http.DefaultClient that mutation would
// turn every subsequent caller of http.DefaultClient — including unrelated
// refund probes that expect a 402 — into a payment-aware client that auto-pays
// and returns 200. The wrapper must produce a NEW client and leave the input
// untouched.
func TestWrapHTTPClientWithPayment_DoesNotMutateInput(t *testing.T) {
	originalDefault := http.DefaultClient.Transport
	defer func() { http.DefaultClient.Transport = originalDefault }()

	x402Client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls())

	wrapped := WrapHTTPClientWithPayment(http.DefaultClient, x402Client)

	if wrapped == http.DefaultClient {
		t.Fatal("wrapper returned the same *http.Client as the input — must return a new client")
	}
	if http.DefaultClient.Transport != originalDefault {
		t.Fatal("http.DefaultClient.Transport was mutated by WrapHTTPClientWithPayment")
	}
	if _, ok := wrapped.Transport.(*PaymentRoundTripper); !ok {
		t.Fatalf("returned client should have PaymentRoundTripper transport, got %T", wrapped.Transport)
	}

	custom := &http.Client{Timeout: 7 * 1e9}
	customOriginal := custom.Transport
	wrapped2 := WrapHTTPClientWithPayment(custom, x402Client)
	if wrapped2 == custom {
		t.Fatal("wrapper must not return the input *http.Client")
	}
	if custom.Transport != customOriginal {
		t.Fatal("input *http.Client.Transport was mutated")
	}
	if wrapped2.Timeout != custom.Timeout {
		t.Fatalf("wrapped client should preserve Timeout %v, got %v", custom.Timeout, wrapped2.Timeout)
	}
}

func TestPaymentHeadersRejectNonObjectJSON(t *testing.T) {
	client := Newx402HTTPClient(x402.Newx402Client().DisableSpendControls())

	for _, raw := range []string{"null", " null ", "[]", `"s"`, "1", "true"} {
		encoded := base64.StdEncoding.EncodeToString([]byte(raw))

		_, err := client.GetPaymentRequiredResponse(map[string]string{"PAYMENT-REQUIRED": encoded}, nil)
		if err == nil || !strings.Contains(err.Error(), "must decode to a JSON object") {
			t.Errorf("PAYMENT-REQUIRED %q: err = %v", raw, err)
		}

		_, err = client.GetPaymentSettleResponse(map[string]string{"PAYMENT-RESPONSE": encoded})
		if err == nil || !strings.Contains(err.Error(), "must decode to a JSON object") {
			t.Errorf("PAYMENT-RESPONSE %q: err = %v", raw, err)
		}
	}
}
