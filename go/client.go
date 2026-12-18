package x402

import (
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"reflect"
	"regexp"
	"strings"
	"sync"

	"github.com/x402-foundation/x402/go/v2/types"
)

// x402Client manages payment mechanisms and creates payment payloads
// This is used by applications that need to make payments (have wallets/signers)
type x402Client struct {
	mu sync.RWMutex

	// Separate maps for V1 and V2 (V2 uses default name, no suffix)
	schemesV1 map[Network]map[string]SchemeNetworkClientV1
	schemes   map[Network]map[string]SchemeNetworkClient // V2 (default)

	// Single selector/policies - work with unified view
	requirementsSelector PaymentRequirementsSelector
	policies             []PaymentPolicy

	// Registered client extensions (keyed by extension key)
	extensions     map[string]ClientExtension
	extensionOrder []string

	// Lifecycle hooks
	beforePaymentCreationHooks    []BeforePaymentCreationHook
	afterPaymentCreationHooks     []AfterPaymentCreationHook
	onPaymentCreationFailureHooks []OnPaymentCreationFailureHook
	onPaymentResponseHooks        []OnPaymentResponseHook

	spendControlsEnabled bool
	spendControls        SpendControls
}

// ClientOption configures the client
type ClientOption func(*x402Client)

// WithPaymentSelector sets a custom payment requirements selector
func WithPaymentSelector(selector PaymentRequirementsSelector) ClientOption {
	return func(c *x402Client) {
		c.requirementsSelector = selector
	}
}

// WithPolicy registers a payment policy at creation time
func WithPolicy(policy PaymentPolicy) ClientOption {
	return func(c *x402Client) {
		c.policies = append(c.policies, policy)
	}
}

// WithSpendControls sets spend controls at creation time.
func WithSpendControls(controls SpendControls) ClientOption {
	return func(c *x402Client) {
		c.spendControlsEnabled = true
		c.spendControls = controls
	}
}

// WithSpendControlsDisabled disables spend controls at creation time.
func WithSpendControlsDisabled() ClientOption {
	return func(c *x402Client) {
		c.spendControlsEnabled = false
	}
}

// Newx402Client creates a new x402 client
func Newx402Client(opts ...ClientOption) *x402Client {
	c := &x402Client{
		schemesV1:            make(map[Network]map[string]SchemeNetworkClientV1),
		schemes:              make(map[Network]map[string]SchemeNetworkClient),
		requirementsSelector: DefaultPaymentSelector,
		policies:             []PaymentPolicy{},
		extensions:           make(map[string]ClientExtension),
		spendControlsEnabled: true,
	}

	for _, opt := range opts {
		opt(c)
	}

	return c
}

// RegisterV1 registers a V1 payment mechanism
func (c *x402Client) RegisterV1(network Network, client SchemeNetworkClientV1) *x402Client {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.schemesV1[network] == nil {
		c.schemesV1[network] = make(map[string]SchemeNetworkClientV1)
	}
	c.schemesV1[network][client.Scheme()] = client
	return c
}

// Register registers a payment mechanism (V2, default)
func (c *x402Client) Register(network Network, client SchemeNetworkClient) *x402Client {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.schemes[network] == nil {
		c.schemes[network] = make(map[string]SchemeNetworkClient)
	}
	c.schemes[network][client.Scheme()] = client
	return c
}

// RegisterPolicy registers a policy to filter or transform payment requirements
func (c *x402Client) RegisterPolicy(policy PaymentPolicy) *x402Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.policies = append(c.policies, policy)
	return c
}

// RegisterExtension registers a client extension that can enrich payment payloads.
// Extensions are invoked after the scheme creates the base payload and the payload
// is wrapped with extensions/resource/accepted data. Every registered extension's
// EnrichPaymentPayload hook is called to modify the payload. Server-declared fields
// are preserved via merge after enrichment.
func (c *x402Client) RegisterExtension(ext ClientExtension) *x402Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.extensions[ext.Key()]; !exists {
		c.extensionOrder = append(c.extensionOrder, ext.Key())
	}
	c.extensions[ext.Key()] = ext
	return c
}

// GetExtensions returns the client extensions registered on this client.
func (c *x402Client) GetExtensions() []ClientExtension {
	c.mu.RLock()
	defer c.mu.RUnlock()

	extensions := make([]ClientExtension, 0, len(c.extensionOrder))
	for _, key := range c.extensionOrder {
		if ext, ok := c.extensions[key]; ok {
			extensions = append(extensions, ext)
		}
	}
	return extensions
}

// OnBeforePaymentCreation registers a hook to execute before payment payload creation
func (c *x402Client) OnBeforePaymentCreation(hook BeforePaymentCreationHook) *x402Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.beforePaymentCreationHooks = append(c.beforePaymentCreationHooks, hook)
	return c
}

