package gin

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/extensions/bazaar"
	x402http "github.com/x402-foundation/x402/go/v2/http"
	"github.com/x402-foundation/x402/go/v2/types"
)

// ============================================================================
// Test Setup
// ============================================================================

func init() {
	gin.SetMode(gin.TestMode)
}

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

// createTestRouter creates a Gin router for testing
func createTestRouter() *gin.Engine {
	router := gin.New()
	return router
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
// GinAdapter Tests
// ============================================================================

func TestGinAdapter_GetHeader(t *testing.T) {
	router := createTestRouter()
	var adapter *GinAdapter

	router.GET("/test", func(c *gin.Context) {
		adapter = NewGinAdapter(c)
	})

	req := httptest.NewRequest("GET", "/test", nil)
	req.Header.Set("X-Custom-Header", "test-value")
	req.Header.Set("payment-signature", "sig-data")

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

	if adapter.GetHeader("X-Custom-Header") != "test-value" {
		t.Error("Expected X-Custom-Header to be 'test-value'")
	}

	if adapter.GetHeader("payment-signature") != "sig-data" {
		t.Error("Expected payment-signature header")
	}
}

func TestGinAdapter_GetMethod(t *testing.T) {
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
			router := createTestRouter()
			var adapter *GinAdapter

			router.Handle(tt.method, "/test", func(c *gin.Context) {
				adapter = NewGinAdapter(c)
			})

			req := httptest.NewRequest(tt.method, "/test", nil)
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)

			if adapter.GetMethod() != tt.expected {
				t.Errorf("Expected method %s, got %s", tt.expected, adapter.GetMethod())
			}
		})
	}
}

func TestGinAdapter_GetPath(t *testing.T) {
	router := createTestRouter()
	var adapter *GinAdapter

	router.GET("/api/users/:id", func(c *gin.Context) {
		adapter = NewGinAdapter(c)
	})

	req := httptest.NewRequest("GET", "/api/users/123", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

	if adapter.GetPath() != "/api/users/123" {
		t.Errorf("Expected path '/api/users/123', got '%s'", adapter.GetPath())
	}
}

func TestGinAdapter_GetURL(t *testing.T) {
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
			router := createTestRouter()
			var adapter *GinAdapter

			router.GET("/api/test", func(c *gin.Context) {
				adapter = NewGinAdapter(c)
			})

			req := httptest.NewRequest("GET", tt.target, nil)
			req.Host = "example.com"
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)

			if adapter.GetURL() != tt.expected {
				t.Errorf("Expected URL '%s', got '%s'", tt.expected, adapter.GetURL())
			}
		})
	}
}

func TestGinAdapter_GetAcceptHeader(t *testing.T) {
	router := createTestRouter()
	var adapter *GinAdapter

	router.GET("/test", func(c *gin.Context) {
		adapter = NewGinAdapter(c)
	})

	req := httptest.NewRequest("GET", "/test", nil)
	req.Header.Set("Accept", "text/html")

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

	if adapter.GetAcceptHeader() != "text/html" {
		t.Errorf("Expected Accept header 'text/html', got '%s'", adapter.GetAcceptHeader())
	}
}

