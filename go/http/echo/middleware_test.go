package echo

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/labstack/echo/v4"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/extensions/bazaar"
	x402http "github.com/x402-foundation/x402/go/v2/http"
	"github.com/x402-foundation/x402/go/v2/types"
)

// ============================================================================
// Mock Implementations
// ============================================================================

// mockSchemeServer implements x402.SchemeNetworkServer for testing
type mockSchemeServer struct {
	scheme string
}

func (m *mockSchemeServer) Scheme() string {
	return m.scheme
}

func (m *mockSchemeServer) DefaultAssetTransferMethod() string {
	return x402.SDKDefaultAssetTransferMethod
}

func (m *mockSchemeServer) PaymentFlows() map[string]x402.PaymentFlowConfig {
	auth := x402.PaymentFlowConfig{
		Supported: []x402.PaymentFlowName{x402.PaymentFlowAuthorization},
		Default:   x402.PaymentFlowAuthorization,
	}
	return map[string]x402.PaymentFlowConfig{
		x402.SDKDefaultAssetTransferMethod: auth,
		"eip3009":                          auth,
		"permit2":                          auth,
	}
}

func (m *mockSchemeServer) ParsePrice(price x402.Price, network x402.Network) (x402.AssetAmount, error) {
	return x402.AssetAmount{
		Asset:  "USDC",
		Amount: "1000000",
	}, nil
}

func (m *mockSchemeServer) EnhancePaymentRequirements(ctx context.Context, base types.PaymentRequirements, supported types.SupportedKind, extensions []string) (types.PaymentRequirements, error) {
	return base, nil
}

// mockFacilitatorClient implements x402.FacilitatorClient for testing
type mockFacilitatorClient struct {
	verifyFunc    func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error)
	settleFunc    func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error)
	supportedFunc func(ctx context.Context) (x402.SupportedResponse, error)
}

func (m *mockFacilitatorClient) Verify(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
	if m.verifyFunc != nil {
		return m.verifyFunc(ctx, payloadBytes, requirementsBytes)
	}
	return &x402.VerifyResponse{IsValid: true, Payer: "0xmock"}, nil
}

func (m *mockFacilitatorClient) Settle(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
	if m.settleFunc != nil {
		return m.settleFunc(ctx, payloadBytes, requirementsBytes)
	}
	return &x402.SettleResponse{Success: true, Transaction: "0xtx", Network: "eip155:1", Payer: "0xmock"}, nil
}

func (m *mockFacilitatorClient) GetSupported(ctx context.Context) (x402.SupportedResponse, error) {
	if m.supportedFunc != nil {
		return m.supportedFunc(ctx)
	}
	return x402.SupportedResponse{
		Kinds: []x402.SupportedKind{
			{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
		},
		Extensions: []string{},
		Signers:    make(map[string][]string),
	}, nil
}

func (m *mockFacilitatorClient) Identifier() string {
	return "mock"
}

// ============================================================================
// Test Helpers
// ============================================================================

// createTestEcho creates an Echo instance for testing
func createTestEcho() *echo.Echo {
	e := echo.New()
	return e
}

// createPaymentHeader creates a base64-encoded payment header for testing
//
//nolint:unparam // payTo is always "0xtest" in current tests but keeping param for flexibility
func createPaymentHeader(payTo string) string {
	payload := x402.PaymentPayload{
		X402Version: 2,
		Payload:     map[string]interface{}{"sig": "test"},
		Accepted: x402.PaymentRequirements{
			Scheme:            "exact",
			Network:           "eip155:1",
			Asset:             "USDC",
			Amount:            "1000000",
			PayTo:             payTo,
			MaxTimeoutSeconds: 300,
			Extra: map[string]interface{}{
				"resourceUrl": "http://example.com/api",
			},
		},
	}

	payloadJSON, _ := json.Marshal(payload)
	return base64.StdEncoding.EncodeToString(payloadJSON)
}

// ============================================================================
// EchoAdapter Tests
// ============================================================================

func TestEchoAdapter_GetHeader(t *testing.T) {
	e := createTestEcho()
	var adapter *EchoAdapter

	e.GET("/test", func(c echo.Context) error {
		adapter = NewEchoAdapter(c)
		return c.NoContent(http.StatusOK)
	})

	req := httptest.NewRequest("GET", "/test", nil)
	req.Header.Set("X-Custom-Header", "test-value")
	req.Header.Set("payment-signature", "sig-data")

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if adapter.GetHeader("X-Custom-Header") != "test-value" {
		t.Error("Expected X-Custom-Header to be 'test-value'")
	}

	if adapter.GetHeader("Payment-Signature") != "sig-data" {
		t.Error("Expected payment-signature header")
	}
}

func TestEchoAdapter_GetMethod(t *testing.T) {
	tests := []struct {
		method   string
		expected string
	}{
		{"GET", "GET"},
		{"POST", "POST"},
		{"PUT", "PUT"},
		{"DELETE", "DELETE"},
	}

	for _, tt := range tests {
		t.Run(tt.method, func(t *testing.T) {
			e := createTestEcho()
			var adapter *EchoAdapter

			e.Add(tt.method, "/test", func(c echo.Context) error {
				adapter = NewEchoAdapter(c)
				return c.NoContent(http.StatusOK)
			})

			req := httptest.NewRequest(tt.method, "/test", nil)
			w := httptest.NewRecorder()
			e.ServeHTTP(w, req)

			if adapter.GetMethod() != tt.expected {
				t.Errorf("Expected method %s, got %s", tt.expected, adapter.GetMethod())
			}
		})
	}
}

func TestEchoAdapter_GetPath(t *testing.T) {
	e := createTestEcho()
	var adapter *EchoAdapter

	e.GET("/api/users/:id", func(c echo.Context) error {
		adapter = NewEchoAdapter(c)
		return c.NoContent(http.StatusOK)
	})

	req := httptest.NewRequest("GET", "/api/users/123", nil)
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if adapter.GetPath() != "/api/users/123" {
		t.Errorf("Expected path '/api/users/123', got '%s'", adapter.GetPath())
	}
}

func TestEchoAdapter_GetURL(t *testing.T) {
	tests := []struct {
		name     string
		target   string
		expected string
	}{
		{
			name:     "with query params",
			target:   "/api/test?id=1",
			expected: "http://example.com/api/test?id=1",
		},
		{
			name:     "without query params",
			target:   "/api/test",
			expected: "http://example.com/api/test",
		},
		{
			name:     "with multiple query params",
			target:   "/api/test?id=1&foo=bar",
			expected: "http://example.com/api/test?id=1&foo=bar",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			e := createTestEcho()
			var adapter *EchoAdapter

			e.GET("/api/test", func(c echo.Context) error {
				adapter = NewEchoAdapter(c)
				return c.NoContent(http.StatusOK)
			})

			req := httptest.NewRequest("GET", tt.target, nil)
			req.Host = "example.com"
			w := httptest.NewRecorder()
			e.ServeHTTP(w, req)

			if adapter.GetURL() != tt.expected {
				t.Errorf("Expected URL '%s', got '%s'", tt.expected, adapter.GetURL())
			}
		})
	}
}

