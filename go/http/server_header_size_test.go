package http

import (
	"bytes"
	"context"
	"log"
	"regexp"
	"strconv"
	"strings"
	"testing"

	x402 "github.com/x402-foundation/x402/go/v2"
)

func TestPaymentRequiredHeaderSizeWarnings(t *testing.T) {
	network := x402.Network("eip155:8453")
	longQuery := "?q=" + strings.Repeat("y", 7000)

	route := func(exampleLength int) RouteConfig {
		return RouteConfig{
			Accepts: PaymentOptions{
				{
					Scheme:  "exact",
					PayTo:   "0xabc",
					Price:   "$1.00",
					Network: network,
				},
			},
			Extensions: map[string]interface{}{
				"bazaar": map[string]interface{}{
					"info": map[string]interface{}{
						"output": map[string]interface{}{
							"example": strings.Repeat("x", exampleLength),
						},
					},
				},
			},
		}
	}

	newServer := func(t *testing.T, routes RoutesConfig) *x402HTTPResourceServer {
		t.Helper()
		server := Newx402HTTPResourceServer(
			routes,
			x402.WithFacilitatorClient(&mockFacilitatorClient{
				supported: func(ctx context.Context) (x402.SupportedResponse, error) {
					return x402.SupportedResponse{
						Kinds: []x402.SupportedKind{
							{X402Version: 2, Scheme: "exact", Network: string(network)},
						},
					}, nil
				},
			}),
			x402.WithSchemeServer(network, &mockSchemeServer{scheme: "exact"}),
		)
		if err := server.Initialize(context.Background()); err != nil {
			t.Fatalf("Initialize: %v", err)
		}
		return server
	}

	request := func(t *testing.T, server *x402HTTPResourceServer, path, query string) string {
		t.Helper()
		result := server.ProcessHTTPRequest(context.Background(), HTTPRequestContext{
			Adapter: &mockHTTPAdapter{
				method: "GET",
				path:   path,
				url:    "https://example.com" + path + query,
				accept: "application/json",
			},
			Path:   path,
			Method: "GET",
		}, nil)
		if result.Type != ResultPaymentError || result.Response == nil {
			t.Fatalf("expected a 402, got %s", result.Type)
		}
		return result.Response.Headers["PAYMENT-REQUIRED"]
	}

	captureLogs := func(t *testing.T) *bytes.Buffer {
		t.Helper()
		var buf bytes.Buffer
		prev := log.Writer()
		log.SetOutput(&buf)
		t.Cleanup(func() { log.SetOutput(prev) })
		return &buf
	}

	warningLines := func(output string) []string {
		var lines []string
		for _, line := range strings.Split(output, "\n") {
			if strings.Contains(line, "PAYMENT-REQUIRED header is") {
				lines = append(lines, line)
			}
		}
		return lines
	}

	t.Run("does not warn when the header is within 8190 bytes", func(t *testing.T) {
		logs := captureLogs(t)
		server := newServer(t, RoutesConfig{"GET /api/data": route(5500)})
		header := request(t, server, "/api/data", "")
		if len(header) > 8190 {
			t.Fatalf("header length %d, want <= 8190", len(header))
		}
		if got := warningLines(logs.String()); len(got) != 0 {
			t.Fatalf("unexpected warnings: %v", got)
		}
	})

	t.Run("warns at 8192 bytes, which aiohttp already rejects", func(t *testing.T) {
		logs := captureLogs(t)
		var header string
		for n := 5000; n < 7000 && len(header) != 8192; n++ {
			logs.Reset()
			server := newServer(t, RoutesConfig{"GET /api/data": route(n)})
			header = request(t, server, "/api/data", "")
		}
		if len(header) != 8192 {
			t.Fatalf("header length %d, want 8192", len(header))
		}
		got := warningLines(logs.String())
		if len(got) != 1 {
			t.Fatalf("warnings = %d, want 1: %v", len(got), got)
		}
		if !strings.Contains(got[0], "bytes encoded, over 8190") {
			t.Fatalf("warning %q missing over 8190", got[0])
		}
	})

	t.Run("warns once over 8190 bytes with the route, size and largest fields", func(t *testing.T) {
		logs := captureLogs(t)
		config := route(7000)
		server := newServer(t, RoutesConfig{"GET /api/data": config})
		header := request(t, server, "/api/data", "")
		_ = request(t, server, "/api/data", "")
		if len(header) <= 8190 || len(header) > 16384 {
			t.Fatalf("header length %d, want (8190, 16384]", len(header))
		}
		got := warningLines(logs.String())
		if len(got) != 1 {
			t.Fatalf("warnings = %d, want 1: %v", len(got), got)
		}
		if !strings.Contains(got[0], `Route "GET /api/data"`) {
			t.Fatalf("warning %q missing route", got[0])
		}
		if !strings.Contains(got[0], "PAYMENT-REQUIRED header is "+strconv.Itoa(len(header))+" bytes encoded, over 8190") {
			t.Fatalf("warning %q missing size", got[0])
		}
		if !regexp.MustCompile(`Largest fields: extensions\.bazaar \(\d+ bytes\), accepts \(\d+ bytes\)`).MatchString(got[0]) {
			t.Fatalf("warning %q missing largest fields", got[0])
		}
		decoded, err := decodePaymentRequiredHeader(header)
		if err != nil {
			t.Fatalf("decode: %v", err)
		}
		if decoded.Extensions["bazaar"] == nil {
			t.Fatalf("decoded extensions = %#v, want bazaar", decoded.Extensions)
		}
	})

	t.Run("warns a second time, differently, over 16 KB", func(t *testing.T) {
		logs := captureLogs(t)
		server := newServer(t, RoutesConfig{"GET /api/data": route(7000)})
		_ = request(t, server, "/api/data", "")
		header := request(t, server, "/api/data", longQuery)
		if len(header) <= 16384 {
			t.Fatalf("header length %d, want > 16384", len(header))
		}
		got := warningLines(logs.String())
		if len(got) != 2 {
			t.Fatalf("warnings = %d, want 2: %v", len(got), got)
		}
		if strings.Contains(got[0], "UND_ERR_HEADERS_OVERFLOW") {
			t.Fatalf("first warning should not mention UND_ERR_HEADERS_OVERFLOW: %q", got[0])
		}
		if !strings.Contains(got[0], "reject a header value over 8190 bytes") {
			t.Fatalf("first warning %q missing aiohttp limit", got[0])
		}
		if !strings.Contains(got[0], "once all response headers together reach 16384 bytes") {
			t.Fatalf("first warning %q missing 16384 impact", got[0])
		}
		if !strings.Contains(got[1], "PAYMENT-REQUIRED header is "+strconv.Itoa(len(header))+" bytes encoded, over 16384") {
			t.Fatalf("second warning %q missing 16384", got[1])
		}
		if !strings.Contains(got[1], "UND_ERR_HEADERS_OVERFLOW") {
			t.Fatalf("second warning %q missing undici overflow", got[1])
		}
		if !strings.Contains(got[1], "once all response headers together reach 16384 bytes") {
			t.Fatalf("second warning %q missing 16384 impact", got[1])
		}
		if !regexp.MustCompile(`Largest fields: resource \(\d+ bytes\), extensions\.bazaar`).MatchString(got[1]) {
			t.Fatalf("second warning %q missing resource as largest field", got[1])
		}
	})

	t.Run("does not repeat a warning for the same route", func(t *testing.T) {
		logs := captureLogs(t)
		server := newServer(t, RoutesConfig{"GET /api/data": route(7000)})
		_ = request(t, server, "/api/data", longQuery)
		_ = request(t, server, "/api/data", "")
		_ = request(t, server, "/api/data", longQuery)
		got := warningLines(logs.String())
		if len(got) != 1 {
			t.Fatalf("warnings = %d, want 1: %v", len(got), got)
		}
		if !strings.Contains(got[0], "over 16384") {
			t.Fatalf("warning %q missing over 16384", got[0])
		}
	})

	t.Run("warns for each route independently", func(t *testing.T) {
		logs := captureLogs(t)
		server := newServer(t, RoutesConfig{
			"GET /api/a": route(7000),
			"GET /api/b": route(7000),
		})
		_ = request(t, server, "/api/a", "")
		_ = request(t, server, "/api/b", "")
		_ = request(t, server, "/api/a", "")
		got := warningLines(logs.String())
		if len(got) != 2 {
			t.Fatalf("warnings = %d, want 2: %v", len(got), got)
		}
		if !strings.Contains(got[0], `Route "GET /api/a"`) {
			t.Fatalf("first warning %q", got[0])
		}
		if !strings.Contains(got[1], `Route "GET /api/b"`) {
			t.Fatalf("second warning %q", got[1])
		}
	})
}
