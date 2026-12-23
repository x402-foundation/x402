package http

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"

	x402 "github.com/x402-foundation/x402/go/v2"
	exttypes "github.com/x402-foundation/x402/go/v2/extensions/types"
	"github.com/x402-foundation/x402/go/v2/types"
)

// Pre-compiled regex patterns to avoid recompilation on every call.
var (
	multiSlashRegex = regexp.MustCompile(`/+`)
	paramRegex      = regexp.MustCompile(`\\\[([^\]]+)\\\]`)
	colonParamRegex = exttypes.ColonParamRegex
)

// Wire value for a broadcast settle whose receipt could not be confirmed.
// Mirrored from mechanisms/evm to avoid an http→mechanisms import.
const settlementPendingReason = "settlement_pending"

// ============================================================================
// HTTP Adapter Interface
// ============================================================================

// HTTPAdapter provides framework-agnostic HTTP operations
// Implement this for each web framework (Gin, Echo, net/http, etc.)
type HTTPAdapter interface {
	GetHeader(name string) string
	GetMethod() string
	GetPath() string
	GetURL() string
	GetAcceptHeader() string
	GetUserAgent() string
}

// ============================================================================
// Configuration Types
// ============================================================================

// PaywallConfig configures the HTML paywall for browser requests.
//
// FaucetURLs is a per-chain override map keyed by CAIP-2 identifier (e.g.
// "eip155:84532"). When set, the entry for the rendered chain wins over the
// paywall's curated default. Unmapped chains render "No faucet configured."
// rather than a fallback link.
//
// RPCURLs is a per-chain RPC endpoint map keyed by CAIP-2 identifier, used by
// the paywall from the browser (currently the SVM paywall only). Chains without
// an entry use the public default. The URLs are visible to every visitor, so
// use browser-safe endpoints, never secret keys.
type PaywallConfig struct {
	AppName    string `json:"appName,omitempty"`
	AppLogo    string `json:"appLogo,omitempty"`
	CurrentURL string `json:"currentUrl,omitempty"`
	Testnet    bool   `json:"testnet,omitempty"`
	// FaucetURLs is a per-chain override keyed by CAIP-2 identifier.
	FaucetURLs map[string]string `json:"faucetUrls,omitempty"`
	// RPCURLs is a per-chain browser RPC endpoint keyed by CAIP-2 identifier.
	RPCURLs map[string]string `json:"rpcUrls,omitempty"`
}

// DynamicPayToFunc is a function that resolves payTo address dynamically based on request context
type DynamicPayToFunc func(context.Context, HTTPRequestContext) (string, error)

// DynamicPriceFunc is a function that resolves price dynamically based on request context
type DynamicPriceFunc func(context.Context, HTTPRequestContext) (x402.Price, error)

// UnpaidResponse represents the custom response for unpaid (402) API requests.
// This allows servers to return preview data, error messages, or other content
// when a request lacks payment.
type UnpaidResponse struct {
	// ContentType is the content type for the response (e.g., "application/json", "text/plain").
	ContentType string

	// Body is the response body to include in the 402 response.
	Body interface{}
}

// UnpaidResponseBodyFunc generates a custom response for unpaid API requests.
// It receives the HTTP request context and returns the content type and body for the 402 response.
//
// For browser requests (Accept: text/html), the paywall HTML takes precedence.
// This callback is only used for API clients.
//
// Args:
//
//	ctx: Context for cancellation
//	reqCtx: HTTP request context
//
// Returns:
//
//	UnpaidResponse with ContentType and Body for the 402 response
type UnpaidResponseBodyFunc func(ctx context.Context, reqCtx HTTPRequestContext) (*UnpaidResponse, error)

// PaymentOption represents a single payment option for a route
// Represents one way a client can pay for access to the resource
type PaymentOption struct {
	Scheme            string                 `json:"scheme"`
	PayTo             interface{}            `json:"payTo"` // string or DynamicPayToFunc
	Price             interface{}            `json:"price"` // x402.Price or DynamicPriceFunc
	Network           x402.Network           `json:"network"`
	MaxTimeoutSeconds int                    `json:"maxTimeoutSeconds,omitempty"`
	Extra             map[string]interface{} `json:"extra,omitempty"`
}

// PaymentOptions is a slice of PaymentOption for convenience
type PaymentOptions = []PaymentOption

// RouteConfig defines payment configuration for an HTTP endpoint
type RouteConfig struct {
	// Payment options for this route
	Accepts PaymentOptions `json:"accepts"`

	// HTTP-specific metadata
	Resource          string                 `json:"resource,omitempty"`
	Description       string                 `json:"description,omitempty"`
	MimeType          string                 `json:"mimeType,omitempty"`
	ServiceName       string                 `json:"serviceName,omitempty"`
	Tags              []string               `json:"tags,omitempty"`
	IconUrl           string                 `json:"iconUrl,omitempty"`
	CustomPaywallHTML string                 `json:"customPaywallHtml,omitempty"`
	Extensions        map[string]interface{} `json:"extensions,omitempty"`

	// UnpaidResponseBody is an optional callback to generate a custom response for unpaid API requests.
	// For browser requests (Accept: text/html), the paywall HTML takes precedence.
	// If not provided, the JSON body is {"error": paymentRequired.Error} when that error is set, otherwise {}.
	UnpaidResponseBody UnpaidResponseBodyFunc `json:"-"`
}

// RoutesConfig maps route patterns to configurations
type RoutesConfig map[string]RouteConfig

// CompiledRoute is a parsed route ready for matching
type CompiledRoute struct {
	Verb    string
	Regex   *regexp.Regexp
	Config  RouteConfig
	Pattern string
}

// ============================================================================
// Request/Response Types
// ============================================================================

// ProtectedRequestHookResult represents the result of a protected request hook.
// A nil result means the hook has no opinion and the next hook (or payment flow) should proceed.
type ProtectedRequestHookResult struct {
	// GrantAccess bypasses payment and grants free access to the resource.
	GrantAccess bool
	// Abort denies the request with a 403 status and the provided Reason.
	Abort  bool
	Reason string
}

// ProtectedRequestHook is called on every request to a protected route, before payment processing.
// It receives the request context and the matched route configuration.
// Return nil to continue to the next hook or payment flow.
// Return a result with GrantAccess=true to bypass payment.
// Return a result with Abort=true to deny the request with a 403 status.
type ProtectedRequestHook func(ctx context.Context, reqCtx HTTPRequestContext, routeConfig RouteConfig) (*ProtectedRequestHookResult, error)

// HTTPRequestContext encapsulates an HTTP request
type HTTPRequestContext struct {
	Adapter       HTTPAdapter
	Path          string
	Method        string
	PaymentHeader string
	RoutePattern  string
	// DecodedPath is the framework's own decoded routing view of the path
	// (e.g. net/url's URL.Path), if distinct from Path.
	DecodedPath  string
	Requirements []types.PaymentRequirements
}

// HTTPTransportContext carries request and response data through settlement processing.
// ResponseHeaders must be an http.Header — use Header.Get/Del to preserve canonicalization.
type HTTPTransportContext struct {
	Request         *HTTPRequestContext
	ResponseBody    []byte
	ResponseHeaders http.Header
}

// HTTPResponseInstructions tells the framework how to respond
type HTTPResponseInstructions struct {
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
	Body    interface{}       `json:"body,omitempty"`
	IsHTML  bool              `json:"isHtml,omitempty"`
}

// HTTPProcessResult indicates the result of processing a payment request
type HTTPProcessResult struct {
	Type                string
	Response            *HTTPResponseInstructions
	PaymentPayload      *types.PaymentPayload      // V2 only
	PaymentRequirements *types.PaymentRequirements // V2 only
	// DeclaredExtensions is the route's enriched extension declaration map.
	// Carried through verify → settle so per-extension hooks gate on declared
	// keys both in the verify and settle phases. Mirrors TS
	// `paymentRequiredResponse.extensions` flowing into both calls.
	DeclaredExtensions map[string]interface{}
	// SkipHandler is set when an AfterVerifyHook signals that the resource handler
	// should be bypassed and settlement performed inline.
	SkipHandler *x402.SkipHandlerDirective
	// CancellationDispatcher fires onVerifiedPaymentCanceled hooks if the resource
	// handler errors or returns a non-2xx status before settlement runs. Set when
	// Type is ResultPaymentVerified.
	CancellationDispatcher *x402.PaymentCancellationDispatcher
	// BeforeHandlerSettlement is set when the payment flow settles before the
	// resource handler (upfront / escrow). Adapters echo PAYMENT-RESPONSE from
	// this on handler failure, and ProcessSettlement uses it when the flow does
	// not settle again after the handler.
	BeforeHandlerSettlement *x402.CompletedSettlement
}

