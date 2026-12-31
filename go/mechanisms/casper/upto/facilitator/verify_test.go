package facilitator

import (
	"context"
	"encoding/hex"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	caspertypes "github.com/make-software/casper-go-sdk/v2/types"
	"github.com/make-software/casper-go-sdk/v2/types/keypair"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	uptoClient "github.com/x402-foundation/x402/go/v2/mechanisms/casper/upto/client"
	casperSigners "github.com/x402-foundation/x402/go/v2/signers/casper"
	"github.com/x402-foundation/x402/go/v2/types"
)

const (
	testNetwork           = casper.CasperTestnetCAIP2
	testAsset             = "0cb6f94834c60510d532b0ae077b18b4100874a4c867396d61c2b13c790ead52"
	testPayTo             = "0076d080b4e769f0b29c77fc6472d6e425710840c2f46a4506e5544d2ce34f43a3"
	testAmount            = "1000000"
	testPayerSecret       = "0101010101010101010101010101010101010101010101010101010101010101"
	testFacilitatorSecret = "0202020202020202020202020202020202020202020202020202020202020202"
	testRPCURL            = "http://rpc.invalid/rpc"
)

// fakeSigner mirrors the exact facilitator's mock but verifies signatures for
// real, so tampered payloads are rejected by the cryptography under test.
type fakeSigner struct {
	addresses         []string
	publicKeyHex      string
	networkErr        error
	speculativeRpcURL string
	capturedDeploy    *caspertypes.Deploy
	verifyCalls       int

	signedTx  *caspertypes.TransactionV1
	putCalls  int
	putErr    error
	waitCalls int
	waitErr   error
}

func (m *fakeSigner) GetNetworkConfig(_ context.Context, network string) (casper.NetworkConfig, error) {
	if m.networkErr != nil {
		return casper.NetworkConfig{}, m.networkErr
	}
	return casper.NetworkConfig{ChainName: casper.ChainNameFromNetwork(network), RPCURL: testRPCURL}, nil
}

func (m *fakeSigner) GetAddresses(_ context.Context, _ string) []string { return m.addresses }

func (m *fakeSigner) GetPublicKeyHex(_ context.Context, _ string) (string, error) {
	return m.publicKeyHex, nil
}

func (m *fakeSigner) VerifyEIP712Signature(digest [32]byte, sig [65]byte, publicKey string) (bool, error) {
	m.verifyCalls++
	pk, err := keypair.NewPublicKey(publicKey)
	if err != nil {
		return false, err
	}
	if err := pk.VerifySignature(digest[:], sig[:]); err != nil {
		return false, err
	}
	return true, nil
}

func (m *fakeSigner) SignTransaction(tx *caspertypes.TransactionV1, _ string) error {
	m.signedTx = tx
	return nil
}

func (m *fakeSigner) SignDeploy(deploy *caspertypes.Deploy, _ string) error {
	m.capturedDeploy = deploy
	return nil
}

func (m *fakeSigner) GetSpeculativeRpcUrl(string) string { return m.speculativeRpcURL }

func (m *fakeSigner) PutTransaction(_ context.Context, _ string, tx caspertypes.TransactionV1) (string, error) {
	m.putCalls++
	if m.putErr != nil {
		return "", m.putErr
	}
	return tx.Hash.String(), nil
}

func (m *fakeSigner) WaitForTransaction(context.Context, string, string) error {
	m.waitCalls++
	return m.waitErr
}

type chainReaderCall struct {
	rpcURL    string
	contracts casper.UptoContracts
	asset     string
	owner     [33]byte
	nonce     *big.Int
}

type fixture struct {
	signer       *fakeSigner
	scheme       *UptoCasperScheme
	payload      types.PaymentPayload
	requirements types.PaymentRequirements
	view         chainView
	viewErr      error
	readerCalls  []chainReaderCall
	facilitator  string
	payerAddress string
}

func facilitatorKey(t *testing.T) keypair.PrivateKey {
	t.Helper()
	k, err := casperSigners.NewPrivateKeyFromSecret(testFacilitatorSecret, "ed25519")
	require.NoError(t, err)
	return *k
}