func TestGinAdapter_GetUserAgent(t *testing.T) {
	router := createTestRouter()
	var adapter *GinAdapter

	router.GET("/test", func(c *gin.Context) {
		adapter = NewGinAdapter(c)
	})

	req := httptest.NewRequest("GET", "/test", nil)
	req.Header.Set("User-Agent", "Mozilla/5.0")

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes, WithSyncFacilitatorOnStart(false)))

	nextCalled := false
	router.GET("/public", func(c *gin.Context) {
		nextCalled = true
		c.JSON(http.StatusOK, gin.H{"message": "success"})
	})

	req := httptest.NewRequest("GET", "/public", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	router.GET("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": "protected"})
	})

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("Accept", "application/json")

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	router.GET("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": "protected"})
	})

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("Accept", "application/json")

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithPaywallConfig(paywallConfig),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	router.GET("/content", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": "protected"})
	})

	req := httptest.NewRequest("GET", "/content", nil)
	req.Header.Set("Accept", "text/html")
	req.Header.Set("User-Agent", "Mozilla/5.0")

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	router.POST("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": "protected-data"})
	})

	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	captureStdout(func() {
		router.Use(PaymentMiddlewareFromConfig(routes,
			WithFacilitatorClient(mockClient),
			WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
		))
	})
	router.POST("/api", func(c *gin.Context) {
		c.Status(http.StatusOK)
	})

	for i, want := range []int{http.StatusInternalServerError, http.StatusOK, http.StatusOK} {
		req := httptest.NewRequest("POST", "/api", nil)
		req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	router.POST("/api", func(c *gin.Context) {
		// Handler returns error
		c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
	})

	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

	if w.Code != http.StatusInternalServerError {
		t.Errorf("Expected status 500, got %d", w.Code)
	}

	if settleCalled {
		t.Error("Settlement should NOT be called when handler returns >= 400")
	}
}

// An abort is not how a handler declines a paid request: only a status of 400
// or higher withholds settlement. A downstream middleware that aborts after
// writing 401 must deliver that response. Previously this path discarded the
// captured body and status, sending an empty 200 while withholding the payment.
func TestPaymentMiddleware_AbortedResponseReachesClient(t *testing.T) {
	settleCalled := false
	router := createAbortTestRouter(&settleCalled)

	// A downstream middleware rejects the request after payment verification.
	router.Use(func(c *gin.Context) {
		c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "bad token"})
	})
	router.POST("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"secret": "data"})
	})

	w := servePaymentRequest(router)

	if w.Code != http.StatusUnauthorized {
		t.Errorf("Expected status 401, got %d", w.Code)
	}

	if !strings.Contains(w.Body.String(), "bad token") {
		t.Errorf("Expected aborted body to reach the client, got %q", w.Body.String())
	}

	if settleCalled {
		t.Error("Settlement should NOT be called when the handler aborts with 401")
	}
}

// A downstream middleware that aborts below 400, for example a cache hit that
// serves a stored response, has delivered the resource and must therefore
// settle. Aborts are only a decline when the status is 400 or higher, matching
// the Echo, net/http and TypeScript adapters.
func TestPaymentMiddleware_AbortBelow400Settles(t *testing.T) {
	settleCalled := false
	router := createAbortTestRouter(&settleCalled)

	router.Use(func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"cached": "resource"})
		c.Abort()
	})
	router.POST("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"secret": "data"})
	})

	w := servePaymentRequest(router)

	if w.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d", w.Code)
	}

	if !strings.Contains(w.Body.String(), "cached") {
		t.Errorf("Expected the downstream response to reach the client, got %q", w.Body.String())
	}

	if !settleCalled {
		t.Error("Settlement SHOULD be called when the handler aborts below 400")
	}
}

// A redirect must reach the client as a redirect. c.Redirect renders with code
// -1 before http.Redirect sets the real status, so a capture that recorded -1
// would mark itself written and drop the 302, delivering a 200 for a redirect.
// Echo and net/http deliver the 302 and settle, since a 3xx is below 400.
func TestPaymentMiddleware_AbortedRedirectDeliversStatus(t *testing.T) {
	settleCalled := false
	router := createAbortTestRouter(&settleCalled)

	router.Use(func(c *gin.Context) {
		c.Redirect(http.StatusFound, "https://example.com/elsewhere")
		c.Abort()
	})
	router.POST("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"secret": "data"})
	})

	w := servePaymentRequest(router)

	if w.Code != http.StatusFound {
		t.Errorf("Expected status 302, got %d", w.Code)
	}

	if loc := w.Header().Get("Location"); loc != "https://example.com/elsewhere" {
		t.Errorf("Expected Location header to be preserved, got %q", loc)
	}

	if !settleCalled {
		t.Error("Settlement SHOULD be called for a 302, matching the Echo and net/http adapters")
	}
}

