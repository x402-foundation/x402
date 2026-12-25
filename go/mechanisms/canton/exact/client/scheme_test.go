package client

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/server"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/prepared"
	"github.com/x402-foundation/x402/go/v2/types"
)

func create(t *testing.T, s *ExactCantonScheme, requirements types.PaymentRequirements) (types.PaymentPayload, error) {
	t.Helper()
	return s.CreatePaymentPayload(context.Background(), requirements, x402.PaymentPayloadContext{})
}

// reasonCode is the reason code of a verify-before-sign refusal.
func reasonCode(t *testing.T, err error) string {
	t.Helper()
	var pe *prepared.Error
	require.ErrorAs(t, err, &pe)
	return pe.Code
}

func TestSchemeAndDefaultAsset(t *testing.T) {
	s := NewExactCantonScheme(&stubSigner{}, nil)
	assert.Equal(t, "exact", s.Scheme())

	cc := &x402.DefaultAsset{Asset: "CC", Decimals: 10, Symbol: "CC"}
	for _, tt := range []struct {
		asset   string
		network x402.Network
		want    *x402.DefaultAsset
	}{
		{"CC", "canton:mainnet", cc},
		{"canton-coin", "canton:mainnet", cc},
		{"CC", "canton:testnet", cc},
		{"canton-coin", "canton:devnet", cc},
		{"Amulet", "canton:mainnet", cc},
		{fxDSO + "::Amulet", "canton:mainnet", cc},
		{"cc", "canton:mainnet", nil},
		{"USDCx", "canton:mainnet", nil},
		{fxUSDCxAdmin + "::USDCx", "canton:mainnet", nil},
		{"", "canton:mainnet", nil},
		{"CC", "canton:localnet", nil},
		{"CC", "canton:*", nil},
		{"CC", "eip155:1", nil},
	} {
		t.Run(tt.asset+" on "+string(tt.network), func(t *testing.T) {
			assert.Equal(t, tt.want, s.FindDefaultAsset(tt.asset, tt.network))
		})
	}
}

func TestCreatePaymentPayloadCarriesTheSignedBytesInline(t *testing.T) {
	signer := signerFor(t, fxCC)
	out, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(nil))
	require.NoError(t, err)

	require.Equal(t, []canton.PrepareTransferRequest{{
		Receiver:             fxCantex,
		Amount:               "0.0100000000",
		InstrumentID:         canton.InstrumentID{Admin: fxDSO, ID: "Amulet"},
		ExecuteBeforeSeconds: 120,
	}}, signer.prepareReqs)
	require.Equal(t, [][]byte{signer.prepared}, signer.signInputs, "signs exactly the bytes it checked")

	assert.Equal(t, 2, out.X402Version)
	assert.Equal(t, "transfer-factory", out.Payload["assetTransferMethod"])
	assert.Equal(t, canton.HashingSchemeVersionV2, out.Payload["hashingSchemeVersion"])
	assert.Equal(t, testSigned.SignatureB64, out.Payload["signature"])
	decoded, err := canton.DecodeInlinePaymentPayload(out.Payload, canton.InlineDecodeOptions{})
	require.NoError(t, err)
	assert.Equal(t, signer.prepared, decoded.PreparedTransactionBytes)
	assert.Equal(t, strings.Repeat("ab", 32), decoded.ClaimedPreparedTxHash)
}

func TestCreatePaymentPayloadDefaultsTheDeadlineAndForwardsAMemo(t *testing.T) {
	signer := signerFor(t, fxCC)
	_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(func(extra map[string]interface{}) {
		delete(extra, "executeBeforeSeconds")
		extra["memo"] = "m-1"
	}))
	require.Len(t, signer.prepareReqs, 1)
	assert.Equal(t, float64(60), signer.prepareReqs[0].ExecuteBeforeSeconds)
	assert.Equal(t, "m-1", signer.prepareReqs[0].Memo)
	// The captured transfer carries no memo, so the client refuses to sign it.
	assert.Equal(t, canton.ErrMemoMismatch, reasonCode(t, err))
	assert.Empty(t, signer.signInputs)
}