func newFixture(t *testing.T, algo, secret string) *fixture {
	t.Helper()
	fk := facilitatorKey(t)
	facilitator := "00" + fk.PublicKey().AccountHash().ToHex()

	requirements := types.PaymentRequirements{
		Scheme:            casper.SchemeUpto,
		Network:           testNetwork,
		Asset:             testAsset,
		Amount:            testAmount,
		PayTo:             testPayTo,
		MaxTimeoutSeconds: 300,
		Extra:             map[string]interface{}{"facilitatorAddress": facilitator},
	}
	client, err := casperSigners.NewClientSignerFromSecret(secret, algo)
	require.NoError(t, err)
	payload, err := uptoClient.NewUptoCasperScheme(client).CreatePaymentPayload(context.Background(), requirements, x402.PaymentPayloadContext{})
	require.NoError(t, err)
	payload.Accepted = requirements

	f := &fixture{
		signer: &fakeSigner{
			addresses:    []string{facilitator},
			publicKeyHex: fk.PublicKey().ToHex(),
		},
		payload:      payload,
		requirements: requirements,
		facilitator:  facilitator,
		payerAddress: client.AccountAddress(),
	}
	amount, _ := new(big.Int).SetString(testAmount, 10)
	f.view = chainView{
		ChainTime: uint64(time.Now().Unix()),
		Allowance: new(big.Int).Set(amount),
		Balance:   new(big.Int).Set(amount),
	}
	f.scheme = NewUptoCasperScheme(f.signer, nil)
	f.scheme.chainReader = func(_ context.Context, rpcURL string, contracts casper.UptoContracts, asset string, owner [33]byte, nonce *big.Int) (chainView, error) {
		f.readerCalls = append(f.readerCalls, chainReaderCall{rpcURL, contracts, asset, owner, nonce})
		return f.view, f.viewErr
	}
	return f
}

func newEd25519Fixture(t *testing.T) *fixture {
	return newFixture(t, "ed25519", testPayerSecret)
}

func (f *fixture) auth() map[string]interface{} {
	return f.payload.Payload["permit2Authorization"].(map[string]interface{})
}

func (f *fixture) witness() map[string]interface{} {
	return f.auth()["witness"].(map[string]interface{})
}

func (f *fixture) permitted() map[string]interface{} {
	return f.auth()["permitted"].(map[string]interface{})
}

func (f *fixture) u64(t *testing.T, value string) uint64 {
	t.Helper()
	v, err := strconv.ParseUint(value, 10, 64)
	require.NoError(t, err)
	return v
}

func requireReason(t *testing.T, err error, reason string) *x402.VerifyError {
	t.Helper()
	var verifyErr *x402.VerifyError
	require.ErrorAs(t, err, &verifyErr)
	assert.Equal(t, reason, verifyErr.InvalidReason, verifyErr.InvalidMessage)
	return verifyErr
}

func TestScheme_Identity(t *testing.T) {
	f := newEd25519Fixture(t)
	assert.Equal(t, "upto", f.scheme.Scheme())
	assert.Equal(t, "casper:*", f.scheme.CaipFamily())
	assert.Equal(t, f.signer.addresses, f.scheme.GetSigners(testNetwork), "signers are reported raw, like exact")
	assert.Equal(t, map[string]interface{}{"facilitatorAddress": f.facilitator}, f.scheme.GetExtra(testNetwork))
	assert.Nil(t, f.scheme.GetExtra("casper:casper"), "no extra on networks without an upto deployment")

	f.signer.addresses = nil
	assert.Nil(t, f.scheme.GetExtra(testNetwork))
}

// The production FacilitatorSigner reports bare 64-hex account hashes; the
// scheme advertises and matches them as 00-tagged addresses.
func TestScheme_NormalizesBareAccountHashes(t *testing.T) {
	f := newEd25519Fixture(t)
	f.signer.addresses = []string{strings.ToUpper(f.facilitator[2:])}
	assert.Equal(t, map[string]interface{}{"facilitatorAddress": f.facilitator}, f.scheme.GetExtra(testNetwork))
	assert.Equal(t, f.signer.addresses, f.scheme.GetSigners(testNetwork))

	resp, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.True(t, resp.IsValid)
}

