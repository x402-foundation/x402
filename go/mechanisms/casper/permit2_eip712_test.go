package casper_test

import (
	"bytes"
	"encoding/hex"
	"math/big"
	"testing"

	eip712 "github.com/casper-ecosystem/casper-eip-712/go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	casperSigner "github.com/x402-foundation/x402/go/v2/signers/casper"
)

const (
	goldenNetwork = "casper:casper-test"
	goldenDigest  = "b6bad959ddbf464b12434bacd0c2edc30c4282d2f352a14fb9b12ae803ff48bd"
)

func goldenPermit2Package() [32]byte {
	var p [32]byte
	copy(p[:], bytes.Repeat([]byte{0x33}, 32))
	return p
}

func goldenAuth() casper.UptoPermit2Authorization {
	tagged := func(tag string, b byte) string {
		return tag + hex.EncodeToString(bytes.Repeat([]byte{b}, 32))
	}
	return casper.UptoPermit2Authorization{
		From:      tagged("00", 0x77),
		Permitted: casper.UptoTokenPermissions{Token: tagged("01", 0x11), Amount: "500"},
		Spender:   tagged("01", 0x44),
		Nonce:     "7",
		Deadline:  "1000",
		Witness: casper.UptoWitness{
			To:          tagged("00", 0x55),
			Facilitator: tagged("00", 0x66),
			ValidAfter:  "900",
		},
	}
}

func goldenAddr(t *testing.T, tag string, b byte) eip712.Address {
	t.Helper()
	a, err := eip712.NewAddressFromHex("0x" + tag + hex.EncodeToString(bytes.Repeat([]byte{b}, 32)))
	require.NoError(t, err)
	return a
}

func goldenWitnessMsg(t *testing.T) map[string]interface{} {
	return map[string]interface{}{
		"to":          goldenAddr(t, "00", 0x55),
		"facilitator": goldenAddr(t, "00", 0x66),
		"validAfter":  big.NewInt(900),
	}
}

func TestUptoPermit2TypeHash(t *testing.T) {
	ts, err := eip712.BuildCanonicalTypeString("PermitWitnessTransferFrom", casper.UptoPermit2Types)
	require.NoError(t, err)
	assert.Equal(t, "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,Witness witness)TokenPermissions(address token,uint256 amount)Witness(address to,address facilitator,uint256 validAfter)", ts)
	h := eip712.ComputeTypeHash(ts)
	assert.Equal(t, "51dff6974ad4388c499e7fcfe838d2bd767162553a144098ce20ea661d70c2ee", hex.EncodeToString(h[:]))

	wts, err := eip712.BuildCanonicalTypeString("Witness", casper.UptoPermit2Types)
	require.NoError(t, err)
	wh := eip712.ComputeTypeHash(wts)
	assert.Equal(t, "d4171c445a74218b01d4fd8af34ff1106580ea1e36ff837e64484bfaa2253b75", hex.EncodeToString(wh[:]))
}

func TestUptoPermit2WitnessHash(t *testing.T) {
	h, err := eip712.HashStruct("Witness", casper.UptoPermit2Types, goldenWitnessMsg(t))
	require.NoError(t, err)
	assert.Equal(t, "6790d321a629f19074b1be4cf6c0aff3766d2bf073182613d014f4bcbdf5f420", hex.EncodeToString(h[:]))
}

func TestUptoPermit2StructHash(t *testing.T) {
	msg := map[string]interface{}{
		"permitted": map[string]interface{}{
			"token":  goldenAddr(t, "01", 0x11),
			"amount": big.NewInt(500),
		},
		"spender":  goldenAddr(t, "01", 0x44),
		"nonce":    big.NewInt(7),
		"deadline": big.NewInt(1000),
		"witness":  goldenWitnessMsg(t),
	}
	h, err := eip712.HashStruct("PermitWitnessTransferFrom", casper.UptoPermit2Types, msg)
	require.NoError(t, err)
	assert.Equal(t, "f5cad14e4e8ceadccbdbdb21f495f8f9ae1701a8266cf71c72338fff424ed09c", hex.EncodeToString(h[:]))
}

func TestUptoPermit2Digest_GoldenVector(t *testing.T) {
	d, err := casper.UptoPermit2Digest(goldenNetwork, goldenPermit2Package(), goldenAuth())
	require.NoError(t, err)
	assert.Equal(t, goldenDigest, hex.EncodeToString(d[:]))
}