func TestEchoAdapter_GetAcceptHeader(t *testing.T) {
	e := createTestEcho()
	var adapter *EchoAdapter

	e.GET("/test", func(c echo.Context) error {
		adapter = NewEchoAdapter(c)
		return c.NoContent(http.StatusOK)
	})

	req := httptest.NewRequest("GET", "/test", nil)
	req.Header.Set("Accept", "text/html")

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if adapter.GetAcceptHeader() != "text/html" {
		t.Errorf("Expected Accept header 'text/html', got '%s'", adapter.GetAcceptHeader())
	}
}

func TestEchoAdapter_GetUserAgent(t *testing.T) {
	e := createTestEcho()
	var adapter *EchoAdapter

	e.GET("/test", func(c echo.Context) error {
		adapter = NewEchoAdapter(c)
		return c.NoContent(http.StatusOK)
	})

	req := httptest.NewRequest("GET", "/test", nil)
	req.Header.Set("User-Agent", "Mozilla/5.0")

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if adapter.GetUserAgent() != "Mozilla/5.0" {
		t.Errorf("Expected User-Agent 'Mozilla/5.0', got '%s'", adapter.GetUserAgent())
	}
}

// ============================================================================
// PaymentMiddleware Tests
// ============================================================================

func TestPaymentMiddleware_CallsNextWhenNoPaymentRequired(t *testing.T) {
	routes := x402http.RoutesConfig{
		"GET /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes, WithSyncFacilitatorOnStart(false)))

	nextCalled := false
	e.GET("/public", func(c echo.Context) error {
		nextCalled = true
		return c.JSON(http.StatusOK, map[string]interface{}{"message": "success"})
	})

	req := httptest.NewRequest("GET", "/public", nil)
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if !nextCalled {
		t.Error("Expected next() to be called for non-protected route")
	}
	if w.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d", w.Code)
	}
}

func TestPaymentMiddleware_SendsDeclaredTextPlainPaymentErrorBody(t *testing.T) {
	expected := "Payment required.\nPreview line 2."
	mockClient := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"GET /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
			Description: "API access",
			UnpaidResponseBody: func(context.Context, x402http.HTTPRequestContext) (*x402http.UnpaidResponse, error) {
				return &x402http.UnpaidResponse{
					ContentType: "text/plain; charset=utf-8",
					Body:        expected,
				}, nil
			},
		},
	}

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	e.GET("/api", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"data": "protected"})
	})

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("Accept", "application/json")

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusPaymentRequired {
		t.Fatalf("Expected status 402, got %d", w.Code)
	}
	if got := w.Body.String(); got != expected {
		t.Fatalf("Expected raw text body %q, got %q (Content-Type %q)", expected, got, w.Header().Get("Content-Type"))
	}
	contentType := w.Header().Get("Content-Type")
	if !strings.Contains(strings.ToLower(contentType), "text/plain") {
		t.Fatalf("Expected Content-Type to contain text/plain, got %q", contentType)
	}
}

func TestPaymentMiddleware_Returns402JSONForPaymentError(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"GET /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
			Description: "API access",
		},
	}

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	e.GET("/api", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"data": "protected"})
	})

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("Accept", "application/json")

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusPaymentRequired {
		t.Errorf("Expected status 402, got %d", w.Code)
	}

	if w.Header().Get("PAYMENT-REQUIRED") == "" {
		t.Error("Expected PAYMENT-REQUIRED header")
	}

	var response map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}
	if response["error"] != "Payment required" {
		t.Errorf("Expected body {error: Payment required}, got %v", response)
	}
}

func TestPaymentMiddleware_Returns402HTMLForBrowserRequest(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"*": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$5.00",
					Network: "eip155:1",
				},
			},
			Description: "Premium content",
		},
	}

	paywallConfig := &x402http.PaywallConfig{
		AppName: "Test App",
	}

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithPaywallConfig(paywallConfig),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	e.GET("/content", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"data": "protected"})
	})

	req := httptest.NewRequest("GET", "/content", nil)
	req.Header.Set("Accept", "text/html")
	req.Header.Set("User-Agent", "Mozilla/5.0")

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusPaymentRequired {
		t.Errorf("Expected status 402, got %d", w.Code)
	}

	contentType := w.Header().Get("Content-Type")
	if !bytes.Contains([]byte(contentType), []byte("text/html")) {
		t.Errorf("Expected Content-Type to contain 'text/html', got '%s'", contentType)
	}

	body := w.Body.String()
	if !bytes.Contains([]byte(body), []byte("Payment Required")) {
		t.Error("Expected 'Payment Required' in HTML body")
	}
	if !bytes.Contains([]byte(body), []byte("Test App")) {
		t.Error("Expected app name in HTML body")
	}
}

