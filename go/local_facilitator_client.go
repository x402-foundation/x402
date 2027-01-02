package x402

import "context"

// LocalFacilitatorClient is a FacilitatorClient backed by an in-process x402Facilitator.
// It lets a resource server verify and settle payments itself instead of calling a facilitator over HTTP.
type LocalFacilitatorClient struct {
	facilitator *x402Facilitator
}

// NewLocalFacilitatorClient creates a client that forwards to the given facilitator.
func NewLocalFacilitatorClient(facilitator *x402Facilitator) *LocalFacilitatorClient {
	return &LocalFacilitatorClient{facilitator: facilitator}
}

// Verify verifies a payment with the local facilitator.
func (c *LocalFacilitatorClient) Verify(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*VerifyResponse, error) {
	return c.facilitator.Verify(ctx, payloadBytes, requirementsBytes)
}

// Settle settles a payment with the local facilitator.
func (c *LocalFacilitatorClient) Settle(ctx context.Context, payloadBytes []byte, requirementsBytes []byte) (*SettleResponse, error) {
	return c.facilitator.Settle(ctx, payloadBytes, requirementsBytes)
}

// GetSupported returns the payment kinds, extensions, and signers registered on the local facilitator.
func (c *LocalFacilitatorClient) GetSupported(_ context.Context) (SupportedResponse, error) {
	return c.facilitator.GetSupported(), nil
}
