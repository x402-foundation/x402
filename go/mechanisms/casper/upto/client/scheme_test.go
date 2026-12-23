package client

import (
	"context"
	"encoding/hex"
	"math/big"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	casperSigners "github.com/x402-foundation/x402/go/v2/signers/casper"
	"github.com/x402-foundation/x402/go/v2/types"
)

const (
	testSecret      = "0101010101010101010101010101010101010101010101010101010101010101"
	testAsset       = "AABBCCDDEEFF0011223344556677889900AABBCCDDEEFF001122334455667788"
	testPayTo       = "00BBBBCCDDEEFF0011223344556677889900AABBCCDDEEFF001122334455667788"
	testFacilitator = "00ccbbccddeeff0011223344556677889900aabbccddeeff001122334455667788"
)

func newSigner(t *testing.T) *casperSigners.ClientSigner {
	t.Helper()
	s, err := casperSigners.NewClientSignerFromSecret(testSecret, "ed25519")
	require.NoError(t, err)
	return s
}

func validRequirements() types.PaymentRequirements {
	return types.PaymentRequirements{
		Scheme:            "upto",
		Network:           casper.CasperTestnetCAIP2,
		Asset:             testAsset,
		Amount:            "1000000",
		PayTo:             testPayTo,
		MaxTimeoutSeconds: 300,
		Extra:             map[string]interface{}{"facilitatorAddress": testFacilitator},
	}
}

func create(t *testing.T, s *UptoCasperScheme, r types.PaymentRequirements) (*casper.UptoCasperPayload, error) {
	t.Helper()
	p, err := s.CreatePaymentPayload(context.Background(), r, x402.PaymentPayloadContext{})
	if err != nil {
		return nil, err
	}
	assert.Equal(t, 2, p.X402Version)
	out, perr := casper.UptoPayloadFromMap(p.Payload)
	require.NoError(t, perr)
	return out, nil
}

func TestCreatePaymentPayload_SignsVerifiableDigest(t *testing.T) {
	signer := newSigner(t)
	scheme := NewUptoCasperScheme(signer)
	assert.Equal(t, "upto", scheme.Scheme())
	req := validRequirements()

	before := time.Now().Unix()
	payload, err := create(t, scheme, req)
	require.NoError(t, err)

	auth := payload.Permit2Authorization
	contracts, err := casper.GetUptoContracts(casper.CasperTestnetCAIP2)
	require.NoError(t, err)

	assert.Equal(t, signer.AccountAddress(), auth.From)
	assert.Equal(t, "01"+strings.ToLower(testAsset), auth.Permitted.Token)
	assert.Equal(t, req.Amount, auth.Permitted.Amount)
	assert.Equal(t, "01"+contracts.ProxyPackage, auth.Spender)
	assert.Equal(t, strings.ToLower(testPayTo), auth.Witness.To)
	assert.Equal(t, testFacilitator, auth.Witness.Facilitator)
	assert.Equal(t, signer.PublicKey(), payload.PublicKey)

	deadline, err := strconv.ParseInt(auth.Deadline, 10, 64)
	require.NoError(t, err)
	assert.InDelta(t, before+300, deadline, 2)
	validAfter, err := strconv.ParseInt(auth.Witness.ValidAfter, 10, 64)
	require.NoError(t, err)
	assert.LessOrEqual(t, validAfter, before-59)

	permit2, err := casper.DecodeContractPackageHash(contracts.Permit2Package)
	require.NoError(t, err)
	digest, err := casper.UptoPermit2Digest(casper.CasperTestnetCAIP2, permit2, auth)
	require.NoError(t, err)
	raw, err := hex.DecodeString(payload.Signature)
	require.NoError(t, err)
	require.Len(t, raw, 65)
	var sig [65]byte
	copy(sig[:], raw)
	ok, err := (&casperSigners.FacilitatorSigner{}).VerifyEIP712Signature(digest, sig, payload.PublicKey)
	require.NoError(t, err)
	assert.True(t, ok)
}

func TestCreatePaymentPayload_NonceIsRandomDecimal(t *testing.T) {
	scheme := NewUptoCasperScheme(newSigner(t))
	a, err := create(t, scheme, validRequirements())
	require.NoError(t, err)
	b, err := create(t, scheme, validRequirements())
	require.NoError(t, err)
	assert.NotEqual(t, a.Permit2Authorization.Nonce, b.Permit2Authorization.Nonce)
	for _, n := range []string{a.Permit2Authorization.Nonce, b.Permit2Authorization.Nonce} {
		v, ok := new(big.Int).SetString(n, 10)
		require.True(t, ok)
		assert.LessOrEqual(t, v.BitLen(), 256)
		assert.Equal(t, v.String(), n)
	}
}

func TestCreatePaymentPayload_Rejections(t *testing.T) {
	signer := newSigner(t)
	scheme := NewUptoCasperScheme(signer)
	cases := []struct {
		name   string
		mutate func(r *types.PaymentRequirements)
		want   string
	}{
		{"unsupported network", func(r *types.PaymentRequirements) { r.Network = "eip155:1" }, ErrUnsupportedNetwork},
		{"not deployed", func(r *types.PaymentRequirements) { r.Network = casper.CasperMainnetCAIP2 }, ErrUptoNotDeployed},
		{"invalid asset", func(r *types.PaymentRequirements) { r.Asset = "zz" }, ErrInvalidAsset},
		{"invalid payTo", func(r *types.PaymentRequirements) { r.PayTo = "zz" }, ErrInvalidPayTo},
		{"missing facilitator", func(r *types.PaymentRequirements) { r.Extra = map[string]interface{}{} }, ErrMissingFacilitatorAddress},
		{"contract-tagged facilitator", func(r *types.PaymentRequirements) {
			r.Extra = map[string]interface{}{"facilitatorAddress": "01" + testFacilitator[2:]}
		}, ErrInvalidFacilitatorAddress},
		{"self payment", func(r *types.PaymentRequirements) { r.PayTo = strings.ToUpper(signer.AccountAddress()) }, ErrSelfPayment},
		{"zero amount", func(r *types.PaymentRequirements) { r.Amount = "0" }, ErrInvalidAmount},
		{"leading zero amount", func(r *types.PaymentRequirements) { r.Amount = "01" }, ErrInvalidAmount},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := validRequirements()
			tc.mutate(&r)
			_, err := scheme.CreatePaymentPayload(context.Background(), r, x402.PaymentPayloadContext{})
			require.Error(t, err)
			assert.Contains(t, err.Error(), tc.want)
		})
	}
}

func TestFindDefaultAsset(t *testing.T) {
	scheme := NewUptoCasperScheme(newSigner(t))
	assert.Nil(t, scheme.FindDefaultAsset("nope", casper.CasperTestnetCAIP2))
}
