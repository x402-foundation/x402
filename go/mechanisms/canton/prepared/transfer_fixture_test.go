package prepared

import (
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

// Parties of the MainNet fixtures.
const (
	fxDSO        = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc"
	fxSync       = "global-domain::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc"
	fxCantex     = "Cantex::122090c527c437b93a66a7aa6d44fb641ff7a8386ef95430aed57e59e8e1bba45f53"
	fxCCSender   = "agent::122028b084b415befd2fc4b82de4caed3dc71c588d861d4d79df8955e1f6964de00a"
	fxSender     = "agent::1220ee6e28beea64a00657dc7ccc47f8502d21a2c29a56375456b2c61907758ec45d"
	fxProvider   = "Cantex-validator-1::122038c015864f106cfed48bb9106b7c89982368d27956ffcdfda6c38328f0909b8c"
	fxSelfMerch  = "caf5e4e35cfd1669::12209e866b13a9428411eb9db7448726ec31cf0bcf027d0d642a0c38653ba72515a5"
	fxUSDCxAdmin = "decentralized-usdc-interchain-rep::12208115f1e168dd7e792320be9c4ca720c751a02a3053c7606e1c1cd3dad9bf60ef"
	fxUSDCxRecv  = "devilXXX::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9"
	fxOperator   = "auth0_007c6643538f2eadd3e573dd05b9::12205bcc106efa0eaa7f18dc491e5c6f5fb9b0cc68dc110ae66f4ed6467475d7c78e"
	fxBridge     = "Bridge-Operator::1220c8448890a70e65f6906bd48d797ee6551f094e9e6a53e329fd5b2b549334f13f"
)

// ccExpect is the facilitator's expectation for the CC fixture, one second
// after it was prepared.
func ccExpect() Expectation {
	return Expectation{Sender: fxCCSender, Receiver: fxCantex, Amount: "0.0100000000", InstrumentID: "Amulet",
		InstrumentAdmin: fxDSO, RequireInputHoldings: true, Now: time.UnixMilli(1785664326778 + 1000)}
}

func TestAssertTransferCCFixture(t *testing.T) {
	raw := readFixture(t, "mainnet-transfer-preapproval-0.1.21.b64")
	tr := accepted(t, raw, ccExpect())
	require.Equal(t, int64(1785664446708), *tr.ExecuteBeforeMs)
	require.Len(t, tr.InputHoldingCids, 1)
	require.Nil(t, tr.Memo)
	accepted(t, raw, pin(ccExpect(), fxSync))

	d, err := DecodeStrict(raw)
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(*d.SynchronizerID, fxSync+"::"))
	accepted(t, raw, pin(ccExpect(), *d.SynchronizerID))
	require.Len(t, d.Nodes, 12)
	require.Len(t, d.InputContracts, 5)
	require.Equal(t, uint64(1785664446707999), *d.MaxLedgerEffectiveTime)
	require.Equal(t, "tfpay-c15f20a9-7a6e-4bcc-b7be-9bb3fe3b6248", *d.CommandID)
	require.Equal(t, "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules", d.RootExercise().TemplateQualifiedName)

	with := func(f func(e *Expectation)) Expectation {
		e := ccExpect()
		f(&e)
		return e
	}
	for _, tt := range []struct {
		name    string
		expect  Expectation
		code    string
		pattern string
	}{
		{"amount", with(func(e *Expectation) { e.Amount = "0.0200000000" }), canton.ErrAmountMismatch, "amount"},
		{"short amount", with(func(e *Expectation) { e.Amount = "0.02" }), canton.ErrAmountMismatch, "amount"},
		{"receiver", with(func(e *Expectation) { e.Receiver = "attacker::1220" + strings.Repeat("00", 32) }), canton.ErrMerchantMismatch, "receiver"},
		{"admin", with(func(e *Expectation) { e.InstrumentAdmin = "evil::1220" + strings.Repeat("22", 32) }), canton.ErrInstrumentIDMismatch, `instrumentId\.admin`},
		{"sender", with(func(e *Expectation) { e.Sender = "notme::1220" + strings.Repeat("bb", 32) }), canton.ErrMalformedPayload, "sender"},
		{"memo", with(func(e *Expectation) { e.Memo = "invoice-1" }), canton.ErrMemoMismatch, "transfer memo undefined"},
		{"synchronizer", pin(ccExpect(), "global-domain::1220"+strings.Repeat("00", 32)), canton.ErrMalformedPayload, "synchronizer_id"},
		{"unpinned admin", with(func(e *Expectation) { e.InstrumentAdmin = "" }), canton.ErrMalformedPayload, `unexpected party "DSO::`},
		{"past the max ledger effective time", with(func(e *Expectation) { e.Now = time.UnixMilli(1785664446707) }), canton.ErrExpired, "max_ledger_effective_time"},
	} {
		t.Run(tt.name, func(t *testing.T) { refused(t, raw, tt.expect, tt.code, tt.pattern) })
	}

	err = AssertSynchronizerMatches(d.SynchronizerID, "global-domain::1220"+strings.Repeat("00", 32))
	require.Equal(t, canton.ErrMalformedPayload, ReasonCode(err))
	require.NoError(t, AssertSynchronizerMatches(d.SynchronizerID, fxSync))
}

