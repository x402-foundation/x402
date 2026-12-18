package facilitator

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/encoding/protowire"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/types"
)

func TestVerifyCantonCoin(t *testing.T) {
	raw := readFixture(t, fxCC)
	now := preparedAt(t, raw)
	payload := inlinePayload(t, raw, hash)

	t.Run("passes on the signed transaction alone", func(t *testing.T) {
		s := newScheme(newStub(), Config{}, at(now))
		resp, err := s.Verify(context.Background(), payload, ccRequirements(), nil)
		require.NoError(t, err)
		require.Equal(t, &x402.VerifyResponse{IsValid: true, Payer: ccSender}, resp)

		v, verr := s.verify(context.Background(), payload, ccRequirements(), now)
		require.Nil(t, verr)
		require.Equal(t, "tfpay-c15f20a9-7a6e-4bcc-b7be-9bb3fe3b6248", v.commandID)
		require.Equal(t, hash, v.hash)
		require.Equal(t, maxLedgerTime(t, raw).UnixMilli(), v.commitDeadlineMs)
		require.Greater(t, v.commitDeadlineMs, now.UnixMilli())
	})

	for _, tt := range []struct {
		name   string
		req    types.PaymentRequirements
		signer func(*stubSigner)
		reason string
	}{
		{"fails a tampered amount", func() types.PaymentRequirements {
			r := ccRequirements()
			r.Amount = "200000000"
			return r
		}(), nil, canton.ErrAmountMismatch},
		{"fails a tampered receiver", func() types.PaymentRequirements {
			r := ccRequirements()
			r.PayTo = "attacker::1220" + strings.Repeat("00", 32)
			return r
		}(), nil, canton.ErrMerchantMismatch},
		{"fails a tampered instrument admin", withExtra(ccRequirements(), map[string]interface{}{
			"instrumentId": map[string]interface{}{"admin": "evil::1220" + strings.Repeat("22", 32), "id": "Amulet"},
		}), nil, canton.ErrInstrumentIDMismatch},
		{"fails a fee payer that is not this facilitator", withExtra(ccRequirements(), map[string]interface{}{
			"feePayer": "someone::1220" + strings.Repeat("11", 32),
		}), nil, canton.ErrFeePayerMismatch},
		{"fails a self-payment", ccRequirements(), func(s *stubSigner) { s.addresses = []string{ccSender} }, canton.ErrSelfPayment},
		{"rejects a bad signature", ccRequirements(), func(s *stubSigner) { s.verify = signatureRefused }, canton.ErrSignatureInvalid},
	} {
		t.Run(tt.name, func(t *testing.T) {
			signer := newStub()
			if tt.signer != nil {
				tt.signer(signer)
			}
			reason, payer := verifyReason(t, newScheme(signer, Config{}, at(now)), payload, tt.req)
			require.Equal(t, tt.reason, reason)
			require.Equal(t, ccSender, payer)
		})
	}
}