// A non-positive status code carries no status to capture. gin's own writer
// ignores these, and c.Redirect depends on that, so the capture must match.
func TestResponseCapture_IgnoresNonPositiveStatusCode(t *testing.T) {
	capture := &responseCapture{
		ResponseWriter: &mockGinResponseWriter{
			ResponseRecorder: httptest.NewRecorder(),
		},
		body:       &bytes.Buffer{},
		statusCode: http.StatusOK,
	}

	capture.WriteHeader(-1)

	if capture.Written() {
		t.Error("Expected a -1 status to leave the capture unwritten")
	}

	capture.WriteHeader(http.StatusFound)

	if capture.statusCode != http.StatusFound {
		t.Errorf("Expected status 302 to be captured next, got %d", capture.statusCode)
	}
}

// createAbortTestRouter builds a router wired with the payment middleware and a
// route whose handler must never run on the aborted paths.
func createAbortTestRouter(settleCalled *bool) *gin.Engine {
	mockClient := &mockFacilitatorClient{
		verifyFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
			return &x402.VerifyResponse{IsValid: true, Payer: "0xpayer"}, nil
		},
		settleFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.SettleResponse, error) {
			*settleCalled = true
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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))
	return router
}

func servePaymentRequest(router *gin.Engine) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	return w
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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	router.POST("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": "protected-data"})
	})

	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	// AYMENT-RESPONSE header must be included on settlement failure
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

	customErrorHandler := func(c *gin.Context, err error) {
		customHandlerCalled = true
		c.JSON(http.StatusPaymentRequired, gin.H{
			"custom_error": err.Error(),
		})
	}

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithErrorHandler(customErrorHandler),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	router.POST("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": "protected-data"})
	})

	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	// PAYMENT-RESPONSE header must be set even when using custom error handler
	if w.Header().Get("PAYMENT-RESPONSE") == "" {
		t.Error("Expected PAYMENT-RESPONSE header when using custom error handler")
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

	customSettlementHandler := func(c *gin.Context, settleResponse *x402.SettleResponse) {
		settlementHandlerCalled = true
		capturedSettleResponse = settleResponse
		// Add custom header
		c.Header("X-Transaction-ID", settleResponse.Transaction)
	}

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithSettlementHandler(customSettlementHandler),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	router.POST("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": "protected-data"})
	})

	req := httptest.NewRequest("POST", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockServer),
		WithTimeout(timeout),
		WithSyncFacilitatorOnStart(true),
	))

	router.GET("/test", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"message": "success"})
	})

	// Verify the middleware is created and requires payment
	req := httptest.NewRequest("GET", "/test", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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
		handler      func(c *gin.Context)
		wantStatus   int
		wantSettled  bool
		wantCanceled bool
	}{
		{
			name: "successful handler settles",
			handler: func(c *gin.Context) {
				time.Sleep(timeout + 50*time.Millisecond)
				c.String(http.StatusOK, "content")
			},
			wantStatus:   http.StatusOK,
			wantSettled:  true,
			wantCanceled: false,
		},
		{
			name: "handler replacing the request context settles",
			handler: func(c *gin.Context) {
				time.Sleep(timeout + 50*time.Millisecond)
				ctx, cancel := context.WithCancel(c.Request.Context())
				c.Request = c.Request.WithContext(ctx)
				cancel()
				c.String(http.StatusOK, "content")
			},
			wantStatus:   http.StatusOK,
			wantSettled:  true,
			wantCanceled: false,
		},
		{
			name: "failed handler cancels",
			handler: func(c *gin.Context) {
				time.Sleep(timeout + 50*time.Millisecond)
				c.Status(http.StatusInternalServerError)
			},
			wantStatus:   http.StatusInternalServerError,
			wantSettled:  false,
			wantCanceled: true,
		},
		{
			name: "panicking handler cancels",
			handler: func(*gin.Context) {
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
			router := createTestRouter()
			router.Use(PaymentMiddleware(routes, server, WithTimeout(timeout)))
			router.GET("/api", tt.handler)

			req := httptest.NewRequest("GET", "/api", nil)
			req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
			w := httptest.NewRecorder()
			func() {
				defer func() { _ = recover() }()
				router.ServeHTTP(w, req)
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
	router := createTestRouter()
	router.Use(PaymentMiddleware(routes, server, WithTimeout(50*time.Millisecond)))
	router.GET("/api", func(c *gin.Context) { c.String(http.StatusOK, "content") })

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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
	router := createTestRouter()
	router.Use(PaymentMiddlewareFromHTTPServer(httpServer, WithTimeout(5*time.Second)))

	router.GET("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": "protected"})
	})

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("Accept", "application/json")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromHTTPServer(httpServer, WithSyncFacilitatorOnStart(false)))

	nextCalled := false
	router.GET("/public", func(c *gin.Context) {
		nextCalled = true
		c.JSON(http.StatusOK, gin.H{"message": "public"})
	})

	req := httptest.NewRequest("GET", "/public", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromHTTPServer(httpServer, WithTimeout(5*time.Second)))

	nextCalled := false
	router.GET("/api", func(c *gin.Context) {
		nextCalled = true
		c.JSON(http.StatusOK, gin.H{"data": "free-access"})
	})

	// Request without payment header - hook should grant access
	req := httptest.NewRequest("GET", "/api", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromHTTPServer(httpServer, WithTimeout(5*time.Second)))

	router.GET("/api", func(c *gin.Context) {
		t.Error("Handler should not be called when hook aborts")
	})

	req := httptest.NewRequest("GET", "/api", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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

	router := createTestRouter()
	router.Use(X402Payment(Config{
		Routes:      routes,
		Facilitator: mockClient,
		Schemes: []SchemeConfig{
			{Network: "eip155:1", Server: mockServer},
		},
		SyncFacilitatorOnStart: true,
		Timeout:                5 * time.Second,
	}))

	router.GET("/api", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": "protected"})
	})

	// Test non-protected route passes through
	router.GET("/public", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"message": "public"})
	})

	req := httptest.NewRequest("GET", "/public", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("Expected status 200 for public route, got %d", w.Code)
	}

	// Test protected route requires payment
	req = httptest.NewRequest("GET", "/api", nil)
	w = httptest.NewRecorder()
	router.ServeHTTP(w, req)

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
	router := createTestRouter()
	router.Use(X402Payment(Config{
		Routes:       routes,
		Facilitators: []x402.FacilitatorClient{mockClient1, mockClient2},
		Schemes: []SchemeConfig{
			{Network: "eip155:1", Server: mockServer},
		},
		SyncFacilitatorOnStart: true,
	}))

	router.GET("/test", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"message": "success"})
	})

	req := httptest.NewRequest("GET", "/test", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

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
	router := createTestRouter()
	router.Use(X402Payment(Config{
		Routes: routes,
		Schemes: []SchemeConfig{
			{Network: "eip155:1", Server: mockServer1},
			{Network: "eip155:8453", Server: mockServer2},
		},
		SyncFacilitatorOnStart: false,
	}))

	router.GET("/test", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"message": "success"})
	})

	req := httptest.NewRequest("GET", "/test", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

	if w.Code != http.StatusPaymentRequired {
		t.Errorf("Expected status 402, got %d", w.Code)
	}
}

