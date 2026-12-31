package facilitator

import (
	"testing"

	"github.com/stretchr/testify/assert"

	authcapture "github.com/x402-foundation/x402/go/v2/mechanisms/evm/auth-capture"
)

func TestParseSubmittedFee(t *testing.T) {
	v1_0 := authcapture.ResolveAuthCaptureDeployment(authcapture.AuthCaptureEscrowV1_0Address)
	v1_1 := authcapture.ResolveAuthCaptureDeployment("")
	bps := uint16(25)

	fee, ok := parseSubmittedFee(&bps, "", v1_0)
	assert.True(t, ok)
	assert.Equal(t, bps, *fee.Bps)

	_, ok = parseSubmittedFee(&bps, "5", v1_0)
	assert.False(t, ok, "v1.0 carries only feeBps")
	_, ok = parseSubmittedFee(nil, "", v1_0)
	assert.False(t, ok)

	fee, ok = parseSubmittedFee(nil, "5", v1_1)
	assert.True(t, ok)
	assert.Equal(t, int64(5), fee.Amount.Int64())

	_, ok = parseSubmittedFee(&bps, "5", v1_1)
	assert.False(t, ok, "v1.1 carries only feeAmount")
	_, ok = parseSubmittedFee(nil, "-5", v1_1)
	assert.False(t, ok)
}
