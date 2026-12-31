package facilitator

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/types"
)

func TestVerifySchemeMismatchReportsUnsupportedScheme(t *testing.T) {
	cases := map[string]func() (types.PaymentPayload, types.PaymentRequirements){
		"eip3009 payload": func() (types.PaymentPayload, types.PaymentRequirements) {
			payload, requirements := canonicalAmountEIP3009("1000")
			payload.Accepted.Scheme = "intent"
			return payload, requirements
		},
		"permit2 payload": func() (types.PaymentPayload, types.PaymentRequirements) {
			payload, requirements := canonicalAmountPermit2("1000")
			payload.Accepted.Scheme = "intent"
			return payload, requirements
		},
		"permit2 requirements": func() (types.PaymentPayload, types.PaymentRequirements) {
			payload, requirements := canonicalAmountPermit2("1000")
			requirements.Scheme = "intent"
			return payload, requirements
		},
	}

	for name, build := range cases {
		t.Run(name, func(t *testing.T) {
			payload, requirements := build()
			scheme := NewExactEvmScheme(canonicalAmountSigner{}, nil)

			_, err := scheme.Verify(context.Background(), payload, requirements, nil)

			var reason *x402.VerifyError
			require.ErrorAs(t, err, &reason)
			assert.Equal(t, "unsupported_scheme", reason.InvalidReason)
		})
	}
}