// Result type constants
const (
	ResultNoPaymentRequired = "no-payment-required"
	ResultPaymentVerified   = "payment-verified"
	ResultPaymentError      = "payment-error"
)

// ProcessSettleResult represents the result of settlement processing
type ProcessSettleResult struct {
	Success     bool
	Headers     map[string]string
	ErrorReason string
	Transaction string
	Network     x402.Network
	Payer       string
	// Response contains HTTP instructions for the failure case (status 402, body, etc).
	// Set when Success is false; nil when Success is true.
	Response *HTTPResponseInstructions
	// SettleResponse is the facilitator settle outcome (success or failure body).
	// Present so callers can build a CompletedSettlement without re-deriving fields.
	SettleResponse *x402.SettleResponse
	// Requirements are the requirements used for this settle (echoed for CompletedSettlement).
	Requirements types.PaymentRequirements
}

// ============================================================================
// Route Validation Types
// ============================================================================

// RouteValidationError represents a single validation failure for a route's payment option
type RouteValidationError struct {
	// RoutePattern is the route pattern (e.g., "GET /api/weather")
	RoutePattern string

	// Scheme is the payment scheme that failed validation
	Scheme string

	// Network is the network that failed validation
	Network x402.Network

	// Reason is the type of validation failure: "missing_scheme",
	// "unsupported_asset_transfer_method", "unsupported_payment_flow", or
	// "missing_facilitator"
	Reason string

	// Message is a human-readable error message
	Message string
}

// RouteConfigurationError collects all route validation errors
type RouteConfigurationError struct {
	// Errors contains all validation failures
	Errors []RouteValidationError
}

// Error returns a formatted error message listing all validation failures
func (e *RouteConfigurationError) Error() string {
	lines := make([]string, 0, len(e.Errors)+1)
	lines = append(lines, "x402 Route Configuration Errors:")
	for _, err := range e.Errors {
		lines = append(lines, "  - "+err.Message)
	}
	return strings.Join(lines, "\n")
}

// ============================================================================
// x402HTTPResourceServer
// ============================================================================

// x402HTTPResourceServer provides HTTP-specific payment handling
type x402HTTPResourceServer struct {
	*x402.X402ResourceServer
	compiledRoutes                 []CompiledRoute
	paywallProvider                PaywallProvider
	protectedRequestHooks          []ProtectedRequestHook
	extensionProtectedRequestHooks []scopedProtectedRequestHook
	warnMissingBeforeHandlerOnce   sync.Once
	paymentRequiredHeaderWarnings  map[string]int
	paymentRequiredHeaderWarningMu sync.Mutex
}

// Warning thresholds for the encoded PAYMENT-REQUIRED header. Python aiohttp rejects a
// single header value over 8,190 bytes. Node.js fetch (undici) fails once the names and
// values of all response headers together reach 16 KB. Only this one header is visible
// here, so the second threshold is a proxy: cookies, CORS and caching headers can push a
// response with a smaller PAYMENT-REQUIRED header over that limit too.
const (
	paymentRequiredHeaderWarnBytes = 8190
	paymentRequiredHeaderMaxBytes  = 16 * 1024
)

type scopedProtectedRequestHook struct {
	key  string
	hook ProtectedRequestHook
}

// ResourceServerExtensionProtectedRequestHookProvider lets resource server
// extensions expose HTTP protected request hooks.
type ResourceServerExtensionProtectedRequestHookProvider interface {
	ProtectedRequestHook() ProtectedRequestHook
}

// Newx402HTTPResourceServer creates a new HTTP resource server
func Newx402HTTPResourceServer(routes RoutesConfig, opts ...x402.ResourceServerOption) *x402HTTPResourceServer {
	return Wrappedx402HTTPResourceServer(routes, x402.Newx402ResourceServer(opts...))
}

// Wrappedx402HTTPResourceServer wraps an existing resource server with HTTP functionality.
func Wrappedx402HTTPResourceServer(routes RoutesConfig, resourceServer *x402.X402ResourceServer) *x402HTTPResourceServer {
	server := &x402HTTPResourceServer{
		X402ResourceServer:            resourceServer,
		compiledRoutes:                []CompiledRoute{},
		paymentRequiredHeaderWarnings: make(map[string]int),
	}

	// Handle both single route and multiple routes
	normalizedRoutes := routes
	if normalizedRoutes == nil {
		normalizedRoutes = make(RoutesConfig)
	}

	// Compile routes
	for pattern, config := range normalizedRoutes {
		verb, path, regex := parseRoutePattern(pattern)
		server.compiledRoutes = append(server.compiledRoutes, CompiledRoute{
			Verb:    verb,
			Regex:   regex,
			Config:  config,
			Pattern: path,
		})
	}

	return server
}

// GetCompiledRoutes returns the compiled routes for inspection (e.g., extension validation).
func (s *x402HTTPResourceServer) GetCompiledRoutes() []CompiledRoute {
	return s.compiledRoutes
}

// RegisterPaywallProvider registers a custom PaywallProvider for generating paywall HTML.
// The provider takes precedence over the built-in EVM/SVM templates but is overridden
// by per-route CustomPaywallHTML. Returns the server for method chaining.
func (s *x402HTTPResourceServer) RegisterPaywallProvider(provider PaywallProvider) *x402HTTPResourceServer {
	s.paywallProvider = provider
	return s
}

// RegisterExtension registers a resource server extension and any HTTP hook it provides.
func (s *x402HTTPResourceServer) RegisterExtension(extension types.ResourceServerExtension) *x402HTTPResourceServer {
	s.X402ResourceServer.RegisterExtension(extension)
	if provider, ok := extension.(ResourceServerExtensionProtectedRequestHookProvider); ok {
		if hook := provider.ProtectedRequestHook(); hook != nil {
			s.extensionProtectedRequestHooks = append(s.extensionProtectedRequestHooks, scopedProtectedRequestHook{
				key:  extension.Key(),
				hook: hook,
			})
		}
	}
	return s
}

// OnProtectedRequest registers a hook that runs on every request to a protected route,
// before payment processing. Hooks are executed in registration order; the first hook
// to return a non-nil result determines the outcome.
// Returns the server instance for method chaining.
func (s *x402HTTPResourceServer) OnProtectedRequest(hook ProtectedRequestHook) *x402HTTPResourceServer {
	s.protectedRequestHooks = append(s.protectedRequestHooks, hook)
	return s
}

// Initialize initializes the server by populating facilitator data and validating route configuration.
// It calls the parent server's Initialize to fetch facilitator support, then validates that all
// configured routes have matching scheme registrations and facilitator support.
func (s *x402HTTPResourceServer) Initialize(ctx context.Context) error {
	// First, initialize the parent (populates facilitatorClients from GetSupported)
	if err := s.X402ResourceServer.Initialize(ctx); err != nil {
		return err
	}

	// Then validate route configuration against registered schemes and facilitator support
	return s.validateRouteConfiguration()
}

