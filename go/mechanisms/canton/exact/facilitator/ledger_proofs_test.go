package facilitator

import (
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/prepared"
)

// expectationFor is what an honest facilitator expects of a fixture, at its
// preparation time.
func expectationFor(t *testing.T, d *prepared.Strict, instrument canton.InstrumentID, amount string) settlementExpectation {
	t.Helper()
	root := d.RootExercise()
	transfer, err := prepared.ExtractTransfer(root.ChosenValue)
	require.NoError(t, err)
	return settlementExpectation{
		payer:             d.ActAs[0],
		payTo:             transfer.Receiver,
		instrument:        instrument,
		amount:            amount,
		inputHoldingCids:  transfer.InputHoldingCids,
		rootContractID:    *root.ContractID,
		trustedRegistrars: map[string][]string{usdcxAdmin: nil},
		nowMs:             int64(*d.PreparationTime / 1000),
	}
}

// withInput copies d with the input contracts of template altered; alter
// returning nil drops the contract.
func withInput(d *prepared.Strict, template string, alter func(prepared.StrictInputContract) *prepared.StrictInputContract) *prepared.Strict {
	out := *d
	out.InputContracts = nil
	for _, c := range d.InputContracts {
		if c.TemplateQualifiedName != template {
			out.InputContracts = append(out.InputContracts, c)
			continue
		}
		if next := alter(c); next != nil {
			out.InputContracts = append(out.InputContracts, *next)
		}
	}
	return &out
}

func signedBy(parties ...string) func(prepared.StrictInputContract) *prepared.StrictInputContract {
	return func(c prepared.StrictInputContract) *prepared.StrictInputContract {
		c.Signatories = parties
		return &c
	}
}

func dropped(prepared.StrictInputContract) *prepared.StrictInputContract {
	return nil
}

func TestProveSettlementPathCantonCoin(t *testing.T) {
	raw := readFixture(t, fxCC)
	d := decodeFixture(t, raw)
	base := expectationFor(t, d, canton.InstrumentID{Admin: dso, ID: "Amulet"}, "0.0100000000")
	with := func(f func(e *settlementExpectation)) settlementExpectation {
		e := base
		f(&e)
		return e
	}

	t.Run("proves the honest transfer and returns the preapproval provider", func(t *testing.T) {
		got, reason := proveSettlementPath(d, base)
		require.Empty(t, reason)
		require.Equal(t, provider, got)
	})

	for _, tt := range []struct {
		name   string
		d      *prepared.Strict
		expect settlementExpectation
		reason string
	}{
		{"refuses a factory the DSO did not sign", withInput(d, amuletFactoryTemplate, signedBy(base.payer)), base, canton.ErrMalformedPayload},
		{"refuses two input contracts under one contract id", func() *prepared.Strict {
			dup := *d
			dup.InputContracts = append(append([]prepared.StrictInputContract(nil), d.InputContracts...), d.InputContracts[0])
			return &dup
		}(), base, canton.ErrMalformedPayload},
		{"refuses a root exercise on a contract that is not an input contract", d,
			with(func(e *settlementExpectation) { e.rootContractID = "00" + strings.Repeat("ab", 33) }), canton.ErrMalformedPayload},
		{"refuses an instrument admin other than the factory's signatory", d,
			with(func(e *settlementExpectation) { e.instrument.Admin = stranger }), canton.ErrMalformedPayload},
		{"refuses a transfer that does not deliver through the merchant's preapproval",
			withInput(d, prepared.PreapprovalTemplate, dropped), base, canton.ErrPreapprovalMissing},
		{"refuses an expired preapproval", d,
			with(func(e *settlementExpectation) { e.nowMs = time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli() }), canton.ErrPreapprovalMissing},
		{"refuses a preapproval that is not yet valid", d,
			with(func(e *settlementExpectation) { e.nowMs = time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli() }), canton.ErrPreapprovalMissing},
		{"refuses inputs that do not cover the amount", d,
			with(func(e *settlementExpectation) { e.amount = "1000.0000000000" }), canton.ErrInsufficientInputs},
		{"refuses a declared input that is not among the input contracts", d,
			with(func(e *settlementExpectation) {
				e.inputHoldingCids = append(append([]string(nil), base.inputHoldingCids...), "00"+strings.Repeat("cd", 33))
			}), canton.ErrInsufficientInputs},
		{"refuses a holding someone else owns", withInput(d, amuletHoldingTemplate, signedBy(dso, stranger)), base, canton.ErrInsufficientInputs},
		{"refuses a repeated input cid", d,
			with(func(e *settlementExpectation) {
				e.inputHoldingCids = []string{base.inputHoldingCids[0], base.inputHoldingCids[0]}
			}), canton.ErrInsufficientInputs},
		{"refuses an empty input list", d, with(func(e *settlementExpectation) { e.inputHoldingCids = nil }), canton.ErrInsufficientInputs},
		{"refuses a malformed amount", d, with(func(e *settlementExpectation) { e.amount = "0.01000000001" }), canton.ErrInsufficientInputs},
		{"refuses a holding of the payer signed by someone else too", withInput(d, amuletHoldingTemplate, signedBy(dso, base.payer, stranger)), base, canton.ErrInsufficientInputs},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got, reason := proveSettlementPath(tt.d, tt.expect)
			require.Equal(t, tt.reason, reason)
			require.Empty(t, got)
		})
	}

	t.Run("refuses a root exercise on an input contract that is no factory", func(t *testing.T) {
		_, reason := proveSettlementPath(d, with(func(e *settlementExpectation) { e.rootContractID = base.inputHoldingCids[0] }))
		require.Equal(t, canton.ErrMalformedPayload, reason)
	})

	t.Run("refuses a preapproval for another receiver", func(t *testing.T) {
		_, reason := proveSettlementPath(d, with(func(e *settlementExpectation) { e.payTo = stranger }))
		require.Equal(t, canton.ErrPreapprovalMissing, reason)
	})

	t.Run("refuses a preapproval the transfer does not deliver through", func(t *testing.T) {
		fresh := decodeFixture(t, raw)
		other := "00" + strings.Repeat("ef", 33)
		for _, x := range fresh.Exercises {
			if x.ChoiceID == preapprovalSendChoice {
				x.ContractID = &other
			}
		}
		_, reason := proveSettlementPath(fresh, base)
		require.Equal(t, canton.ErrPreapprovalMissing, reason)
	})

	t.Run("refuses a holding whose owner field names someone else", func(t *testing.T) {
		forged := withInput(d, amuletHoldingTemplate, signedBy(dso, stranger))
		_, reason := proveSettlementPath(forged, with(func(e *settlementExpectation) { e.payer = stranger }))
		require.Equal(t, canton.ErrInsufficientInputs, reason)
	})

	t.Run("covers an amount equal to the inputs", func(t *testing.T) {
		_, reason := proveSettlementPath(d, with(func(e *settlementExpectation) { e.amount = holdingAmount(t, d, base) }))
		require.Empty(t, reason)
	})
}