func TestVerify_Valid(t *testing.T) {
	f := newEd25519Fixture(t)
	resp, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.True(t, resp.IsValid)
	assert.Equal(t, f.payerAddress, resp.Payer)
	assert.Equal(t, 1, f.signer.verifyCalls)
	assert.Nil(t, f.signer.capturedDeploy, "no speculative exec without a speculative RPC URL")

	require.Len(t, f.readerCalls, 1)
	call := f.readerCalls[0]
	assert.Equal(t, testRPCURL, call.rpcURL)
	contracts, err := casper.GetUptoContracts(testNetwork)
	require.NoError(t, err)
	assert.Equal(t, contracts, call.contracts)
	assert.Equal(t, testAsset, call.asset)
	assert.Equal(t, f.payerAddress, hex.EncodeToString(call.owner[:]))
	assert.Equal(t, f.auth()["nonce"], call.nonce.String())
}

func TestVerify_ValidSecp256k1(t *testing.T) {
	f := newFixture(t, "secp256k1", strings.Repeat("11", 32))
	resp, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
	require.NoError(t, err)
	assert.True(t, resp.IsValid)
	assert.Equal(t, f.payerAddress, resp.Payer)
}

func TestVerify_ReturnsVerifiedFields(t *testing.T) {
	f := newEd25519Fixture(t)
	v, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseVerify)
	require.NoError(t, err)

	auth := f.auth()
	assert.Equal(t, f.payerAddress, v.payer)
	assert.Equal(t, testNetwork, v.network)
	assert.Equal(t, testRPCURL, v.networkConfig.RPCURL)
	assert.Equal(t, testAmount, v.transferAmount.String())
	assert.Equal(t, testAmount, v.permittedAmount.String())
	assert.Equal(t, auth["nonce"], v.nonce.String())
	assert.Equal(t, f.u64(t, auth["deadline"].(string)), v.deadline)
	assert.Equal(t, f.u64(t, f.witness()["validAfter"].(string)), v.validAfter)
	assert.Equal(t, f.payerAddress, hex.EncodeToString(v.from[:]))
	assert.Equal(t, "01"+testAsset, hex.EncodeToString(v.token[:]))
	assert.Equal(t, testPayTo, hex.EncodeToString(v.to[:]))
	assert.Equal(t, f.facilitator, hex.EncodeToString(v.facilitator[:]))
	assert.Equal(t, f.payload.Payload["signature"], hex.EncodeToString(v.signature[:]))
	assert.Equal(t, f.payload.Payload["publicKey"], v.publicKey.ToHex())
	assert.Equal(t, auth["nonce"], v.payload.Permit2Authorization.Nonce)
}

