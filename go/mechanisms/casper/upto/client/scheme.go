package client

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"math/big"
	"strings"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/types"
)

// validAfterSkewSeconds backdates validAfter to tolerate clock skew with the facilitator.
const validAfterSkewSeconds = 60

// UptoCasperScheme implements the SchemeNetworkClient interface for Casper upto payments (V2).
type UptoCasperScheme struct {
	signer casper.ClientCasperSigner
}

func NewUptoCasperScheme(signer casper.ClientCasperSigner) *UptoCasperScheme {
	return &UptoCasperScheme{signer: signer}
}

func (c *UptoCasperScheme) Scheme() string {
	return casper.SchemeUpto
}

func (c *UptoCasperScheme) FindDefaultAsset(asset string, network x402.Network) *x402.DefaultAsset {
	info := casper.FindDefaultAsset(asset, string(network))
	if info == nil {
		return nil
	}
	return &x402.DefaultAsset{Asset: info.Asset, Decimals: info.Decimals, Symbol: info.Symbol}
}

// CreatePaymentPayload builds and signs a Permit2 witness authorization for the upto scheme.
// permitted.amount is the maximum the payer authorizes; the facilitator settles at most that.
func (c *UptoCasperScheme) CreatePaymentPayload(
	_ context.Context,
	requirements types.PaymentRequirements,
	_ x402.PaymentPayloadContext,
) (types.PaymentPayload, error) {
	network := string(requirements.Network)
	if !strings.HasPrefix(network, "casper:") || casper.ChainNameFromNetwork(network) == "" {
		return types.PaymentPayload{}, fmt.Errorf("%s: %s", ErrUnsupportedNetwork, network)
	}
	contracts, err := casper.GetUptoContracts(network)
	if err != nil {
		return types.PaymentPayload{}, fmt.Errorf("%s: %w", ErrUptoNotDeployed, err)
	}
	if !casper.IsValidContractPackageHash(requirements.Asset) {
		return types.PaymentPayload{}, fmt.Errorf("%s: %s", ErrInvalidAsset, requirements.Asset)
	}
	if !casper.IsValidAddress(requirements.PayTo) {
		return types.PaymentPayload{}, fmt.Errorf("%s: %s", ErrInvalidPayTo, requirements.PayTo)
	}
	if !casper.IsValidAmountFormat(requirements.Amount) {
		return types.PaymentPayload{}, fmt.Errorf("%s: %s", ErrInvalidAmount, requirements.Amount)
	}

	facilitator, _ := requirements.Extra["facilitatorAddress"].(string)
	if facilitator == "" {
		return types.PaymentPayload{}, fmt.Errorf("%s", ErrMissingFacilitatorAddress)
	}
	facilitator = strings.ToLower(facilitator)
	if !casper.IsValidAddress(facilitator) || !strings.HasPrefix(facilitator, "00") {
		return types.PaymentPayload{}, fmt.Errorf("%s: %s", ErrInvalidFacilitatorAddress, facilitator)
	}

	from := strings.ToLower(c.signer.AccountAddress())
	payTo := strings.ToLower(requirements.PayTo)
	if payTo == from {
		return types.PaymentPayload{}, fmt.Errorf("%s", ErrSelfPayment)
	}

	permit2, err := casper.DecodeContractPackageHash(contracts.Permit2Package)
	if err != nil {
		return types.PaymentPayload{}, fmt.Errorf("%s: %w", ErrFailedToHash, err)
	}

	var nonceBytes [32]byte
	if _, err := rand.Read(nonceBytes[:]); err != nil {
		return types.PaymentPayload{}, fmt.Errorf("failed to generate nonce: %w", err)
	}
	nonce := new(big.Int).SetBytes(nonceBytes[:])

	now := time.Now().Unix()
	validAfter := now - validAfterSkewSeconds
	if validAfter < 0 {
		validAfter = 0
	}
	deadline := now + int64(requirements.MaxTimeoutSeconds)

	auth := casper.UptoPermit2Authorization{
		From: from,
		Permitted: casper.UptoTokenPermissions{
			Token:  "01" + strings.ToLower(requirements.Asset),
			Amount: requirements.Amount,
		},
		Spender:  "01" + strings.ToLower(contracts.ProxyPackage),
		Nonce:    nonce.String(),
		Deadline: fmt.Sprintf("%d", deadline),
		Witness: casper.UptoWitness{
			To:          payTo,
			Facilitator: facilitator,
			ValidAfter:  fmt.Sprintf("%d", validAfter),
		},
	}

	digest, err := casper.UptoPermit2Digest(network, permit2, auth)
	if err != nil {
		return types.PaymentPayload{}, fmt.Errorf("%s: %w", ErrFailedToHash, err)
	}
	sig, err := c.signer.SignEIP712(digest)
	if err != nil {
		return types.PaymentPayload{}, fmt.Errorf("%s: %w", ErrFailedToSign, err)
	}

	payload := &casper.UptoCasperPayload{
		Permit2Authorization: auth,
		PublicKey:            c.signer.PublicKey(),
		Signature:            hex.EncodeToString(sig[:]),
	}
	return types.PaymentPayload{X402Version: 2, Payload: payload.ToMap()}, nil
}