// ============================================================================
// responseCapture Tests
// ============================================================================

func TestResponseCapture_CapturesStatusCode(t *testing.T) {
	capture := &responseCapture{
		ResponseWriter: &mockGinResponseWriter{
			ResponseRecorder: httptest.NewRecorder(),
		},
		body:       &bytes.Buffer{},
		statusCode: http.StatusOK,
	}

	capture.WriteHeader(http.StatusCreated)

	if capture.statusCode != http.StatusCreated {
		t.Errorf("Expected status 201, got %d", capture.statusCode)
	}
}

func TestResponseCapture_CapturesBody(t *testing.T) {
	capture := &responseCapture{
		ResponseWriter: &mockGinResponseWriter{
			ResponseRecorder: httptest.NewRecorder(),
		},
		body:       &bytes.Buffer{},
		statusCode: http.StatusOK,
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
		ResponseWriter: &mockGinResponseWriter{
			ResponseRecorder: httptest.NewRecorder(),
		},
		body:       &bytes.Buffer{},
		statusCode: http.StatusOK,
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
		ResponseWriter: &mockGinResponseWriter{
			ResponseRecorder: httptest.NewRecorder(),
		},
		body:       &bytes.Buffer{},
		statusCode: http.StatusOK,
	}

	capture.WriteHeader(http.StatusCreated)
	capture.WriteHeader(http.StatusAccepted) // Should be ignored

	if capture.statusCode != http.StatusCreated {
		t.Errorf("Expected status 201 (first call), got %d", capture.statusCode)
	}
}