// validateRouteConfiguration checks that all configured routes have matching scheme registrations
// and facilitator support. Returns a RouteConfigurationError if any mismatches are found.
func (s *x402HTTPResourceServer) validateRouteConfiguration() error {
	var errors []RouteValidationError

	for _, route := range s.compiledRoutes {
		// Warn if wildcard routes are used with discovery extensions
		if strings.Contains(route.Pattern, "*") && route.Config.Extensions != nil {
			if _, hasBazaar := route.Config.Extensions["bazaar"]; hasBazaar {
				log.Printf("[x402] Route %q %s: Wildcard (*) patterns with bazaar discovery extensions "+
					"will auto-generate parameter names (var1, var2, ...). "+
					"Consider using named parameters instead (e.g. /weather/:city) for better discovery metadata.",
					route.Verb, route.Pattern)
			}
		}

		for _, option := range route.Config.Accepts {
			pattern := route.Verb + " " + route.Regex.String()

			// Check 1: Is the scheme registered for this network?
			schemeServer := s.GetRegisteredScheme(option.Network, option.Scheme)
			if schemeServer == nil {
				errors = append(errors, RouteValidationError{
					RoutePattern: pattern,
					Scheme:       option.Scheme,
					Network:      option.Network,
					Reason:       "missing_scheme",
					Message:      fmt.Sprintf("Route %q: No scheme implementation registered for %q on network %q", pattern, option.Scheme, option.Network),
				})
				// Skip further checks if scheme isn't registered
				continue
			}

			// Check 2: Does the scheme support the declared ATM / paymentFlow?
			atm := schemeServer.DefaultAssetTransferMethod()
			if option.Extra != nil {
				if v, ok := option.Extra["assetTransferMethod"].(string); ok {
					atm = v
				}
			}
			flows := schemeServer.PaymentFlows()
			if _, ok := flows[atm]; !ok {
				supported := make([]string, 0, len(flows))
				for k := range flows {
					supported = append(supported, k)
				}
				errors = append(errors, RouteValidationError{
					RoutePattern: pattern,
					Scheme:       option.Scheme,
					Network:      option.Network,
					Reason:       "unsupported_asset_transfer_method",
					Message: fmt.Sprintf(
						`Route %q: [x402] Scheme %q does not support assetTransferMethod %q. Supported: %s.`,
						pattern, schemeServer.Scheme(), atm, strings.Join(supported, ", "),
					),
				})
				continue
			}

			extra := option.Extra
			if extra == nil {
				extra = map[string]interface{}{}
			}
			if _, _, err := x402.ResolvePaymentFlow(schemeServer, types.PaymentRequirements{
				Scheme:            option.Scheme,
				Network:           string(option.Network),
				Asset:             "",
				Amount:            "0",
				PayTo:             "",
				MaxTimeoutSeconds: 0,
				Extra:             extra,
			}); err != nil {
				errors = append(errors, RouteValidationError{
					RoutePattern: pattern,
					Scheme:       option.Scheme,
					Network:      option.Network,
					Reason:       "unsupported_payment_flow",
					Message:      fmt.Sprintf("Route %q: %s", pattern, err.Error()),
				})
			}

			// Check 3: Does a facilitator support this scheme/network combination?
			if !s.HasFacilitatorSupport(option.Network, option.Scheme) {
				errors = append(errors, RouteValidationError{
					RoutePattern: pattern,
					Scheme:       option.Scheme,
					Network:      option.Network,
					Reason:       "missing_facilitator",
					Message:      fmt.Sprintf("Route %q: Facilitator does not support scheme %q on network %q", pattern, option.Scheme, option.Network),
				})
			}
		}

	}

	if len(errors) > 0 {
		return &RouteConfigurationError{Errors: errors}
	}

	return nil
}

// BuildPaymentRequirementsFromOptions builds payment requirements from multiple payment options
// This method handles resolving dynamic values and building requirements for each option
//
// Args:
//
//	ctx: Context for cancellation
//	options: Payment options (may contain dynamic functions)
//	reqCtx: HTTP request context for dynamic resolution
//
// Returns:
//
//	Array of payment requirements (one per option)
func (s *x402HTTPResourceServer) BuildPaymentRequirementsFromOptions(ctx context.Context, options []PaymentOption, reqCtx HTTPRequestContext) ([]types.PaymentRequirements, error) {
	allRequirements := make([]types.PaymentRequirements, 0)

	for _, option := range options {
		// Resolve dynamic payTo and price if they are functions
		var resolvedPayTo string
		if payToFunc, ok := option.PayTo.(DynamicPayToFunc); ok {
			// It's a function, call it
			payTo, err := payToFunc(ctx, reqCtx)
			if err != nil {
				return nil, fmt.Errorf("failed to resolve dynamic payTo: %w", err)
			}
			resolvedPayTo = payTo
		} else if payToStr, ok := option.PayTo.(string); ok {
			// It's a static string
			resolvedPayTo = payToStr
		} else {
			return nil, fmt.Errorf("payTo must be string or DynamicPayToFunc, got %T", option.PayTo)
		}

		// Resolve Price (x402.Price or DynamicPriceFunc)
		var resolvedPrice x402.Price
		if priceFunc, ok := option.Price.(DynamicPriceFunc); ok {
			// It's a function, call it
			price, err := priceFunc(ctx, reqCtx)
			if err != nil {
				return nil, fmt.Errorf("failed to resolve dynamic price: %w", err)
			}
			resolvedPrice = price
		} else {
			// It's a static value (string, number, or AssetAmount)
			resolvedPrice = option.Price
		}

		// Build resource config from this option
		resourceConfig := x402.ResourceConfig{
			Scheme:            option.Scheme,
			PayTo:             resolvedPayTo,
			Price:             resolvedPrice,
			Network:           option.Network,
			MaxTimeoutSeconds: option.MaxTimeoutSeconds,
			Extra:             option.Extra,
		}

		// Use existing BuildPaymentRequirementsFromConfig for each option
		requirements, err := s.BuildPaymentRequirementsFromConfig(ctx, resourceConfig)
		if err != nil {
			return nil, fmt.Errorf("failed to build requirements for option %s on %s: %w", option.Scheme, option.Network, err)
		}

		allRequirements = append(allRequirements, requirements...)
	}

	return allRequirements, nil
}

