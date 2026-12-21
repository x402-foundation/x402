package x402

import (
	"strings"
	"testing"

	"github.com/x402-foundation/x402/go/v2/types"
)

// flowTableScheme is a SchemeNetworkServer with a configurable payment-flow table.
type flowTableScheme struct {
	mockSchemeNetworkServer
	defaultATM string
	flows      map[string]PaymentFlowConfig
}

func (s *flowTableScheme) DefaultAssetTransferMethod() string { return s.defaultATM }

func (s *flowTableScheme) PaymentFlows() map[string]PaymentFlowConfig { return s.flows }

func newFlowTableScheme() *flowTableScheme {
	return &flowTableScheme{
		mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "test"},
		defaultATM:              "eip3009",
		flows: map[string]PaymentFlowConfig{
			"eip3009": {
				Supported: []PaymentFlowName{PaymentFlowAuthorization},
				Default:   PaymentFlowAuthorization,
			},
			"permit2": {
				Supported: []PaymentFlowName{PaymentFlowAuthorization, PaymentFlowEscrow},
				Default:   PaymentFlowEscrow,
			},
		},
	}
}

func TestResolvePaymentFlow(t *testing.T) {
	tests := []struct {
		name     string
		extra    map[string]interface{}
		wantATM  string
		wantFlow PaymentFlowName
	}{
		{name: "nil extra uses scheme defaults", extra: nil, wantATM: "eip3009", wantFlow: PaymentFlowAuthorization},
		{name: "explicit ATM uses its default flow", extra: map[string]interface{}{"assetTransferMethod": "permit2"}, wantATM: "permit2", wantFlow: PaymentFlowEscrow},
		{name: "explicit supported flow overrides default", extra: map[string]interface{}{"assetTransferMethod": "permit2", "paymentFlow": "authorization"}, wantATM: "permit2", wantFlow: PaymentFlowAuthorization},
		{name: "nil paymentFlow falls back to default", extra: map[string]interface{}{"assetTransferMethod": "permit2", "paymentFlow": nil}, wantATM: "permit2", wantFlow: PaymentFlowEscrow},
		{name: "non-string ATM is ignored", extra: map[string]interface{}{"assetTransferMethod": 7}, wantATM: "eip3009", wantFlow: PaymentFlowAuthorization},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			atm, flow, err := ResolvePaymentFlow(newFlowTableScheme(), types.PaymentRequirements{Extra: tt.extra})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if atm != tt.wantATM || flow != tt.wantFlow {
				t.Fatalf("got (%q, %q), want (%q, %q)", atm, flow, tt.wantATM, tt.wantFlow)
			}
		})
	}
}

func TestResolvePaymentFlow_Errors(t *testing.T) {
	misconfigured := newFlowTableScheme()
	misconfigured.flows["eip3009"] = PaymentFlowConfig{
		Supported: []PaymentFlowName{PaymentFlowAuthorization},
		Default:   PaymentFlowUpfront,
	}

	tests := []struct {
		name    string
		scheme  *flowTableScheme
		extra   map[string]interface{}
		wantErr []string
	}{
		{
			name:    "unknown ATM lists supported methods sorted",
			scheme:  newFlowTableScheme(),
			extra:   map[string]interface{}{"assetTransferMethod": "transferFrom"},
			wantErr: []string{`assetTransferMethod "transferFrom"`, "Supported: eip3009, permit2"},
		},
		{
			name:    "default flow missing from supported",
			scheme:  misconfigured,
			extra:   nil,
			wantErr: []string{`paymentFlows["eip3009"].default is not in supported`},
		},
		{
			name:    "unsupported flow for ATM",
			scheme:  newFlowTableScheme(),
			extra:   map[string]interface{}{"paymentFlow": "escrow"},
			wantErr: []string{`does not support paymentFlow "escrow"`, "Supported: authorization (default: authorization)"},
		},
		{
			name:    "non-string flow is rejected, not ignored",
			scheme:  newFlowTableScheme(),
			extra:   map[string]interface{}{"paymentFlow": 1},
			wantErr: []string{`does not support paymentFlow "1"`},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			atm, flow, err := ResolvePaymentFlow(tt.scheme, types.PaymentRequirements{Extra: tt.extra})
			if err == nil {
				t.Fatalf("expected error, got (%q, %q)", atm, flow)
			}
			for _, want := range tt.wantErr {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("error %q does not contain %q", err.Error(), want)
				}
			}
		})
	}
}

func TestResolvePaymentFlowPhases(t *testing.T) {
	for name, want := range PaymentFlows {
		got, err := ResolvePaymentFlowPhases(name)
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", name, err)
		}
		if got != want {
			t.Errorf("%s: got %+v, want %+v", name, got, want)
		}
	}

	_, err := ResolvePaymentFlowPhases("subscription")
	if err == nil {
		t.Fatal("expected error for unknown flow")
	}
	if !strings.Contains(err.Error(), "Expected one of: authorization, escrow, upfront") {
		t.Errorf("unexpected error: %v", err)
	}
}

func TestIsRecognizedPaymentFlow(t *testing.T) {
	tests := []struct {
		flow interface{}
		want bool
	}{
		{nil, true},
		{"authorization", true},
		{"upfront", true},
		{"escrow", true},
		{"", false},
		{"Escrow", false},
		{"subscription", false},
		{1, false},
	}
	for _, tt := range tests {
		if got := IsRecognizedPaymentFlow(tt.flow); got != tt.want {
			t.Errorf("IsRecognizedPaymentFlow(%#v) = %v, want %v", tt.flow, got, tt.want)
		}
	}
}
