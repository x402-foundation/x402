package prepared

import (
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

var stranger = "stranger::1220" + strings.Repeat("44", 32)

// path is the arguments of ProveSettlementPath.
type path struct {
	d       *Strict
	t       Transfer
	trusted bool
	now     time.Time
}

func (p path) prove() (string, error) {
	return p.d.ProveSettlementPath(&p.t, p.trusted, p.now)
}

// with copies p with its transfer, trust and time altered.
func (p path) with(alter func(p *path)) path {
	alter(&p)
	return p
}

// on copies p for another transaction.
func (p path) on(d *Strict) path {
	p.d = d
	return p
}

// pathOf is the path of a fixture, at its preparation time.
func pathOf(t *testing.T, file string) path {
	t.Helper()
	d, err := DecodeStrict(readFixture(t, file))
	require.NoError(t, err)
	transfer, err := ExtractTransfer(d.RootExercise().ChosenValue)
	require.NoError(t, err)
	return path{d: d, t: *transfer, trusted: true, now: time.UnixMilli(int64(*d.PreparationTime / 1000))}
}

func proven(t *testing.T, p path, provider string) {
	t.Helper()
	got, err := p.prove()
	require.NoError(t, err)
	require.Equal(t, provider, got)
}

func unproven(t *testing.T, p path, code string) {
	t.Helper()
	got, err := p.prove()
	require.Error(t, err)
	require.Equal(t, code, ReasonCode(err))
	require.Empty(t, got)
}

// withInput copies d with the input contracts of template altered; alter
// returning nil drops the contract.
func withInput(d *Strict, template string, alter func(StrictInputContract) *StrictInputContract) *Strict {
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

func signedBy(parties ...string) func(StrictInputContract) *StrictInputContract {
	return func(c StrictInputContract) *StrictInputContract {
		c.Signatories = parties
		return &c
	}
}

func dropped(StrictInputContract) *StrictInputContract {
	return nil
}

// relabelled renames the label of record field position, keeping its value.
func relabelled(position int, label string) func(StrictInputContract) *StrictInputContract {
	return func(c StrictInputContract) *StrictInputContract {
		var fields []lv
		for i, e := range recordEntriesOrNil(c.Argument) {
			if i == position {
				e.Label = label
			}
			fields = append(fields, lv{e.Label, e.Value})
		}
		c.Argument = vRecord(fields...)
		return &c
	}
}

func TestProveSettlementPathCantonCoin(t *testing.T) {
	honest := pathOf(t, "mainnet-transfer-preapproval-0.1.21.b64")
	d := honest.d
	root := d.RootExercise()

	t.Run("proves the honest transfer and returns the preapproval provider", func(t *testing.T) {
		proven(t, honest, fxProvider)
	})

	for _, tt := range []struct {
		name string
		path path
		code string
	}{
		{"a factory the DSO did not sign", honest.on(withInput(d, amuletFactoryTemplate, signedBy(fxCCSender))), canton.ErrMalformedPayload},
		{"two input contracts under one contract id", honest.on(func() *Strict {
			dup := *d
			dup.InputContracts = append(append([]StrictInputContract(nil), d.InputContracts...), d.InputContracts[0])
			return &dup
		}()), canton.ErrMalformedPayload},
		{"a root on a contract that is not an input contract",
			honest.on(withContractID(d, root, "00"+strings.Repeat("ab", 33))), canton.ErrMalformedPayload},
		{"a root on an input contract that is no factory",
			honest.on(withContractID(d, root, honest.t.InputHoldingCids[0])), canton.ErrMalformedPayload},
		{"a root on no contract", honest.on(withContractID(d, root, "")), canton.ErrMalformedPayload},
		{"no root", honest.on(func() *Strict {
			none := *d
			none.Roots = nil
			return &none
		}()), canton.ErrMalformedPayload},
		{"an instrument admin other than the factory's signatory",
			honest.with(func(p *path) { p.t.InstrumentAdmin = stranger }), canton.ErrMalformedPayload},
		{"no preapproval of the merchant", honest.on(withInput(d, PreapprovalTemplate, dropped)), canton.ErrPreapprovalMissing},
		{"a preapproval for another receiver", honest.with(func(p *path) { p.t.Receiver = stranger }), canton.ErrPreapprovalMissing},
		{"a preapproval the transfer does not deliver through",
			honest.on(withContractID(d, exerciseOf(d, preapprovalSendChoice), "00"+strings.Repeat("ef", 33))), canton.ErrPreapprovalMissing},
		{"an expired preapproval",
			honest.with(func(p *path) { p.now = time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC) }), canton.ErrPreapprovalMissing},
		{"a preapproval that is not yet valid",
			honest.with(func(p *path) { p.now = time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC) }), canton.ErrPreapprovalMissing},
		{"inputs that do not cover the amount",
			honest.with(func(p *path) { p.t.Amount = "1000.0000000000" }), canton.ErrInsufficientInputs},
		{"a declared input that is not among the input contracts", honest.with(func(p *path) {
			p.t.InputHoldingCids = []string{p.t.InputHoldingCids[0], "00" + strings.Repeat("cd", 33)}
		}), canton.ErrInsufficientInputs},
		{"a repeated input", honest.with(func(p *path) {
			p.t.InputHoldingCids = []string{p.t.InputHoldingCids[0], p.t.InputHoldingCids[0]}
		}), canton.ErrInsufficientInputs},
		{"no inputs", honest.with(func(p *path) { p.t.InputHoldingCids = nil }), canton.ErrInsufficientInputs},
		{"a malformed amount", honest.with(func(p *path) { p.t.Amount = "0.01000000001" }), canton.ErrInsufficientInputs},
		{"a holding someone else owns",
			honest.on(withInput(d, amuletHoldingTemplate, signedBy(fxDSO, stranger))), canton.ErrInsufficientInputs},
		{"a holding of the payer signed by someone else too",
			honest.on(withInput(d, amuletHoldingTemplate, signedBy(fxDSO, fxCCSender, stranger))), canton.ErrInsufficientInputs},
		{"a holding whose owner field names someone else",
			honest.on(withInput(d, amuletHoldingTemplate, signedBy(fxDSO, stranger))).
				with(func(p *path) { p.t.Sender = stranger }), canton.ErrInsufficientInputs},
		{"a holding with a label out of place",
			honest.on(withInput(d, amuletHoldingTemplate, relabelled(2, "balance"))), canton.ErrInsufficientInputs},
	} {
		t.Run("refuses "+tt.name, func(t *testing.T) { unproven(t, tt.path, tt.code) })
	}

	t.Run("covers an amount equal to the inputs", func(t *testing.T) {
		holding := d.inputContract(&honest.t.InputHoldingCids[0])
		require.NotNil(t, holding)
		amount := entryAt(recordEntriesOrNil(holding.Argument), 2, "amount")
		require.NotNil(t, amount)
		initial, ok := leafAt(recordEntriesOrNil(amount.Value), 0, "initialAmount", LeafNumeric)
		require.True(t, ok)
		proven(t, honest.with(func(p *path) { p.t.Amount = initial }), fxProvider)
	})
}