func TestPaymentMiddleware_SettlesAndReturnsResponseForVerifiedPayment(t *testing.T) {
	settleCalled := false

	mockClient := &mockFacilitatorClient{
		verifyFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
			return &x402.VerifyResponse{IsValid: true, Payer: "0xpayer"}, nil
		},
		settleFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
			settleCalled = true
			return &x402.SettleResponse{
				Success:     true,
				Transaction: "0xtx",
				Network:     "eip155:1",
				Payer:       "0xpayer",
			}, nil
		},
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"POST /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	e.POST("/api", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"data": "protected-data"})
	})

	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d. Body: %s", w.Code, w.Body.String())
	}

	if !settleCalled {
		t.Error("Expected settlement to be called")
	}

	if w.Header().Get("PAYMENT-RESPONSE") == "" {
		t.Error("Expected PAYMENT-RESPONSE header")
	}
}

func TestPaymentMiddleware_RetriesInitializationAfterStartupFailure(t *testing.T) {
	supportedCalls := 0
	mockClient := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			supportedCalls++
			if supportedCalls <= 2 {
				return x402.SupportedResponse{}, errors.New("facilitator unavailable")
			}
			return x402.SupportedResponse{
				Kinds:      []x402.SupportedKind{{X402Version: 2, Scheme: "exact", Network: "eip155:1"}},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	routes := x402http.RoutesConfig{
		"POST /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:1"},
			},
		},
	}

	e := createTestEcho()
	captureStdout(func() {
		e.Use(PaymentMiddlewareFromConfig(routes,
			WithFacilitatorClient(mockClient),
			WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
		))
	})
	e.POST("/api", func(c echo.Context) error {
		return c.NoContent(http.StatusOK)
	})

	for i, want := range []int{http.StatusInternalServerError, http.StatusOK, http.StatusOK} {
		req := httptest.NewRequest("POST", "/api", nil)
		req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
		w := httptest.NewRecorder()
		e.ServeHTTP(w, req)

		if w.Code != want {
			t.Fatalf("Request %d: expected status %d, got %d. Body: %s", i+1, want, w.Code, w.Body.String())
		}
	}

	if supportedCalls != 3 {
		t.Errorf("Expected 3 /supported calls, got %d", supportedCalls)
	}
}

func TestPaymentMiddleware_SkipsSettlementWhenHandlerReturns400OrHigher(t *testing.T) {
	settleCalled := false

	mockClient := &mockFacilitatorClient{
		verifyFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
			return &x402.VerifyResponse{IsValid: true, Payer: "0xpayer"}, nil
		},
		settleFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
			settleCalled = true
			return &x402.SettleResponse{Success: true, Transaction: "0xtx"}, nil
		},
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"POST /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	e.POST("/api", func(c echo.Context) error {
		// Handler returns error status
		return c.JSON(http.StatusInternalServerError, map[string]interface{}{"error": "internal error"})
	})

	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusInternalServerError {
		t.Errorf("Expected status 500, got %d", w.Code)
	}

	if settleCalled {
		t.Error("Settlement should NOT be called when handler returns >= 400")
	}
}

func TestPaymentMiddleware_Returns402WhenSettlementFails(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		verifyFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
			return &x402.VerifyResponse{IsValid: true, Payer: "0xpayer"}, nil
		},
		settleFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
			return &x402.SettleResponse{
				Success:     false,
				ErrorReason: "Insufficient funds",
			}, nil
		},
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"POST /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	e.POST("/api", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"data": "protected-data"})
	})

	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusPaymentRequired {
		t.Errorf("Expected status 402, got %d", w.Code)
	}

	var response map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}
	if response["error"] != "settlement_failed" {
		t.Errorf("Expected body {error: settlement_failed}, got %v", response)
	}

	// PAYMENT-RESPONSE header must be included on settlement failure
	if w.Header().Get("PAYMENT-RESPONSE") == "" {
		t.Error("Expected PAYMENT-RESPONSE header on settlement failure")
	}
}

func TestPaymentMiddleware_CustomErrorHandler(t *testing.T) {
	customHandlerCalled := false

	mockClient := &mockFacilitatorClient{
		verifyFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
			return &x402.VerifyResponse{IsValid: true, Payer: "0xpayer"}, nil
		},
		settleFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
			return &x402.SettleResponse{
				Success:     false,
				ErrorReason: "Settlement rejected",
			}, nil
		},
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"POST /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	customErrorHandler := func(c echo.Context, err error) {
		customHandlerCalled = true
		// Reset committed state so we can write
		c.Response().Committed = false
		_ = c.JSON(http.StatusPaymentRequired, map[string]interface{}{
			"custom_error": err.Error(),
		})
	}

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithErrorHandler(customErrorHandler),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	e.POST("/api", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"data": "protected-data"})
	})

	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if !customHandlerCalled {
		t.Error("Expected custom error handler to be called")
	}

	var response map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}

	if response["custom_error"] == nil {
		t.Error("Expected custom_error in response")
	}
}

func TestPaymentMiddleware_CustomSettlementHandler(t *testing.T) {
	settlementHandlerCalled := false
	var capturedSettleResponse *x402.SettleResponse

	mockClient := &mockFacilitatorClient{
		verifyFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
			return &x402.VerifyResponse{IsValid: true, Payer: "0xpayer"}, nil
		},
		settleFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
			return &x402.SettleResponse{
				Success:     true,
				Transaction: "0xtx123",
				Network:     "eip155:1",
				Payer:       "0xpayer",
			}, nil
		},
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"POST /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	customSettlementHandler := func(c echo.Context, settleResponse *x402.SettleResponse) {
		settlementHandlerCalled = true
		capturedSettleResponse = settleResponse
		// Add custom header
		c.Response().Header().Set("X-Transaction-ID", settleResponse.Transaction)
	}

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSettlementHandler(customSettlementHandler),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	e.POST("/api", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"data": "protected-data"})
	})

	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d", w.Code)
	}

	if !settlementHandlerCalled {
		t.Error("Expected custom settlement handler to be called")
	}

	if capturedSettleResponse == nil {
		t.Fatal("Expected settle response to be captured")
	}

	if capturedSettleResponse.Transaction != "0xtx123" {
		t.Errorf("Expected transaction '0xtx123', got '%s'", capturedSettleResponse.Transaction)
	}

	if w.Header().Get("X-Transaction-ID") != "0xtx123" {
		t.Error("Expected custom X-Transaction-ID header")
	}
}