func TestVerifyRegistryToken(t *testing.T) {
	raw := readFixture(t, fxUSDCx)
	payload := inlinePayload(t, raw, hash)
	now := at(time.UnixMilli(usdcxNowMs))
	trusted := Config{SchemeConfig: canton.SchemeConfig{
		RegistryTrustedParties: map[string][]string{usdcxAdmin: {operator, bridge}},
	}}

	t.Run("passes with the registrar configured and its parties trusted", func(t *testing.T) {
		reason, payer := verifyReason(t, newScheme(newStub(), trusted, now), payload, usdcxRequirements())
		require.Empty(t, reason)
		require.Equal(t, usdcxSender, payer)
	})

	t.Run("fails when the registry parties are not trusted", func(t *testing.T) {
		reason, _ := verifyReason(t, newScheme(newStub(), Config{}, now), payload, usdcxRequirements())
		require.Equal(t, canton.ErrMalformedPayload, reason)
	})

	t.Run("refuses a registrar this facilitator does not settle for", func(t *testing.T) {
		// Trusted under another registrar, the parties clear the foreign-party
		// check but the factory is not pinned.
		other := Config{SchemeConfig: canton.SchemeConfig{
			RegistryTrustedParties: map[string][]string{"other::1220" + strings.Repeat("33", 32): {operator, bridge, usdcxAdmin}},
		}}
		reason, _ := verifyReason(t, newScheme(newStub(), other, now), payload, usdcxRequirements())
		require.Equal(t, canton.ErrMalformedPayload, reason)
	})

	t.Run("a registry merchant is never served by provider", func(t *testing.T) {
		cfg := trusted
		cfg.MerchantPolicy = canton.MerchantPolicyProvider
		signer := newStub()
		signer.addresses = []string{fac, operator, bridge}
		reason, _ := verifyReason(t, newScheme(signer, cfg, now), payload, usdcxRequirements())
		require.Equal(t, canton.ErrMerchantNotRegistered, reason)
	})
}

func TestVerifyRequirementsGates(t *testing.T) {
	raw := readFixture(t, fxCC)
	now := at(preparedAt(t, raw))
	payload := inlinePayload(t, raw, hash)
	signed := *decodeFixture(t, raw).SynchronizerID
	other := "global-domain::1220" + strings.Repeat("00", 32)
	run := func(req types.PaymentRequirements, own string) string {
		reason, _ := verifyReason(t, newScheme(newStub(), Config{SynchronizerID: own}, now), payload, req)
		return reason
	}

	require.Equal(t, canton.ErrMalformedPayload, run(withExtra(ccRequirements(), map[string]interface{}{"assetTransferMethod": "allocation"}), ""))
	require.Equal(t, canton.ErrMalformedPayload, run(withExtra(ccRequirements(), map[string]interface{}{"assetTransferMethod": nil}), ""))

	// The facilitator's own synchronizer pins the transfer when extra omits it.
	require.Empty(t, run(ccRequirements(), signed))
	require.Empty(t, run(ccRequirements(), syncID))
	require.Equal(t, canton.ErrMalformedPayload, run(ccRequirements(), other))

	// Both set: the transfer must match both.
	require.Equal(t, canton.ErrMalformedPayload, run(withExtra(ccRequirements(), map[string]interface{}{"synchronizerId": other}), signed))
	require.Equal(t, canton.ErrMalformedPayload, run(withExtra(ccRequirements(), map[string]interface{}{"synchronizerId": signed}), other))
	require.Empty(t, run(withExtra(ccRequirements(), map[string]interface{}{"synchronizerId": signed}), signed))

	// extra alone pins it; a key holding null pins it to nothing.
	require.Empty(t, run(withExtra(ccRequirements(), map[string]interface{}{"synchronizerId": syncID}), ""))
	require.Equal(t, canton.ErrMalformedPayload, run(withExtra(ccRequirements(), map[string]interface{}{"synchronizerId": other}), ""))
	nullSync := ccRequirements()
	nullSync.Extra["synchronizerId"] = nil
	require.Equal(t, canton.ErrMalformedPayload, run(nullSync, ""))

	// Requirements are read in order: fee payer, method, instrument, amount.
	noExtra := ccRequirements()
	noExtra.Extra = nil
	require.Equal(t, canton.ErrFeePayerMismatch, run(noExtra, ""))
	require.Equal(t, canton.ErrFeePayerMismatch, run(withExtra(ccRequirements(), map[string]interface{}{"feePayer": 7, "assetTransferMethod": nil}), ""))
	require.Equal(t, canton.ErrMalformedPayload, run(withExtra(ccRequirements(), map[string]interface{}{"assetTransferMethod": nil, "instrumentId": nil}), ""))
	require.Equal(t, canton.ErrInstrumentIDMismatch, run(withExtra(ccRequirements(), map[string]interface{}{"instrumentId": "DSO::Amulet"}), ""))
}