// exerciseOf is the first exercise of choice.
func exerciseOf(d *Strict, choice string) *StrictExercise {
	for _, x := range d.Exercises {
		if x.ChoiceID == choice {
			return x
		}
	}
	return nil
}

// withExercise copies d with exercise x replaced.
func withExercise(d *Strict, x, replacement *StrictExercise) *Strict {
	out := *d
	out.Exercises, out.Nodes = nil, nil
	for _, e := range d.Exercises {
		if e == x {
			e = replacement
		}
		out.Exercises = append(out.Exercises, e)
	}
	for _, n := range d.Nodes {
		if n.Exercise == x {
			n.Exercise = replacement
		}
		out.Nodes = append(out.Nodes, n)
	}
	return &out
}

func withContractID(d *Strict, x *StrictExercise, id string) *Strict {
	moved := *x
	moved.ContractID = &id
	return withExercise(d, x, &moved)
}

func TestProveSettlementPathPreapprovalProviders(t *testing.T) {
	const selfProvided, distinct = "mainnet-preapproval-self-provider.b64", "mainnet-preapproval-distinct-provider.b64"

	t.Run("proves a merchant that is its own provider", func(t *testing.T) {
		p := pathOf(t, selfProvided)
		require.Equal(t, fxSelfMerch, p.t.Receiver)
		proven(t, p, fxSelfMerch)
	})

	t.Run("proves a merchant whose validator is its provider", func(t *testing.T) {
		proven(t, pathOf(t, distinct), fxProvider)
	})

	p := pathOf(t, selfProvided)
	for name, d := range map[string]*Strict{
		"a self-provided preapproval with a third, foreign signatory": withInput(p.d, PreapprovalTemplate, func(c StrictInputContract) *StrictInputContract {
			c.Signatories = append(append([]string(nil), c.Signatories...), stranger)
			return &c
		}),
		"two preapprovals": func() *Strict {
			doubled := *p.d
			withInput(p.d, PreapprovalTemplate, func(c StrictInputContract) *StrictInputContract {
				decoy := "00decoy"
				c.ContractID = &decoy
				doubled.InputContracts = append(append([]StrictInputContract(nil), p.d.InputContracts...), c)
				return nil
			})
			return &doubled
		}(),
		"a preapproval without a contract id": withInput(p.d, PreapprovalTemplate, func(c StrictInputContract) *StrictInputContract {
			empty := ""
			c.ContractID = &empty
			return &c
		}),
	} {
		t.Run("refuses "+name, func(t *testing.T) { unproven(t, p.on(d), canton.ErrPreapprovalMissing) })
	}
}