func TestPaymentMiddleware_WithTimeout(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"*": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	timeout := 10 * time.Second

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithTimeout(timeout),
		WithSyncFacilitatorOnStart(true),
	))

	e.GET("/test", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"message": "success"})
	})

	// Verify the middleware is created and requires payment
	req := httptest.NewRequest("GET", "/test", nil)
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	// Route should require payment
	if w.Code != http.StatusPaymentRequired {
		t.Errorf("Expected status 402, got %d", w.Code)
	}
}

// newTimeoutTestServer returns a resource server whose facilitator and cancel
// hooks report the state of the context they were given.
func newTimeoutTestServer(settle func(ctx context.Context) error, canceled func(ctx context.Context)) *x402.X402ResourceServer {
	return x402.Newx402ResourceServer(x402.WithFacilitatorClient(&mockFacilitatorClient{
		settleFunc: func(ctx context.Context, _ []byte, _ []byte) (*x402.SettleResponse, error) {
			if err := settle(ctx); err != nil {
				return nil, err
			}
			return &x402.SettleResponse{Success: true, Transaction: "0xtx", Network: "eip155:1", Payer: "0xpayer"}, nil
		},
	})).
		Register("eip155:1", &mockSchemeServer{scheme: "exact"}).
		OnVerifiedPaymentCanceled(func(c x402.VerifiedPaymentCanceledContext) error {
			canceled(c.Ctx)
			return nil
		})
}

func TestPaymentMiddleware_TimeoutExcludesHandlerTime(t *testing.T) {
	const timeout = 200 * time.Millisecond

	tests := []struct {
		name         string
		handler      func(c echo.Context) error
		wantStatus   int
		wantSettled  bool
		wantCanceled bool
	}{
		{
			name: "successful handler settles",
			handler: func(c echo.Context) error {
				time.Sleep(timeout + 50*time.Millisecond)
				return c.String(http.StatusOK, "content")
			},
			wantStatus:   http.StatusOK,
			wantSettled:  true,
			wantCanceled: false,
		},
		{
			name: "handler replacing the request context settles",
			handler: func(c echo.Context) error {
				time.Sleep(timeout + 50*time.Millisecond)
				ctx, cancel := context.WithCancel(c.Request().Context())
				c.SetRequest(c.Request().WithContext(ctx))
				cancel()
				return c.String(http.StatusOK, "content")
			},
			wantStatus:   http.StatusOK,
			wantSettled:  true,
			wantCanceled: false,
		},
		{
			name: "failed handler cancels",
			handler: func(c echo.Context) error {
				time.Sleep(timeout + 50*time.Millisecond)
				return c.NoContent(http.StatusInternalServerError)
			},
			wantStatus:   http.StatusInternalServerError,
			wantSettled:  false,
			wantCanceled: true,
		},
		{
			name: "handler returning an error cancels",
			handler: func(echo.Context) error {
				time.Sleep(timeout + 50*time.Millisecond)
				return errors.New("handler error")
			},
			wantStatus:   http.StatusInternalServerError,
			wantSettled:  false,
			wantCanceled: true,
		},
		{
			name: "panicking handler cancels",
			handler: func(echo.Context) error {
				time.Sleep(timeout + 50*time.Millisecond)
				panic("handler panic")
			},
			wantStatus:   http.StatusOK, // recorder default, nothing is written
			wantSettled:  false,
			wantCanceled: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			settled, canceled := false, false
			server := newTimeoutTestServer(
				func(ctx context.Context) error {
					settled = true
					return ctx.Err()
				},
				func(ctx context.Context) {
					canceled = true
					if err := ctx.Err(); err != nil {
						t.Errorf("Expected a live context in the cancel hook, got %v", err)
					}
					if _, ok := ctx.Deadline(); !ok {
						t.Error("Expected a deadline in the cancel hook")
					}
				},
			)
			routes := x402http.RoutesConfig{
				"GET /api": x402http.RouteConfig{
					Accepts: x402http.PaymentOptions{
						{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:1"},
					},
				},
			}
			e := createTestEcho()
			e.Use(PaymentMiddleware(routes, server, WithTimeout(timeout)))
			e.GET("/api", tt.handler)

			req := httptest.NewRequest("GET", "/api", nil)
			req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
			w := httptest.NewRecorder()
			func() {
				defer func() { _ = recover() }()
				e.ServeHTTP(w, req)
			}()

			if w.Code != tt.wantStatus {
				t.Errorf("Expected status %d, got %d: %s", tt.wantStatus, w.Code, w.Body.String())
			}
			if settled != tt.wantSettled {
				t.Errorf("Expected settled=%v, got %v", tt.wantSettled, settled)
			}
			if canceled != tt.wantCanceled {
				t.Errorf("Expected canceled=%v, got %v", tt.wantCanceled, canceled)
			}
		})
	}
}