// OnAfterPaymentCreation registers a hook to execute after successful payment payload creation
func (c *x402Client) OnAfterPaymentCreation(hook AfterPaymentCreationHook) *x402Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.afterPaymentCreationHooks = append(c.afterPaymentCreationHooks, hook)
	return c
}

// OnPaymentCreationFailure registers a hook to execute when payment payload creation fails
func (c *x402Client) OnPaymentCreationFailure(hook OnPaymentCreationFailureHook) *x402Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.onPaymentCreationFailureHooks = append(c.onPaymentCreationFailureHooks, hook)
	return c
}

// OnPaymentResponse registers a hook fired by the transport after each paid
// response. Returning Recovered=true on a corrective 402 instructs the transport
// to retry once with a freshly built payment payload.
func (c *x402Client) OnPaymentResponse(hook OnPaymentResponseHook) *x402Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.onPaymentResponseHooks = append(c.onPaymentResponseHooks, hook)
	return c
}

// SetSpendControls enables spend controls with the given configuration.
func (c *x402Client) SetSpendControls(controls SpendControls) *x402Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.spendControlsEnabled = true
	c.spendControls = controls
	return c
}

// DisableSpendControls disables all spend controls (any asset, no caps).
func (c *x402Client) DisableSpendControls() *x402Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.spendControlsEnabled = false
	return c
}

type paymentRequiredContextKey struct{}

// WithPaymentRequired attaches the 402 challenge so a scheme
// PaymentCreationFailureHandler can fall back to a sibling accept.
func WithPaymentRequired(ctx context.Context, required types.PaymentRequired) context.Context {
	return context.WithValue(ctx, paymentRequiredContextKey{}, required)
}

func paymentRequiredFromContext(ctx context.Context) (types.PaymentRequired, bool) {
	required, ok := ctx.Value(paymentRequiredContextKey{}).(types.PaymentRequired)
	return required, ok
}

// runBeforePaymentCreationHooks runs the before hooks in order. When one aborts
// or returns an error, the failure hooks are notified for cleanup and that
// rejection is returned.
func (c *x402Client) runBeforePaymentCreationHooks(
	ctx context.Context,
	creationCtx PaymentCreationContext,
) error {
	for _, hook := range c.beforePaymentCreationHooks {
		result, err := hook(creationCtx)
		if err == nil && result != nil && result.Abort {
			err = &PaymentError{
				Code:    ErrCodeUnsupportedScheme,
				Message: result.Reason,
			}
		}
		if err != nil {
			c.notifyCreationFailure(ctx, PaymentCreationFailureContext{
				PaymentCreationContext: creationCtx,
				Error:                  err,
			})
			return err
		}
	}
	return nil
}

// notifyCreationFailure tells every user failure hook that a before hook
// rejected the payment. The rejection stands: a recovered payload is not used,
// and a failing hook neither replaces the rejection nor keeps the remaining
// hooks from cleaning up. The scheme's PaymentCreationFailureHandler is not
// called: no payload build was attempted, and schemes have no before hooks
// whose state it would have to release.
func (c *x402Client) notifyCreationFailure(
	ctx context.Context,
	failureCtx PaymentCreationFailureContext,
) {
	if required, ok := paymentRequiredFromContext(ctx); ok {
		failureCtx.PaymentRequired = &required
	}
	for _, hook := range c.onPaymentCreationFailureHooks {
		_, _ = hook(failureCtx)
	}
}

// recoverCreationFailure runs user hooks, then the scheme handler. The first
// recovered payload of type T wins; a recovered payload of another type is skipped.
func recoverCreationFailure[T any](
	c *x402Client,
	ctx context.Context,
	scheme any,
	failureCtx PaymentCreationFailureContext,
) (T, bool, error) {
	var zero T
	if required, ok := paymentRequiredFromContext(ctx); ok {
		failureCtx.PaymentRequired = &required
	}
	take := func(payload any, recovered bool) (T, bool) {
		if !recovered || payload == nil {
			return zero, false
		}
		typed, ok := payload.(T)
		return typed, ok
	}
	for _, hook := range c.onPaymentCreationFailureHooks {
		result, err := hook(failureCtx)
		if err != nil {
			return zero, false, err
		}
		if result != nil {
			if typed, ok := take(result.Payload, result.Recovered); ok {
				return typed, true, nil
			}
		}
	}
	if handler, ok := scheme.(PaymentCreationFailureHandler); ok {
		result, err := handler.OnPaymentCreationFailure(ctx, failureCtx)
		if err != nil {
			return zero, false, fmt.Errorf("scheme OnPaymentCreationFailure: %w", err)
		}
		if result != nil {
			if typed, ok := take(result.Payload, result.Recovered); ok {
				return typed, true, nil
			}
		}
	}
	return zero, false, nil
}