// holdingAmount is the initial amount of the fixture's only holding.
func holdingAmount(t *testing.T, d *prepared.Strict, e settlementExpectation) string {
	t.Helper()
	c := inputContract(d, &e.inputHoldingCids[0])
	require.NotNil(t, c)
	amount := entryAt(readRecord(c.Argument), 2, "amount")
	require.NotNil(t, amount)
	v, ok := leafAt(readRecord(amount.Value), 0, "initialAmount", prepared.LeafNumeric)
	require.True(t, ok)
	return v
}

func TestProveSettlementPathPreapprovalProviders(t *testing.T) {
	capture := func(t *testing.T, name string) (*prepared.Strict, settlementExpectation) {
		d := decodeFixture(t, readFixture(t, name))
		transfer, err := prepared.ExtractTransfer(d.RootExercise().ChosenValue)
		require.NoError(t, err)
		return d, expectationFor(t, d, canton.InstrumentID{Admin: transfer.InstrumentAdmin, ID: transfer.InstrumentID}, transfer.Amount)
	}

	t.Run("proves a merchant that is its own provider", func(t *testing.T) {
		d, base := capture(t, fxSelf)
		got, reason := proveSettlementPath(d, base)
		require.Empty(t, reason)
		require.Equal(t, selfMerch, got)
		require.Equal(t, base.payTo, got)
	})

	t.Run("proves a merchant whose validator is its provider", func(t *testing.T) {
		d, base := capture(t, fxDistinct)
		got, reason := proveSettlementPath(d, base)
		require.Empty(t, reason)
		require.Equal(t, provider, got)
	})

	t.Run("refuses a self-provided preapproval with a third, foreign signatory", func(t *testing.T) {
		d, base := capture(t, fxSelf)
		forged := withInput(d, prepared.PreapprovalTemplate, func(c prepared.StrictInputContract) *prepared.StrictInputContract {
			c.Signatories = append(append([]string(nil), c.Signatories...), stranger)
			return &c
		})
		_, reason := proveSettlementPath(forged, base)
		require.Equal(t, canton.ErrPreapprovalMissing, reason)
	})

	t.Run("refuses two preapprovals", func(t *testing.T) {
		d, base := capture(t, fxSelf)
		decoy := *inputContract(d, contractIDOf(d, prepared.PreapprovalTemplate))
		id := "00decoy"
		decoy.ContractID = &id
		doubled := *d
		doubled.InputContracts = append(append([]prepared.StrictInputContract(nil), d.InputContracts...), decoy)
		_, reason := proveSettlementPath(&doubled, base)
		require.Equal(t, canton.ErrPreapprovalMissing, reason)
	})

	t.Run("refuses a preapproval without a contract id", func(t *testing.T) {
		d, base := capture(t, fxSelf)
		forged := withInput(d, prepared.PreapprovalTemplate, func(c prepared.StrictInputContract) *prepared.StrictInputContract {
			empty := ""
			c.ContractID = &empty
			return &c
		})
		_, reason := proveSettlementPath(forged, base)
		require.Equal(t, canton.ErrPreapprovalMissing, reason)
	})
}