func TestPaymentMiddleware_TimeoutLimitsSettlement(t *testing.T) {
	var settleErr error
	server := newTimeoutTestServer(
		func(ctx context.Context) error {
			select {
			case <-ctx.Done():
				settleErr = ctx.Err()
			case <-time.After(5 * time.Second):
			}
			return settleErr
		},
		func(context.Context) {},
	)
	routes := x402http.RoutesConfig{
		"GET /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:1"},
			},
		},
	}
	e := createTestEcho()
	e.Use(PaymentMiddleware(routes, server, WithTimeout(50*time.Millisecond)))
	e.GET("/api", func(c echo.Context) error { return c.String(http.StatusOK, "content") })

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusPaymentRequired {
		t.Errorf("Expected status 402, got %d", w.Code)
	}
	if !errors.Is(settleErr, context.DeadlineExceeded) {
		t.Errorf("Expected settlement to reach its deadline, got %v", settleErr)
	}
}

// ============================================================================
// PaymentMiddlewareFromHTTPServer Tests
// ============================================================================

func TestPaymentMiddlewareFromHTTPServer_Returns402ForProtectedRoute(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	routes := x402http.RoutesConfig{
		"GET /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	// Build the resource server externally
	resourceServer := x402.Newx402ResourceServer(
		x402.WithFacilitatorClient(mockClient),
	)
	resourceServer.Register("eip155:1", &mockSchemeServer{scheme: "exact"})

	// Wrap with HTTP server
	httpServer := x402http.Wrappedx402HTTPResourceServer(routes, resourceServer)

	// Use PaymentMiddlewareFromHTTPServer
	e := createTestEcho()
	e.Use(PaymentMiddlewareFromHTTPServer(httpServer, WithTimeout(5*time.Second)))

	e.GET("/api", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"data": "protected"})
	})

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("Accept", "application/json")
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusPaymentRequired {
		t.Errorf("Expected status 402, got %d", w.Code)
	}
}

func TestPaymentMiddlewareFromHTTPServer_PassesThroughNonProtectedRoute(t *testing.T) {
	routes := x402http.RoutesConfig{
		"GET /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	resourceServer := x402.Newx402ResourceServer()
	httpServer := x402http.Wrappedx402HTTPResourceServer(routes, resourceServer)

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromHTTPServer(httpServer, WithSyncFacilitatorOnStart(false)))

	nextCalled := false
	e.GET("/public", func(c echo.Context) error {
		nextCalled = true
		return c.JSON(http.StatusOK, map[string]interface{}{"message": "public"})
	})

	req := httptest.NewRequest("GET", "/public", nil)
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if !nextCalled {
		t.Error("Expected next() to be called for non-protected route")
	}
	if w.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d", w.Code)
	}
}

func TestPaymentMiddlewareFromHTTPServer_HookGrantsAccess(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	routes := x402http.RoutesConfig{
		"GET /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	resourceServer := x402.Newx402ResourceServer(
		x402.WithFacilitatorClient(mockClient),
	)
	resourceServer.Register("eip155:1", &mockSchemeServer{scheme: "exact"})

	// Register a hook that grants free access
	httpServer := x402http.Wrappedx402HTTPResourceServer(routes, resourceServer).
		OnProtectedRequest(func(ctx context.Context, reqCtx x402http.HTTPRequestContext, routeConfig x402http.RouteConfig) (*x402http.ProtectedRequestHookResult, error) {
			return &x402http.ProtectedRequestHookResult{GrantAccess: true}, nil
		})

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromHTTPServer(httpServer, WithTimeout(5*time.Second)))

	nextCalled := false
	e.GET("/api", func(c echo.Context) error {
		nextCalled = true
		return c.JSON(http.StatusOK, map[string]interface{}{"data": "free-access"})
	})

	// Request without payment header - hook should grant access
	req := httptest.NewRequest("GET", "/api", nil)
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("Expected status 200 (hook granted access), got %d. Body: %s", w.Code, w.Body.String())
	}
	if !nextCalled {
		t.Error("Expected next handler to be called when hook grants access")
	}
}

func TestPaymentMiddlewareFromHTTPServer_HookAbortsRequest(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	routes := x402http.RoutesConfig{
		"GET /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	resourceServer := x402.Newx402ResourceServer(
		x402.WithFacilitatorClient(mockClient),
	)
	resourceServer.Register("eip155:1", &mockSchemeServer{scheme: "exact"})

	// Register a hook that aborts the request
	httpServer := x402http.Wrappedx402HTTPResourceServer(routes, resourceServer).
		OnProtectedRequest(func(ctx context.Context, reqCtx x402http.HTTPRequestContext, routeConfig x402http.RouteConfig) (*x402http.ProtectedRequestHookResult, error) {
			return &x402http.ProtectedRequestHookResult{Abort: true, Reason: "IP blocked"}, nil
		})

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromHTTPServer(httpServer, WithTimeout(5*time.Second)))

	e.GET("/api", func(c echo.Context) error {
		t.Error("Handler should not be called when hook aborts")
		return nil
	})

	req := httptest.NewRequest("GET", "/api", nil)
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusForbidden {
		t.Errorf("Expected status 403 (hook aborted), got %d", w.Code)
	}
}

// ============================================================================
// X402Payment (Builder Pattern) Tests
// ============================================================================

func TestX402Payment_CreatesWorkingMiddleware(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"GET /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	e := createTestEcho()
	e.Use(X402Payment(Config{
		Routes:      routes,
		Facilitator: mockClient,
		Schemes: []SchemeConfig{
			{Network: "eip155:1", Server: mockServer},
		},
		SyncFacilitatorOnStart: true,
		Timeout:                5 * time.Second,
	}))

	e.GET("/api", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"data": "protected"})
	})

	// Test non-protected route passes through
	e.GET("/public", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"message": "public"})
	})

	req := httptest.NewRequest("GET", "/public", nil)
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("Expected status 200 for public route, got %d", w.Code)
	}

	// Test protected route requires payment
	req = httptest.NewRequest("GET", "/api", nil)
	w = httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusPaymentRequired {
		t.Errorf("Expected status 402 for protected route, got %d", w.Code)
	}
}