// ProcessHTTPRequest handles an HTTP request and returns processing result
func (s *x402HTTPResourceServer) ProcessHTTPRequest(ctx context.Context, reqCtx HTTPRequestContext, paywallConfig *PaywallConfig) HTTPProcessResult {
	if reqCtx.Method == "" {
		reqCtx.Method = reqCtx.Adapter.GetMethod()
	}

	// Find matching route
	routeConfig, routePattern, routeVerb := s.getRouteConfig(reqCtx.Path, reqCtx.Method, reqCtx.DecodedPath)
	if routeConfig == nil {
		return HTTPProcessResult{Type: ResultNoPaymentRequired}
	}
	reqCtx.RoutePattern = routePattern
	routeKey := routePattern
	if routeVerb != "*" {
		routeKey = routeVerb + " " + routePattern
	}

	// Execute protected request hooks before any payment processing
	for _, hook := range s.protectedRequestHooks {
		if result, done := processProtectedRequestHook(ctx, reqCtx, *routeConfig, hook); done {
			return result
		}
	}
	for _, scopedHook := range s.extensionProtectedRequestHooks {
		if _, declared := routeConfig.Extensions[scopedHook.key]; !declared {
			continue
		}
		if result, done := processProtectedRequestHook(ctx, reqCtx, *routeConfig, scopedHook.hook); done {
			return result
		}
	}

	// Get payment options from route config
	paymentOptions := routeConfig.Accepts
	if len(paymentOptions) == 0 && len(routeConfig.Extensions) == 0 {
		return HTTPProcessResult{Type: ResultNoPaymentRequired}
	}

	// Check for payment header (V2 only)
	typedPayload, err := s.extractPaymentV2(reqCtx.Adapter)
	if err != nil {
		return HTTPProcessResult{
			Type:     ResultPaymentError,
			Response: &HTTPResponseInstructions{Status: 400, Body: map[string]string{"error": "invalid_payload"}},
		}
	}

	// Build requirements from all payment options (resolves dynamic values inline)
	requirements, err := s.BuildPaymentRequirementsFromOptions(ctx, paymentOptions, reqCtx)
	if err != nil {
		log.Printf("[x402] Failed to build payment requirements: %v", err)
		return HTTPProcessResult{
			Type: ResultPaymentError,
			Response: &HTTPResponseInstructions{
				Status:  500,
				Headers: map[string]string{"Content-Type": "application/json"},
				Body:    map[string]string{"error": "Internal Server Error"},
			},
		}
	}

	// Create resource info from route config
	resourceURL := routeConfig.Resource
	if resourceURL == "" {
		resourceURL = reqCtx.Adapter.GetURL()
	}

	resourceInfo := &types.ResourceInfo{
		URL:         resourceURL,
		Description: routeConfig.Description,
		MimeType:    routeConfig.MimeType,
	}
	if routeConfig.ServiceName != "" {
		resourceInfo.ServiceName = routeConfig.ServiceName
	}
	if len(routeConfig.Tags) > 0 {
		resourceInfo.Tags = routeConfig.Tags
	}
	if routeConfig.IconUrl != "" {
		resourceInfo.IconUrl = routeConfig.IconUrl
	}

	for i := range requirements {
		if requirements[i].Extra == nil {
			requirements[i].Extra = make(map[string]interface{})
		}
	}

	extensions := routeConfig.Extensions
	if len(extensions) > 0 {
		enrichmentCtx := reqCtx
		enrichmentCtx.Requirements = requirements
		extensions = s.EnrichExtensions(extensions, enrichmentCtx)
	}

	if typedPayload == nil {
		paymentRequired := s.CreatePaymentRequiredResponse(
			requirements,
			resourceInfo,
			"Payment required",
			extensions,
		)

		// Call the UnpaidResponseBody callback if provided
		var unpaidResponse *UnpaidResponse
		if routeConfig.UnpaidResponseBody != nil {
			unpaidResp, err := routeConfig.UnpaidResponseBody(ctx, reqCtx)
			if err != nil {
				return HTTPProcessResult{
					Type: ResultPaymentError,
					Response: &HTTPResponseInstructions{
						Status:  500,
						Headers: map[string]string{"Content-Type": "application/json"},
						Body:    map[string]string{"error": fmt.Sprintf("Failed to generate unpaid response: %v", err)},
					},
				}
			}
			unpaidResponse = unpaidResp
		}

		response, err := s.createHTTPResponseV2(
			paymentRequired,
			routeKey,
			s.isWebBrowser(reqCtx.Adapter),
			paywallConfig,
			routeConfig.CustomPaywallHTML,
			unpaidResponse,
		)
		if err != nil {
			log.Printf("[x402] Failed to create payment response: %v", err)
			return HTTPProcessResult{
				Type: ResultPaymentError,
				Response: &HTTPResponseInstructions{
					Status:  500,
					Headers: map[string]string{"Content-Type": "application/json"},
					Body:    map[string]string{"error": "Internal Server Error"},
				},
			}
		}
		return HTTPProcessResult{
			Type:     ResultPaymentError,
			Response: response,
		}
	}

	// Find matching requirements (type-safe)
	matchingReqs := s.FindMatchingRequirements(requirements, *typedPayload)
	if matchingReqs == nil {
		paymentRequired := s.CreatePaymentRequiredResponse(
			requirements,
			resourceInfo,
			"No matching payment requirements",
			extensions,
		)

		response, err := s.createHTTPResponseV2(paymentRequired, routeKey, false, paywallConfig, "", nil)
		if err != nil {
			log.Printf("[x402] Failed to create payment response: %v", err)
			return HTTPProcessResult{
				Type: ResultPaymentError,
				Response: &HTTPResponseInstructions{
					Status:  500,
					Headers: map[string]string{"Content-Type": "application/json"},
					Body:    map[string]string{"error": "Internal Server Error"},
				},
			}
		}
		return HTTPProcessResult{
			Type:     ResultPaymentError,
			Response: response,
		}
	}

	// Verify payment (type-safe). Pass `extensions` so per-extension hooks
	// (registered via ResourceServerExtensionHookProvider) gate on declared
	// extension keys.
	verifyResp, verifyErr := s.VerifyPaymentWithExtensions(ctx, *typedPayload, *matchingReqs, extensions)
	if verifyErr != nil {
		err = verifyErr
		// Prefer InvalidReason (the protocol error code) over the free-form
		// message so enrichers can match on a stable identifier.
		errorMsg := err.Error()
		var ve *x402.VerifyError
		if errors.As(verifyErr, &ve) && ve.InvalidReason != "" {
			errorMsg = ve.InvalidReason
		}

		paymentRequired := s.CreatePaymentRequiredResponseWithPayload(
			requirements,
			resourceInfo,
			errorMsg,
			extensions,
			typedPayload,
		)

		response, err := s.createHTTPResponseV2(paymentRequired, routeKey, false, paywallConfig, "", nil)
		if err != nil {
			log.Printf("[x402] Failed to create payment response: %v", err)
			return HTTPProcessResult{
				Type: ResultPaymentError,
				Response: &HTTPResponseInstructions{
					Status:  500,
					Headers: map[string]string{"Content-Type": "application/json"},
					Body:    map[string]string{"error": "Internal Server Error"},
				},
			}
		}
		return HTTPProcessResult{
			Type:     ResultPaymentError,
			Response: response,
		}
	}

	// Payment verified
	result := HTTPProcessResult{
		Type:                ResultPaymentVerified,
		PaymentPayload:      typedPayload,
		PaymentRequirements: matchingReqs,
		DeclaredExtensions:  extensions,
	}
	if verifyResp != nil {
		result.SkipHandler = verifyResp.SkipHandler
	}
	// Skip-handler runs inline; only attach a cancellation dispatcher when there
	// is a downstream resource handler whose outcome can fail.
	if result.SkipHandler == nil {
		flow, flowErr := s.GetPaymentFlow(*matchingReqs)
		if flowErr != nil {
			log.Printf("[x402] Failed to resolve payment flow: %v", flowErr)
			return HTTPProcessResult{
				Type: ResultPaymentError,
				Response: &HTTPResponseInstructions{
					Status:  500,
					Headers: map[string]string{"Content-Type": "application/json"},
					Body:    map[string]string{"error": "Internal Server Error"},
				},
			}
		}
		phases, phasesErr := x402.ResolvePaymentFlowPhases(flow)
		if phasesErr != nil {
			log.Printf("[x402] Failed to resolve payment flow phases: %v", phasesErr)
			return HTTPProcessResult{
				Type: ResultPaymentError,
				Response: &HTTPResponseInstructions{
					Status:  500,
					Headers: map[string]string{"Content-Type": "application/json"},
					Body:    map[string]string{"error": "Internal Server Error"},
				},
			}
		}

		var beforeHandlerSettlement *x402.CompletedSettlement
		if phases.SettleBeforeHandler {
			beforeSettleResult := s.ProcessSettlement(
				ctx,
				*typedPayload,
				*matchingReqs,
				nil,
				nil,
				extensions,
				nil,
				x402.SettlePhaseBeforeHandler,
			)
			if !beforeSettleResult.Success {
				return HTTPProcessResult{
					Type:     ResultPaymentError,
					Response: beforeSettleResult.Response,
				}
			}
			beforeHandlerSettlement = &x402.CompletedSettlement{
				Phase:        x402.SettlePhaseBeforeHandler,
				Flow:         flow,
				Result:       beforeSettleResult.SettleResponse,
				Requirements: beforeSettleResult.Requirements,
			}
		}
		result.BeforeHandlerSettlement = beforeHandlerSettlement

		var settledPhases []x402.SettlePhase
		if beforeHandlerSettlement != nil {
			settledPhases = []x402.SettlePhase{x402.SettlePhaseBeforeHandler}
		}
		result.CancellationDispatcher = s.CreatePaymentCancellationDispatcherWithExtensions(
			ctx, *typedPayload, *matchingReqs, extensions, settledPhases,
		)
	}
	return result
}

