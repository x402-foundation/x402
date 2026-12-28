package x402

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/x402-foundation/x402/go/v2/types"
)

func TestAssertAdditiveSettlementExtra(t *testing.T) {
	extra := map[string]interface{}{
		"channelState": map[string]interface{}{"balance": "10"},
		"receipt":      "r1",
	}
	tests := []struct {
		name       string
		enrichment map[string]interface{}
		wantPath   string
	}{
		{
			name:       "adds a top-level field",
			enrichment: map[string]interface{}{"refund": "5"},
		},
		{
			name:       "adds a nested field",
			enrichment: map[string]interface{}{"channelState": map[string]interface{}{"refundNonce": "1"}},
		},
		{
			name:       "overwrites a top-level field",
			enrichment: map[string]interface{}{"receipt": "r2"},
			wantPath:   `extra["receipt"]`,
		},
		{
			name:       "overwrites a nested field",
			enrichment: map[string]interface{}{"channelState": map[string]interface{}{"balance": "0"}},
			wantPath:   `extra["channelState"]["balance"]`,
		},
		{
			name:       "replaces an object with a value",
			enrichment: map[string]interface{}{"channelState": "closed"},
			wantPath:   `extra["channelState"]`,
		},
		{
			name:       "replaces a value with an object",
			enrichment: map[string]interface{}{"receipt": map[string]interface{}{"id": "r1"}},
			wantPath:   `extra["receipt"]`,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := AssertAdditiveSettlementExtra(extra, tt.enrichment, `scheme "exact"`)
			if tt.wantPath == "" {
				if err != nil {
					t.Fatalf("expected no error, got %v", err)
				}
				return
			}
			if err == nil {
				t.Fatal("expected a policy violation")
			}
			if !strings.Contains(err.Error(), `scheme "exact"`) || !strings.Contains(err.Error(), tt.wantPath+" already exists") {
				t.Fatalf("expected violation at %s, got %v", tt.wantPath, err)
			}
		})
	}
}

func TestMergeAdditiveSettlementExtra(t *testing.T) {
	extra := map[string]interface{}{
		"channelState": map[string]interface{}{"balance": "10"},
		"receipt":      "r1",
	}
	enrichment := map[string]interface{}{
		"channelState": map[string]interface{}{"refundNonce": "1"},
		"refund":       "5",
	}

	merged := MergeAdditiveSettlementExtra(extra, enrichment)

	want := map[string]interface{}{
		"channelState": map[string]interface{}{"balance": "10", "refundNonce": "1"},
		"receipt":      "r1",
		"refund":       "5",
	}
	if !reflect.DeepEqual(merged, want) {
		t.Fatalf("merged = %v, want %v", merged, want)
	}
	if _, ok := extra["refund"]; ok {
		t.Fatal("expected the input extra to be left unchanged")
	}
	if _, ok := extra["channelState"].(map[string]interface{})["refundNonce"]; ok {
		t.Fatal("expected the input nested extra to be left unchanged")
	}
}

func TestAssertAdditivePayloadEnrichment(t *testing.T) {
	payload := map[string]interface{}{"signature": "0xsig"}

	if err := AssertAdditivePayloadEnrichment(payload, map[string]interface{}{"voucher": "v"}, `scheme "exact"`); err != nil {
		t.Fatalf("expected adding a field to pass, got %v", err)
	}
	err := AssertAdditivePayloadEnrichment(payload, map[string]interface{}{"signature": "0xother"}, `scheme "exact"`)
	if err == nil || !strings.Contains(err.Error(), `"signature" already exists`) {
		t.Fatalf("expected overwriting signature to be rejected, got %v", err)
	}
}