func TestX402Payment_RegistersMultipleFacilitators(t *testing.T) {
	mockClient1 := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}
	mockClient2 := &mockFacilitatorClient{
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	mockServer := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"*": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	// This should not panic and properly register multiple facilitators
	e := createTestEcho()
	e.Use(X402Payment(Config{
		Routes:       routes,
		Facilitators: []x402.FacilitatorClient{mockClient1, mockClient2},
		Schemes: []SchemeConfig{
			{Network: "eip155:1", Server: mockServer},
		},
		SyncFacilitatorOnStart: true,
	}))

	e.GET("/test", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"message": "success"})
	})

	req := httptest.NewRequest("GET", "/test", nil)
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusPaymentRequired {
		t.Errorf("Expected status 402, got %d", w.Code)
	}
}

func TestX402Payment_RegistersMultipleSchemes(t *testing.T) {
	mockServer1 := &mockSchemeServer{scheme: "exact"}
	mockServer2 := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"*": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	// This should not panic
	e := createTestEcho()
	e.Use(X402Payment(Config{
		Routes: routes,
		Schemes: []SchemeConfig{
			{Network: "eip155:1", Server: mockServer1},
			{Network: "eip155:8453", Server: mockServer2},
		},
		SyncFacilitatorOnStart: false,
	}))

	e.GET("/test", func(c echo.Context) error {
		return c.JSON(http.StatusOK, map[string]interface{}{"message": "success"})
	})

	req := httptest.NewRequest("GET", "/test", nil)
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusPaymentRequired {
		t.Errorf("Expected status 402, got %d", w.Code)
	}
}

// ============================================================================
// responseCapture Tests
// ============================================================================

func TestResponseCapture_CapturesStatusCode(t *testing.T) {
	capture := &responseCapture{
		ResponseWriter: httptest.NewRecorder(),
		body:           &bytes.Buffer{},
		statusCode:     http.StatusOK,
	}

	capture.WriteHeader(http.StatusCreated)

	if capture.statusCode != http.StatusCreated {
		t.Errorf("Expected status 201, got %d", capture.statusCode)
	}
}

func TestResponseCapture_CapturesBody(t *testing.T) {
	capture := &responseCapture{
		ResponseWriter: httptest.NewRecorder(),
		body:           &bytes.Buffer{},
		statusCode:     http.StatusOK,
	}

	data := []byte(`{"message":"test"}`)
	n, err := capture.Write(data)

	if err != nil {
		t.Fatalf("Write failed: %v", err)
	}
	if n != len(data) {
		t.Errorf("Expected to write %d bytes, wrote %d", len(data), n)
	}
	if capture.body.String() != `{"message":"test"}` {
		t.Errorf("Expected body '%s', got '%s'", `{"message":"test"}`, capture.body.String())
	}
}

func TestResponseCapture_WriteString(t *testing.T) {
	capture := &responseCapture{
		ResponseWriter: httptest.NewRecorder(),
		body:           &bytes.Buffer{},
		statusCode:     http.StatusOK,
	}

	n, err := capture.WriteString("hello world")

	if err != nil {
		t.Fatalf("WriteString failed: %v", err)
	}
	if n != 11 {
		t.Errorf("Expected to write 11 bytes, wrote %d", n)
	}
	if capture.body.String() != "hello world" {
		t.Errorf("Expected body 'hello world', got '%s'", capture.body.String())
	}
}

func TestResponseCapture_WriteHeaderOnlyOnce(t *testing.T) {
	capture := &responseCapture{
		ResponseWriter: httptest.NewRecorder(),
		body:           &bytes.Buffer{},
		statusCode:     http.StatusOK,
	}

	capture.WriteHeader(http.StatusCreated)
	capture.WriteHeader(http.StatusAccepted) // Should be ignored

	if capture.statusCode != http.StatusCreated {
		t.Errorf("Expected status 201 (first call), got %d", capture.statusCode)
	}
}

// ============================================================================
// Bazaar Extension Validation Tests
// ============================================================================

func captureStdout(f func()) string {
	old := os.Stdout
	r, w, _ := os.Pipe()
	os.Stdout = w
	f()
	w.Close()
	os.Stdout = old
	var buf bytes.Buffer
	io.Copy(&buf, r) //nolint:errcheck
	return buf.String()
}