// contractIDOf is the contract id of the input contract of template.
func contractIDOf(d *prepared.Strict, template string) *string {
	for _, c := range d.InputContracts {
		if c.TemplateQualifiedName == template {
			return c.ContractID
		}
	}
	return nil
}

func TestProveSettlementPathRegistryToken(t *testing.T) {
	d := decodeFixture(t, readFixture(t, fxUSDCx))
	base := expectationFor(t, d, canton.InstrumentID{Admin: usdcxAdmin, ID: "USDCx"}, "0.0010000000")
	with := func(f func(e *settlementExpectation)) settlementExpectation {
		e := base
		f(&e)
		return e
	}

	t.Run("proves the honest transfer", func(t *testing.T) {
		got, reason := proveSettlementPath(d, base)
		require.Empty(t, reason)
		require.Empty(t, got)
	})

	for _, tt := range []struct {
		name   string
		d      *prepared.Strict
		expect settlementExpectation
		reason string
	}{
		{"refuses a registrar this facilitator does not settle for", d,
			with(func(e *settlementExpectation) { e.trustedRegistrars = nil }), canton.ErrMalformedPayload},
		{"refuses a factory preapproval not signed by the receiver alone",
			withInput(d, registryFactoryTemplate, signedBy(base.payer)), base, canton.ErrMalformedPayload},
		{"refuses a receiver other than the factory preapproval's", d,
			with(func(e *settlementExpectation) { e.payTo = stranger }), canton.ErrMalformedPayload},
		{"refuses a TransferRule the registrar did not sign",
			withInput(d, registryTransferRuleTemplate, signedBy(base.payer)), base, canton.ErrPreapprovalMissing},
		{"refuses a transfer with no direct delivery",
			withInput(d, registryTransferRuleTemplate, dropped), base, canton.ErrPreapprovalMissing},
		{"refuses a holding of another instrument id", d,
			with(func(e *settlementExpectation) { e.instrument.ID = "CBTC" }), canton.ErrInsufficientInputs},
		{"refuses a holding someone else owns",
			withInput(d, registryHoldingTemplate, signedBy(usdcxAdmin, stranger)), base, canton.ErrInsufficientInputs},
		{"refuses inputs that do not cover the amount", d,
			with(func(e *settlementExpectation) { e.amount = "100.0000000000" }), canton.ErrInsufficientInputs},
	} {
		t.Run(tt.name, func(t *testing.T) {
			_, reason := proveSettlementPath(tt.d, tt.expect)
			require.Equal(t, tt.reason, reason)
		})
	}

	t.Run("refuses a factory preapproval for another instrument admin", func(t *testing.T) {
		other := "other::1220" + strings.Repeat("33", 32)
		_, reason := proveSettlementPath(d, with(func(e *settlementExpectation) {
			e.instrument.Admin = other
			e.trustedRegistrars = map[string][]string{other: nil}
		}))
		require.Equal(t, canton.ErrMalformedPayload, reason)
	})

	t.Run("reads a registry holding field by field", func(t *testing.T) {
		holding := *inputContract(d, &base.inputHoldingCids[0])
		amount, ok := registryHoldingAmount(&holding, base)
		require.True(t, ok)
		require.Equal(t, "29916193850", amount.String())

		other := "other::1220" + strings.Repeat("33", 32)
		holding.Signatories = []string{other, base.payer}
		_, ok = registryHoldingAmount(&holding, with(func(e *settlementExpectation) { e.instrument.Admin = other }))
		require.False(t, ok, "registrar field names another registrar")

		holding.Signatories = []string{usdcxAdmin, stranger}
		_, ok = registryHoldingAmount(&holding, with(func(e *settlementExpectation) { e.payer = stranger }))
		require.False(t, ok, "owner field names someone else")
	})

	t.Run("matches a rule and its exercise that both carry no contract id", func(t *testing.T) {
		// The reference compares the ids with ===, so two absent ids match.
		fresh := decodeFixture(t, readFixture(t, fxUSDCx))
		for _, x := range fresh.Exercises {
			if x.ChoiceID == registryDirectTransferChoice {
				x.ContractID = nil
			}
		}
		forged := withInput(fresh, registryTransferRuleTemplate, func(c prepared.StrictInputContract) *prepared.StrictInputContract {
			c.ContractID = nil
			return &c
		})
		_, reason := proveSettlementPath(forged, base)
		require.Empty(t, reason)

		twoWithout := withInput(forged, registryHoldingTemplate, func(c prepared.StrictInputContract) *prepared.StrictInputContract {
			c.ContractID = nil
			return &c
		})
		_, reason = proveSettlementPath(twoWithout, base)
		require.Equal(t, canton.ErrMalformedPayload, reason)
	})
}