func TestSnapshotPaymentRequirementsList_DeepClonesExtra(t *testing.T) {
	if SnapshotPaymentRequirementsList(nil) != nil {
		t.Fatal("expected nil for nil requirements")
	}

	original := []types.PaymentRequirements{{
		Scheme: "exact",
		Extra: map[string]interface{}{
			"nested":  map[string]interface{}{"name": "USDC"},
			"payees":  []interface{}{map[string]interface{}{"payTo": "0xa"}},
			"version": "2",
		},
	}}
	snapshot := SnapshotPaymentRequirementsList(original)

	original[0].Extra["nested"].(map[string]interface{})["name"] = "changed"
	original[0].Extra["payees"].([]interface{})[0].(map[string]interface{})["payTo"] = "0xb"
	original[0].Extra["version"] = "3"

	extra := snapshot[0].Extra
	if extra["nested"].(map[string]interface{})["name"] != "USDC" {
		t.Error("expected nested map in snapshot to be unchanged")
	}
	if extra["payees"].([]interface{})[0].(map[string]interface{})["payTo"] != "0xa" {
		t.Error("expected map inside slice in snapshot to be unchanged")
	}
	if extra["version"] != "2" {
		t.Error("expected top-level extra in snapshot to be unchanged")
	}
}

type mockResponseEnricherScheme struct {
	mockSchemeNetworkServer
	enrichment map[string]interface{}
}

func (m *mockResponseEnricherScheme) EnrichSettlementResponse(SettleResultContext) (map[string]interface{}, error) {
	return m.enrichment, nil
}

func settleWithResponseEnrichment(t *testing.T, facilitatorExtra, enrichment map[string]interface{}) (*SettleResponse, error) {
	t.Helper()
	scheme := &mockResponseEnricherScheme{
		mockSchemeNetworkServer: mockSchemeNetworkServer{scheme: "exact"},
		enrichment:              enrichment,
	}
	onchain := &SettleResponse{Success: true, Transaction: "0xtx", Network: "eip155:8453", Extra: facilitatorExtra}
	return settleWithAfterSettleHook(t, scheme, onchain, func(SettleResultContext) error { return nil })
}

func TestSettlePayment_MergesSchemeResponseEnrichment(t *testing.T) {
	result, err := settleWithResponseEnrichment(t,
		map[string]interface{}{"channelState": map[string]interface{}{"balance": "10"}},
		map[string]interface{}{"channelState": map[string]interface{}{"refundNonce": "1"}, "refund": "5"},
	)
	if err != nil {
		t.Fatalf("expected no error, got %v", err)
	}
	want := map[string]interface{}{
		"channelState": map[string]interface{}{"balance": "10", "refundNonce": "1"},
		"refund":       "5",
	}
	if !reflect.DeepEqual(result.Extra, want) {
		t.Fatalf("extra = %v, want %v", result.Extra, want)
	}
}

func TestSettlePayment_EnrichmentWithoutFacilitatorExtra(t *testing.T) {
	result, err := settleWithResponseEnrichment(t, nil, map[string]interface{}{"refund": "5"})
	if err != nil {
		t.Fatalf("expected no error, got %v", err)
	}
	if !reflect.DeepEqual(result.Extra, map[string]interface{}{"refund": "5"}) {
		t.Fatalf("extra = %v, want only the enrichment", result.Extra)
	}
}

func TestSettlePayment_RejectsEnrichmentThatOverwritesExtra(t *testing.T) {
	result, err := settleWithResponseEnrichment(t,
		map[string]interface{}{"channelState": map[string]interface{}{"balance": "10"}},
		map[string]interface{}{"channelState": map[string]interface{}{"balance": "0"}},
	)
	var settleErr *SettleError
	if !errors.As(err, &settleErr) || settleErr.ErrorReason != "scheme_enrich_settlement_response_policy_violation" {
		t.Fatalf("expected policy violation SettleError, got %v", err)
	}
	if result == nil || result.Transaction != "0xtx" {
		t.Fatalf("expected the settled receipt to be returned, got %+v", result)
	}
	channelState, ok := result.Extra["channelState"].(map[string]interface{})
	if !ok || channelState["balance"] != "10" {
		t.Fatalf("expected facilitator balance to be kept, got %v", result.Extra)
	}
}