// finishAfterPaymentCreation surfaces completion-hook errors. Recovery may
// substitute a payload, but must not recreate or undo the original payment.
func finishAfterPaymentCreation[T PaymentPayloadView](
	c *x402Client,
	ctx context.Context,
	scheme any,
	creationCtx PaymentCreationContext,
	payload T,
) (T, error) {
	var zero T
	var hookErr error
	for _, hook := range c.afterPaymentCreationHooks {
		hookErr = hook(PaymentCreatedContext{
			PaymentCreationContext: creationCtx,
			Payload:                payload,
		})
		if hookErr != nil {
			break
		}
	}
	if hookErr == nil {
		return payload, nil
	}
	failureCtx := PaymentCreationFailureContext{
		PaymentCreationContext: creationCtx,
		Error:                  hookErr,
	}
	// V2 failure hooks need the payload that already exists. V1 has no field for it.
	if created, ok := any(payload).(types.PaymentPayload); ok {
		failureCtx.PaymentPayload = &created
	}
	recovered, recoveredOK, recoverErr := recoverCreationFailure[T](c, ctx, scheme, failureCtx)
	if recoverErr != nil {
		return zero, recoverErr
	}
	if recoveredOK {
		return recovered, nil
	}
	return zero, hookErr
}

// HandlePaymentResponse dispatches the OnPaymentResponse lifecycle for a paid
// response: invokes the scheme's PaymentResponseHandler (if implemented) followed
// by every user-registered OnPaymentResponseHook. Returns Recovered=true if any
// hook recovered (first wins; subsequent hooks still run for instrumentation).
func (c *x402Client) HandlePaymentResponse(
	ctx context.Context,
	prCtx PaymentResponseContext,
) (PaymentResponseResult, error) {
	c.mu.RLock()
	schemeImpl := findByNetworkAndScheme(c.schemes, prCtx.Requirements.Scheme, Network(prCtx.Requirements.Network))
	userHooks := append([]OnPaymentResponseHook(nil), c.onPaymentResponseHooks...)
	c.mu.RUnlock()

	combined := PaymentResponseResult{}
	if handler, ok := schemeImpl.(PaymentResponseHandler); ok {
		res, err := handler.OnPaymentResponse(ctx, prCtx)
		if err != nil {
			return PaymentResponseResult{}, fmt.Errorf("scheme OnPaymentResponse: %w", err)
		}
		if res.Recovered {
			combined.Recovered = true
		}
	}
	for _, hook := range userHooks {
		res, err := hook(ctx, prCtx)
		if err != nil {
			return combined, fmt.Errorf("user OnPaymentResponse hook: %w", err)
		}
		if res.Recovered {
			combined.Recovered = true
		}
	}
	return combined, nil
}

// SelectPaymentRequirementsV1 selects a V1 payment requirement
func (c *x402Client) SelectPaymentRequirementsV1(requirements []types.PaymentRequirementsV1) (types.PaymentRequirementsV1, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()

	// Filter to supported (use wildcard matching helper)
	var supported []types.PaymentRequirementsV1
	for _, req := range requirements {
		if findByNetworkAndScheme(c.schemesV1, req.Scheme, Network(req.Network)) != nil {
			supported = append(supported, req)
		}
	}

	if len(supported) == 0 {
		return types.PaymentRequirementsV1{}, &PaymentError{
			Code:    ErrCodeUnsupportedScheme,
			Message: "no supported payment schemes available",
		}
	}

	// Convert to views for selector/policies
	views := toViews(supported)

	// Apply spend controls before policies
	filtered, err := c.applySpendControls(1, views)
	if err != nil {
		return types.PaymentRequirementsV1{}, err
	}

	// Apply policies
	for _, policy := range c.policies {
		filtered = policy(filtered)
		if len(filtered) == 0 {
			return types.PaymentRequirementsV1{}, &PaymentError{
				Code:    ErrCodeUnsupportedScheme,
				Message: "all payment requirements were filtered out by policies",
			}
		}
	}

	// Select final and convert back
	selected := c.requirementsSelector(filtered)
	return fromView[types.PaymentRequirementsV1](selected), nil
}