// mockGinResponseWriter implements gin.ResponseWriter for testing.
// It tracks Flush and WriteHeaderNow calls so tests can verify that
// responseCapture prevents them from reaching the embedded writer.
type mockGinResponseWriter struct {
	*httptest.ResponseRecorder
	status            int
	size              int
	flushCount        int
	writeHeaderNowCnt int
}

func (m *mockGinResponseWriter) Status() int {
	return m.status
}

func (m *mockGinResponseWriter) Size() int {
	return m.size
}

func (m *mockGinResponseWriter) Written() bool {
	return m.size > 0
}

func (m *mockGinResponseWriter) WriteHeader(code int) {
	m.status = code
	m.ResponseRecorder.WriteHeader(code)
}

func (m *mockGinResponseWriter) WriteHeaderNow() {
	m.writeHeaderNowCnt++
}

func (m *mockGinResponseWriter) Write(data []byte) (int, error) {
	n, err := m.ResponseRecorder.Write(data)
	m.size += n
	return n, err
}

func (m *mockGinResponseWriter) WriteString(s string) (int, error) {
	return m.Write([]byte(s))
}

func (m *mockGinResponseWriter) Pusher() http.Pusher {
	return nil
}

func (m *mockGinResponseWriter) CloseNotify() <-chan bool {
	return make(chan bool)
}

func (m *mockGinResponseWriter) Flush() {
	m.flushCount++
	m.ResponseRecorder.Flush()
}

func (m *mockGinResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return nil, nil, nil
}

// ============================================================================
// responseCapture: Flush / WriteHeaderNow / Status / Size / Written tests
// ============================================================================

func TestResponseCapture_FlushIsNoOp(t *testing.T) {
	mock := &mockGinResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
	}
	capture := &responseCapture{
		ResponseWriter: mock,
		body:           &bytes.Buffer{},
		statusCode:     http.StatusOK,
	}

	capture.Write([]byte("some data"))
	capture.Flush()
	capture.Flush()

	if mock.flushCount != 0 {
		t.Errorf("Expected Flush to NOT reach embedded writer, got %d calls", mock.flushCount)
	}
	if capture.body.String() != "some data" {
		t.Errorf("Expected buffered body 'some data', got '%s'", capture.body.String())
	}
}

func TestResponseCapture_WriteHeaderNowIsNoOp(t *testing.T) {
	mock := &mockGinResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
	}
	capture := &responseCapture{
		ResponseWriter: mock,
		body:           &bytes.Buffer{},
		statusCode:     http.StatusOK,
	}

	capture.WriteHeaderNow()
	capture.WriteHeaderNow()

	if mock.writeHeaderNowCnt != 0 {
		t.Errorf("Expected WriteHeaderNow to NOT reach embedded writer, got %d calls", mock.writeHeaderNowCnt)
	}
}