func TestValidateBazaarExtensions_NoBazaar(t *testing.T) {
	routes := x402http.RoutesConfig{
		"GET /api": {
			Accepts: x402http.PaymentOptions{
				{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:8453"},
			},
		},
	}

	output := captureStdout(func() {
		bazaar.ValidateBazaarRouteExtensions(routes)
	})

	if strings.Contains(output, "Warning") || strings.Contains(output, "bazaar") {
		t.Errorf("Expected no bazaar warning, got: %s", output)
	}
}

func TestValidateBazaarExtensions_ValidExtension(t *testing.T) {
	routes := x402http.RoutesConfig{
		"GET /api": {
			Accepts: x402http.PaymentOptions{
				{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:8453"},
			},
			Extensions: map[string]interface{}{
				"bazaar": map[string]interface{}{
					"info": map[string]interface{}{
						"input": map[string]interface{}{
							"type":   "http",
							"method": "GET",
						},
					},
					"schema": map[string]interface{}{
						"type": "object",
						"properties": map[string]interface{}{
							"input": map[string]interface{}{"type": "object"},
						},
						"required": []interface{}{"input"},
					},
				},
			},
		},
	}

	output := captureStdout(func() {
		bazaar.ValidateBazaarRouteExtensions(routes)
	})

	if strings.Contains(output, "Warning") || strings.Contains(output, "invalid") {
		t.Errorf("Expected no warning for valid bazaar extension, got: %s", output)
	}
}

func TestValidateBazaarExtensions_InvalidExtension(t *testing.T) {
	routes := x402http.RoutesConfig{
		"GET /api": {
			Accepts: x402http.PaymentOptions{
				{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:8453"},
			},
			Extensions: map[string]interface{}{
				"bazaar": map[string]interface{}{
					"info": map[string]interface{}{
						"input": map[string]interface{}{
							"type":   "http",
							"method": "GET",
						},
					},
					"schema": map[string]interface{}{
						"type": "object",
						"properties": map[string]interface{}{
							"input": map[string]interface{}{"type": "object"},
							"jobs":  map[string]interface{}{"type": "array"},
							"count": map[string]interface{}{"type": "integer"},
						},
						"required": []interface{}{"input", "jobs", "count"},
					},
				},
			},
		},
	}

	output := captureStdout(func() {
		bazaar.ValidateBazaarRouteExtensions(routes)
	})

	if !strings.Contains(output, "Warning") {
		t.Errorf("Expected warning for invalid bazaar extension, got: %q", output)
	}
	if !strings.Contains(output, "bazaar") {
		t.Errorf("Expected 'bazaar' in warning output, got: %q", output)
	}
}

func TestValidateBazaarExtensions_MalformedExtension(t *testing.T) {
	routes := x402http.RoutesConfig{
		"GET /api": {
			Accepts: x402http.PaymentOptions{
				{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:8453"},
			},
			Extensions: map[string]interface{}{
				"bazaar": "not-an-object",
			},
		},
	}

	output := captureStdout(func() {
		bazaar.ValidateBazaarRouteExtensions(routes)
	})

	if !strings.Contains(output, "Warning") {
		t.Errorf("Expected warning for malformed bazaar extension, got: %q", output)
	}
	if !strings.Contains(output, "malformed") {
		t.Errorf("Expected 'malformed' in warning output, got: %q", output)
	}
}

// TestPaymentMiddleware_EncodedPathDoesNotBypassPaymentGate guards against a
// path-equivalence bypass (CWE-436): Echo's router dispatches on the escaped
// path, so a request carrying "%2F" in a ":param" segment reaches the protected
// handler. If the middleware matched routes on the decoded URL.Path instead,
// the encoded slash would split the segment, the route regex would miss, and
// the paid handler would run with no payment verification or settlement.
func TestPaymentMiddleware_EncodedPathDoesNotBypassPaymentGate(t *testing.T) {
	bypassPaths := []string{
		"/api/users/1",       // baseline: plainly protected
		"/api/users/x%2Fy",   // encoded slash splits the :id segment
		"/api/users/x%2fy",   // lowercase encoding
		"/api/users/x%252Fy", // double encoding survives a second decode pass
		"/api/users/x%5Cy",   // encoded backslash
		"/api/premium/",      // wildcard route with a bare trailing slash
		"/api/premium/a%2Fb", // wildcard route with an encoded slash
	}

	routes := x402http.RoutesConfig{
		"GET /api/users/:id": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:1"},
			},
		},
		"GET /api/premium/*": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:1"},
			},
		},
	}

	for _, path := range bypassPaths {
		t.Run(path, func(t *testing.T) {
			mockClient := &mockFacilitatorClient{
				supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
					return x402.SupportedResponse{
						Kinds: []x402.SupportedKind{
							{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
						},
						Extensions: []string{},
						Signers:    make(map[string][]string),
					}, nil
				},
			}

			e := createTestEcho()
			e.Use(PaymentMiddlewareFromConfig(routes,
				WithFacilitatorClient(mockClient),
				WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
				WithSyncFacilitatorOnStart(true),
				WithTimeout(5*time.Second),
			))

			handlerRan := false
			paidHandler := func(c echo.Context) error {
				handlerRan = true
				return c.JSON(http.StatusOK, map[string]interface{}{"data": "protected"})
			}
			e.GET("/api/users/:id", paidHandler)
			e.GET("/api/premium/*", paidHandler)

			req := httptest.NewRequest("GET", path, nil)
			req.Header.Set("Accept", "application/json")
			w := httptest.NewRecorder()
			e.ServeHTTP(w, req)

			if handlerRan {
				t.Errorf("payment bypassed: paid handler ran for %s (status %d)", path, w.Code)
			}
			if w.Code != http.StatusPaymentRequired {
				t.Errorf("Expected status 402 for %s, got %d", path, w.Code)
			}
		})
	}
}

// TestPaymentMiddleware_LiteralRoutePercentEncodedSeparatorBypass guards the
// complementary CWE-436: when EscapedPath and URL.Path diverge, payment
// matching must consult both so a decoded-path dispatcher cannot fail-open
// a literal route such as GET /api/premium via /api%2Fpremium.
func TestPaymentMiddleware_LiteralRoutePercentEncodedSeparatorBypass(t *testing.T) {
	bypassPaths := []string{
		"/api/premium",     // baseline: plainly protected
		"/api%2Fpremium",   // encoded slash
		"/api%2fpremium",   // lowercase encoded slash
		"/%61pi%2Fpremium", // encoded slash and letter
	}

	routes := x402http.RoutesConfig{
		"GET /api/premium": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:1"},
			},
		},
	}

	for _, path := range bypassPaths {
		t.Run(path, func(t *testing.T) {
			mockClient := &mockFacilitatorClient{
				supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
					return x402.SupportedResponse{
						Kinds: []x402.SupportedKind{
							{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
						},
						Extensions: []string{},
						Signers:    make(map[string][]string),
					}, nil
				},
			}

			e := createTestEcho()
			e.Use(PaymentMiddlewareFromConfig(routes,
				WithFacilitatorClient(mockClient),
				WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
				WithSyncFacilitatorOnStart(true),
				WithTimeout(5*time.Second),
			))

			handlerRan := false
			e.GET("/api/premium", func(c echo.Context) error {
				handlerRan = true
				return c.JSON(http.StatusOK, map[string]string{"secret": "paid content"})
			})

			req := httptest.NewRequest("GET", path, nil)
			req.Header.Set("Accept", "application/json")
			w := httptest.NewRecorder()
			e.ServeHTTP(w, req)

			if handlerRan {
				t.Errorf("payment bypassed: paid handler ran for %s (status %d)", path, w.Code)
			}
			if w.Code != http.StatusPaymentRequired {
				t.Errorf("Expected status 402 for %s, got %d", path, w.Code)
			}
		})
	}

	t.Run("/health", func(t *testing.T) {
		mockClient := &mockFacilitatorClient{
			supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
				return x402.SupportedResponse{
					Kinds: []x402.SupportedKind{
						{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
					},
					Extensions: []string{},
					Signers:    make(map[string][]string),
				}, nil
			},
		}

		e := createTestEcho()
		e.Use(PaymentMiddlewareFromConfig(routes,
			WithFacilitatorClient(mockClient),
			WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
			WithSyncFacilitatorOnStart(true),
			WithTimeout(5*time.Second),
		))
		e.GET("/api/premium", func(c echo.Context) error {
			return c.JSON(http.StatusOK, map[string]string{"secret": "paid content"})
		})

		req := httptest.NewRequest("GET", "/health", nil)
		w := httptest.NewRecorder()
		e.ServeHTTP(w, req)
		if w.Code != http.StatusNotFound {
			t.Errorf("Expected status 404 for /health, got %d", w.Code)
		}
	})
}