// SelectPaymentRequirements selects a payment requirement (V2, default).
//
// Selection process:
//  1. Filter by registered schemes (network + scheme support)
//  2. Drop accepts with unrecognized extra.paymentFlow
//  3. Apply spend controls (default-asset allowlist and USD cap)
//  4. Apply all registered policies in order
//  5. Prefer authorization (omit or explicit) over upfront/escrow when both remain
//  6. Use selector to choose final requirement
func (c *x402Client) SelectPaymentRequirements(requirements []types.PaymentRequirements) (types.PaymentRequirements, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()

	// Step 1: Filter to supported (use wildcard matching helper)
	var supported []types.PaymentRequirements
	for _, req := range requirements {
		if findByNetworkAndScheme(c.schemes, req.Scheme, Network(req.Network)) != nil {
			supported = append(supported, req)
		}
	}

	if len(supported) == 0 {
		return types.PaymentRequirements{}, &PaymentError{
			Code:    ErrCodeUnsupportedScheme,
			Message: "no supported payment schemes available",
		}
	}

	// Step 2: Drop unrecognized paymentFlow values
	var recognized []types.PaymentRequirements
	for _, req := range supported {
		var flow interface{}
		if req.Extra != nil {
			flow = req.Extra["paymentFlow"]
		}
		if IsRecognizedPaymentFlow(flow) {
			recognized = append(recognized, req)
		}
	}
	if len(recognized) == 0 {
		return types.PaymentRequirements{}, &PaymentError{
			Code:    ErrCodeUnsupportedScheme,
			Message: "no payment requirements with a recognized paymentFlow",
		}
	}

	// Convert to views for selector/policies
	views := toViews(recognized)

	// Step 3: Apply spend controls
	filtered, err := c.applySpendControls(2, views)
	if err != nil {
		return types.PaymentRequirements{}, err
	}

	// Step 4: Apply policies
	for _, policy := range c.policies {
		filtered = policy(filtered)
		if len(filtered) == 0 {
			return types.PaymentRequirements{}, &PaymentError{
				Code:    ErrCodeUnsupportedScheme,
				Message: "all payment requirements were filtered out by policies",
			}
		}
	}

	// Step 5: Prefer authorization when both post- and pre-handler flows remain
	var authorizationViews []PaymentRequirementsView
	for _, req := range filtered {
		extra := req.GetExtra()
		var flow interface{}
		if extra != nil {
			flow = extra["paymentFlow"]
		}
		if flow == nil || flow == string(PaymentFlowAuthorization) {
			authorizationViews = append(authorizationViews, req)
		}
	}
	if len(authorizationViews) > 0 {
		filtered = authorizationViews
	}

	// Step 6: Select final and convert back
	selected := c.requirementsSelector(filtered)
	return fromView[types.PaymentRequirements](selected), nil
}

var atomicAmountPattern = regexp.MustCompile(`^\d+$`)

func isAtomicAmount(amount string) bool {
	return atomicAmountPattern.MatchString(amount)
}

func findSpendControlAssetEntry(
	controls SpendControls,
	network Network,
	asset string,
	defaultAsset *DefaultAsset,
) *SpendControlAsset {
	if controls.AllowAnyAsset {
		return nil
	}
	for i := range controls.AllowedAssets {
		entry := &controls.AllowedAssets[i]
		if !MatchesNetwork(entry.Network, network) {
			continue
		}
		if strings.EqualFold(entry.Asset, asset) {
			return entry
		}
		if defaultAsset != nil && strings.EqualFold(defaultAsset.Symbol, entry.Asset) {
			return entry
		}
	}
	return nil
}

func resolveAtomicSpendCap(
	controls SpendControls,
	network Network,
	asset string,
	defaultAsset *DefaultAsset,
) (string, error) {
	assetEntry := findSpendControlAssetEntry(controls, network, asset, defaultAsset)
	if assetEntry != nil && assetEntry.MaxAmountPerPayment != "" {
		if !isAtomicAmount(assetEntry.MaxAmountPerPayment) {
			return "", fmt.Errorf(
				"spendControls.allowedAssets[].maxAmountPerPayment must be an integer atomic amount, not a dollar value; got %q",
				assetEntry.MaxAmountPerPayment,
			)
		}
		return assetEntry.MaxAmountPerPayment, nil
	}

	if defaultAsset == nil || controls.DisableMaxAmountPerPayment {
		return "", nil
	}

	usdLimit := DefaultMaxAmountPerPayment
	if controls.MaxAmountPerPayment != "" {
		usdLimit = controls.MaxAmountPerPayment
	}
	parsed, err := ParseMoneyString(usdLimit)
	if err != nil {
		return "", err
	}
	return ConvertToTokenAmount(parsed, defaultAsset.Decimals)
}