func processProtectedRequestHook(
	ctx context.Context,
	reqCtx HTTPRequestContext,
	routeConfig RouteConfig,
	hook ProtectedRequestHook,
) (HTTPProcessResult, bool) {
	result, err := hook(ctx, reqCtx, routeConfig)
	if err != nil {
		log.Printf("[x402] Protected request hook error: %v", err)
		return HTTPProcessResult{
			Type: ResultPaymentError,
			Response: &HTTPResponseInstructions{
				Status:  500,
				Headers: map[string]string{"Content-Type": "application/json"},
				Body:    map[string]string{"error": "Internal Server Error"},
			},
		}, true
	}
	if result == nil {
		return HTTPProcessResult{}, false
	}
	if result.GrantAccess {
		return HTTPProcessResult{Type: ResultNoPaymentRequired}, true
	}
	if result.Abort {
		return HTTPProcessResult{
			Type: ResultPaymentError,
			Response: &HTTPResponseInstructions{
				Status:  403,
				Headers: map[string]string{"Content-Type": "application/json"},
				Body:    map[string]string{"error": result.Reason},
			},
		}, true
	}
	return HTTPProcessResult{}, false
}

// RequiresPayment checks if a request requires payment based on route configuration
func (s *x402HTTPResourceServer) RequiresPayment(reqCtx HTTPRequestContext) bool {
	method := reqCtx.Method
	if method == "" {
		method = reqCtx.Adapter.GetMethod()
	}
	routeConfig, _, _ := s.getRouteConfig(reqCtx.Path, method, reqCtx.DecodedPath)
	return routeConfig != nil
}

// SettlementOverridesHeader is the HTTP header name for settlement overrides.
// The value is the canonical HTTP header form (Title-Case) so it works correctly
// with both http.Header methods and direct map access.
const SettlementOverridesHeader = "Settlement-Overrides"

// PaymentRequiredCacheControl is the Cache-Control directive for 402/412 responses
// carrying PAYMENT-REQUIRED or 402 settlement-failure PAYMENT-RESPONSE.
const PaymentRequiredCacheControl = "no-store"

// WithPrivateCacheControl appends the private directive for 200 responses with
// PAYMENT-RESPONSE without clobbering existing handler Cache-Control values.
func WithPrivateCacheControl(value string) string {
	if value == "" {
		return "private"
	}
	for _, directive := range strings.Split(value, ",") {
		if strings.EqualFold(strings.TrimSpace(directive), "private") {
			return value
		}
	}
	return value + ", private"
}

// MarshalSettlementOverrides serializes overrides to the JSON string suitable for
// the SettlementOverridesHeader value. Returns an empty string on marshal failure
// (which cannot happen for a well-formed SettlementOverrides value).
func MarshalSettlementOverrides(overrides *x402.SettlementOverrides) string {
	data, _ := json.Marshal(overrides)
	return string(data)
}

// ProcessSettlement handles settlement after successful response.
// If overrides is non-nil, it takes precedence. Otherwise, falls back to reading
// the settlement-overrides header from the transport context's ResponseHeaders
// (set by the route handler via SetSettlementOverrides). The header is deleted
// from ResponseHeaders to prevent it from being sent to the client.
//
// declaredExtensions is forwarded to SettlePaymentWithExtensions so per-extension
// settle hooks fire only when their key is declared on the route.
//
// beforeHandlerSettlement is the before-handler settle from ProcessHTTPRequest
// (for PAYMENT-RESPONSE echo when the flow does not settle after the handler).
// Empty phase derives from the payment flow (after-handler settle path).
func (s *x402HTTPResourceServer) ProcessSettlement(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	overrides *x402.SettlementOverrides,
	transportContext *HTTPTransportContext,
	declaredExtensions map[string]interface{},
	beforeHandlerSettlement *x402.CompletedSettlement,
	phase x402.SettlePhase,
) *ProcessSettleResult {
	flow := x402.PaymentFlowAuthorization
	if beforeHandlerSettlement != nil {
		flow = beforeHandlerSettlement.Flow
	} else {
		resolvedFlow, err := s.GetPaymentFlow(requirements)
		if err != nil {
			return s.buildSettlementFailureResult(err.Error(), x402.Network(requirements.Network), "", nil)
		}
		flow = resolvedFlow
	}
	phases, err := x402.ResolvePaymentFlowPhases(flow)
	if err != nil {
		return s.buildSettlementFailureResult(err.Error(), x402.Network(requirements.Network), "", nil)
	}

	// When overrides is nil, read and delete Settlement-Overrides so a skipped
	// settle cannot send the internal header to the client.
	resolved := overrides
	if resolved == nil && transportContext != nil && transportContext.ResponseHeaders != nil {
		if val := transportContext.ResponseHeaders.Get(SettlementOverridesHeader); val != "" {
			var parsed x402.SettlementOverrides
			if err := json.Unmarshal([]byte(val), &parsed); err == nil {
				resolved = &parsed
			}
			transportContext.ResponseHeaders.Del(SettlementOverridesHeader)
		}
	}

	// After-handler path for flows that do not settle again: echo before-handler settle or no-op.
	if phase != x402.SettlePhaseBeforeHandler && !phases.SettleAfterHandler {
		if beforeHandlerSettlement != nil && beforeHandlerSettlement.Result != nil {
			headers, headerErr := s.CreateSettlementHeaders(beforeHandlerSettlement.Result)
			if headerErr != nil {
				return s.buildSettlementFailureResult(
					fmt.Sprintf("failed to create settlement headers: %v", headerErr),
					x402.Network(requirements.Network),
					"",
					nil,
				)
			}
			return &ProcessSettleResult{
				Success:        true,
				Headers:        headers,
				Transaction:    beforeHandlerSettlement.Result.Transaction,
				Network:        beforeHandlerSettlement.Result.Network,
				Payer:          beforeHandlerSettlement.Result.Payer,
				SettleResponse: beforeHandlerSettlement.Result,
				Requirements:   beforeHandlerSettlement.Requirements,
			}
		}
		if phases.SettleBeforeHandler && beforeHandlerSettlement == nil {
			s.warnMissingBeforeHandlerOnce.Do(func() {
				log.Printf(
					`[x402] Payment flow %q settles before the handler, but ProcessSettlement was called without beforeHandlerSettlement from ProcessHTTPRequest. Skipping after-handler settle. Pass that settle result to echo the before-handler PAYMENT-RESPONSE.`,
					flow,
				)
			})
		}
		return &ProcessSettleResult{
			Success:      true,
			Headers:      map[string]string{},
			Transaction:  "",
			Network:      x402.Network(requirements.Network),
			Requirements: requirements,
			SettleResponse: &x402.SettleResponse{
				Success:     true,
				Transaction: "",
				Network:     x402.Network(requirements.Network),
			},
		}
	}

	resolvedPhase := phase
	if resolvedPhase == "" {
		resolvedPhase = x402.SettlePhaseAfterHandler
	}

	settleResult, err := s.SettlePaymentWithExtensions(ctx, payload, requirements, resolved, declaredExtensions, resolvedPhase)
	if err != nil {
		return s.buildSettlementFailureResultFromError(err, x402.Network(requirements.Network))
	}

	if !settleResult.Success {
		return s.buildSettlementFailureResult(settleResult.ErrorReason, settleResult.Network, settleResult.Payer, settleResult)
	}

	headers, err := s.CreateSettlementHeaders(settleResult)
	if err != nil {
		return s.buildSettlementFailureResult(
			fmt.Sprintf("failed to create settlement headers: %v", err),
			x402.Network(requirements.Network),
			settleResult.Payer,
			nil,
		)
	}

	return &ProcessSettleResult{
		Success:        true,
		Headers:        headers,
		Transaction:    settleResult.Transaction,
		Network:        settleResult.Network,
		Payer:          settleResult.Payer,
		SettleResponse: settleResult,
		Requirements:   requirements,
	}
}

// CreateCompletedSettlementHeaders returns headers for echoing a completed
// before-handler settle onto a response. Merges private into Cache-Control so
// shared caches do not store settlement metadata.
//
// Used when the resource handler fails after payment was already committed (e.g. upfront).
func (s *x402HTTPResourceServer) CreateCompletedSettlementHeaders(
	settlement *x402.CompletedSettlement,
	existingCacheControl string,
) map[string]string {
	if settlement == nil || settlement.Result == nil {
		return map[string]string{
			"Cache-Control": WithPrivateCacheControl(existingCacheControl),
		}
	}
	headers, err := s.CreateSettlementHeaders(settlement.Result)
	if err != nil {
		return map[string]string{
			"Cache-Control": WithPrivateCacheControl(existingCacheControl),
		}
	}
	headers["Cache-Control"] = WithPrivateCacheControl(existingCacheControl)
	return headers
}