// A holding whose argument has a label out of place at the amount (Canton
// Coin) or instrument (registry) position throws in the reference, which
// reads those fields outside its error guard, and its verify fails with no
// reason. Here the holding does not qualify.
func TestForgedHoldingLabelIsInsufficientInputs(t *testing.T) {
	t.Run("canton coin amount", func(t *testing.T) {
		raw := readFixture(t, fxCC)
		forged := relabel(t, raw, inputArgumentFields(inputIndex(t, raw, amuletHoldingTemplate)), 2, "balance")
		reason, payer := verifyReason(t, newScheme(newStub(), Config{}, at(preparedAt(t, raw))), inlinePayload(t, forged, hash), ccRequirements())
		require.Equal(t, canton.ErrInsufficientInputs, reason)
		require.Equal(t, ccSender, payer)
	})

	t.Run("registry instrument", func(t *testing.T) {
		raw := readFixture(t, fxUSDCx)
		forged := relabel(t, raw, inputArgumentFields(inputIndex(t, raw, registryHoldingTemplate)), 4, "asset")
		cfg := Config{SchemeConfig: canton.SchemeConfig{RegistryTrustedParties: map[string][]string{usdcxAdmin: {operator, bridge}}}}
		reason, _ := verifyReason(t, newScheme(newStub(), cfg, at(time.UnixMilli(usdcxNowMs))), inlinePayload(t, forged, hash), usdcxRequirements())
		require.Equal(t, canton.ErrInsufficientInputs, reason)
	})

	t.Run("a label elsewhere is caught by the guarded reads", func(t *testing.T) {
		raw := readFixture(t, fxCC)
		forged := relabel(t, raw, inputArgumentFields(inputIndex(t, raw, amuletHoldingTemplate)), 0, "amount")
		reason, _ := verifyReason(t, newScheme(newStub(), Config{}, at(preparedAt(t, raw))), inlinePayload(t, forged, hash), ccRequirements())
		require.Equal(t, canton.ErrInsufficientInputs, reason)
	})
}

func TestLedgerReads(t *testing.T) {
	require.True(t, sameParties([]string{"a", "b", "a"}, "b", "a"))
	require.False(t, sameParties([]string{"a"}, "a", "b"))
	require.False(t, sameParties([]string{"a", "c"}, "a", "b"))
	require.Nil(t, readRecord(nil))
	require.Nil(t, readRecord([]byte{0x3a, 0x01, 'x'}))
	_, ok := leafAt(nil, 0, "dso", prepared.LeafParty)
	require.False(t, ok)
	_, ok = numericAt(nil, 0, "amount")
	require.False(t, ok)
	_, ok = timestampMsAt(nil, 0, "validFrom")
	require.False(t, ok)

	d := decodeFixture(t, readFixture(t, fxUSDCx))
	holding := readRecord(d.InputContracts[inputIndex(t, readFixture(t, fxUSDCx), registryHoldingTemplate)].Argument)
	_, ok = leafAt(holding, 4, "instrument", prepared.LeafParty)
	require.False(t, ok, "a record is no leaf")
	_, ok = leafAt(holding, 6, "amount", prepared.LeafParty)
	require.False(t, ok, "a numeric is no party")
	v, ok := leafAt(holding, 6, "amount", prepared.LeafNumeric)
	require.True(t, ok)
	require.Equal(t, "2.9916193850", v)
}