func (c *x402Client) resolvePaymentPayloadContext(
	client any,
	network Network,
	asset string,
	extensions map[string]interface{},
) (PaymentPayloadContext, error) {
	payloadCtx := PaymentPayloadContext{Extensions: extensions}
	if !c.spendControlsEnabled {
		return payloadCtx, nil
	}
	var defaultAsset *DefaultAsset
	if finder, ok := client.(DefaultAssetFinder); ok {
		defaultAsset = finder.FindDefaultAsset(asset, network)
	}
	cap, err := resolveAtomicSpendCap(c.spendControls, network, asset, defaultAsset)
	if err != nil {
		return PaymentPayloadContext{}, err
	}
	payloadCtx.MaxAmountPerPayment = cap
	return payloadCtx, nil
}

// applySpendControls filters by spend controls (default-asset allowlist → opt-in assets → caps).
// Keeps any accept that fits so a mixed offer can still pay the affordable option.
func (c *x402Client) applySpendControls(x402Version int, requirements []PaymentRequirementsView) ([]PaymentRequirementsView, error) {
	if !c.spendControlsEnabled {
		return requirements, nil
	}
	controls := c.spendControls

	rawAmountOf := func(requirement PaymentRequirementsView) string {
		return requirement.GetAmount()
	}
	schemeFor := func(requirement PaymentRequirementsView) any {
		network := Network(requirement.GetNetwork())
		scheme := requirement.GetScheme()
		if x402Version == 1 {
			return any(findByNetworkAndScheme(c.schemesV1, scheme, network))
		}
		return any(findByNetworkAndScheme(c.schemes, scheme, network))
	}
	defaultAssetFor := func(requirement PaymentRequirementsView) *DefaultAsset {
		finder, ok := schemeFor(requirement).(DefaultAssetFinder)
		if !ok {
			return nil
		}
		return finder.FindDefaultAsset(requirement.GetAsset(), Network(requirement.GetNetwork()))
	}
	findAssetEntry := func(requirement PaymentRequirementsView) *SpendControlAsset {
		return findSpendControlAssetEntry(
			controls,
			Network(requirement.GetNetwork()),
			requirement.GetAsset(),
			defaultAssetFor(requirement),
		)
	}

	filtered := requirements
	if !controls.AllowAnyAsset {
		filtered = filtered[:0]
		for _, requirement := range requirements {
			if defaultAssetFor(requirement) != nil || findAssetEntry(requirement) != nil {
				filtered = append(filtered, requirement)
			}
		}
	}
	if len(filtered) == 0 {
		return nil, fmt.Errorf(
			"all payment requirements were rejected by spendControls: only default assets " +
				"or entries in spendControls.allowedAssets are allowed. Add an allowedAssets " +
				"entry for non-default tokens, set allowedAssets: true, or set spendControls: false",
		)
	}

	usdLimit := DefaultMaxAmountPerPayment
	usdLimitDisabled := controls.DisableMaxAmountPerPayment
	if !usdLimitDisabled && controls.MaxAmountPerPayment != "" {
		usdLimit = controls.MaxAmountPerPayment
	}

	beforeAmountCaps := filtered
	rejectedByAssetCap := false
	var rejectedUsdSymbol string

	capped := beforeAmountCaps[:0]
	for _, requirement := range beforeAmountCaps {
		defaultAsset := defaultAssetFor(requirement)
		assetEntry := findAssetEntry(requirement)
		cap, err := resolveAtomicSpendCap(
			controls,
			Network(requirement.GetNetwork()),
			requirement.GetAsset(),
			defaultAsset,
		)
		if err != nil {
			return nil, err
		}
		if cap == "" {
			capped = append(capped, requirement)
			continue
		}

		rawAmount := rawAmountOf(requirement)
		if !isAtomicAmount(rawAmount) {
			if assetEntry != nil && assetEntry.MaxAmountPerPayment != "" {
				rejectedByAssetCap = true
				continue
			}
			if usdLimitDisabled {
				capped = append(capped, requirement)
				continue
			}
			valueScaled, err := ConvertToTokenAmount(rawAmount, 18)
			if err != nil {
				return nil, err
			}
			parsed, err := ParseMoneyString(usdLimit)
			if err != nil {
				return nil, err
			}
			capScaled, err := ConvertToTokenAmount(parsed, 18)
			if err != nil {
				return nil, err
			}
			valueN, _ := new(big.Int).SetString(valueScaled, 10)
			capN, _ := new(big.Int).SetString(capScaled, 10)
			if valueN.Cmp(capN) <= 0 {
				capped = append(capped, requirement)
			} else if defaultAsset != nil {
				rejectedUsdSymbol = defaultAsset.Symbol
			}
			continue
		}

		amountN, _ := new(big.Int).SetString(rawAmount, 10)
		capN, _ := new(big.Int).SetString(cap, 10)
		if amountN.Cmp(capN) <= 0 {
			capped = append(capped, requirement)
			continue
		}
		if assetEntry != nil && assetEntry.MaxAmountPerPayment != "" {
			rejectedByAssetCap = true
		} else if defaultAsset != nil {
			rejectedUsdSymbol = defaultAsset.Symbol
		}
	}
	filtered = capped

	if len(filtered) == 0 {
		allAssetCapped := rejectedByAssetCap
		if allAssetCapped {
			for _, requirement := range beforeAmountCaps {
				entry := findAssetEntry(requirement)
				if entry == nil || entry.MaxAmountPerPayment == "" {
					allAssetCapped = false
					break
				}
			}
		}
		if allAssetCapped {
			return nil, fmt.Errorf(
				"all payment requirements were rejected by spendControls.allowedAssets maxAmountPerPayment. " +
					"Raise the per-asset cap, or omit maxAmountPerPayment to allow uncapped " +
					"(default assets then fall back to the top-level USD cap)",
			)
		}
		symbolNote := ""
		if rejectedUsdSymbol != "" {
			symbolNote = ", including " + rejectedUsdSymbol
		}
		return nil, fmt.Errorf(
			"all payment requirements were rejected by spendControls.maxAmountPerPayment "+
				"(%s%s). Raise maxAmountPerPayment, set it to false to disable, "+
				"set allowedAssets[].maxAmountPerPayment for a per-asset atomic cap, "+
				"or set spendControls: false to disable all spend controls",
			usdLimit, symbolNote,
		)
	}

	return filtered, nil
}