// CreateFailurePathSettlementHeaders returns PAYMENT-RESPONSE headers when the
// resource handler fails after before-handler settle. Prefers cancel/refund
// settle when present; otherwise echoes the upfront deposit receipt.
func (s *x402HTTPResourceServer) CreateFailurePathSettlementHeaders(
	cancelSettlement *x402.SettleResponse,
	beforeHandlerSettlement *x402.CompletedSettlement,
	paymentPayload *types.PaymentPayload,
	existingCacheControl string,
) map[string]string {
	receipt := x402.BuildFailurePathSettlementResponse(
		cancelSettlement,
		beforeHandlerSettlement,
		paymentPayload,
	)
	if receipt != nil {
		headers, err := s.CreateSettlementHeaders(receipt)
		if err != nil {
			return map[string]string{
				"Cache-Control": WithPrivateCacheControl(existingCacheControl),
			}
		}
		headers["Cache-Control"] = WithPrivateCacheControl(existingCacheControl)
		return headers
	}
	// Preserve Cache-Control even when the before-handler settle has no result body.
	if beforeHandlerSettlement != nil {
		return s.CreateCompletedSettlementHeaders(beforeHandlerSettlement, existingCacheControl)
	}
	return nil
}

// sanitizedFailureTransaction returns the broadcast transaction hash for a thrown
// settle error only when the failure is settlement_pending. Every other terminal reason
// must not surface a transaction value. Failed SettleResponses returned by the
// facilitator are forwarded as-is.
func sanitizedFailureTransaction(errorReason, transaction string) string {
	if errorReason == settlementPendingReason {
		return transaction
	}
	return ""
}

// buildSettlementFailureResultFromError converts a Settle error into a
// ProcessSettleResult. Preserves SettleError metadata (including the broadcast
// hash for settlement_pending) in PAYMENT-RESPONSE.
func (s *x402HTTPResourceServer) buildSettlementFailureResultFromError(err error, fallbackNetwork x402.Network) *ProcessSettleResult {
	var se *x402.SettleError
	if errors.As(err, &se) {
		network := se.Network
		if network == "" {
			network = fallbackNetwork
		}
		return s.buildSettlementFailureResult(se.ErrorReason, network, se.Payer, &x402.SettleResponse{
			Success:      false,
			ErrorReason:  se.ErrorReason,
			ErrorMessage: se.ErrorMessage,
			Transaction:  sanitizedFailureTransaction(se.ErrorReason, se.Transaction),
			Network:      network,
			Payer:        se.Payer,
		})
	}
	return s.buildSettlementFailureResult(err.Error(), fallbackNetwork, "", nil)
}

func (s *x402HTTPResourceServer) buildSettlementFailureResult(errorReason string, network x402.Network, payer string, settleResult *x402.SettleResponse) *ProcessSettleResult {
	failureBody := map[string]string{"error": x402.ErrCodeSettlementFailed}
	failureResponse := x402.SettleResponse{
		Success:     false,
		ErrorReason: errorReason,
		Transaction: "",
		Network:     network,
		Payer:       payer,
	}
	if settleResult != nil {
		failureResponse.Network = settleResult.Network
		failureResponse.Payer = settleResult.Payer
		failureResponse.ErrorMessage = settleResult.ErrorMessage
		failureResponse.Transaction = settleResult.Transaction
		failureResponse.Amount = settleResult.Amount
		failureResponse.Extra = settleResult.Extra
	}

	headers, err := s.CreateSettlementHeaders(&failureResponse)
	if err != nil {
		// Fallback: return minimal result without PAYMENT-RESPONSE if encoding fails
		return &ProcessSettleResult{
			Success:     false,
			ErrorReason: errorReason,
			Response: &HTTPResponseInstructions{
				Status: 402,
				Headers: map[string]string{
					"Cache-Control": PaymentRequiredCacheControl,
				},
				Body: failureBody,
			},
		}
	}

	responseHeaders := make(map[string]string, len(headers)+1)
	for k, v := range headers {
		responseHeaders[k] = v
	}
	responseHeaders["Cache-Control"] = PaymentRequiredCacheControl

	return &ProcessSettleResult{
		Success:     false,
		ErrorReason: errorReason,
		Transaction: failureResponse.Transaction,
		Network:     failureResponse.Network,
		Payer:       failureResponse.Payer,
		Headers:     responseHeaders,
		Response: &HTTPResponseInstructions{
			Status:  402,
			Headers: responseHeaders,
			Body:    failureBody,
		},
	}
}

// ============================================================================
// Helper Methods
// ============================================================================

// getRouteConfig finds matching route configuration and returns the route pattern and verb.
//
// Checks the escaped path first, then the framework's decodedPath (if distinct),
// so a route can't be bypassed via either representation.
func (s *x402HTTPResourceServer) getRouteConfig(path, method, decodedPath string) (*RouteConfig, string, string) {
	upperMethod := strings.ToUpper(method)
	// A method-less route must not gate the CORS preflight: the browser sends
	// OPTIONS without a payment and only sends the paid request if it succeeds.
	// An explicit "OPTIONS /path" route still matches.
	verbMatches := func(verb string) bool {
		return verb == upperMethod || (verb == "*" && upperMethod != "OPTIONS")
	}

	findMatch := func(candidate string) (*RouteConfig, string, string) {
		for _, route := range s.compiledRoutes {
			if route.Regex.MatchString(candidate) && verbMatches(route.Verb) {
				config := route.Config // Make a copy
				return &config, route.Pattern, route.Verb
			}
		}
		if upperMethod == http.MethodHead {
			for _, route := range s.compiledRoutes {
				if route.Regex.MatchString(candidate) && route.Verb == http.MethodGet {
					config := route.Config // Make a copy
					return &config, route.Pattern, route.Verb
				}
			}
		}
		return nil, "", ""
	}

	if config, pattern, verb := findMatch(normalizePath(path)); config != nil {
		return config, pattern, verb
	}

	if decodedPath != "" && decodedPath != path {
		return findMatch(normalizeDecodedPath(decodedPath))
	}

	return nil, "", ""
}

// extractPaymentV2 extracts V2 payment from headers (V2 only)
func (s *x402HTTPResourceServer) extractPaymentV2(adapter HTTPAdapter) (*types.PaymentPayload, error) {
	// Check v2 header
	header := adapter.GetHeader("PAYMENT-SIGNATURE")
	if header == "" {
		header = adapter.GetHeader("payment-signature")
	}

	if header == "" {
		return nil, nil // No payment header
	}

	// Decode base64 header
	jsonBytes, err := decodeBase64Header(header)
	if err != nil {
		return nil, fmt.Errorf("failed to decode payment header: %w", err)
	}

	// Detect version
	version, err := types.DetectVersion(jsonBytes)
	if err != nil {
		return nil, fmt.Errorf("failed to detect version: %w", err)
	}

	// V2 server only accepts V2 payments
	if version != 2 {
		return nil, fmt.Errorf("only V2 payments supported, got V%d", version)
	}

	// Unmarshal to V2 payload
	payload, err := types.ToPaymentPayload(jsonBytes)
	if err != nil {
		return nil, fmt.Errorf("failed to unmarshal V2 payload: %w", err)
	}

	return payload, nil
}

// decodeBase64Header decodes a base64 header to JSON bytes
func decodeBase64Header(header string) ([]byte, error) {
	return base64.StdEncoding.DecodeString(header)
}

// isWebBrowser checks if request is from a web browser
func (s *x402HTTPResourceServer) isWebBrowser(adapter HTTPAdapter) bool {
	accept := adapter.GetAcceptHeader()
	userAgent := adapter.GetUserAgent()
	return strings.Contains(accept, "text/html") && strings.Contains(userAgent, "Mozilla")
}