func TestAssertTransferUSDCxFixture(t *testing.T) {
	raw := readFixture(t, "mainnet-usdcx-transfer-preapproval.b64")
	d, err := DecodeStrict(raw)
	require.NoError(t, err)
	e := Expectation{Sender: d.ActAs[0], Receiver: fxUSDCxRecv, Amount: "0.0010000000", InstrumentID: "USDCx",
		InstrumentAdmin: fxUSDCxAdmin, RequireInputHoldings: true, Now: time.UnixMilli(1797952595000)}
	refused(t, raw, e, canton.ErrMalformedPayload, "unexpected part")
	e.TrustedRegistryParties = []string{fxOperator, fxBridge}
	tr := accepted(t, raw, e)
	require.Equal(t, fxUSDCxAdmin, tr.InstrumentAdmin)

	loggedOn := func(module, entity string) []byte {
		p, err := Decode(raw)
		require.NoError(t, err)
		for _, n := range p.Transaction.Nodes {
			if x := n.Exercise; x != nil && x.ChoiceID == "EventLog_HoldingsChange" {
				x.TemplateID = &Identifier{PackageID: x.TemplateID.PackageID, ModuleName: module, EntityName: entity}
			}
		}
		return encode(p)
	}
	// The registry logs a holding that has a label on its transfer rule.
	accepted(t, loggedOn("Utility.Registry.V0.Rule.Transfer", "TransferRule"), e)
	refused(t, loggedOn("Utility.Registry.Holding.V0.Holding", "Another"), e, canton.ErrMalformedPayload, "EventLog_HoldingsChange")
}

func TestAssertTransferProviderFixtures(t *testing.T) {
	distinct := readFixture(t, "mainnet-preapproval-distinct-provider.b64")
	self := readFixture(t, "mainnet-preapproval-self-provider.b64")
	base := func(receiver string) Expectation {
		return Expectation{Sender: fxSender, Receiver: receiver, Amount: "0.0001000000", InstrumentID: "Amulet",
			InstrumentAdmin: fxDSO, Now: time.Date(2026, 7, 28, 12, 37, 10, 0, time.UTC)}
	}
	accepted(t, distinct, base(fxCantex))
	accepted(t, self, base(fxSelfMerch))

	refused(t, distinct, base(fxSelfMerch), canton.ErrMerchantMismatch, "receiver")
	e := base(fxCantex)
	e.InstrumentAdmin = "DSO::1220" + strings.Repeat("0", 64)
	refused(t, distinct, e, canton.ErrInstrumentIDMismatch, `instrumentId\.admin`)
	e = base(fxCantex)
	e.Amount = "0.0002000000"
	refused(t, distinct, e, canton.ErrAmountMismatch, "amount")
	_, err := AssertTransferMatches(distinct, base(fxProvider))
	require.Error(t, err, "the provider is not a recipient")
	e = base(fxCantex)
	e.Now = time.Date(2026, 7, 29, 0, 0, 0, 0, time.UTC)
	refused(t, distinct, e, canton.ErrExpired, "past")
}