func TestProveSettlementPathRegistryToken(t *testing.T) {
	honest := pathOf(t, "mainnet-usdcx-transfer-preapproval.b64")
	d := honest.d
	move := exerciseOf(d, registryDirectTransferChoice)
	other := "other::1220" + strings.Repeat("33", 32)

	t.Run("proves the honest transfer", func(t *testing.T) {
		proven(t, honest, "")
	})

	for _, tt := range []struct {
		name string
		path path
		code string
	}{
		{"a registrar the caller does not settle for", honest.with(func(p *path) { p.trusted = false }), canton.ErrMalformedPayload},
		{"a factory preapproval not signed by the receiver alone",
			honest.on(withInput(d, registryFactoryTemplate, signedBy(fxSender))), canton.ErrMalformedPayload},
		{"a receiver other than the factory preapproval's",
			honest.with(func(p *path) { p.t.Receiver = stranger }), canton.ErrMalformedPayload},
		{"a factory preapproval for another instrument admin",
			honest.with(func(p *path) { p.t.InstrumentAdmin = other }), canton.ErrMalformedPayload},
		{"a TransferRule the registrar did not sign",
			honest.on(withInput(d, registryTransferRuleTemplate, signedBy(fxSender))), canton.ErrPreapprovalMissing},
		{"a TransferRule that is not among the input contracts",
			honest.on(withInput(d, registryTransferRuleTemplate, dropped)), canton.ErrPreapprovalMissing},
		{"a TransferRule of another registrar",
			honest.on(withInput(d, registryTransferRuleTemplate, func(c StrictInputContract) *StrictInputContract {
				c.Argument = vRecord(lv{"operator", vParty(fxOperator)}, lv{"provider", vParty(other)}, lv{"registrar", vParty(other)})
				return &c
			})), canton.ErrPreapprovalMissing},
		{"no direct delivery", honest.on(withExercise(d, move, &StrictExercise{ChoiceID: "Archive"})), canton.ErrPreapprovalMissing},
		{"a rule that moves another transfer", honest.on(withExercise(d, move, func() *StrictExercise {
			moved := *move
			moved.ChosenValue = vRecord(lv{"transfer", transferRecord(okTransfer())})
			return &moved
		}())), canton.ErrPreapprovalMissing},
		{"a rule without a transfer", honest.on(withExercise(d, move, func() *StrictExercise {
			moved := *move
			moved.ChosenValue = vRecord()
			return &moved
		}())), canton.ErrPreapprovalMissing},
		{"a second direct transfer", honest.on(func() *Strict {
			twice := *d
			twice.Exercises = append(append([]*StrictExercise(nil), d.Exercises...), move)
			return &twice
		}()), canton.ErrPreapprovalMissing},
		{"a holding of another instrument id", honest.with(func(p *path) { p.t.InstrumentID = "CBTC" }), canton.ErrInsufficientInputs},
		{"a holding someone else owns",
			honest.on(withInput(d, registryHoldingTemplate, signedBy(fxUSDCxAdmin, stranger))), canton.ErrInsufficientInputs},
		{"a holding with a label out of place",
			honest.on(withInput(d, registryHoldingTemplate, relabelled(4, "asset"))), canton.ErrInsufficientInputs},
		{"inputs that do not cover the amount",
			honest.with(func(p *path) { p.t.Amount = "100.0000000000" }), canton.ErrInsufficientInputs},
	} {
		t.Run("refuses "+tt.name, func(t *testing.T) { unproven(t, tt.path, tt.code) })
	}

	t.Run("reads a registry holding field by field", func(t *testing.T) {
		holding := *d.inputContract(&honest.t.InputHoldingCids[0])
		amount, ok := registryHoldingAmount(&holding, &honest.t)
		require.True(t, ok)
		require.Equal(t, "29916193850", amount.String())

		holding.Signatories = []string{other, honest.t.Sender}
		p := honest.with(func(p *path) { p.t.InstrumentAdmin = other })
		_, ok = registryHoldingAmount(&holding, &p.t)
		require.False(t, ok, "registrar field names another registrar")

		holding.Signatories = []string{fxUSDCxAdmin, stranger}
		p = honest.with(func(p *path) { p.t.Sender = stranger })
		_, ok = registryHoldingAmount(&holding, &p.t)
		require.False(t, ok, "owner field names someone else")
	})
}