func TestVerifySchemeAndNetwork(t *testing.T) {
	raw := readFixture(t, fxCC)
	now := at(preparedAt(t, raw))
	payload := inlinePayload(t, raw, hash)

	t.Run("rejects an accepted network other than the requirements'", func(t *testing.T) {
		p := payload
		p.Accepted.Network = canton.CantonDevnetCAIP2
		reason, payer := verifyReason(t, newScheme(newStub(), Config{}, now), p, ccRequirements())
		require.Equal(t, canton.ErrInvalidNetwork, reason)
		require.Empty(t, payer)
	})

	t.Run("rejects a network this facilitator does not serve", func(t *testing.T) {
		cfg := Config{Networks: []x402.Network{canton.CantonDevnetCAIP2}}
		reason, _ := verifyReason(t, newScheme(newStub(), cfg, now), payload, ccRequirements())
		require.Equal(t, canton.ErrInvalidNetwork, reason)
	})

	t.Run("passes on a served network", func(t *testing.T) {
		cfg := Config{Networks: []x402.Network{canton.CantonDevnetCAIP2, network}}
		reason, _ := verifyReason(t, newScheme(newStub(), cfg, now), payload, ccRequirements())
		require.Empty(t, reason)
	})

	t.Run("rejects a non-exact scheme", func(t *testing.T) {
		p := payload
		p.Accepted.Scheme = "upto"
		reason, _ := verifyReason(t, newScheme(newStub(), Config{}, now), p, ccRequirements())
		require.Equal(t, canton.ErrUnsupportedScheme, reason)

		req := ccRequirements()
		req.Scheme = "upto"
		reason, _ = verifyReason(t, newScheme(newStub(), Config{}, now), payload, req)
		require.Equal(t, canton.ErrUnsupportedScheme, reason)
	})
}