// CreatePaymentPayloadV1 creates a V1 payment payload
func (c *x402Client) CreatePaymentPayloadV1(
	ctx context.Context,
	requirements types.PaymentRequirementsV1,
) (types.PaymentPayloadV1, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()

	// Direct field access for routing
	scheme := requirements.Scheme
	network := Network(requirements.Network)

	client := findByNetworkAndScheme(c.schemesV1, scheme, network)
	if client == nil {
		return types.PaymentPayloadV1{}, &PaymentError{
			Code:    ErrCodeUnsupportedScheme,
			Message: fmt.Sprintf("no client registered for scheme %s on network %s", scheme, network),
		}
	}

	// Before hooks
	creationCtxV1 := PaymentCreationContext{
		Ctx:                  ctx,
		Version:              1,
		SelectedRequirements: requirements,
		Call:                 &PaymentCreationCall{},
	}
	if err := c.runBeforePaymentCreationHooks(ctx, creationCtxV1); err != nil {
		return types.PaymentPayloadV1{}, err
	}

	payloadCtx, err := c.resolvePaymentPayloadContext(client, network, requirements.Asset, nil)
	var payload types.PaymentPayloadV1
	if err == nil {
		payload, err = client.CreatePaymentPayload(ctx, requirements, payloadCtx)
	}
	if err != nil {
		recovered, recoveredOK, hookErr := recoverCreationFailure[types.PaymentPayloadV1](c, ctx, client, PaymentCreationFailureContext{
			PaymentCreationContext: creationCtxV1,
			Error:                  err,
		})
		if hookErr != nil {
			return types.PaymentPayloadV1{}, hookErr
		}
		if recoveredOK {
			return recovered, nil
		}
		return types.PaymentPayloadV1{}, err
	}

	return finishAfterPaymentCreation[types.PaymentPayloadV1](c, ctx, client, creationCtxV1, payload)
}

// CreatePaymentPayload creates a payment payload (V2, default)
func (c *x402Client) CreatePaymentPayload(
	ctx context.Context,
	requirements types.PaymentRequirements,
	resource *types.ResourceInfo,
	extensions map[string]interface{},
) (types.PaymentPayload, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()

	scheme := requirements.Scheme
	network := Network(requirements.Network)

	client := findByNetworkAndScheme(c.schemes, scheme, network)
	if client == nil {
		return types.PaymentPayload{}, &PaymentError{
			Code:    ErrCodeUnsupportedScheme,
			Message: fmt.Sprintf("no client registered for scheme %s on network %s", scheme, network),
		}
	}

	// Before hooks
	creationCtxV2 := PaymentCreationContext{
		Ctx:                  ctx,
		Version:              2,
		SelectedRequirements: requirements,
		Call:                 &PaymentCreationCall{},
	}
	if err := c.runBeforePaymentCreationHooks(ctx, creationCtxV2); err != nil {
		return types.PaymentPayload{}, err
	}

	payloadCtx, err := c.resolvePaymentPayloadContext(client, network, requirements.Asset, extensions)
	var partial types.PaymentPayload
	if err == nil {
		partial, err = client.CreatePaymentPayload(ctx, requirements, payloadCtx)
	}
	if err != nil {
		recovered, recoveredOK, hookErr := recoverCreationFailure[types.PaymentPayload](c, ctx, client, PaymentCreationFailureContext{
			PaymentCreationContext: creationCtxV2,
			Error:                  err,
		})
		if hookErr != nil {
			return types.PaymentPayload{}, hookErr
		}
		if recoveredOK {
			return recovered, nil
		}
		return types.PaymentPayload{}, err
	}

	// Wrap with accepted/resource/extensions
	partial.Accepted = requirements
	partial.Resource = resource
	// Merge server extensions with any scheme-provided extensions
	partial.Extensions = mergeExtensions(extensions, partial.Extensions)

	// Enrich payload via registered client extensions (for non-scheme extensions)
	enriched, err := c.enrichPaymentPayloadWithExtensions(ctx, partial, types.PaymentRequired{
		X402Version: 2,
		Accepts:     []types.PaymentRequirements{requirements},
		Extensions:  extensions,
		Resource:    resource,
	})
	if err != nil {
		recovered, recoveredOK, hookErr := recoverCreationFailure[types.PaymentPayload](c, ctx, client, PaymentCreationFailureContext{
			PaymentCreationContext: creationCtxV2,
			Error:                  err,
			PaymentPayload:         &partial,
		})
		if hookErr != nil {
			return types.PaymentPayload{}, hookErr
		}
		if recoveredOK {
			return recovered, nil
		}
		return types.PaymentPayload{}, err
	}
	partial = enriched

	return finishAfterPaymentCreation[types.PaymentPayload](c, ctx, client, creationCtxV2, partial)
}