// The internal Settlement-Overrides header only applies when a settlement runs.
// On the handler-failure path nothing settles, so the middleware must strip it
// rather than forward it to the client. Mirrors the net/http test: this is the
// only check that the adapter passes the same header map it writes the client
// response to.
func TestPaymentMiddleware_StripsSettlementOverridesOnHandlerFailure(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		verifyFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
			return &x402.VerifyResponse{IsValid: true, Payer: "0xpayer"}, nil
		},
		supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
			return x402.SupportedResponse{
				Kinds: []x402.SupportedKind{
					{X402Version: 2, Scheme: "exact", Network: "eip155:1"},
				},
				Extensions: []string{},
				Signers:    make(map[string][]string),
			}, nil
		},
	}

	routes := x402http.RoutesConfig{
		"GET /api": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
		},
	}

	e := createTestEcho()
	e.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))
	e.GET("/api", func(c echo.Context) error {
		SetSettlementOverrides(c, &x402.SettlementOverrides{})
		return c.NoContent(http.StatusInternalServerError)
	})

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)

	if w.Code != http.StatusInternalServerError {
		t.Fatalf("Expected status 500, got %d. Body: %s", w.Code, w.Body.String())
	}
	if got := w.Header().Get(x402http.SettlementOverridesHeader); got != "" {
		t.Errorf("Expected Settlement-Overrides to be stripped, got %q", got)
	}
}

func TestPaymentMiddleware_DropsHandlerHeadersWhenSettlementFails(t *testing.T) {
	tests := []struct {
		name   string
		settle func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error)
	}{
		{
			name: "settle returns failure",
			settle: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
				return &x402.SettleResponse{Success: false, ErrorReason: "Insufficient funds"}, nil
			},
		},
		{
			name: "settle returns error",
			settle: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
				return nil, errors.New("facilitator unavailable")
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			mockClient := &mockFacilitatorClient{
				verifyFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
					return &x402.VerifyResponse{IsValid: true, Payer: "0xpayer"}, nil
				},
				settleFunc: tt.settle,
				supportedFunc: func(ctx context.Context) (x402.SupportedResponse, error) {
					return x402.SupportedResponse{
						Kinds:      []x402.SupportedKind{{X402Version: 2, Scheme: "exact", Network: "eip155:1"}},
						Extensions: []string{},
						Signers:    make(map[string][]string),
					}, nil
				},
			}

			routes := x402http.RoutesConfig{
				"GET /report": x402http.RouteConfig{
					Accepts: x402http.PaymentOptions{
						{Scheme: "exact", PayTo: "0xtest", Price: "$1.00", Network: "eip155:1"},
					},
				},
			}

			e := createTestEcho()
			e.Use(func(next echo.HandlerFunc) echo.HandlerFunc {
				return func(c echo.Context) error {
					c.Response().Header().Set("Access-Control-Allow-Origin", "*")
					return next(c)
				}
			})
			e.Use(PaymentMiddlewareFromConfig(routes,
				WithFacilitatorClient(mockClient),
				WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
				WithSyncFacilitatorOnStart(true),
				WithTimeout(5*time.Second),
			))
			e.GET("/report", func(c echo.Context) error {
				c.SetCookie(&http.Cookie{Name: "session", Value: "paid"})
				c.Response().Header().Set("Content-Disposition", `attachment; filename="report.pdf"`)
				return c.Blob(http.StatusOK, "application/pdf", []byte("%PDF-1.4"))
			})

			req := httptest.NewRequest("GET", "/report", nil)
			req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
			req.Host = "example.com"

			w := httptest.NewRecorder()
			e.ServeHTTP(w, req)

			if w.Code != http.StatusPaymentRequired {
				t.Fatalf("Expected status 402, got %d", w.Code)
			}
			if got := w.Header().Values("Set-Cookie"); len(got) != 0 {
				t.Errorf("Expected no Set-Cookie on settlement failure, got %v", got)
			}
			if got := w.Header().Get("Content-Disposition"); got != "" {
				t.Errorf("Expected no Content-Disposition on settlement failure, got %q", got)
			}
			if got := w.Header().Get("Content-Type"); !strings.HasPrefix(got, "application/json") {
				t.Errorf("Expected Content-Type application/json, got %q", got)
			}
			if got := w.Header().Get("Access-Control-Allow-Origin"); got != "*" {
				t.Errorf("Expected pre-handler header to survive, got %q", got)
			}
			if w.Header().Get("PAYMENT-RESPONSE") == "" {
				t.Error("Expected PAYMENT-RESPONSE header on settlement failure")
			}
		})
	}
}