func TestVerifyPayloadDeadlineAndPolicy(t *testing.T) {
	raw := readFixture(t, fxCC)
	prepared := preparedAt(t, raw)
	payload := inlinePayload(t, raw, hash)
	run := func(p types.PaymentPayload, req types.PaymentRequirements, signer *stubSigner, cfg Config, now time.Time) (string, string) {
		return verifyReason(t, newScheme(signer, cfg, at(now)), p, req)
	}

	t.Run("refuses a payload without the signed transaction", func(t *testing.T) {
		for _, p := range []map[string]interface{}{{}, nil} {
			bare := payload
			bare.Payload = p
			reason, payer := run(bare, ccRequirements(), newStub(), Config{}, prepared)
			require.Equal(t, canton.ErrMissingProof, reason)
			require.Empty(t, payer)
		}
	})

	t.Run("refuses bytes that are not a prepared transaction", func(t *testing.T) {
		reason, payer := run(inlinePayload(t, []byte("not a prepared transaction"), hash), ccRequirements(), newStub(), Config{}, prepared)
		require.Equal(t, canton.ErrMalformedPayload, reason)
		require.Empty(t, payer)
	})

	t.Run("refuses a payload that is not canonical", func(t *testing.T) {
		p := inlinePayload(t, raw, hash)
		p.Payload["preparedTxHash"] = strings.ToUpper(hash)
		reason, payer := run(p, ccRequirements(), newStub(), Config{}, prepared)
		require.Equal(t, canton.ErrMalformedPayload, reason)
		require.Empty(t, payer)
	})

	t.Run("refuses requirements without a full instrument id", func(t *testing.T) {
		req := withExtra(ccRequirements(), map[string]interface{}{"instrumentId": map[string]interface{}{"admin": dso}})
		reason, payer := run(payload, req, newStub(), Config{}, prepared)
		require.Equal(t, canton.ErrInstrumentIDMismatch, reason)
		require.Equal(t, ccSender, payer)
	})

	t.Run("refuses an amount that is not an atomic integer", func(t *testing.T) {
		req := ccRequirements()
		req.Amount = "0.5"
		reason, _ := run(payload, req, newStub(), Config{}, prepared)
		require.Equal(t, canton.ErrAmountMismatch, reason)
	})

	t.Run("refuses a memo the transfer does not carry", func(t *testing.T) {
		reason, _ := run(payload, withExtra(ccRequirements(), map[string]interface{}{"memo": "invoice-1"}), newStub(), Config{}, prepared)
		require.Equal(t, canton.ErrMemoMismatch, reason)
	})

	t.Run("refuses an executeBefore further ahead than allowed", func(t *testing.T) {
		cfg := Config{SchemeConfig: canton.SchemeConfig{MaxExecuteBeforeSeconds: 10}}
		reason, _ := run(payload, ccRequirements(), newStub(), cfg, prepared)
		require.Equal(t, canton.ErrExecuteBeforeTooFar, reason)
	})

	t.Run("refuses a transfer about to expire", func(t *testing.T) {
		reason, _ := run(payload, ccRequirements(), newStub(), Config{}, maxLedgerTime(t, raw).Add(-time.Second))
		require.Equal(t, canton.ErrExpired, reason)
	})

	t.Run("a failed key read is a ledger error, not an invalid signature", func(t *testing.T) {
		signer := newStub()
		signer.verify = keysUnreadable
		reason, payer := run(payload, ccRequirements(), signer, Config{}, prepared)
		require.Equal(t, canton.ErrUnexpectedLedgerError, reason)
		require.Equal(t, ccSender, payer)
	})

	t.Run("a verified signature without its hash is invalid", func(t *testing.T) {
		signer := newStub()
		signer.verify = func(canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
			return canton.VerifySignatureResult{Verified: true}, nil
		}
		reason, _ := run(payload, ccRequirements(), signer, Config{}, prepared)
		require.Equal(t, canton.ErrSignatureInvalid, reason)
	})

	t.Run("the signature check receives the decoded payload", func(t *testing.T) {
		var got canton.VerifySignatureRequest
		signer := newStub()
		signer.verify = func(req canton.VerifySignatureRequest) (canton.VerifySignatureResult, error) {
			got = req
			return canton.VerifySignatureResult{Verified: true, PreparedTxHashHex: hash}, nil
		}
		reason, _ := run(payload, ccRequirements(), signer, Config{}, prepared)
		require.Empty(t, reason)
		require.Equal(t, raw, got.PreparedTransactionBytes)
		require.Equal(t, hash, got.ClaimedPreparedTxHash)
		require.Equal(t, payload.Payload["signature"], got.SignatureB64)
		require.Equal(t, ccSender, got.Payer)
		require.Equal(t, canton.HashingSchemeVersionV2, got.HashingSchemeVersion)
	})

	t.Run("provider policy relays for merchants whose preapproval it provides", func(t *testing.T) {
		cfg := Config{SchemeConfig: canton.SchemeConfig{MerchantPolicy: canton.MerchantPolicyProvider}}
		asProvider := newStub()
		asProvider.addresses = []string{fac, provider}
		reason, _ := run(payload, ccRequirements(), asProvider, cfg, prepared)
		require.Empty(t, reason)
		reason, _ = run(payload, ccRequirements(), newStub(), cfg, prepared)
		require.Equal(t, canton.ErrMerchantNotRegistered, reason)
	})

	t.Run("allowlist policy relays only for listed merchants", func(t *testing.T) {
		listed := Config{SchemeConfig: canton.SchemeConfig{MerchantPolicy: canton.MerchantPolicyAllowlist, MerchantAllowlist: []string{cantex}}}
		reason, _ := run(payload, ccRequirements(), newStub(), listed, prepared)
		require.Empty(t, reason)
		empty := Config{SchemeConfig: canton.SchemeConfig{MerchantPolicy: canton.MerchantPolicyAllowlist}}
		reason, _ = run(payload, ccRequirements(), newStub(), empty, prepared)
		require.Equal(t, canton.ErrMerchantNotRegistered, reason)
	})

	t.Run("provider-or-allowlist policy takes either", func(t *testing.T) {
		cfg := Config{SchemeConfig: canton.SchemeConfig{MerchantPolicy: canton.MerchantPolicyProviderOrAllowlist}}
		asProvider := newStub()
		asProvider.addresses = []string{fac, provider}
		reason, _ := run(payload, ccRequirements(), asProvider, cfg, prepared)
		require.Empty(t, reason)
		reason, _ = run(payload, ccRequirements(), newStub(), cfg, prepared)
		require.Equal(t, canton.ErrMerchantNotRegistered, reason)
		cfg.MerchantAllowlist = []string{cantex}
		reason, _ = run(payload, ccRequirements(), newStub(), cfg, prepared)
		require.Empty(t, reason)
	})

	t.Run("an unknown policy serves no merchant", func(t *testing.T) {
		cfg := Config{SchemeConfig: canton.SchemeConfig{MerchantPolicy: "bogus", MerchantAllowlist: []string{cantex}}}
		reason, _ := run(payload, ccRequirements(), newStub(), cfg, prepared)
		require.Equal(t, canton.ErrMerchantNotRegistered, reason)
	})
}