func TestUptoPermit2Digest_IgnoresFrom(t *testing.T) {
	a := goldenAuth()
	a.From = "00" + hex.EncodeToString(bytes.Repeat([]byte{0x99}, 32))
	d, err := casper.UptoPermit2Digest(goldenNetwork, goldenPermit2Package(), a)
	require.NoError(t, err)
	assert.Equal(t, goldenDigest, hex.EncodeToString(d[:]))
}

func TestUptoPermit2Digest_SignatureVectors(t *testing.T) {
	d, err := casper.UptoPermit2Digest(goldenNetwork, goldenPermit2Package(), goldenAuth())
	require.NoError(t, err)

	vectors := []struct{ name, pub, sig string }{
		{
			"ed25519",
			"018a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c",
			"015868837539215813bc699ebecc22dd1322af548e8c02920680324b5fbb77f544" +
				"be1fd084ac823db6390e40b7c13a5bfc809cb243b322c01fcb2fec0a00728707",
		},
		{
			"secp256k1",
			"02031b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f",
			"027dbca1dcd78e78c433524ccf27302b243be01e4a53892472d50a1f8f19a1d99f" +
				"111e95b2b8ea629713d4132b212829bc625134f8da23b9d12901dc6a5dcaca1b",
		},
	}
	signer := &casperSigner.FacilitatorSigner{}
	for _, v := range vectors {
		t.Run(v.name, func(t *testing.T) {
			raw, err := hex.DecodeString(v.sig)
			require.NoError(t, err)
			require.Len(t, raw, 65)
			var sig [65]byte
			copy(sig[:], raw)
			ok, err := signer.VerifyEIP712Signature(d, sig, v.pub)
			require.NoError(t, err)
			assert.True(t, ok)

			// A different digest must not verify.
			other := d
			other[0] ^= 0xff
			ok, err = signer.VerifyEIP712Signature(other, sig, v.pub)
			assert.False(t, ok)
			assert.Error(t, err)
		})
	}
}

func TestUptoPermit2Digest_DeadlineOverflow(t *testing.T) {
	a := goldenAuth()
	a.Deadline = "18446744073709551616"
	_, err := casper.UptoPermit2Digest(goldenNetwork, goldenPermit2Package(), a)
	require.Error(t, err)
}

func TestUptoPermit2Digest_InvalidFields(t *testing.T) {
	mutations := map[string]func(*casper.UptoPermit2Authorization){
		"validAfter overflow": func(a *casper.UptoPermit2Authorization) { a.Witness.ValidAfter = "18446744073709551616" },
		"bad amount":          func(a *casper.UptoPermit2Authorization) { a.Permitted.Amount = "abc" },
		"bad nonce":           func(a *casper.UptoPermit2Authorization) { a.Nonce = "" },
		"nonce plus":          func(a *casper.UptoPermit2Authorization) { a.Nonce = "+5" },
		"nonce minus":         func(a *casper.UptoPermit2Authorization) { a.Nonce = "-5" },
		"nonce leading zero":  func(a *casper.UptoPermit2Authorization) { a.Nonce = "05" },
		"nonce space":         func(a *casper.UptoPermit2Authorization) { a.Nonce = " 5" },
		"nonce hex":           func(a *casper.UptoPermit2Authorization) { a.Nonce = "0x05" },
		"nonce 2^256": func(a *casper.UptoPermit2Authorization) {
			a.Nonce = "115792089237316195423570985008687907853269984665640564039457584007913129639936"
		},
		"deadline plus":   func(a *casper.UptoPermit2Authorization) { a.Deadline = "+5" },
		"bad token":       func(a *casper.UptoPermit2Authorization) { a.Permitted.Token = "zz" },
		"bad spender":     func(a *casper.UptoPermit2Authorization) { a.Spender = "01" },
		"bad to":          func(a *casper.UptoPermit2Authorization) { a.Witness.To = "" },
		"bad facilitator": func(a *casper.UptoPermit2Authorization) { a.Witness.Facilitator = "00" },
	}
	for name, mut := range mutations {
		t.Run(name, func(t *testing.T) {
			a := goldenAuth()
			mut(&a)
			_, err := casper.UptoPermit2Digest(goldenNetwork, goldenPermit2Package(), a)
			require.Error(t, err)
		})
	}
}