func TestLedgerReads(t *testing.T) {
	require.True(t, sameParties([]string{"a", "b", "a"}, "b", "a"))
	require.False(t, sameParties([]string{"a"}, "a", "b"))
	require.False(t, sameParties([]string{"a", "c"}, "a", "b"))
	_, ok := leafAt(nil, 0, "dso", LeafParty)
	require.False(t, ok)
	_, ok = numericAt(nil, 0, "amount")
	require.False(t, ok)
	_, ok = timestampMsAt(nil, 0, "validFrom")
	require.False(t, ok)

	withoutID := []StrictInputContract{{}, {}}
	require.False(t, duplicateContractIDs(withoutID[:1]))
	require.True(t, duplicateContractIDs(withoutID), "two contracts without an id")

	p := pathOf(t, "mainnet-usdcx-transfer-preapproval.b64")
	holding := recordEntriesOrNil(p.d.inputContract(&p.t.InputHoldingCids[0]).Argument)
	_, ok = leafAt(holding, 4, "instrument", LeafParty)
	require.False(t, ok, "a record is no leaf")
	_, ok = leafAt(holding, 6, "amount", LeafParty)
	require.False(t, ok, "a numeric is no party")
	v, ok := leafAt(holding, 6, "amount", LeafNumeric)
	require.True(t, ok)
	require.Equal(t, "2.9916193850", v)
}
