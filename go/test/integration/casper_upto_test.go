//go:build integration

// Package integration_test contains integration tests for the x402 Go SDK.
// This file exercises the Casper `upto` (Permit2 proxy) scheme against Casper
// testnet. It broadcasts a real settlement transaction and spends testnet
// csprUSD and CSPR, so it only runs when the keys below are provided.
//
// Required environment:
//
//	CASPER_UPTO_CLIENT_KEY       hex secret key of a payer holding csprUSD, with
//	                             the canonical Permit2 already approved on the token
//	CASPER_UPTO_FACILITATOR_KEY  hex secret key of a funded account (pays gas)
//	CASPER_UPTO_PAYTO            00-tagged 66-hex payee address
//
// Optional: CASPER_UPTO_CLIENT_KEY_ALGORITHM / CASPER_UPTO_FACILITATOR_KEY_ALGORITHM
// ("ed25519" default, or "secp256k1"), CASPER_UPTO_RPC_URL.
package integration_test

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"math/big"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	casperSDK "github.com/make-software/casper-go-sdk/v2/casper"
	caspertypes "github.com/make-software/casper-go-sdk/v2/types"
	"github.com/make-software/casper-go-sdk/v2/types/keypair"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	uptoclient "github.com/x402-foundation/x402/go/v2/mechanisms/casper/upto/client"
	uptofacilitator "github.com/x402-foundation/x402/go/v2/mechanisms/casper/upto/facilitator"
	casperSigners "github.com/x402-foundation/x402/go/v2/signers/casper"
	"github.com/x402-foundation/x402/go/v2/types"
)

const (
	casperUptoMaxAmount    = "100000"
	casperUptoSettleAmount = "1858"
)

func casperUptoRPCURL() string {
	if url := os.Getenv("CASPER_UPTO_RPC_URL"); url != "" {
		return url
	}
	return "https://node.testnet.casper.network/rpc"
}

// casperActiveVersion picks the highest enabled contract version. It mirrors
// chainstate.ActiveContractVersion, which internal/ keeps out of reach here.
func casperActiveVersion(pkg *caspertypes.ContractPackage) (caspertypes.ContractVersion, bool) {
	var latest caspertypes.ContractVersion
	found := false
	for _, version := range pkg.Versions {
		disabled := false
		for _, d := range pkg.DisabledVersions {
			if d == (caspertypes.ContractVersionKey{int(version.ProtocolVersionMajor), int(version.Version)}) {
				disabled = true
				break
			}
		}
		if disabled {
			continue
		}
		if !found || version.ProtocolVersionMajor > latest.ProtocolVersionMajor ||
			(version.ProtocolVersionMajor == latest.ProtocolVersionMajor && version.Version > latest.Version) {
			latest, found = version, true
		}
	}
	return latest, found
}

func TestCasperUptoActiveVersionSkipsDisabled(t *testing.T) {
	pkg := &caspertypes.ContractPackage{
		Versions: []caspertypes.ContractVersion{
			{ProtocolVersionMajor: 1, Version: 1},
			{ProtocolVersionMajor: 1, Version: 2},
		},
		DisabledVersions: []caspertypes.ContractVersionKey{{1, 2}},
	}
	active, ok := casperActiveVersion(pkg)
	require.True(t, ok)
	assert.Equal(t, uint32(1), uint32(active.Version))
	pkg.DisabledVersions = append(pkg.DisabledVersions, caspertypes.ContractVersionKey{1, 1})
	_, ok = casperActiveVersion(pkg)
	assert.False(t, ok)
}

// casperTokenBalance reads the CEP-18 balance of a 00-tagged 66-hex address
// from the csprUSD token's balances dictionary at the latest state root.
func casperTokenBalance(t *testing.T, ctx context.Context, rpcURL, tokenPackage, address string) *big.Int {
	t.Helper()
	client := casperSDK.NewRPCClient(casperSDK.NewRPCHandler(rpcURL, http.DefaultClient))
	block, err := client.GetLatestBlock(ctx)
	require.NoError(t, err)
	stateRoot := block.Block.StateRootHash.String()

	pkg, err := client.QueryGlobalStateByStateHash(ctx, &stateRoot, "hash-"+tokenPackage, []string{})
	require.NoError(t, err)
	require.NotNil(t, pkg.StoredValue.ContractPackage)
	active, ok := casperActiveVersion(pkg.StoredValue.ContractPackage)
	require.True(t, ok, "token package has no enabled version")
	contract, err := client.QueryGlobalStateByStateHash(ctx, &stateRoot, "hash-"+active.Hash.String(), []string{})
	require.NoError(t, err)
	require.NotNil(t, contract.StoredValue.Contract)
	named, err := contract.StoredValue.Contract.NamedKeys.Find("balances")
	require.NoError(t, err)
	require.NotNil(t, named.URef)

	raw, err := hex.DecodeString(address)
	require.NoError(t, err)
	item, err := client.GetDictionaryItem(ctx, &stateRoot, named.URef.String(), base64.StdEncoding.EncodeToString(raw))
	if err != nil {
		if strings.Contains(err.Error(), "value was not found in the global state") {
			return new(big.Int)
		}
		require.NoError(t, err)
	}
	value, err := item.StoredValue.CLValue.Value()
	require.NoError(t, err)
	require.NotNil(t, value.UI256)
	return value.UI256.Value()
}

func requireVerifyReason(t *testing.T, err error, reason string) {
	t.Helper()
	var verifyErr *x402.VerifyError
	require.ErrorAs(t, err, &verifyErr)
	assert.Equal(t, reason, verifyErr.InvalidReason, verifyErr.InvalidMessage)
}