// GetRegisteredSchemes returns a list of registered schemes for debugging
func (c *x402Client) GetRegisteredSchemes() map[int][]struct {
	Network Network
	Scheme  string
} {
	c.mu.RLock()
	defer c.mu.RUnlock()

	result := make(map[int][]struct {
		Network Network
		Scheme  string
	})

	// V1 schemes
	for network, schemes := range c.schemesV1 {
		for scheme := range schemes {
			result[1] = append(result[1], struct {
				Network Network
				Scheme  string
			}{
				Network: network,
				Scheme:  scheme,
			})
		}
	}

	// V2 schemes
	for network, schemeMap := range c.schemes {
		for scheme := range schemeMap {
			result[2] = append(result[2], struct {
				Network Network
				Scheme  string
			}{
				Network: network,
				Scheme:  scheme,
			})
		}
	}

	return result
}

// enrichPaymentPayloadWithExtensions invokes EnrichPaymentPayload for every
// registered extension, then merges server-declared extension fields back into
// the result.
func (c *x402Client) enrichPaymentPayloadWithExtensions(
	ctx context.Context,
	payload types.PaymentPayload,
	required types.PaymentRequired,
) (types.PaymentPayload, error) {
	if len(c.extensions) == 0 {
		return payload, nil
	}

	enriched := payload
	for key, ext := range c.extensions {
		var err error
		enriched, err = ext.EnrichPaymentPayload(ctx, enriched, required)
		if err != nil {
			return types.PaymentPayload{}, fmt.Errorf("extension %s enrichment failed: %w", key, err)
		}
	}

	// Re-merge server extensions over the enriched payload
	enriched.Extensions = mergeExtensions(required.Extensions, enriched.Extensions)

	return enriched, nil
}

// asStringMap returns v as a map[string]interface{} so it can participate in the
// extension deep-merge. Values that are already maps are returned directly; typed
// structs/pointers attached by scheme clients (e.g. gas-sponsoring info structs) are
// coerced via a JSON round-trip, mirroring the payload's eventual serialization. Non-object
// values (strings, numbers, slices, nil) return ok=false so the caller treats them atomically.
func asStringMap(v interface{}) (map[string]interface{}, bool) {
	if v == nil {
		return nil, false
	}
	if m, ok := v.(map[string]interface{}); ok {
		return m, true
	}
	data, err := json.Marshal(v)
	if err != nil {
		return nil, false
	}
	var m map[string]interface{}
	if err := json.Unmarshal(data, &m); err != nil || m == nil {
		return nil, false
	}
	return m, true
}