func TestVerify_Rejects(t *testing.T) {
	otherKey, err := casperSigners.NewClientSignerFromSecret(strings.Repeat("03", 32), "ed25519")
	require.NoError(t, err)

	tests := []struct {
		name   string
		change func(*testing.T, *fixture)
		reason string
	}{
		// 1. Scheme, network, parsing.
		{"accepted scheme is not upto", func(_ *testing.T, f *fixture) { f.payload.Accepted.Scheme = "exact" }, ErrUnsupportedScheme},
		{"accepted network differs", func(_ *testing.T, f *fixture) { f.payload.Accepted.Network = casper.CasperMainnetCAIP2 }, ErrInvalidNetwork},
		{"upto not deployed on network", func(_ *testing.T, f *fixture) {
			f.payload.Accepted.Network = casper.CasperMainnetCAIP2
			f.requirements.Network = casper.CasperMainnetCAIP2
		}, ErrInvalidNetwork},
		{"signer lacks network", func(_ *testing.T, f *fixture) { f.signer.networkErr = errors.New("not configured") }, ErrInvalidNetwork},
		{"missing payload field", func(_ *testing.T, f *fixture) { delete(f.payload.Payload, "signature") }, ErrInvalidPayload},
		{"payer is a contract address", func(_ *testing.T, f *fixture) { f.auth()["from"] = "01" + f.payerAddress[2:] }, ErrInvalidPayload},
		{"uppercase address", func(_ *testing.T, f *fixture) { f.witness()["to"] = strings.ToUpper(testPayTo) }, ErrInvalidPayload},
		{"short address", func(_ *testing.T, f *fixture) { f.auth()["spender"] = "01abcd" }, ErrInvalidPayload},
		{"amount with leading zero", func(_ *testing.T, f *fixture) { f.permitted()["amount"] = "0" + testAmount }, ErrInvalidPayload},
		{"amount above u256", func(_ *testing.T, f *fixture) {
			f.permitted()["amount"] = new(big.Int).Lsh(big.NewInt(1), 256).String()
		}, ErrInvalidPayload},
		{"negative validAfter", func(_ *testing.T, f *fixture) { f.witness()["validAfter"] = "-1" }, ErrInvalidPayload},
		// 2. Bindings.
		{"token is not 01 + asset", func(_ *testing.T, f *fixture) { f.permitted()["token"] = "01" + strings.Repeat("ab", 32) }, ErrPermit2TokenMismatch},
		{"token has account tag", func(_ *testing.T, f *fixture) { f.permitted()["token"] = "00" + testAsset }, ErrPermit2TokenMismatch},
		{"witness.to is not payTo", func(_ *testing.T, f *fixture) { f.witness()["to"] = "00" + strings.Repeat("ab", 32) }, ErrPermit2RecipientMismatch},
		{"witness.facilitator is not extra.facilitatorAddress", func(_ *testing.T, f *fixture) {
			f.requirements.Extra["facilitatorAddress"] = "00" + strings.Repeat("ab", 32)
		}, ErrFacilitatorMismatch},
		{"extra.facilitatorAddress missing", func(_ *testing.T, f *fixture) { f.requirements.Extra = nil }, ErrFacilitatorMismatch},
		{"witness.facilitator not a signer address", func(_ *testing.T, f *fixture) {
			f.signer.addresses = []string{"00" + strings.Repeat("ab", 32)}
		}, ErrFacilitatorMismatch},
		{"spender is another contract", func(_ *testing.T, f *fixture) { f.auth()["spender"] = "01" + strings.Repeat("ab", 32) }, ErrPermit2InvalidSpender},
		{"spender is the proxy with account tag", func(_ *testing.T, f *fixture) {
			f.auth()["spender"] = "00" + f.auth()["spender"].(string)[2:]
		}, ErrPermit2InvalidSpender},
		{"self payment", func(_ *testing.T, f *fixture) {
			f.requirements.PayTo = f.payerAddress
			f.witness()["to"] = f.payerAddress
		}, ErrSelfPayment},
		// 3. Signature.
		{"tampered permitted.amount", func(_ *testing.T, f *fixture) { f.permitted()["amount"] = "999999" }, ErrPermit2InvalidSignature},
		{"tampered nonce", func(_ *testing.T, f *fixture) { f.auth()["nonce"] = "7" }, ErrPermit2InvalidSignature},
		{"public key of another account", func(_ *testing.T, f *fixture) { f.payload.Payload["publicKey"] = otherKey.PublicKey() }, ErrPermit2InvalidSignature},
		{"from is not the public key's account", func(_ *testing.T, f *fixture) {
			f.auth()["from"] = otherKey.AccountAddress()
		}, ErrPermit2InvalidSignature},
		{"signature tag disagrees", func(_ *testing.T, f *fixture) {
			f.payload.Payload["signature"] = "02" + f.payload.Payload["signature"].(string)[2:]
		}, ErrPermit2InvalidSignature},
		{"signature not hex", func(_ *testing.T, f *fixture) { f.payload.Payload["signature"] = "zz" }, ErrPermit2InvalidSignature},
		{"signature truncated", func(_ *testing.T, f *fixture) {
			f.payload.Payload["signature"] = f.payload.Payload["signature"].(string)[:128]
		}, ErrPermit2InvalidSignature},
		{"public key malformed", func(_ *testing.T, f *fixture) { f.payload.Payload["publicKey"] = "01abcd" }, ErrPermit2InvalidSignature},
		// 4. Amount.
		{"requirements amount differs", func(_ *testing.T, f *fixture) { f.requirements.Amount = "999999" }, ErrPermit2AmountMismatch},
		{"requirements amount malformed", func(_ *testing.T, f *fixture) { f.requirements.Amount = "1e6" }, ErrPermit2AmountMismatch},
		// 5–9. Chain state.
		{"chain time before validAfter", func(t *testing.T, f *fixture) {
			f.view.ChainTime = f.u64(t, f.witness()["validAfter"].(string)) - 1
		}, ErrPermit2NotYetValid},
		{"chain time after deadline", func(t *testing.T, f *fixture) {
			f.view.ChainTime = f.u64(t, f.auth()["deadline"].(string)) + 1
		}, ErrPermit2DeadlineExpired},
		{"deadline leaves under eight seconds", func(t *testing.T, f *fixture) {
			f.view.ChainTime = f.u64(t, f.auth()["deadline"].(string)) - 7
		}, ErrInvalidDeadline},
		{"deadline beyond maxTimeoutSeconds plus skew", func(_ *testing.T, f *fixture) { f.requirements.MaxTimeoutSeconds = 10 }, ErrInvalidDeadline},
		{"nonce used", func(_ *testing.T, f *fixture) { f.view.NonceUsed = true }, ErrPermit2InvalidNonce},
		{"permit2 paused", func(_ *testing.T, f *fixture) { f.view.Paused = true }, ErrPermit2Paused},
		{"used nonce outranks paused", func(_ *testing.T, f *fixture) { f.view.NonceUsed, f.view.Paused = true, true }, ErrPermit2InvalidNonce},
		{"paused outranks allowance", func(_ *testing.T, f *fixture) {
			f.view.Paused = true
			f.view.Allowance = big.NewInt(0)
		}, ErrPermit2Paused},
		{"allowance one below", func(_ *testing.T, f *fixture) { f.view.Allowance.Sub(f.view.Allowance, big.NewInt(1)) }, ErrPermit2AllowanceRequired},
		{"balance one below", func(_ *testing.T, f *fixture) { f.view.Balance.Sub(f.view.Balance, big.NewInt(1)) }, ErrInsufficientFunds},
		{"chain read fails", func(_ *testing.T, f *fixture) { f.viewErr = errors.New("rpc down") }, ErrPreflightFailed},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			f := newEd25519Fixture(t)
			test.change(t, f)
			resp, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
			assert.Nil(t, resp)
			requireReason(t, err, test.reason)
		})
	}
}