// createHTTPResponseV2 creates response instructions for V2 PaymentRequired
//
// Args:
//
//	paymentRequired: The payment required response
//	routeKey: Matched route, e.g. "GET /weather"
//	isWebBrowser: Whether the request is from a web browser
//	paywallConfig: Optional paywall configuration
//	customHTML: Optional custom HTML for the paywall
//	unpaidResponse: Optional custom response for API clients (ignored for browser requests)
func (s *x402HTTPResourceServer) createHTTPResponseV2(paymentRequired types.PaymentRequired, routeKey string, isWebBrowser bool, paywallConfig *PaywallConfig, customHTML string, unpaidResponse *UnpaidResponse) (*HTTPResponseInstructions, error) {
	encodedHeader, err := encodePaymentRequiredHeader(paymentRequired)
	if err != nil {
		return nil, fmt.Errorf("failed to encode payment required header: %w", err)
	}
	s.warnIfPaymentRequiredHeaderTooLarge(routeKey, encodedHeader, paymentRequired)

	status := 402
	if paymentRequired.Error == "permit2_allowance_required" {
		status = 412
	}

	if isWebBrowser {
		html := s.generatePaywallHTMLV2(paymentRequired, paywallConfig, customHTML)
		return &HTTPResponseInstructions{
			Status: status,
			Headers: map[string]string{
				"Content-Type":     "text/html",
				"PAYMENT-REQUIRED": encodedHeader,
				"Cache-Control":    PaymentRequiredCacheControl,
			},
			Body:   html,
			IsHTML: true,
		}, nil
	}

	contentType := "application/json"
	var body interface{}
	switch {
	case unpaidResponse != nil:
		contentType = unpaidResponse.ContentType
		body = unpaidResponse.Body
	case paymentRequired.Error != "":
		body = map[string]string{"error": paymentRequired.Error}
	default:
		body = map[string]string{}
	}

	return &HTTPResponseInstructions{
		Status: status,
		Headers: map[string]string{
			"Content-Type":     contentType,
			"PAYMENT-REQUIRED": encodedHeader,
			"Cache-Control":    PaymentRequiredCacheControl,
		},
		Body: body,
	}, nil
}

// CreateSettlementHeaders creates settlement response headers.
func (s *x402HTTPResourceServer) CreateSettlementHeaders(response *x402.SettleResponse) (map[string]string, error) {
	encodedHeader, err := encodePaymentResponseHeader(*response)
	if err != nil {
		return nil, fmt.Errorf("failed to encode payment response header: %w", err)
	}
	return map[string]string{
		"PAYMENT-RESPONSE": encodedHeader,
	}, nil
}

// warnIfPaymentRequiredHeaderTooLarge warns once per route and size threshold when the
// encoded PAYMENT-REQUIRED header is large enough for common HTTP clients to reject the 402.
func (s *x402HTTPResourceServer) warnIfPaymentRequiredHeaderTooLarge(routeKey, header string, paymentRequired types.PaymentRequired) {
	threshold := 0
	if len(header) > paymentRequiredHeaderMaxBytes {
		threshold = paymentRequiredHeaderMaxBytes
	} else if len(header) > paymentRequiredHeaderWarnBytes {
		threshold = paymentRequiredHeaderWarnBytes
	}

	s.paymentRequiredHeaderWarningMu.Lock()
	if threshold <= s.paymentRequiredHeaderWarnings[routeKey] {
		s.paymentRequiredHeaderWarningMu.Unlock()
		return
	}
	s.paymentRequiredHeaderWarnings[routeKey] = threshold
	s.paymentRequiredHeaderWarningMu.Unlock()

	type fieldSize struct {
		name string
		size int
	}
	encodedSize := func(value interface{}) int {
		data, err := json.Marshal(value)
		if err != nil {
			return 0
		}
		return len(base64.StdEncoding.EncodeToString(data))
	}
	fields := []fieldSize{
		{name: "x402Version", size: encodedSize(paymentRequired.X402Version)},
		{name: "accepts", size: encodedSize(paymentRequired.Accepts)},
	}
	if paymentRequired.Error != "" {
		fields = append(fields, fieldSize{name: "error", size: encodedSize(paymentRequired.Error)})
	}
	if paymentRequired.Resource != nil {
		fields = append(fields, fieldSize{name: "resource", size: encodedSize(paymentRequired.Resource)})
	}
	for key, value := range paymentRequired.Extensions {
		fields = append(fields, fieldSize{name: "extensions." + key, size: encodedSize(value)})
	}
	sort.Slice(fields, func(i, j int) bool {
		return fields[i].size > fields[j].size
	})
	limit := 3
	if len(fields) < limit {
		limit = len(fields)
	}
	parts := make([]string, 0, limit)
	for _, field := range fields[:limit] {
		parts = append(parts, fmt.Sprintf("%s (%d bytes)", field.name, field.size))
	}
	largestFields := strings.Join(parts, ", ")

	impact := "Python aiohttp clients reject a header value over 8190 bytes, and Node.js fetch fails once all response headers together reach 16384 bytes"
	if threshold == paymentRequiredHeaderMaxBytes {
		impact = "Node.js fetch (undici) fails with UND_ERR_HEADERS_OVERFLOW once all response headers together reach 16384 bytes, and never sees the 402"
	}

	log.Printf(
		`[x402] Route "%s": PAYMENT-REQUIRED header is %d bytes encoded, over %d. %s. Largest fields: %s. Keep Bazaar examples to one representative item, not a full response.`,
		routeKey, len(header), threshold, impact, largestFields,
	)
}

// generatePaywallHTMLV2 generates HTML paywall for V2 PaymentRequired.
// Fallback chain: 1) customHTML, 2) registered PaywallProvider, 3) built-in templates.
func (s *x402HTTPResourceServer) generatePaywallHTMLV2(paymentRequired types.PaymentRequired, config *PaywallConfig, customHTML string) string {
	// Tier 1: Per-route custom HTML (highest priority)
	if customHTML != "" {
		return customHTML
	}

	// Tier 2: Registered PaywallProvider
	if s.paywallProvider != nil {
		return s.paywallProvider.GenerateHTML(paymentRequired, config)
	}

	// Tier 3: Built-in EVM/SVM templates (default fallback)
	// Convert V2 to generic format to reuse existing HTML generation
	genericRequired := x402.PaymentRequired{
		X402Version: paymentRequired.X402Version,
		Error:       paymentRequired.Error,
		Resource:    nil,                          // Will convert
		Accepts:     []x402.PaymentRequirements{}, // Will convert
		Extensions:  paymentRequired.Extensions,
	}

	// Convert resource
	if paymentRequired.Resource != nil {
		genericRequired.Resource = &x402.ResourceInfo{
			URL:         paymentRequired.Resource.URL,
			Description: paymentRequired.Resource.Description,
			MimeType:    paymentRequired.Resource.MimeType,
		}
	}

	// Convert accepts
	for _, reqV2 := range paymentRequired.Accepts {
		genericRequired.Accepts = append(genericRequired.Accepts, x402.PaymentRequirements(reqV2))
	}

	// Reuse existing HTML generation
	return s.generatePaywallHTML(genericRequired, config, customHTML)
}

// generatePaywallHTML generates HTML paywall for browsers
func (s *x402HTTPResourceServer) generatePaywallHTML(paymentRequired x402.PaymentRequired, config *PaywallConfig, customHTML string) string {
	if customHTML != "" {
		return customHTML
	}

	// Calculate display amount (assuming USDC with 6 decimals)
	displayAmount := s.getDisplayAmount(paymentRequired)

	appName := ""
	appLogo := ""
	testnet := false
	currentURL := ""
	var faucetURLs, rpcURLs map[string]string

	if config != nil {
		appName = config.AppName
		appLogo = config.AppLogo
		testnet = config.Testnet
		currentURL = config.CurrentURL
		faucetURLs = config.FaucetURLs
		rpcURLs = config.RPCURLs
	}

	// Use resource URL as currentUrl if not explicitly configured
	if currentURL == "" && paymentRequired.Resource != nil {
		currentURL = paymentRequired.Resource.URL
	}

	requirementsJSON, _ := json.Marshal(paymentRequired)

	// Inject configuration into the template
	configScript := fmt.Sprintf(`<script>
		window.x402 = {
			paymentRequired: %s,
			appName: %s,
			appLogo: %s,
			amount: %.6f,
			testnet: %t,
			displayAmount: %.2f,
			currentUrl: %s,
			faucetUrls: %s,
			rpcUrls: %s
		};
	</script>`,
		string(requirementsJSON),
		marshalJSString(appName),
		marshalJSString(appLogo),
		displayAmount,
		testnet,
		displayAmount,
		marshalJSString(currentURL),
		marshalURLMap(faucetURLs),
		marshalURLMap(rpcURLs),
	)

	// Select template based on network
	template := s.selectPaywallTemplate(paymentRequired)
	return strings.Replace(template, "</head>", configScript+"\n</head>", 1)
}