// mergeExtensions merges server-declared extensions with client/scheme-provided
// extensions, always preserving server-declared fields. For keys present on
// both sides whose values are objects, server fields win and only client
// fields the server did not declare are added (recursing into nested objects).
// For fields listed in additiveArrayInfoFields (e.g. builder-code `s`), a
// conflicting array is concatenated with client entries first (so a downstream
// length cap trims server entries rather than the client's) and duplicates
// removed; a scalar on either side is treated as a single-element array. Every
// other conflicting array keeps the server's value, same as any other scalar.
// For any other key the client value is used.
func mergeExtensions(server, client map[string]interface{}) map[string]interface{} {
	if client == nil {
		return server
	}
	if server == nil {
		return client
	}

	merged := make(map[string]interface{}, len(server))
	for k, v := range server {
		merged[k] = v
	}

	for key, clientVal := range client {
		serverMap, sOk := asStringMap(merged[key])
		clientMap, cOk := asStringMap(clientVal)
		if !sOk || !cOk {
			merged[key] = clientVal
			continue
		}

		// Deep-merge into a copy of the server object, preserving server fields and
		// only adding client fields the server did not declare. Conflicting arrays
		// in an additive field (see additiveArrayInfoFields) are concatenated
		// (client first) with duplicates removed; every other conflicting array
		// keeps the server's value.
		additiveFields := additiveArrayInfoFields[key]
		extensionValue := make(map[string]interface{}, len(serverMap))
		for k, v := range serverMap {
			extensionValue[k] = v
		}
		type mergePair struct{ target, source map[string]interface{} }
		pending := []mergePair{{target: extensionValue, source: clientMap}}
		for i := 0; i < len(pending); i++ {
			target, source := pending[i].target, pending[i].source
			for fieldKey, clientFieldVal := range source {
				serverFieldMap, sfOk := asStringMap(target[fieldKey])
				clientFieldMap, cfOk := asStringMap(clientFieldVal)
				if sfOk && cfOk {
					nested := make(map[string]interface{}, len(serverFieldMap))
					for k, v := range serverFieldMap {
						nested[k] = v
					}
					target[fieldKey] = nested
					pending = append(pending, mergePair{target: nested, source: clientFieldMap})
					continue
				}
				if additiveFields[fieldKey] {
					serverSlice, ssOk := asSlice(target[fieldKey])
					clientSlice, csOk := asSlice(clientFieldVal)
					// A scalar on one side (e.g. builder-code `s` sent as a bare string)
					// merges as a single-element array against an array on the other side.
					if !ssOk && csOk {
						serverSlice, ssOk = asScalarSingleton(target[fieldKey])
					}
					if !csOk && ssOk {
						clientSlice, csOk = asScalarSingleton(clientFieldVal)
					}
					if ssOk && csOk {
						target[fieldKey] = mergeSlicesUnique(clientSlice, serverSlice)
						continue
					}
				}
				if _, exists := target[fieldKey]; !exists {
					target[fieldKey] = clientFieldVal
				}
			}
		}

		merged[key] = extensionValue
	}
	return merged
}

// asSlice returns v as a []interface{} so array fields can participate in merge
// and echo subset checks. []interface{} is returned directly; any other slice or
// array type (e.g. []string, []map[string]interface{} built directly by Go scheme
// code) is coerced via a JSON round-trip, mirroring the payload's eventual
// serialization. Non-slice values return ok=false so the caller treats them
// atomically or as a scalar (see asScalarSingleton).
func asSlice(v interface{}) ([]interface{}, bool) {
	if s, ok := v.([]interface{}); ok {
		return s, true
	}
	if v == nil {
		return nil, false
	}
	switch reflect.ValueOf(v).Kind() {
	case reflect.Slice, reflect.Array:
	default:
		return nil, false
	}
	data, err := json.Marshal(v)
	if err != nil {
		return nil, false
	}
	var s []interface{}
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, false
	}
	return s, true
}

// asScalarSingleton wraps a non-nil, non-array, non-map value in a single-element
// slice so a scalar declaration (e.g. builder-code `s` sent as a bare string) can
// merge or compare against an array declared on the other side.
func asScalarSingleton(v interface{}) ([]interface{}, bool) {
	if v == nil {
		return nil, false
	}
	switch reflect.ValueOf(v).Kind() {
	case reflect.Slice, reflect.Array, reflect.Map:
		return nil, false
	default:
		return []interface{}{v}, true
	}
}

// mergeSlicesUnique concatenates client then server, dropping duplicate items
// (DeepEqual) wherever they occur, including within either input slice. Client
// entries lead so a downstream cap on array length (e.g. builder-code's
// MAX_SERVICE_CODES) truncates excess server entries rather than the client's.
func mergeSlicesUnique(client, server []interface{}) []interface{} {
	merged := make([]interface{}, 0, len(client)+len(server))
	appendUnique := func(item interface{}) {
		for _, existing := range merged {
			if DeepEqual(existing, item) {
				return
			}
		}
		merged = append(merged, item)
	}
	for _, item := range client {
		appendUnique(item)
	}
	for _, item := range server {
		appendUnique(item)
	}
	return merged
}

// arrayContainsSubset reports whether every element of expected appears in
// actual (DeepEqual membership). Extra actual elements are allowed.
func arrayContainsSubset(expected, actual []interface{}) bool {
	for _, exp := range expected {
		found := false
		for _, act := range actual {
			if DeepEqual(exp, act) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}