func TestVerify_DeadlineWindowBoundaries(t *testing.T) {
	t.Run("exactly eight seconds left", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.view.ChainTime = f.u64(t, f.auth()["deadline"].(string)) - 8
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		require.NoError(t, err)
	})
	t.Run("deadline at maxTimeoutSeconds plus skew", func(t *testing.T) {
		f := newEd25519Fixture(t)
		deadline := f.u64(t, f.auth()["deadline"].(string))
		f.view.ChainTime = deadline - 300 - 60
		f.witness()["validAfter"] = "0" // keep chain time past validAfter; re-signed below
		f = resign(t, f)
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		require.NoError(t, err)
		f.view.ChainTime--
		_, err = f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		requireReason(t, err, ErrInvalidDeadline)
	})
	t.Run("custom skew", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.requirements.MaxTimeoutSeconds = 10
		f.scheme.config.DeadlineSkewSeconds = 600
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		require.NoError(t, err)
	})
}

// resign re-signs the fixture's (possibly edited) authorization with the payer key.
func resign(t *testing.T, f *fixture) *fixture {
	t.Helper()
	p, err := casper.UptoPayloadFromMap(f.payload.Payload)
	require.NoError(t, err)
	client, err := casperSigners.NewClientSignerFromSecret(testPayerSecret, "ed25519")
	require.NoError(t, err)
	contracts, err := casper.GetUptoContracts(testNetwork)
	require.NoError(t, err)
	permit2, err := casper.DecodeContractPackageHash(contracts.Permit2Package)
	require.NoError(t, err)
	digest, err := casper.UptoPermit2Digest(testNetwork, permit2, p.Permit2Authorization)
	require.NoError(t, err)
	sig, err := client.SignEIP712(digest)
	require.NoError(t, err)
	p.Signature = hex.EncodeToString(sig[:])
	f.payload.Payload = p.ToMap()
	return f
}