func TestVerifyExecuteBeforeBounds(t *testing.T) {
	raw := readFixture(t, fxCC)
	payload := inlinePayload(t, raw, hash)
	executeBefore := maxLedgerTime(t, raw).Add(time.Millisecond)
	run := func(now time.Time, maxSeconds int64) string {
		cfg := Config{SchemeConfig: canton.SchemeConfig{MaxExecuteBeforeSeconds: maxSeconds}}
		reason, _ := verifyReason(t, newScheme(newStub(), cfg, at(now)), payload, ccRequirements())
		return reason
	}

	// executeBefore must leave more than five seconds.
	require.Equal(t, canton.ErrExpired, run(executeBefore.Add(-5*time.Second), 0))
	require.Empty(t, run(executeBefore.Add(-5*time.Second-time.Millisecond), 0))

	// The ceiling is inclusive and off when not positive.
	now := preparedAt(t, raw)
	ahead := executeBefore.Sub(now)
	require.Equal(t, canton.ErrExecuteBeforeTooFar, run(now, int64(ahead/time.Second)))
	require.Empty(t, run(now, int64(ahead/time.Second)+1))
	require.Empty(t, run(executeBefore.Add(-118*time.Second), 118))
	require.Equal(t, canton.ErrExecuteBeforeTooFar, run(executeBefore.Add(-118*time.Second-time.Millisecond), 118))
	require.Empty(t, run(now, -1))
	require.Empty(t, run(now, 1<<62))
}

