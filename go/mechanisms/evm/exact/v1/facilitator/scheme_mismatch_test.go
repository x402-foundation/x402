package facilitator

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/types"
)

func TestVerifyV1SchemeMismatchReportsUnsupportedScheme(t *testing.T) {
	cases := map[string][2]string{
		"payload":      {"intent", "exact"},
		"requirements": {"exact", "intent"},
	}

	for side, schemes := range cases {
		t.Run(side, func(t *testing.T) {
			payload := types.PaymentPayloadV1{X402Version: 1, Scheme: schemes[0], Network: "base"}
			requirements := types.PaymentRequirementsV1{Scheme: schemes[1], Network: "base"}

			_, err := NewExactEvmSchemeV1(nil, nil).Verify(context.Background(), payload, requirements, nil)

			var reason *x402.VerifyError
			require.ErrorAs(t, err, &reason)
			assert.Equal(t, "unsupported_scheme", reason.InvalidReason)
		})
	}
}