// Review Focus 4: a secp256k1 signature with s replaced by n-s still verifies
// mathematically but is non-canonical, and must be rejected.
func TestVerify_RejectsHighSSecp256k1(t *testing.T) {
	f := newFixture(t, "secp256k1", strings.Repeat("11", 32))
	sig, err := hex.DecodeString(f.payload.Payload["signature"].(string))
	require.NoError(t, err)
	n, _ := new(big.Int).SetString("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141", 16)
	s := new(big.Int).SetBytes(sig[33:])
	highS := new(big.Int).Sub(n, s).FillBytes(make([]byte, 32))
	f.payload.Payload["signature"] = hex.EncodeToString(append(sig[:33:33], highS...))

	_, err = f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
	requireReason(t, err, ErrPermit2InvalidSignature)
	assert.Empty(t, f.readerCalls)
}

// Review Focus 5: unparseable numbers fail with invalid_payload before any chain read.
func TestVerify_RejectsUnparseableNumbersBeforeChainRead(t *testing.T) {
	for _, test := range []struct{ field, value string }{
		{"deadline", "18446744073709551616"},
		{"nonce", "0x07"},
	} {
		t.Run(test.field, func(t *testing.T) {
			f := newEd25519Fixture(t)
			f.auth()[test.field] = test.value
			_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
			requireReason(t, err, ErrInvalidPayload)
			assert.Empty(t, f.readerCalls)
			assert.Zero(t, f.signer.verifyCalls)
		})
	}
}

func TestVerify_PayerOnErrors(t *testing.T) {
	f := newEd25519Fixture(t)
	f.payload.Accepted.Scheme = "exact"
	_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
	assert.Empty(t, requireReason(t, err, ErrUnsupportedScheme).Payer)

	f = newEd25519Fixture(t)
	f.view.NonceUsed = true
	_, err = f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
	assert.Equal(t, f.payerAddress, requireReason(t, err, ErrPermit2InvalidNonce).Payer)
}

func TestVerifySettlePhase(t *testing.T) {
	t.Run("partial settlement checks the settlement amount", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.requirements.Amount = "1858"
		f.view.Allowance = big.NewInt(1858)
		f.view.Balance = big.NewInt(1858)
		v, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseSettle)
		require.NoError(t, err)
		assert.Equal(t, "1858", v.transferAmount.String())
		assert.Equal(t, testAmount, v.permittedAmount.String())
	})
	t.Run("full settlement", func(t *testing.T) {
		f := newEd25519Fixture(t)
		v, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseSettle)
		require.NoError(t, err)
		assert.Equal(t, testAmount, v.transferAmount.String())
	})
	t.Run("settlement exceeds permitted", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.requirements.Amount = "1000001"
		_, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseSettle)
		requireReason(t, err, ErrSettlementExceedsAmount)
		assert.Empty(t, f.readerCalls)
	})
	t.Run("settlement amount malformed", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.requirements.Amount = "-1"
		_, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseSettle)
		requireReason(t, err, ErrInvalidPayload)
	})
	t.Run("allowance below settlement amount", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.requirements.Amount = "1858"
		f.view.Allowance = big.NewInt(1857)
		_, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseSettle)
		requireReason(t, err, ErrPermit2AllowanceRequired)
	})
	zeroSettle := func(t *testing.T) *fixture {
		f := newEd25519Fixture(t)
		f.requirements.Amount = "0"
		return f
	}
	t.Run("zero settlement skips every chain check", func(t *testing.T) {
		f := zeroSettle(t)
		f.view.Allowance = big.NewInt(0)
		f.view.Balance = big.NewInt(0)
		f.signer.speculativeRpcURL = "http://127.0.0.1:1/rpc"
		v, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseSettle)
		require.NoError(t, err)
		assert.Equal(t, 0, v.transferAmount.Sign())
		assert.Empty(t, f.readerCalls)
		assert.Nil(t, f.signer.capturedDeploy)
	})
	t.Run("zero settlement ignores a paused Permit2", func(t *testing.T) {
		f := zeroSettle(t)
		f.view.Paused = true
		_, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseSettle)
		require.NoError(t, err)
	})

	accepted := []struct {
		name   string
		change func(*testing.T, *fixture)
	}{
		{"a used nonce", func(_ *testing.T, f *fixture) { f.view.NonceUsed = true }},
		{"chain time after deadline", func(t *testing.T, f *fixture) {
			f.view.ChainTime = f.u64(t, f.auth()["deadline"].(string)) + 1
		}},
		{"chain time before validAfter", func(t *testing.T, f *fixture) {
			f.view.ChainTime = f.u64(t, f.witness()["validAfter"].(string)) - 1
		}},
		{"a deadline beyond maxTimeoutSeconds plus skew", func(_ *testing.T, f *fixture) { f.requirements.MaxTimeoutSeconds = 10 }},
		{"a failing chain read", func(_ *testing.T, f *fixture) { f.viewErr = errors.New("rpc down") }},
	}
	for _, test := range accepted {
		t.Run("zero settlement accepts "+test.name, func(t *testing.T) {
			f := zeroSettle(t)
			test.change(t, f)
			_, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseSettle)
			require.NoError(t, err)
			assert.Empty(t, f.readerCalls)
		})
	}

	rejected := []struct {
		name   string
		change func(*fixture)
		reason string
	}{
		{"a bad signature", func(f *fixture) { f.auth()["nonce"] = "7" }, ErrPermit2InvalidSignature},
		{"a witness.facilitator mismatch", func(f *fixture) {
			f.requirements.Extra = map[string]interface{}{"facilitatorAddress": "00" + strings.Repeat("ab", 32)}
		}, ErrFacilitatorMismatch},
		{"a wrong payTo", func(f *fixture) { f.requirements.PayTo = "00" + strings.Repeat("ab", 32) }, ErrPermit2RecipientMismatch},
	}
	for _, test := range rejected {
		t.Run("zero settlement still rejects "+test.name, func(t *testing.T) {
			f := zeroSettle(t)
			test.change(f)
			_, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseSettle)
			requireReason(t, err, test.reason)
			assert.Empty(t, f.readerCalls)
		})
	}
}