func TestVerifySignedMetadata(t *testing.T) {
	raw := readFixture(t, fxCC)
	now := at(preparedAt(t, raw))
	run := func(b []byte) (string, string) {
		return verifyReason(t, newScheme(newStub(), Config{}, now), inlinePayload(t, b, hash), ccRequirements())
	}

	t.Run("the payer must be the only submitter", func(t *testing.T) {
		for _, actAs := range [][]string{{}, {ccSender, ccSender}, {""}} {
			b := edit(t, raw, submitterInfo, func(fs []wireField) []wireField {
				out := without(1)(fs)
				for _, p := range actAs {
					out = append(out, stringField(1, p))
				}
				return out
			})
			reason, payer := run(b)
			require.Equal(t, canton.ErrMalformedPayload, reason)
			require.Empty(t, payer)
		}
	})

	t.Run("a transaction without a command id is malformed", func(t *testing.T) {
		reason, payer := run(edit(t, raw, submitterInfo, without(2)))
		require.Equal(t, canton.ErrMalformedPayload, reason)
		require.Equal(t, ccSender, payer)
	})

	t.Run("a root exercise without a contract id is malformed", func(t *testing.T) {
		reason, payer := run(edit(t, raw, rootExercise(t, raw), without(2)))
		require.Equal(t, canton.ErrMalformedPayload, reason)
		require.Equal(t, ccSender, payer)
	})

	t.Run("a transfer whose executeBefore is not a time is expired", func(t *testing.T) {
		// choice argument [1] transfer, transfer [5] executeBefore
		path := append(rootExercise(t, raw), step{10, 0}, step{14, 0}, step{2, 1}, step{2, 0}, step{14, 0}, step{2, 5})
		b := edit(t, raw, path, func(fs []wireField) []wireField {
			return append(without(2)(fs), wireField{2, protowire.BytesType, encodeMessage([]wireField{stringField(8, "soon")})})
		})
		reason, payer := run(b)
		require.Equal(t, canton.ErrExpired, reason)
		require.Equal(t, ccSender, payer)
	})

	t.Run("the commit deadline is the earliest signed bound", func(t *testing.T) {
		maxRecordUs := uint64(preparedAt(t, raw).Add(time.Minute).UnixMilli())*1000 + 999
		b := edit(t, raw, metadata, func(fs []wireField) []wireField {
			return append(fs, wireField{11, protowire.VarintType, protowire.AppendVarint(nil, maxRecordUs)})
		})
		s := newScheme(newStub(), Config{}, now)
		v, verr := s.verify(context.Background(), inlinePayload(t, b, hash), ccRequirements(), now.now())
		require.Nil(t, verr)
		require.Equal(t, int64(maxRecordUs/1000), v.commitDeadlineMs)
	})
}

func TestSchemeIdentity(t *testing.T) {
	signer := newStub()
	signer.addresses = []string{fac, provider}
	s := NewExactCantonScheme(signer, Config{Networks: []x402.Network{network}, SynchronizerID: syncID})

	require.Equal(t, canton.SchemeExact, s.Scheme())
	require.Equal(t, "canton:*", s.CaipFamily())
	require.Equal(t, map[string]interface{}{"feePayer": fac, "synchronizerId": syncID}, s.GetExtra(network))
	signers := s.GetSigners(network)
	require.Equal(t, []string{fac, provider}, signers)
	signers[0] = "changed"
	require.Equal(t, fac, signer.addresses[0])

	require.Equal(t, defaultLedgerTimeTolerance, s.config.LedgerTimeTolerance)
	require.IsType(t, &x402.InMemoryPendingSettlementStore{}, s.store)

	noSync := NewExactCantonScheme(signer, Config{Networks: []x402.Network{network}, LedgerTimeTolerance: time.Second})
	require.Equal(t, map[string]interface{}{"feePayer": fac}, noSync.GetExtra(network))
	require.Equal(t, time.Second, noSync.config.LedgerTimeTolerance)

	anonymous := newStub()
	anonymous.addresses = nil
	require.Nil(t, NewExactCantonScheme(anonymous, Config{Networks: []x402.Network{network}}).GetExtra(network))
	anonymous.addresses = []string{""}
	require.Equal(t, map[string]interface{}{"synchronizerId": syncID},
		NewExactCantonScheme(anonymous, Config{Networks: []x402.Network{network}, SynchronizerID: syncID}).GetExtra(network))

	require.PanicsWithValue(t, "exact canton facilitator: Networks must name at least one Canton network", func() {
		NewExactCantonScheme(signer, Config{})
	})

	store := x402.NewInMemoryPendingSettlementStore()
	s.SetPendingSettlementStore(nil)
	require.NotSame(t, store, s.store)
	s.SetPendingSettlementStore(store)
	require.Same(t, store, s.store)
	require.Same(t, store, NewExactCantonScheme(signer, Config{Networks: []x402.Network{network}, PendingSettlementStore: store}).store)
}