func TestCreatePaymentPayloadDeadline(t *testing.T) {
	const executeBeforeMs = 1785664446708 // of fxCC
	for _, tt := range []struct {
		name   string
		value  interface{}
		config *canton.SchemeConfig
		want   float64
	}{
		{"fractional", 1.5, nil, 1.5},
		{"integer", 300, nil, 300},
		{"zero", float64(0), nil, 60},
		{"negative", float64(-5), nil, 60},
		{"string", "120", nil, 60},
		{"null", nil, nil, 60},
		{"beyond the limit", 86_400, &canton.SchemeConfig{}, 600},
		{"beyond a configured limit", 86_400, &canton.SchemeConfig{MaxExecuteBeforeSeconds: 3600}, 3600},
	} {
		t.Run(tt.name, func(t *testing.T) {
			requirements := fxCC.requirements(func(extra map[string]interface{}) {
				extra["executeBeforeSeconds"] = tt.value
			})
			earliestMs := executeBeforeMs - int64(tt.want*1000) - deadlineAllowanceMs
			signer := signerFor(t, fxCC)
			_, err := create(t, schemeAt(signer, tt.config, earliestMs), requirements)
			require.NoError(t, err)
			assert.Equal(t, tt.want, signer.prepareReqs[0].ExecuteBeforeSeconds)

			signer = signerFor(t, fxCC)
			_, err = create(t, schemeAt(signer, tt.config, earliestMs-1), requirements)
			require.ErrorContains(t, err, "later deadline")
			assert.Empty(t, signer.signInputs)
		})
	}
}

func TestCreatePaymentPayloadRefusesATransferThatWouldNotSettle(t *testing.T) {
	signer := signerFor(t, fxSelf)
	signer.prepared = variant(t, "cc-no-preapproval")
	_, err := create(t, schemeAt(signer, nil, fxSelf.nowMs), fxSelf.requirements(nil))
	assert.Equal(t, canton.ErrPreapprovalMissing, reasonCode(t, err))
	assert.Empty(t, signer.signInputs)
}

func TestCreatePaymentPayloadRefusesBytesPayingSomeoneElse(t *testing.T) {
	signer := signerFor(t, fxCC)
	requirements := fxCC.requirements(nil)
	requirements.PayTo = "attacker::1220" + strings.Repeat("00", 32)
	out, err := create(t, schemeAt(signer, nil, fxCC.nowMs), requirements)
	assert.Equal(t, canton.ErrMerchantMismatch, reasonCode(t, err))
	assert.Contains(t, err.Error(), "refusing to sign")
	assert.Empty(t, signer.signInputs)
	assert.Equal(t, types.PaymentPayload{}, out)
}

func TestCreatePaymentPayloadRequiresAnInstrumentID(t *testing.T) {
	for _, tt := range []struct {
		name string
		edit func(extra map[string]interface{})
	}{
		{"absent", func(extra map[string]interface{}) { delete(extra, "instrumentId") }},
		{"no admin", func(extra map[string]interface{}) { extra["instrumentId"] = map[string]interface{}{"id": "Amulet"} }},
		{"no id", func(extra map[string]interface{}) { extra["instrumentId"] = map[string]interface{}{"admin": fxDSO} }},
		{"not an object", func(extra map[string]interface{}) { extra["instrumentId"] = fxDSO + "::Amulet" }},
		{"non-string id", func(extra map[string]interface{}) {
			extra["instrumentId"] = map[string]interface{}{"admin": fxDSO, "id": float64(5)}
		}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			signer := signerFor(t, fxCC)
			_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(tt.edit))
			require.EqualError(t, err,
				"paymentRequirements.extra.instrumentId {admin,id} is required for the Canton exact scheme")
			assert.Empty(t, signer.prepareReqs)
		})
	}

	signer := signerFor(t, fxCC)
	requirements := fxCC.requirements(nil)
	requirements.Extra = nil
	_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), requirements)
	require.ErrorContains(t, err, "instrumentId")
	assert.Empty(t, signer.prepareReqs)
}