// The provider role, attacked with synthetic transactions in the live layout.
func TestAssertTransferProviderRole(t *testing.T) {
	const (
		pSender, pMerchant, pProvider = "agent::1220aaaa", "merchant::1220bbbb", "validator-1::1220cccc"
		pDSO, pAttacker, preCID       = "dso::1220dddd", "attacker::1220eeee", "00preapproval"
	)
	ok := transferOpts{sender: pSender, receiver: pMerchant, amount: "1.0000000000", admin: pDSO, id: "Amulet"}
	expect := Expectation{Sender: pSender, Receiver: pMerchant, Amount: "1.0000000000", InstrumentID: "Amulet",
		InstrumentAdmin: pDSO, Now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	preArg := func(d, r, p string) []byte {
		return vRecord(lv{"dso", vParty(d)}, lv{"receiver", vParty(r)}, lv{"provider", vParty(p)})
	}
	input := func(cid, template string, arg []byte, sigs ...string) []byte {
		created := cat(st(1, "2.1"), st(2, cid), st(3, "splice-amulet"), ln(4, identifier(template)), ln(5, arg), strs(6, sigs...), strs(7, sigs...))
		return cat(ln(1, created), vi(1000, 1))
	}
	exercise := func(id, choice, cid, template string, chosen []byte, children ...string) []byte {
		ex := cat(st(1, "2.1"), st(2, cid), ln(4, identifier(template)), st(9, choice), ln(10, chosen), vi(11, 1), strs(12, children...))
		return cat(st(1, id), ln(1000, ln(3, ex)))
	}
	// This "create" sits in the fetch member: its argument reads as a party.
	created := func(id, template string, arg []byte) []byte {
		cr := cat(st(1, "2.1"), st(2, "00created"), st(3, "splice-amulet"), ln(4, identifier(template)), ln(5, arg))
		return cat(st(1, id), ln(1000, ln(2, cr)))
	}
	build := func(rootArg []byte, extras [][]byte, inputs ...[]byte) []byte {
		var children []string
		for i := range extras {
			children = append(children, string(rune('1'+i)))
		}
		root := exercise("0", transferChoice, "00factory", "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules", rootArg, children...)
		md := cat(ln(2, cat(st(1, pSender), st(2, "cmd-1"))), st(3, "sync::1220ffff"))
		for _, ic := range inputs {
			md = append(md, ln(7, ic)...)
		}
		return wrapTx(append([][]byte{root}, extras...), []string{"0"}, md)
	}
	honestInput := input(preCID, PreapprovalTemplate, preArg(pDSO, pMerchant, pProvider), pDSO, pMerchant, pProvider)
	delivery := exercise("1", "TransferPreapproval_SendV2", preCID, PreapprovalTemplate, vRecord())
	arg := choiceArgument(ok)

	accepted(t, build(arg, [][]byte{delivery}, honestInput), expect)
	for name, raw := range map[string][]byte{
		"provider owns a created amulet": build(arg, [][]byte{delivery, created("2", "Splice.Amulet:Amulet", vRecord(lv{"owner", vParty(pProvider)}))}, honestInput),
		"provider in the root argument":  build(choiceArgument(ok, lv{"observers", vParty(pProvider)}), [][]byte{delivery}, honestInput),
		"preapproval of another receiver": build(arg, [][]byte{delivery},
			input(preCID, PreapprovalTemplate, preArg(pDSO, pAttacker, pProvider), pDSO, pAttacker, pProvider)),
		"preapproval of another dso": build(arg, [][]byte{delivery},
			input(preCID, PreapprovalTemplate, preArg(pAttacker, pMerchant, pProvider), pAttacker, pMerchant, pProvider)),
		"two preapprovals": build(arg, [][]byte{delivery}, honestInput,
			input("00decoy", PreapprovalTemplate, preArg(pDSO, pMerchant, pAttacker), pDSO, pMerchant, pAttacker)),
		"fourth signatory": build(arg, [][]byte{delivery},
			input(preCID, PreapprovalTemplate, preArg(pDSO, pMerchant, pProvider), pDSO, pMerchant, pProvider, pAttacker)),
		"delivery on another contract": build(arg, [][]byte{exercise("1", "TransferPreapproval_SendV2", "00other", PreapprovalTemplate, vRecord())}, honestInput),
		"no delivery":                  build(arg, nil, honestInput),
		"provider in an unrelated input": build(arg, nil,
			input("00amulet", "Splice.Amulet:Amulet", vRecord(lv{"owner", vParty(pProvider)}), pDSO, pProvider)),
	} {
		t.Run(name, func(t *testing.T) { refused(t, raw, expect, canton.ErrMalformedPayload, "unexpected part") })
	}
	marker := build(arg, [][]byte{delivery, created("2", "Splice.Amulet:FeaturedAppActivityMarker", vRecord(lv{"beneficiary", vParty(pAttacker)}))}, honestInput)
	refused(t, marker, expect, canton.ErrMalformedPayload, "attacker")
}

// A registry transfer to oneself settles through the internal transfer,
// which may create only the owner's holdings.
func TestAssertTransferRegistrySelf(t *testing.T) {
	const registrar = "registrar::1220abab"
	self := transferOpts{sender: sender, receiver: sender, amount: "1.0000000000", admin: registrar, id: "USDCx"}
	build := func(template string, noTemplate bool) []byte {
		return wrapTx([][]byte{
			exNode(exOpts{choice: transferChoice, chosen: choiceArgument(self), children: []string{"1"}}),
			exNode(exOpts{id: "1", choice: selfTransferChoice, cid: "00alloc", chosen: vRecord(), children: []string{"2", "3"},
				template: "Utility.Registry.App.V0.Service.AllocationFactory:AllocationFactory"}),
			exNode(exOpts{id: "2", choice: "Archive", cid: "00h1", chosen: vRecord(), template: registryHoldingTemplate}),
			crNode(crOpts{id: "3", template: template, noTemplate: noTemplate, arg: vRecord(lv{"owner", vParty(sender)}), signatories: []string{registrar, sender}}),
		}, []string{"0"}, metadata(mdOpts{}))
	}
	e := Expectation{Sender: sender, Receiver: sender, Amount: "1.0000000000", InstrumentID: "USDCx", InstrumentAdmin: registrar, Now: testNow}
	accepted(t, build(registryHoldingTemplate, false), e)
	refused(t, build("Utility.Registry.App.V0.Model.Transfer:TransferOffer", false), e, canton.ErrMalformedPayload,
		`creates "Utility\.Registry\.App\.V0\.Model\.Transfer:TransferOffer"`)
	refused(t, build("", true), e, canton.ErrMalformedPayload, "creates undefined")

	other := e
	other.Receiver = merchant
	_, err := AssertTransferMatches(build(registryHoldingTemplate, false), other)
	require.ErrorContains(t, err, `unexpected exercise(s) "AllocationFactory_TransferInternal"`)
}
