package facilitator

import (
	"math/big"

	authcapture "github.com/x402-foundation/x402/go/v2/mechanisms/evm/auth-capture"
)

func parseUint(value string) (*big.Int, bool) {
	n, ok := new(big.Int).SetString(value, 10)
	return n, ok && n.Sign() >= 0
}

// parseSubmittedFee reads the deployment's fee field (feeBps on v1.0, feeAmount on v1.1) and
// rejects a payload that carries the other one or none.
func parseSubmittedFee(feeBps *uint16, feeAmount string, deployment *authcapture.AuthCaptureDeployment) (authcapture.CaptureFee, bool) {
	if deployment.Version == authcapture.AuthCaptureDeploymentV1_0 {
		return authcapture.CaptureFee{Bps: feeBps}, feeBps != nil && feeAmount == ""
	}
	amount, ok := parseUint(feeAmount)
	return authcapture.CaptureFee{Amount: amount}, ok && feeBps == nil
}