func TestCreatePaymentPayloadAssetMustNameTheInstrument(t *testing.T) {
	usdcx := fxUSDCx.instrument

	t.Run("signs when the structured asset matches", func(t *testing.T) {
		requirements := fxCC.requirements(nil)
		requirements.Asset = fxDSO + "::Amulet"
		_, err := create(t, schemeAt(signerFor(t, fxCC), nil, fxCC.nowMs), requirements)
		require.NoError(t, err)
	})

	t.Run("lets a registry symbol through to prepare when it is the instrument id", func(t *testing.T) {
		signer := signerFor(t, fxCC)
		requirements := fxCC.requirements(func(extra map[string]interface{}) {
			extra["instrumentId"] = map[string]interface{}{"admin": usdcx.Admin, "id": usdcx.ID}
		})
		requirements.Asset = "USDCx"
		_, _ = create(t, schemeAt(signer, nil, fxCC.nowMs), requirements)
		assert.Len(t, signer.prepareReqs, 1)
	})

	for _, tt := range []struct {
		name       string
		asset      string
		network    string
		instrument *canton.InstrumentID
	}{
		{"CC naming a registry token", "CC", "", &usdcx},
		{"canton-coin naming a registry token", "canton-coin", "", &usdcx},
		{"a registry symbol naming Amulet", "USDCx", "", nil},
		{"a structured asset with another admin", "wrong::1220::Amulet", "", nil},
		{"a structured asset with another id", usdcx.Admin + "::CBTC", "", &usdcx},
		{"CC off the Canton networks", "CC", "canton:localnet", nil},
		{"an empty asset", "", "", nil},
	} {
		t.Run("refuses "+tt.name+" before preparing", func(t *testing.T) {
			signer := signerFor(t, fxCC)
			requirements := fxCC.requirements(func(extra map[string]interface{}) {
				if tt.instrument != nil {
					extra["instrumentId"] = map[string]interface{}{"admin": tt.instrument.Admin, "id": tt.instrument.ID}
				}
			})
			requirements.Asset = tt.asset
			if tt.network != "" {
				requirements.Network = tt.network
			}
			_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), requirements)
			require.ErrorContains(t, err, "does not name extra.instrumentId")
			assert.Empty(t, signer.prepareReqs)
		})
	}

	t.Run("quotes the asset and the instrument", func(t *testing.T) {
		requirements := fxCC.requirements(nil)
		requirements.Asset = "USDCx"
		_, err := create(t, schemeAt(signerFor(t, fxCC), nil, fxCC.nowMs), requirements)
		require.EqualError(t, err, `paymentRequirements.asset "USDCx" does not name extra.instrumentId ("`+fxDSO+`::Amulet")`)
	})
}

func TestCreatePaymentPayloadRefusesAnInvalidAmount(t *testing.T) {
	signer := signerFor(t, fxCC)
	requirements := fxCC.requirements(nil)
	requirements.Amount = "1.5"
	_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), requirements)
	require.EqualError(t, err, `invalid CC atomic amount: "1.5"`)
	assert.Empty(t, signer.prepareReqs)
}

// Each MainNet fixture, signed as the payer's signer signs: the V2 hash of
// the bytes, then Ed25519 over it.
func TestCreatePaymentPayloadSignsEachFixture(t *testing.T) {
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	require.NoError(t, err)
	for _, f := range []fixture{fxCC, fxUSDCx, fxDistinct, fxSelf} {
		t.Run(f.file, func(t *testing.T) {
			signer := signerFor(t, f)
			signer.sign = func(raw []byte) (canton.SignedPrepared, error) {
				p, err := prepared.Decode(raw)
				if err != nil {
					return canton.SignedPrepared{}, err
				}
				hash, err := p.HashV2()
				if err != nil {
					return canton.SignedPrepared{}, err
				}
				return canton.SignedPrepared{
					PreparedTxHashHex: hex.EncodeToString(hash[:]),
					SignatureB64:      base64.StdEncoding.EncodeToString(ed25519.Sign(key, hash[:])),
				}, nil
			}
			out, err := create(t, schemeAt(signer, f.config(), f.nowMs), f.requirements(nil))
			require.NoError(t, err)

			gz, err := base64.StdEncoding.DecodeString(out.Payload["preparedTransaction"].(string))
			require.NoError(t, err)
			assert.LessOrEqual(t, len(gz), canton.DefaultMaxCompressedBytes)
			decoded, err := canton.DecodeInlinePaymentPayload(out.Payload, canton.InlineDecodeOptions{})
			require.NoError(t, err)
			assert.Equal(t, signer.prepared, decoded.PreparedTransactionBytes)
			assert.Equal(t, f.hash, decoded.ClaimedPreparedTxHash)
			assert.Equal(t, canton.HashingSchemeVersionV2, out.Payload["hashingSchemeVersion"])
			hash, err := hex.DecodeString(decoded.ClaimedPreparedTxHash)
			require.NoError(t, err)
			signature, err := base64.StdEncoding.DecodeString(decoded.SignatureB64)
			require.NoError(t, err)
			assert.True(t, ed25519.Verify(pub, hash, signature))
		})
	}
}