func TestResponseCapture_StatusSizeWritten(t *testing.T) {
	mock := &mockGinResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
	}
	capture := &responseCapture{
		ResponseWriter: mock,
		body:           &bytes.Buffer{},
		statusCode:     http.StatusOK,
	}

	if capture.Status() != http.StatusOK {
		t.Errorf("Expected initial status 200, got %d", capture.Status())
	}
	if capture.Size() != 0 {
		t.Errorf("Expected initial size 0, got %d", capture.Size())
	}
	if capture.Written() {
		t.Error("Expected Written() == false before any write")
	}

	capture.WriteHeader(http.StatusCreated)
	capture.Write([]byte("hello"))

	if capture.Status() != http.StatusCreated {
		t.Errorf("Expected status 201, got %d", capture.Status())
	}
	if capture.Size() != 5 {
		t.Errorf("Expected size 5, got %d", capture.Size())
	}
	if !capture.Written() {
		t.Error("Expected Written() == true after WriteHeader")
	}

	if mock.status != 0 {
		t.Errorf("Expected embedded writer status unchanged (0), got %d", mock.status)
	}
	if mock.size != 0 {
		t.Errorf("Expected embedded writer size unchanged (0), got %d", mock.size)
	}
}

// ============================================================================
// Streaming integration test
// ============================================================================

func TestPaymentMiddleware_StreamingDoesNotLeakHeaders(t *testing.T) {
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

	mockScheme := &mockSchemeServer{scheme: "exact"}

	routes := x402http.RoutesConfig{
		"GET /stream": x402http.RouteConfig{
			Accepts: x402http.PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xtest",
					Price:   "$1.00",
					Network: "eip155:1",
				},
			},
			MimeType: "text/event-stream",
		},
	}

	router := createTestRouter()
	router.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", mockScheme),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))

	router.GET("/stream", func(c *gin.Context) {
		c.Header("Content-Type", "text/event-stream")
		c.Header("Cache-Control", "no-cache")
		for i := 0; i < 3; i++ {
			chunk := fmt.Sprintf("data: {\"n\":%d}\n\n", i)
			_, _ = c.Writer.Write([]byte(chunk))
			if f, ok := c.Writer.(http.Flusher); ok {
				f.Flush()
			}
		}
	})

	req := httptest.NewRequest("GET", "/stream", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d. Body: %s", w.Code, w.Body.String())
	}

	if !settleCalled {
		t.Error("Expected settlement to be called for streaming response")
	}

	paymentResponse := w.Header().Get("PAYMENT-RESPONSE")
	if paymentResponse == "" {
		t.Error("Expected PAYMENT-RESPONSE header in final response; streaming Flush must not commit headers early")
	}

	body := w.Body.String()
	for i := 0; i < 3; i++ {
		expected := fmt.Sprintf("data: {\"n\":%d}\n\n", i)
		if !bytes.Contains([]byte(body), []byte(expected)) {
			t.Errorf("Expected body to contain chunk %d (%q), got: %s", i, expected, body)
		}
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
// path-equivalence bypass (CWE-436): Gin's router dispatches on the escaped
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

			router := createTestRouter()
			// Gin only consults URL.RawPath when UseRawPath is set; with the
			// default (false) it routes on the decoded path and "%2F" simply
			// 404s, so the bypass vector would never reach the handler.
			router.UseRawPath = true
			router.UnescapePathValues = false
			router.Use(PaymentMiddlewareFromConfig(routes,
				WithFacilitatorClient(mockClient),
				WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
				WithSyncFacilitatorOnStart(true),
				WithTimeout(5*time.Second),
			))

			handlerRan := false
			paidHandler := func(c *gin.Context) {
				handlerRan = true
				c.JSON(http.StatusOK, gin.H{"data": "protected"})
			}
			router.GET("/api/users/:id", paidHandler)
			// Gin spells its catch-all as a named "*param", but the x402 route
			// config above stays in x402's own "/*" pattern language.
			router.GET("/api/premium/*rest", paidHandler)

			req := httptest.NewRequest("GET", path, nil)
			req.Header.Set("Accept", "application/json")
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)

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
// complementary CWE-436: Gin's default router (UseRawPath=false) dispatches
// literal routes on the decoded path. A request for /api%2Fpremium therefore
// reaches GET /api/premium, while matching only EscapedPath() misses the
// literal pattern and fail-opens.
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

			router := createTestRouter()
			router.Use(PaymentMiddlewareFromConfig(routes,
				WithFacilitatorClient(mockClient),
				WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
				WithSyncFacilitatorOnStart(true),
				WithTimeout(5*time.Second),
			))

			handlerRan := false
			router.GET("/api/premium", func(c *gin.Context) {
				handlerRan = true
				c.JSON(http.StatusOK, gin.H{"secret": "paid content"})
			})

			req := httptest.NewRequest("GET", path, nil)
			req.Header.Set("Accept", "application/json")
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)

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

		router := createTestRouter()
		router.Use(PaymentMiddlewareFromConfig(routes,
			WithFacilitatorClient(mockClient),
			WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
			WithSyncFacilitatorOnStart(true),
			WithTimeout(5*time.Second),
		))
		router.GET("/api/premium", func(c *gin.Context) {
			c.JSON(http.StatusOK, gin.H{"secret": "paid content"})
		})

		req := httptest.NewRequest("GET", "/health", nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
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

	r := gin.New()
	r.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))
	r.GET("/api", func(c *gin.Context) {
		SetSettlementOverrides(c, &x402.SettlementOverrides{})
		c.Status(http.StatusInternalServerError)
	})

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if w.Code != http.StatusInternalServerError {
		t.Fatalf("Expected status 500, got %d. Body: %s", w.Code, w.Body.String())
	}
	if got := w.Header().Get(x402http.SettlementOverridesHeader); got != "" {
		t.Errorf("Expected Settlement-Overrides to be stripped, got %q", got)
	}
}