// selectPaywallTemplate chooses the appropriate paywall template based on the network
// Returns EVM template for eip155:* networks, SVM template for solana:* networks
func (s *x402HTTPResourceServer) selectPaywallTemplate(paymentRequired x402.PaymentRequired) string {
	if len(paymentRequired.Accepts) == 0 {
		return EVMPaywallTemplate // Default to EVM
	}

	network := paymentRequired.Accepts[0].Network
	if strings.HasPrefix(network, "solana:") {
		return SVMPaywallTemplate
	}
	return EVMPaywallTemplate
}

// getDisplayAmount extracts display amount from payment requirements
func (s *x402HTTPResourceServer) getDisplayAmount(paymentRequired x402.PaymentRequired) float64 {
	if len(paymentRequired.Accepts) > 0 {
		firstReq := paymentRequired.Accepts[0]
		// Check if amount field exists
		if firstReq.Amount != "" {
			// V2 format - parse amount
			amount, err := strconv.ParseFloat(firstReq.Amount, 64)
			if err == nil {
				// Assuming USDC with 6 decimals
				return amount / 1000000
			}
		}
	}
	return 0.0
}

// injectPaywallConfig injects a window.x402 configuration script into a paywall HTML template.
// Used by built-in PaywallNetworkHandler implementations to hydrate templates with payment data.
func injectPaywallConfig(template string, paymentRequired types.PaymentRequired, config *PaywallConfig) string {
	// Calculate display amount (assuming USDC with 6 decimals)
	var displayAmount float64
	if len(paymentRequired.Accepts) > 0 {
		amount, err := strconv.ParseFloat(paymentRequired.Accepts[0].Amount, 64)
		if err == nil {
			displayAmount = amount / 1000000
		}
	}

	appName := ""
	appLogo := ""
	testnet := false
	currentURL := ""
	var faucetURLs, rpcURLs map[string]string

	if config != nil {
		appName = config.AppName
		appLogo = config.AppLogo
		testnet = config.Testnet
		currentURL = config.CurrentURL
		faucetURLs = config.FaucetURLs
		rpcURLs = config.RPCURLs
	}

	if currentURL == "" && paymentRequired.Resource != nil {
		currentURL = paymentRequired.Resource.URL
	}

	requirementsJSON, _ := json.Marshal(paymentRequired)

	configScript := fmt.Sprintf(`<script>
		window.x402 = {
			paymentRequired: %s,
			appName: %s,
			appLogo: %s,
			amount: %.6f,
			testnet: %t,
			displayAmount: %.2f,
			currentUrl: %s,
			faucetUrls: %s,
			rpcUrls: %s
		};
	</script>`,
		string(requirementsJSON),
		marshalJSString(appName),
		marshalJSString(appLogo),
		displayAmount,
		testnet,
		displayAmount,
		marshalJSString(currentURL),
		marshalURLMap(faucetURLs),
		marshalURLMap(rpcURLs),
	)

	return strings.Replace(template, "</head>", configScript+"\n</head>", 1)
}

// marshalJSString renders s as a JS string literal; json.Marshal escapes <, > and & so it cannot close the <script>.
func marshalJSString(s string) string {
	encoded, _ := json.Marshal(s)
	return string(encoded)
}

// marshalURLMap renders a CAIP-2 keyed URL map (FaucetURLs, RPCURLs) as a JS literal: a JSON object or `undefined`.
func marshalURLMap(urls map[string]string) string {
	if len(urls) == 0 {
		return "undefined"
	}
	encoded, err := json.Marshal(urls)
	if err != nil {
		return "undefined"
	}
	return string(encoded)
}

// ============================================================================
// Utility Functions
// ============================================================================

// parseRoutePattern parses a route pattern like "GET /api/*"
func parseRoutePattern(pattern string) (string, string, *regexp.Regexp) {
	parts := strings.Fields(pattern)

	var verb, path string
	if len(parts) == 2 {
		verb = strings.ToUpper(parts[0])
		path = parts[1]
	} else {
		verb = "*"
		path = pattern
	}

	// Convert pattern to regex. The (?s) flag lets wildcard-derived `.*?` match
	// a line feed: normalizePath decodes "%0A" to a raw LF inside a segment, and
	// without (?s) a wildcard route misses such a path while routers still
	// dispatch it to the protected handler, skipping payment verification
	// (Go counterpart of the TypeScript dotAll fix).
	regexPattern := "(?s)^" + regexp.QuoteMeta(path)

	// A trailing "/*" must also match the bare prefix. normalizePath strips the
	// trailing slash, so a request for "/api/premium/" arrives as "/api/premium",
	// which a literal "/.*?" suffix would not match even though routers dispatch
	// it to the protected handler.
	trailingWildcard := strings.HasSuffix(regexPattern, `/\*`)
	if trailingWildcard {
		regexPattern = strings.TrimSuffix(regexPattern, `/\*`)
	}

	regexPattern = strings.ReplaceAll(regexPattern, `\*`, `.*?`)
	// Handle parameters: [param] (Next.js style) and :param (Express style)
	regexPattern = paramRegex.ReplaceAllString(regexPattern, `[^/]+`)
	regexPattern = colonParamRegex.ReplaceAllString(regexPattern, `[^/]+`)

	if trailingWildcard {
		regexPattern += `(?:/.*?)?`
	}
	regexPattern += "$"

	regex := regexp.MustCompile(regexPattern)

	return verb, path, regex
}

// normalizePath normalizes a URL path for matching.
//
// The input is expected to be the *escaped* request path (net/url's
// URL.EscapedPath), which is the same view HTTP routers use to split a request
// into segments. Percent-escapes are therefore decoded one segment at a time
// and any separator they yield is re-escaped, so a decoded byte can never
// create a segment boundary that the router did not see.
//
// Decoding the whole path in one pass, as an earlier version did, let an
// attacker smuggle "%2F" (or "%5C") into a single segment: the middleware saw
// "/api/users/x/y" and stopped matching "GET /api/users/:id", while the router
// still dispatched the request to the protected handler, bypassing the payment
// gate entirely (CWE-436).
func normalizePath(path string) string {
	// Remove query string and fragment
	if idx := strings.IndexAny(path, "?#"); idx >= 0 {
		path = path[:idx]
	}

	// Decode percent-escapes per segment, keeping decoded separators inside the
	// segment they came from.
	segments := strings.Split(path, "/")
	for i, segment := range segments {
		decoded, err := url.PathUnescape(segment)
		if err != nil {
			// Malformed escape sequence: match on the raw segment rather than
			// silently widening it.
			continue
		}
		decoded = strings.ReplaceAll(decoded, `/`, `%2F`)
		segments[i] = strings.ReplaceAll(decoded, `\`, `%5C`)
	}
	path = strings.Join(segments, "/")

	// Replace multiple slashes with single slash
	path = multiSlashRegex.ReplaceAllString(path, `/`)
	// Remove trailing slash
	path = strings.TrimSuffix(path, `/`)

	if path == "" {
		path = "/"
	}

	return path
}

// normalizeDecodedPath normalizes an already framework-decoded path. It does
// not decode percent-escapes, unlike normalizePath, since this input was
// already decoded once by the router.
func normalizeDecodedPath(path string) string {
	if idx := strings.IndexAny(path, "?#"); idx >= 0 {
		path = path[:idx]
	}

	path = multiSlashRegex.ReplaceAllString(path, `/`)
	path = strings.TrimSuffix(path, `/`)

	if path == "" {
		path = "/"
	}

	return path
}