func TestCreatePaymentPayloadTrustsRegistryPartiesPerAdmin(t *testing.T) {
	for _, tt := range []struct {
		name    string
		config  *canton.SchemeConfig
		refused bool
	}{
		{"trusted", fxUSDCx.config(), false},
		{"no config", nil, true},
		{"empty config", &canton.SchemeConfig{}, true},
		{"trusted for another admin", &canton.SchemeConfig{
			RegistryTrustedParties: map[string][]string{fxDSO: fxUSDCx.trusted},
		}, true},
		{"one party short", &canton.SchemeConfig{
			RegistryTrustedParties: map[string][]string{fxUSDCxAdmin: {fxOperator}},
		}, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			signer := signerFor(t, fxUSDCx)
			_, err := create(t, schemeAt(signer, tt.config, fxUSDCx.nowMs), fxUSDCx.requirements(nil))
			if !tt.refused {
				require.NoError(t, err)
				return
			}
			assert.Equal(t, canton.ErrMalformedPayload, reasonCode(t, err))
			assert.Contains(t, err.Error(), "unexpected part")
			assert.Empty(t, signer.signInputs)
		})
	}
}

func TestCreatePaymentPayloadPinsTheSynchronizerWhenTheKeyIsPresent(t *testing.T) {
	for _, tt := range []struct {
		name    string
		value   interface{}
		refused bool
	}{
		{"logical id", fxSync, false},
		{"physical id", fxSync + "::35-5", false},
		{"another synchronizer", "global-domain::1220" + strings.Repeat("00", 32), true},
		{"null", nil, true},
		{"empty", "", true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			signer := signerFor(t, fxCC)
			_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(func(extra map[string]interface{}) {
				extra["synchronizerId"] = tt.value
			}))
			if !tt.refused {
				require.NoError(t, err)
				return
			}
			assert.Equal(t, canton.ErrMalformedPayload, reasonCode(t, err))
			assert.Contains(t, err.Error(), "synchronizer_id")
		})
	}
}

func TestCreatePaymentPayloadChecksTheClock(t *testing.T) {
	signer := signerFor(t, fxCC)
	_, err := create(t, schemeAt(signer, nil, 1785664446708), fxCC.requirements(nil))
	assert.Equal(t, canton.ErrExpired, reasonCode(t, err))

	// The real clock is long past the MainNet capture.
	_, err = create(t, NewExactCantonScheme(signerFor(t, fxCC), nil), fxCC.requirements(nil))
	assert.Equal(t, canton.ErrMalformedPayload, reasonCode(t, err))
	assert.Contains(t, err.Error(), "preparation_time")
}

func TestCreatePaymentPayloadReturnsSignerErrors(t *testing.T) {
	errPrepare := errors.New("participant unavailable")
	signer := signerFor(t, fxCC)
	signer.prepareErr = errPrepare
	_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(nil))
	require.ErrorIs(t, err, errPrepare)
	assert.Empty(t, signer.signInputs)

	errSign := errors.New("key unavailable")
	signer = signerFor(t, fxCC)
	signer.signErr = errSign
	out, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(nil))
	require.ErrorIs(t, err, errSign)
	assert.Equal(t, types.PaymentPayload{}, out)
}

func TestCreatePaymentPayloadRequiresInputHoldings(t *testing.T) {
	signer := signerFor(t, fxCC)
	signer.prepared = variant(t, "cc-no-inputs")
	_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(nil))
	assert.Equal(t, canton.ErrInsufficientInputs, reasonCode(t, err))
	assert.Empty(t, signer.signInputs)
}

func TestCreatePaymentPayloadPinsTheMemo(t *testing.T) {
	withMemo := variant(t, "cc-memo")
	for _, tt := range []struct {
		name    string
		memo    interface{}
		refused bool
	}{
		{"the memo signed", "m-1", false},
		{"no memo required", nil, false},
		{"another memo", "m-2", true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			signer := signerFor(t, fxCC)
			signer.prepared = withMemo
			_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(func(extra map[string]interface{}) {
				if tt.memo != nil {
					extra["memo"] = tt.memo
				}
			}))
			if !tt.refused {
				require.NoError(t, err)
				return
			}
			assert.Equal(t, canton.ErrMemoMismatch, reasonCode(t, err))
		})
	}
}

func TestCreatePaymentPayloadRefusesUndecodableBytes(t *testing.T) {
	for _, raw := range [][]byte{nil, {0, 1, 2}} {
		signer := signerFor(t, fxCC)
		signer.prepared = raw
		_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(nil))
		assert.Equal(t, canton.ErrMalformedPayload, reasonCode(t, err))
		assert.Empty(t, signer.signInputs)
	}
}