// A verify of an authorization for 0 is not a zero settlement: it still reads
// chain state and checks the time window and nonce.
func TestVerify_ZeroAuthorization(t *testing.T) {
	zeroAuthorization := func(t *testing.T) *fixture {
		f := newEd25519Fixture(t)
		f.permitted()["amount"] = "0"
		f.requirements.Amount = "0"
		f.payload.Accepted.Amount = "0"
		return resign(t, f)
	}
	t.Run("reads chain state and skips pause, allowance and balance", func(t *testing.T) {
		f := zeroAuthorization(t)
		f.view.Paused = true
		f.view.Allowance = big.NewInt(0)
		f.view.Balance = big.NewInt(0)
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		require.NoError(t, err)
		assert.Len(t, f.readerCalls, 1)
	})
	tests := []struct {
		name   string
		change func(*testing.T, *fixture)
		reason string
	}{
		{"a used nonce", func(_ *testing.T, f *fixture) { f.view.NonceUsed = true }, ErrPermit2InvalidNonce},
		{"chain time after deadline", func(t *testing.T, f *fixture) {
			f.view.ChainTime = f.u64(t, f.auth()["deadline"].(string)) + 1
		}, ErrPermit2DeadlineExpired},
		{"a failing chain read", func(_ *testing.T, f *fixture) { f.viewErr = errors.New("rpc down") }, ErrPreflightFailed},
	}
	for _, test := range tests {
		t.Run("still rejects "+test.name, func(t *testing.T) {
			f := zeroAuthorization(t)
			test.change(t, f)
			_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
			requireReason(t, err, test.reason)
		})
	}
}

func speculativeServer(t *testing.T, errorMessage string, effects string) *httptest.Server {
	t.Helper()
	errJSON := "null"
	if errorMessage != "" {
		errJSON = `"` + errorMessage + `"`
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":"1","result":{"api_version":"2.0.0","execution_result":{` +
			`"block_hash":"` + strings.Repeat("00", 32) + `","limit":"0","consumed":"0","transfers":[],` +
			`"effects":` + effects + `,"messages":[],"error":` + errJSON + `}}}`))
	}))
	t.Cleanup(server.Close)
	return server
}