func requireSettleReason(t *testing.T, err error, reason string) {
	t.Helper()
	var settleErr *x402.SettleError
	require.True(t, errors.As(err, &settleErr), "expected *x402.SettleError, got %v", err)
	assert.Equal(t, reason, settleErr.ErrorReason, settleErr.ErrorMessage)
}

// TestCasperUptoIntegration runs a full client-sign, facilitator-verify and
// facilitator-settle round trip on Casper testnet.
func TestCasperUptoIntegration(t *testing.T) {
	clientKey := os.Getenv("CASPER_UPTO_CLIENT_KEY")
	facilitatorKey := os.Getenv("CASPER_UPTO_FACILITATOR_KEY")
	payTo := strings.ToLower(os.Getenv("CASPER_UPTO_PAYTO"))
	if clientKey == "" || facilitatorKey == "" || payTo == "" {
		t.Skip("set CASPER_UPTO_CLIENT_KEY, CASPER_UPTO_FACILITATOR_KEY and CASPER_UPTO_PAYTO to run the Casper upto integration test")
	}

	network := casper.CasperTestnetCAIP2
	rpcURL := casperUptoRPCURL()
	asset := casper.CSPRUSDTestnetAsset

	clientSigner, err := casperSigners.NewClientSignerFromSecret(clientKey, os.Getenv("CASPER_UPTO_CLIENT_KEY_ALGORITHM"))
	require.NoError(t, err)
	facilitatorPrivateKey, err := casperSigners.NewPrivateKeyFromSecret(facilitatorKey, os.Getenv("CASPER_UPTO_FACILITATOR_KEY_ALGORITHM"))
	require.NoError(t, err)
	facilitatorSigner := casperSigners.NewFacilitatorSigner(casperSigners.FacilitatorSignerConfig{
		Keys:    map[string]keypair.PrivateKey{network: *facilitatorPrivateKey},
		RpcURLs: map[string]string{network: rpcURL},
	})

	clientScheme := uptoclient.NewUptoCasperScheme(clientSigner)
	facilitatorScheme := uptofacilitator.NewUptoCasperScheme(facilitatorSigner, nil)

	extra := facilitatorScheme.GetExtra(x402.Network(network))
	require.NotNil(t, extra, "facilitator signer reported no address")
	facilitatorAddress, _ := extra["facilitatorAddress"].(string)
	require.NotEmpty(t, facilitatorAddress)

	// The payer signs for the maximum; the server settles for less.
	signedRequirements := types.PaymentRequirements{
		Scheme:            casper.SchemeUpto,
		Network:           network,
		Asset:             asset,
		Amount:            casperUptoMaxAmount,
		PayTo:             payTo,
		MaxTimeoutSeconds: 300,
		Extra:             map[string]interface{}{"facilitatorAddress": facilitatorAddress},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancel()

	payload, err := clientScheme.CreatePaymentPayload(ctx, signedRequirements, x402.PaymentPayloadContext{})
	require.NoError(t, err)
	payload.Accepted = signedRequirements

	t.Run("verify then settle then replay", func(t *testing.T) {
		verified, err := facilitatorScheme.Verify(ctx, payload, signedRequirements, nil)
		require.NoError(t, err)
		require.True(t, verified.IsValid)

		before := casperTokenBalance(t, ctx, rpcURL, asset, payTo)

		settleRequirements := signedRequirements
		settleRequirements.Amount = casperUptoSettleAmount
		settled, err := facilitatorScheme.Settle(ctx, payload, settleRequirements, nil)
		require.NoError(t, err)
		require.True(t, settled.Success)
		assert.Equal(t, casperUptoSettleAmount, settled.Amount)
		assert.NotEmpty(t, settled.Transaction)
		t.Logf("settlement transaction: %s", settled.Transaction)

		after := casperTokenBalance(t, ctx, rpcURL, asset, payTo)
		assert.Equal(t, casperUptoSettleAmount, new(big.Int).Sub(after, before).String(), "payee balance delta")

		// The Permit2 nonce is now consumed on chain.
		_, err = facilitatorScheme.Verify(ctx, payload, signedRequirements, nil)
		requireVerifyReason(t, err, uptofacilitator.ErrPermit2InvalidNonce)

		// The dedupe entry lives until the authorization's deadline.
		_, err = facilitatorScheme.Settle(ctx, payload, settleRequirements, nil)
		requireSettleReason(t, err, uptofacilitator.ErrDuplicateSettlement)
	})

	t.Run("facilitator mismatch rejected before broadcast", func(t *testing.T) {
		// A fixed 00-tagged address that is neither the facilitator nor the payee.
		dummyFacilitator := "00" + strings.Repeat("ab", 32)
		r := signedRequirements
		r.Extra = map[string]interface{}{"facilitatorAddress": dummyFacilitator}
		otherPayload, err := clientScheme.CreatePaymentPayload(ctx, r, x402.PaymentPayloadContext{})
		require.NoError(t, err)
		otherPayload.Accepted = r

		requirements := r
		requirements.Amount = casperUptoSettleAmount
		_, err = facilitatorScheme.Settle(ctx, otherPayload, requirements, nil)
		requireSettleReason(t, err, uptofacilitator.ErrFacilitatorMismatch)
		var settleErr *x402.SettleError
		require.ErrorAs(t, err, &settleErr)
		assert.Empty(t, settleErr.Transaction, "nothing was broadcast")
	})
}