func TestCreatePaymentPayloadEncodesWhatTheSignerReturns(t *testing.T) {
	t.Run("lower-cases the hash and defaults the version", func(t *testing.T) {
		signer := signerFor(t, fxCC)
		signer.signed = canton.SignedPrepared{PreparedTxHashHex: strings.ToUpper(fxCC.hash), SignatureB64: "c2ln"}
		out, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(nil))
		require.NoError(t, err)
		assert.Equal(t, fxCC.hash, out.Payload["preparedTxHash"])
		assert.Equal(t, canton.HashingSchemeVersionV2, out.Payload["hashingSchemeVersion"])
		assert.Equal(t, "c2ln", out.Payload["signature"])
	})

	t.Run("keeps the version the signer reports", func(t *testing.T) {
		signer := signerFor(t, fxCC)
		signer.signed.HashingSchemeVersion = canton.HashingSchemeVersionV1
		out, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(nil))
		require.NoError(t, err)
		assert.Equal(t, canton.HashingSchemeVersionV1, out.Payload["hashingSchemeVersion"])
	})

	t.Run("refuses a hash that is not hex", func(t *testing.T) {
		signer := signerFor(t, fxCC)
		signer.signed.PreparedTxHashHex = "j8k1ntbqwyZRW7OrVkqC4ySOkw5rEEIYyVMSgy8LkXM="
		_, err := create(t, schemeAt(signer, nil, fxCC.nowMs), fxCC.requirements(nil))
		require.ErrorContains(t, err, "preparedTxHash must be hex")
		assert.Len(t, signer.signInputs, 1)
	})
}

type ctxKey struct{}

func TestCreatePaymentPayloadPassesTheContextToTheSigner(t *testing.T) {
	signer := signerFor(t, fxCC)
	ctx := context.WithValue(context.Background(), ctxKey{}, "request")
	_, err := schemeAt(signer, nil, fxCC.nowMs).CreatePaymentPayload(ctx, fxCC.requirements(nil), x402.PaymentPayloadContext{})
	require.NoError(t, err)
	require.Len(t, signer.contexts, 2)
	for _, got := range signer.contexts {
		assert.Equal(t, "request", got.Value(ctxKey{}))
	}
}

// The server's enhanced 402 is what the client pays: it adds the
// facilitator's feePayer and synchronizer, which the client then pins.
func TestCreatePaymentPayloadPaysTheServerEnhancedRequirements(t *testing.T) {
	const facilitator = "facilitator::1220ffff"
	requirements, err := server.NewExactCantonScheme().EnhancePaymentRequirements(context.Background(),
		fxCC.requirements(nil),
		types.SupportedKind{X402Version: 2, Scheme: "exact", Network: canton.CantonMainnetCAIP2, Extra: map[string]interface{}{
			"feePayer":       facilitator,
			"synchronizerId": fxSync,
		}}, nil)
	require.NoError(t, err)
	require.Equal(t, facilitator, requirements.Extra["feePayer"])

	signer := signerFor(t, fxCC)
	out, err := create(t, schemeAt(signer, nil, fxCC.nowMs), requirements)
	require.NoError(t, err)
	assert.Equal(t, "transfer-factory", out.Payload["assetTransferMethod"])

	requirements.Extra["synchronizerId"] = "global-domain::1220" + strings.Repeat("00", 32)
	_, err = create(t, schemeAt(signerFor(t, fxCC), nil, fxCC.nowMs), requirements)
	assert.Equal(t, canton.ErrMalformedPayload, reasonCode(t, err))
}

// Registered for the Canton family, the scheme pays every Canton network
// through the x402 client, which adds the accepted requirements.
func TestRegisteredForTheCantonFamily(t *testing.T) {
	for _, network := range []string{canton.CantonMainnetCAIP2, canton.CantonDevnetCAIP2} {
		t.Run(network, func(t *testing.T) {
			client := x402.Newx402Client().Register(canton.CAIPFamily, schemeAt(signerFor(t, fxCC), nil, fxCC.nowMs))
			requirements := fxCC.requirements(nil)
			requirements.Network = network
			out, err := client.CreatePaymentPayload(context.Background(), requirements, nil, nil)
			require.NoError(t, err)
			assert.Equal(t, 2, out.X402Version)
			assert.Equal(t, requirements, out.Accepted)
			assert.NotEmpty(t, out.Payload["preparedTransaction"])
		})
	}
}