const someEffects = `[{"key":"hash-0000000000000000000000000000000000000000000000000000000000000000","kind":"Identity"}]`

func TestVerify_SimulateSettle(t *testing.T) {
	t.Run("success builds a proxy settle deploy", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.speculativeRpcURL = speculativeServer(t, "", someEffects).URL
		resp, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		require.NoError(t, err)
		assert.True(t, resp.IsValid)

		deploy := f.signer.capturedDeploy
		require.NotNil(t, deploy)
		assert.Equal(t, "casper-test", deploy.Header.ChainName)
		assert.Equal(t, f.signer.publicKeyHex, deploy.Header.Account.ToHex())
		stored := deploy.Session.StoredVersionedContractByHash
		require.NotNil(t, stored)
		contracts, err := casper.GetUptoContracts(testNetwork)
		require.NoError(t, err)
		assert.Equal(t, contracts.ProxyPackage, stored.Hash.ToHex())
		assert.Equal(t, "settle", stored.EntryPoint)
		settlement, err := stored.Args.Find("settlement_amount")
		require.NoError(t, err)
		value, err := settlement.Value()
		require.NoError(t, err)
		assert.Equal(t, testAmount, value.UI256.Value().String())

		paymentArg, err := deploy.Payment.ModuleBytes.Args.Find("amount")
		require.NoError(t, err)
		payment, err := paymentArg.Value()
		require.NoError(t, err)
		assert.Equal(t, strconv.FormatUint(defaultUptoPaymentMotes, 10), payment.UI512.Value().String())
	})
	t.Run("simulates the settlement amount at settle", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.speculativeRpcURL = speculativeServer(t, "", someEffects).URL
		f.requirements.Amount = "1858"
		motes := uint64(7_000_000_000)
		f.scheme.config.LimitedPaymentMotes = &motes
		_, err := f.scheme.verify(context.Background(), f.payload, f.requirements, phaseSettle)
		require.NoError(t, err)
		settlement, err := f.signer.capturedDeploy.Session.StoredVersionedContractByHash.Args.Find("settlement_amount")
		require.NoError(t, err)
		value, err := settlement.Value()
		require.NoError(t, err)
		assert.Equal(t, "1858", value.UI256.Value().String())
		paymentArg, err := f.signer.capturedDeploy.Payment.ModuleBytes.Args.Find("amount")
		require.NoError(t, err)
		payment, err := paymentArg.Value()
		require.NoError(t, err)
		assert.Equal(t, "7000000000", payment.UI512.Value().String())
		assert.Equal(t, 16*time.Second, time.Duration(f.signer.capturedDeploy.Header.TTL), "simulation deploy is short-lived")
	})
	t.Run("revert maps to its reason", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.speculativeRpcURL = speculativeServer(t, "User error: 40503", "[]").URL
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		requireReason(t, err, ErrPermit2InvalidNonce)
	})
	t.Run("paused Permit2", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.speculativeRpcURL = speculativeServer(t, "User error: 21001", "[]").URL
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		requireReason(t, err, ErrPermit2Paused)
	})
	t.Run("other execution error", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.speculativeRpcURL = speculativeServer(t, "Out of gas error", "[]").URL
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		requireReason(t, err, ErrPermit2SimulationFailed)
	})
	t.Run("unlisted user error", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.speculativeRpcURL = speculativeServer(t, "User error: 12345", "[]").URL
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		requireReason(t, err, ErrPermit2SimulationFailed)
	})
	t.Run("no effects", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.speculativeRpcURL = speculativeServer(t, "", "[]").URL
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		requireReason(t, err, ErrPermit2SimulationFailed)
	})
	t.Run("endpoint unreachable", func(t *testing.T) {
		f := newEd25519Fixture(t)
		f.signer.speculativeRpcURL = "http://127.0.0.1:1/rpc"
		_, err := f.scheme.Verify(context.Background(), f.payload, f.requirements, nil)
		requireReason(t, err, ErrPermit2SimulationFailed)
		assert.NotNil(t, f.signer.capturedDeploy)
	})
}