// Aborting a verified request must not leave Settlement-Overrides on the response.
func TestPaymentMiddleware_StripsSettlementOverridesOnHandlerAbort(t *testing.T) {
	mockClient := &mockFacilitatorClient{
		verifyFunc: func(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*x402.VerifyResponse, error) {
			return &x402.VerifyResponse{IsValid: true, Payer: "0xpayer"}, nil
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

	r := gin.New()
	r.Use(PaymentMiddlewareFromConfig(routes,
		WithFacilitatorClient(mockClient),
		WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
		WithSyncFacilitatorOnStart(true),
		WithTimeout(5*time.Second),
	))
	r.GET("/api", func(c *gin.Context) {
		SetSettlementOverrides(c, &x402.SettlementOverrides{})
		c.AbortWithStatus(http.StatusForbidden)
	})

	req := httptest.NewRequest("GET", "/api", nil)
	req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
	req.Host = "example.com"

	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if got := w.Header().Get(x402http.SettlementOverridesHeader); got != "" {
		t.Errorf("Expected Settlement-Overrides to be stripped on abort, got %q", got)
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

			router := createTestRouter()
			router.Use(func(c *gin.Context) {
				c.Header("Access-Control-Allow-Origin", "*")
				c.Next()
			})
			router.Use(PaymentMiddlewareFromConfig(routes,
				WithFacilitatorClient(mockClient),
				WithScheme("eip155:1", &mockSchemeServer{scheme: "exact"}),
				WithSyncFacilitatorOnStart(true),
				WithTimeout(5*time.Second),
			))
			router.GET("/report", func(c *gin.Context) {
				c.SetCookie("session", "paid", 0, "/", "", false, true)
				c.Header("Content-Disposition", `attachment; filename="report.pdf"`)
				c.Data(http.StatusOK, "application/pdf", []byte("%PDF-1.4"))
			})

			req := httptest.NewRequest("GET", "/report", nil)
			req.Header.Set("PAYMENT-SIGNATURE", createPaymentHeader("0xtest"))
			req.Host = "example.com"

			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)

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
