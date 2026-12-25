package prepared

import (
	"errors"
	"regexp"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

var testNow = time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)

func micros(t time.Time) uint64 { return uint64(t.UnixMicro()) }

func accepted(t *testing.T, raw []byte, e Expectation) *Transfer {
	t.Helper()
	tr, err := AssertTransferMatches(raw, e)
	require.NoError(t, err)
	return tr
}

// refused asserts a refusal with code and a message matching pattern.
func refused(t *testing.T, raw []byte, e Expectation, code, pattern string) *Error {
	t.Helper()
	_, err := AssertTransferMatches(raw, e)
	var pe *Error
	require.True(t, errors.As(err, &pe), "want *Error, got %v", err)
	require.Equal(t, code, pe.Code, pe.Error())
	if pattern != "" {
		require.Regexp(t, regexp.MustCompile(pattern), pe.Error())
	}
	return pe
}

func TestDecodeStrictSynthetic(t *testing.T) {
	d, err := DecodeStrict(buildPrepared(preparedOpts{transferOpts: okTransfer()}))
	require.NoError(t, err)
	require.Equal(t, []string{sender}, d.ActAs)
	require.Len(t, d.Exercises, 1)
	require.Equal(t, transferChoice, d.Exercises[0].ChoiceID)
	require.Equal(t, "00factory", *d.RootExercise().ContractID)

	_, err = DecodeStrict(nil)
	require.Equal(t, canton.ErrMalformedPayload, ReasonCode(err))
}

func TestExtractTransferLabels(t *testing.T) {
	for _, noLabels := range []bool{false, true} {
		o := okTransfer()
		o.noLabels = noLabels
		d, err := DecodeStrict(buildPrepared(preparedOpts{transferOpts: o}))
		require.NoError(t, err)
		tr, err := ExtractTransfer(d.Exercises[0].ChosenValue)
		require.NoError(t, err)
		require.Equal(t, &Transfer{Sender: sender, Receiver: merchant, Amount: "1.0000000000", InstrumentAdmin: dso, InstrumentID: "Amulet"}, tr)
	}
}

// Honest shapes pass, every tamper fails.
func TestAssertTransferSynthetic(t *testing.T) {
	ok := okTransfer()
	with := func(f func(o *preparedOpts)) []byte {
		o := preparedOpts{transferOpts: ok}
		f(&o)
		return buildPrepared(o)
	}
	exp := simpleExpect()
	pinned := exp
	pinned.InstrumentAdmin = dso

	for name, raw := range map[string][]byte{
		"labelled":   with(func(*preparedOpts) {}),
		"label-free": with(func(o *preparedOpts) { o.noLabels = true }),
		"allowed genmap": with(func(o *preparedOpts) {
			o.transferExtra = []lv{{"meta", vGenMap([2][]byte{vParty(merchant), vParty(sender)})}}
		}),
		"low-level":       wrapTx([][]byte{honestRoot(ok)}, []string{"0"}, metadata(mdOpts{})),
		"any contract id": with(func(o *preparedOpts) { o.contractID = "00whatever-relay-cid" }),
	} {
		t.Run(name, func(t *testing.T) { accepted(t, raw, exp) })
	}

	malformed := canton.ErrMalformedPayload
	tests := []struct {
		name    string
		raw     []byte
		expect  Expectation
		code    string
		pattern string
	}{
		{"dotted receiver, intended one as text decoy", with(func(o *preparedOpts) {
			o.receiver = "att.acker::nonHEXns"
			o.transferExtra = []lv{{"decoy", vText(merchant)}}
		}), exp, canton.ErrMerchantMismatch, "receiver"},
		{"intended receiver only in a list", with(func(o *preparedOpts) {
			o.receiver = attacker
			o.transferExtra = []lv{{"observers", vList(vParty(merchant))}}
		}), exp, canton.ErrMerchantMismatch, "receiver"},
		{"admin set to the attacking receiver", with(func(o *preparedOpts) { o.receiver, o.admin = attacker, attacker }),
			exp, canton.ErrMerchantMismatch, "receiver"},
		{"swapped instrument", with(func(o *preparedOpts) { o.id = "Sketchcoin" }), exp, canton.ErrInstrumentIDMismatch, `instrumentId\.id`},
		{"inflated amount, intended one as text", with(func(o *preparedOpts) {
			o.amount = "9999.0000000000"
			o.transferExtra = []lv{{"memoAmount", vText("1.0000000000")}}
		}), exp, canton.ErrAmountMismatch, "amount"},
		{"inflated amount, intended one as numeric", with(func(o *preparedOpts) {
			o.amount = "9999.0000000000"
			o.transferExtra = []lv{{"feeHint", vNumeric("1.0000000000")}}
		}), exp, canton.ErrAmountMismatch, "amount"},
		{"numeric twice", with(func(o *preparedOpts) { o.amountValue = cat(vNumeric("1.0000000000"), vNumeric("9999.0000000000")) }),
			exp, malformed, "Value.numeric set 2 times"},
		{"numeric twice, both intended", with(func(o *preparedOpts) { o.amountValue = cat(vNumeric("1.0000000000"), vNumeric("1.0000000000")) }),
			exp, malformed, "ambiguous"},
		{"numeric and party", with(func(o *preparedOpts) { o.amountValue = cat(vNumeric("1.0000000000"), vParty(attacker)) }),
			exp, malformed, "more than one oneof member"},
		{"amount label twice", with(func(o *preparedOpts) { o.transferExtra = []lv{{"amount", vNumeric("9999.0000000000")}} }),
			exp, malformed, `duplicate field label "amount"`},
		{"second leg party", with(func(o *preparedOpts) { o.transferExtra = []lv{{"secondLeg", vParty("att.acker::1220beef")}} }),
			exp, malformed, `unexpected party "att\.acker::1220beef"`},
		{"rollback", wrapTx([][]byte{honestRoot(ok, "1"), rollbackNode("1", "2"), exNode(exOpts{id: "2", choice: "Archive", chosen: vRecord(), cid: "00x"})}, []string{"0"}, metadata(mdOpts{})),
			exp, malformed, "rollback node"},
		{"second transfer", with(func(o *preparedOpts) {
			o.secondChoice = transferChoice
			r := ok
			r.receiver = attacker
			o.secondArg = choiceArgument(r)
		}), exp, malformed, "contains 2 transfer exercises"},
		{"burn alongside", with(func(o *preparedOpts) { o.secondChoice = "Amulet_Burn" }), exp, malformed, `unexpected exercise\(s\) "Amulet_Burn"`},
		{"act as attacker", with(func(o *preparedOpts) { o.actAs = []string{attacker} }), exp, malformed, `acts as \["att\.acker::1220dead"\]`},
		{"empty act as", with(func(o *preparedOpts) { o.actAs = []string{} }), exp, malformed, "empty act_as"},
		{"tampered sender", with(func(o *preparedOpts) { o.sender, o.actAs = attacker, []string{sender} }), exp, malformed, "sender"},
		{"no transfer", with(func(o *preparedOpts) { o.choiceID = "Amulet_Transfer_Other" }), exp, malformed, "contains no TransferFactory_Transfer exercise"},
		{"party as a genmap value", with(func(o *preparedOpts) {
			o.transferExtra = []lv{{"meta", vGenMap([2][]byte{vText("beneficiary"), vParty("att.acker::1220beef")})}}
		}), exp, malformed, `unexpected party "att\.acker::1220beef"`},
		{"party as a genmap key", with(func(o *preparedOpts) {
			o.transferExtra = []lv{{"meta", vGenMap([2][]byte{vParty(attacker), vText("x")})}}
		}), exp, malformed, "unexpected party"},
		{"pinned admin, attacker admin owns a consequence", wrapTx([][]byte{
			exNode(exOpts{choice: transferChoice, chosen: choiceArgument(transferOpts{sender: sender, receiver: merchant, amount: "1.0000000000", admin: attacker, id: "Amulet"}), children: []string{"1"}}),
			crNode(crOpts{id: "1", arg: vRecord(lv{"owner", vParty(attacker)}, lv{"amount", vNumeric("1000000.0")})}),
		}, []string{"0"}, metadata(mdOpts{})), pinned, canton.ErrInstrumentIDMismatch, `instrumentId\.admin`},
		{"unpinned attacker admin as an extra root leaf", wrapTx([][]byte{
			exNode(exOpts{choice: transferChoice, chosen: choiceArgument(transferOpts{sender: sender, receiver: merchant, amount: "1.0000000000", admin: attacker, id: "Amulet"}, lv{"", vParty(attacker)})}),
		}, []string{"0"}, metadata(mdOpts{})), exp, malformed, "unexpected party"},
		{"unpinned attacker admin owns a consequence", wrapTx([][]byte{
			exNode(exOpts{choice: transferChoice, chosen: choiceArgument(transferOpts{sender: sender, receiver: merchant, amount: "1.0000000000", admin: attacker, id: "Amulet"}), children: []string{"1"}}),
			crNode(crOpts{id: "1", arg: vRecord(lv{"owner", vParty(attacker)})}),
		}, []string{"0"}, metadata(mdOpts{})), exp, malformed, "unexpected party"},
		{"attacker stakeholder of a consequence", wrapTx([][]byte{honestRoot(ok, "1"),
			crNode(crOpts{id: "1", arg: vRecord(lv{"owner", vParty(sender)}), stakeholders: []string{sender, attacker}})},
			[]string{"0"}, metadata(mdOpts{})), exp, malformed, "unexpected party"},
		{"attacker key maintainer of a consequence", wrapTx([][]byte{honestRoot(ok, "1"),
			crNode(crOpts{id: "1", arg: vRecord(lv{"sender", vParty(sender)}), stakeholders: []string{sender}, key: gkwm(nil, attacker)})},
			[]string{"0"}, metadata(mdOpts{})), exp, malformed, "unexpected party"},
		{"attacker in the root key value", wrapTx([][]byte{
			exNode(exOpts{choice: transferChoice, chosen: choiceArgument(ok), key: gkwm(vRecord(lv{"owner", vParty(attacker)}), sender)})},
			[]string{"0"}, metadata(mdOpts{})), exp, malformed, "unexpected party"},
		{"attacker input contract signatory", wrapTx([][]byte{honestRoot(ok)}, []string{"0"},
			metadata(mdOpts{inputs: [][]byte{inputContract(crOpts{arg: vRecord(lv{"owner", vParty(sender)}), signatories: []string{sender, attacker}})}})),
			exp, malformed, "unexpected party"},
		{"inflated amount under a junk label", wrapTx([][]byte{exNode(exOpts{choice: transferChoice, chosen: vRecord(
			lv{"expectedAdmin", vParty(dso)},
			lv{"transfer", vRecord(lv{"sender", vParty(sender)}, lv{"receiver", vParty(merchant)}, lv{"___junk", vNumeric("9999.0000000000")},
				lv{"amount", vNumeric("1.0000000000")}, lv{"instrumentId", instrumentRecord(ok)})},
			lv{"extraArgs", vRecord()})})}, []string{"0"}, metadata(mdOpts{})), exp, malformed, "label/position divergence"},
		{"exercise without a chosen value", wrapTx([][]byte{honestRoot(ok, "1"),
			exNode(exOpts{id: "1", choice: "Amulet_Burn", signatories: []string{sender}})}, []string{"0"}, metadata(mdOpts{})),
			exp, malformed, `exercise node \(id "1"\) whose choice argument could not be decoded`},
		{"party in an unknown value member", wrapTx([][]byte{honestRoot(ok, "1"),
			crNode(crOpts{id: "1", arg: vRecord(lv{"x", ln(99, vParty(attacker))})})}, []string{"0"}, metadata(mdOpts{})),
			exp, malformed, "unknown oneof member"},
		{"max record time past", wrapTx([][]byte{honestRoot(ok)}, []string{"0"},
			metadata(mdOpts{maxRecord: u64(micros(testNow.Add(-time.Hour)))})), exp, canton.ErrExpired, "max_record_time"},
		{"max ledger effective time past", wrapTx([][]byte{honestRoot(ok)}, []string{"0"},
			metadata(mdOpts{maxLET: u64(micros(testNow))})), exp, canton.ErrExpired, "max_ledger_effective_time"},
		{"min ledger effective time a year ahead", wrapTx([][]byte{honestRoot(ok)}, []string{"0"},
			metadata(mdOpts{minLET: u64(micros(testNow.AddDate(1, 0, 0)))})), exp, canton.ErrExpired, `min_ledger_effective_time \(2027-12-16T12:00:00\.000Z\)`},
		{"min ledger effective time past the date range", wrapTx([][]byte{honestRoot(ok)}, []string{"0"},
			metadata(mdOpts{minLET: u64(8_640_000_000_000_001_000)})), exp, malformed, "Invalid time value"},
		{"preparation time two days ago", wrapTx([][]byte{honestRoot(ok)}, []string{"0"},
			metadata(mdOpts{prep: u64(micros(testNow.Add(-48 * time.Hour)))})), exp, malformed, "preparation_time"},
		{"relay synchronizer", wrapTx([][]byte{honestRoot(ok)}, []string{"0"}, metadata(mdOpts{sync: "relay-domain::beef"})),
			pin(exp, "intended-domain::cafe"), malformed, `synchronizer_id is "relay-domain::beef"`},
		{"no synchronizer", wrapTx([][]byte{honestRoot(ok)}, []string{"0"}, metadata(mdOpts{noSync: true})),
			pin(exp, "intended-domain::cafe"), malformed, "has no synchronizer_id"},
		{"two roots", wrapTx([][]byte{honestRoot(ok), exNode(exOpts{id: "1", choice: "Archive", chosen: vRecord()})}, []string{"0", "1"},
			metadata(mdOpts{})), exp, malformed, "has 2 root nodes"},
		{"orphan", wrapTx([][]byte{honestRoot(ok), exNode(exOpts{id: "1", choice: "Archive", chosen: vRecord()})}, []string{"0"},
			metadata(mdOpts{})), exp, malformed, `not reachable from the root \(ids "1"\)`},
		{"missing children, last one first", wrapTx([][]byte{honestRoot(ok, "7", "8")}, []string{"0"}, metadata(mdOpts{})),
			exp, malformed, `child node id "8"`},
		{"unrecognized node version", wrapTx([][]byte{honestRoot(ok, "1"), cat(st(1, "1"), ln(1001, nil))}, []string{"0"}, metadata(mdOpts{})),
			exp, malformed, "unrecognized node version"},
		{"node without a node type", wrapTx([][]byte{honestRoot(ok, "1"), cat(st(1, "1"), ln(1000, nil))}, []string{"0"}, metadata(mdOpts{})),
			exp, malformed, "unknown or ambiguous node type"},
		{"root that is a create", wrapTx([][]byte{crNode(crOpts{id: "1", arg: vRecord()}), honestRoot(ok)}, []string{"1"}, metadata(mdOpts{})),
			exp, malformed, `got node type "create"`},
		{"root that is a consequence", wrapTx([][]byte{exNode(exOpts{id: "1", choice: "Archive", chosen: vRecord(), children: []string{"0"}}), honestRoot(ok)},
			[]string{"1"}, metadata(mdOpts{})), exp, malformed, `root exercise is "Archive"`},
		{"missing root", wrapTx([][]byte{honestRoot(ok)}, []string{"5"}, metadata(mdOpts{})), exp, malformed, `root id "5" does not match`},
		{"duplicate node id", wrapTx([][]byte{honestRoot(ok, "1"), crNode(crOpts{id: "1", arg: vRecord()}), crNode(crOpts{id: "1", arg: vRecord()})},
			[]string{"0"}, metadata(mdOpts{})), exp, malformed, `duplicate node id "1"`},
		{"a contract created for the payer without the admin", wrapTx([][]byte{honestRoot(ok, "1"),
			crNode(crOpts{id: "1", template: "Splice.Delegation:PowerOfAttorney", arg: vRecord(), signatories: []string{sender, merchant}})},
			[]string{"0"}, metadata(mdOpts{})), pinned, malformed, "without the token's admin"},
		{"a contract of the payer archived without the admin", wrapTx([][]byte{honestRoot(ok, "1"),
			exNode(exOpts{id: "1", choice: "Archive", chosen: vRecord(), signatories: []string{sender}})},
			[]string{"0"}, metadata(mdOpts{})), pinned, malformed, "without the token's admin"},
		{"fetch signed by an unproven provider", wrapTx([][]byte{honestRoot(ok, "1"), fetchNode("1", provider)}, []string{"0"}, metadata(mdOpts{})),
			exp, malformed, `unexpected party "validator-1::1220cccc"`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if e := refused(t, tt.raw, tt.expect, tt.code, tt.pattern); e.Mismatch {
				require.Equal(t, tt.code, ClassifyMismatch(e.Error()))
			}
		})
	}
}

func pin(e Expectation, sync any) Expectation {
	e.SynchronizerID, e.HasSynchronizerID = sync, true
	return e
}

func rollbackNode(id string, children ...string) []byte {
	return cat(st(1, id), ln(1000, ln(4, strs(1, children...))))
}

func TestAssertTransferTrustedAdminInConsequence(t *testing.T) {
	raw := wrapTx([][]byte{honestRoot(okTransfer(), "1"), crNode(crOpts{id: "1",
		arg:         vRecord(lv{"admin", vParty(dso)}, lv{"sender", vParty(sender)}, lv{"receiver", vParty(merchant)}),
		signatories: []string{sender, dso}, stakeholders: []string{sender, dso, merchant}})}, []string{"0"}, metadata(mdOpts{}))
	e := simpleExpect()
	refused(t, raw, e, canton.ErrMalformedPayload, `unexpected party "dso\.global::nonhexNS99"`)
	e.InstrumentAdmin = dso
	accepted(t, raw, e)
}

func TestAssertTransferSynchronizerPins(t *testing.T) {
	raw := func(sync string) []byte {
		return wrapTx([][]byte{honestRoot(okTransfer())}, []string{"0"}, metadata(mdOpts{sync: sync}))
	}
	e := simpleExpect()
	accepted(t, raw("sync.intended::1220aaaa"), pin(e, "sync.intended::1220aaaa"))
	accepted(t, raw("sync.intended::1220aaaa::35-2"), pin(e, "sync.intended::1220aaaa"))
	refused(t, raw("sync.attacker::1220evil"), pin(e, "sync.intended::1220aaaa"), canton.ErrMalformedPayload, "relay-chosen synchronizer")
	accepted(t, raw("anything"), e)
}

func TestAssertTransferContractAndTemplatePins(t *testing.T) {
	raw := func(cid string) []byte {
		return buildPrepared(preparedOpts{transferOpts: okTransfer(), contractID: cid})
	}
	e := simpleExpect()
	accepted(t, raw("00relayCidWhatever"), e)
	e.ExpectedContractID = "00factoryAbc"
	accepted(t, raw("00factoryAbc"), e)
	refused(t, raw("00attackerFactory"), e, canton.ErrMalformedPayload, `targets contract "00attackerFactory"`)

	noCID := wrapTx([][]byte{exNode(exOpts{choice: transferChoice, chosen: choiceArgument(okTransfer()), noCID: true})}, []string{"0"}, metadata(mdOpts{}))
	refused(t, noCID, e, canton.ErrMalformedPayload, "no decodable contract_id")

	e = simpleExpect()
	e.TemplateQualifiedName = "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules"
	accepted(t, raw("00x"), simpleExpect())
	templated := wrapTx([][]byte{exNode(exOpts{choice: transferChoice, chosen: choiceArgument(okTransfer())})}, []string{"0"}, metadata(mdOpts{}))
	accepted(t, templated, e)
	e.TemplateQualifiedName = "Other:Factory"
	refused(t, templated, e, canton.ErrMalformedPayload, `runs against template "Splice\.ExternalPartyAmuletRules:ExternalPartyAmuletRules"`)
	untemplated := wrapTx([][]byte{exNode(exOpts{choice: transferChoice, chosen: choiceArgument(okTransfer()), noTemplate: true})}, []string{"0"}, metadata(mdOpts{}))
	refused(t, untemplated, e, canton.ErrMalformedPayload, "no decodable template_id")
}

// The engine binds the transfer at position 1 only: a decoy elsewhere is
// never read, and a mistyped field at position 1 is refused.
func TestExtractTransferPositional(t *testing.T) {
	instrument := vRecord(lv{"", vParty(dso)}, lv{"", vText("Amulet")})
	transfer := func(fields map[int][]byte) []byte {
		vals := [][]byte{vParty(sender), vParty(merchant), vNumeric("1.0"), instrument}
		for i, v := range fields {
			vals[i] = v
		}
		return vRecord(lv{"", vals[0]}, lv{"", vals[1]}, lv{"", vals[2]}, lv{"", vals[3]})
	}
	choice := func(pos0, pos1, pos2 []byte) []byte {
		if pos0 == nil {
			pos0 = vParty(dso)
		}
		if pos2 == nil {
			pos2 = vRecord(lv{"", vRecord()})
		}
		return vRecord(lv{"", pos0}, lv{"", pos1}, lv{"", pos2})
	}
	single := func(chosen []byte) []byte {
		return wrapTx([][]byte{exerciseNode(transferChoice, chosen, "00factory")}, []string{"0"}, metadata(mdOpts{}))
	}
	decoy := transfer(nil)
	e := simpleExpect()
	e.Amount = "1.0"
	for name, tt := range map[string]struct {
		chosen []byte
		err    string
	}{
		"optional sender, decoy at 0":   {choice(decoy, transfer(map[int][]byte{0: vOptional(vParty(sender)), 2: vNumeric("9999.0")}), nil), "transfer.sender is not a party"},
		"list receiver, decoy at 0":     {choice(decoy, transfer(map[int][]byte{1: vList(vParty(merchant)), 2: vNumeric("9999.0")}), nil), "transfer.receiver is not a party"},
		"optional amount, decoy at 0":   {choice(decoy, transfer(map[int][]byte{2: vOptional(vNumeric("9999.0"))}), nil), "transfer.amount is not numeric"},
		"optional sender, decoy at 2":   {choice(nil, transfer(map[int][]byte{0: vOptional(vParty(sender))}), decoy), "transfer.sender is not a party"},
		"text admin":                    {choice(nil, transfer(map[int][]byte{3: vRecord(lv{"", vText(dso)}, lv{"", vText("Amulet")})}), nil), "instrumentId.admin is not a party"},
		"party id":                      {choice(nil, transfer(map[int][]byte{3: vRecord(lv{"", vParty(dso)}, lv{"", vParty("x")})}), nil), "instrumentId.id is not text"},
		"no instrument":                 {choice(nil, vRecord(lv{"", vParty(sender)}, lv{"", vParty(merchant)}, lv{"", vNumeric("1.0")}), nil), "transfer.instrumentId missing"},
		"no transfer":                   {vRecord(lv{"", vParty(dso)}), "could not locate transfer record"},
		"transfer labelled elsewhere":   {vRecord(lv{"transfer", vParty(dso)}, lv{"", decoy}), `labelled "transfer" appears at position 0`},
		"position 1 labelled otherwise": {vRecord(lv{"", vParty(dso)}, lv{"extraArgs", decoy}), `position 1 is labelled "extraArgs"`},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := ExtractTransfer(tt.chosen)
			require.ErrorContains(t, err, tt.err)
			require.Equal(t, canton.ErrMalformedPayload, ReasonCode(err))
			_, err = AssertTransferMatches(single(tt.chosen), e)
			require.Error(t, err)
		})
	}

	inflated := choice(decoy, transfer(map[int][]byte{2: vNumeric("9999.0")}), nil)
	tr, err := ExtractTransfer(inflated)
	require.NoError(t, err)
	require.Equal(t, "9999.0", tr.Amount)
	refused(t, single(inflated), e, canton.ErrAmountMismatch, `amount \(got "9999\.0", intended "1\.0"\)`)
	accepted(t, single(choice(nil, decoy, nil)), e)

	attackerAmulet := vRecord(lv{"owner", vParty(attacker)}, lv{"amount", vNumeric("1.0")})
	redirect := wrapTx([][]byte{
		exNode(exOpts{choice: transferChoice, chosen: choice(nil, decoy, nil), cid: "00attackerFactory", children: []string{"1"}, template: "X:Y"}),
		cat(st(1, "1"), ln(1000, ln(1, ln(5, attackerAmulet)))),
	}, []string{"0"}, metadata(mdOpts{}))
	refused(t, redirect, e, canton.ErrMalformedPayload, "unexpected party")
}

// fullArg is a TransferFactory_Transfer argument with all eight transfer
// fields; fields replaces some of them by position.
func fullArg(fields map[int][]byte) []byte {
	labels := []string{"sender", "receiver", "amount", "instrumentId", "requestedAt", "executeBefore", "inputHoldingCids", "meta"}
	values := [][]byte{vParty(sender), vParty(merchant), vNumeric("1.0000000000"), instrumentRecord(okTransfer()),
		vTimestamp(micros(testNow)), vTimestamp(micros(testNow.Add(time.Minute))), vList(vCID("00h1")),
		vRecord(lv{"values", vTextMap(lv{"x402.memo", vText("m")})})}
	var transfer []lv
	for i, l := range labels {
		v := values[i]
		if f, ok := fields[i]; ok {
			v = f
		}
		transfer = append(transfer, lv{l, v})
	}
	return vRecord(lv{"expectedAdmin", vParty(dso)}, lv{"transfer", vRecord(transfer...)}, lv{"extraArgs", vRecord()})
}

func TestExtractTransferOptionalFields(t *testing.T) {
	tr, err := ExtractTransfer(fullArg(nil))
	require.NoError(t, err)
	require.Equal(t, testNow.Add(time.Minute).UnixMilli(), *tr.ExecuteBeforeMs)
	require.Equal(t, []string{"00h1"}, tr.InputHoldingCids)
	require.Equal(t, "m", *tr.Memo)

	for name, tt := range map[string]struct {
		fields map[int][]byte
		check  func(t *testing.T, tr *Transfer)
	}{
		"deadline not a timestamp": {map[int][]byte{5: vText("soon")}, func(t *testing.T, tr *Transfer) { require.Nil(t, tr.ExecuteBeforeMs) }},
		"no meta values":           {map[int][]byte{7: vRecord()}, func(t *testing.T, tr *Transfer) { require.Nil(t, tr.Memo) }},
		"meta values not a map":    {map[int][]byte{7: vRecord(lv{"values", vText("x")})}, func(t *testing.T, tr *Transfer) { require.Nil(t, tr.Memo) }},
		"other meta keys": {map[int][]byte{7: vRecord(lv{"values", cat(vTextMap(lv{"a", vText("1")}))})},
			func(t *testing.T, tr *Transfer) { require.Nil(t, tr.Memo) }},
		"entry without a key": {map[int][]byte{7: vRecord(lv{"values", ln(12, ln(1, ln(2, vText("x"))))})},
			func(t *testing.T, tr *Transfer) { require.Nil(t, tr.Memo) }},
		"memo key with a byte order mark": {map[int][]byte{7: vRecord(lv{"values", vTextMap(lv{"\ufeffx402.memo", vText("m")})})},
			func(t *testing.T, tr *Transfer) { require.Nil(t, tr.Memo) }},
		"no inputs": {map[int][]byte{6: vList()}, func(t *testing.T, tr *Transfer) { require.Empty(t, tr.InputHoldingCids) }},
	} {
		t.Run(name, func(t *testing.T) {
			tr, err := ExtractTransfer(fullArg(tt.fields))
			require.NoError(t, err)
			tt.check(t, tr)
		})
	}

	for name, tt := range map[string]struct {
		fields map[int][]byte
		err    string
	}{
		"deadline twice":           {map[int][]byte{5: cat(vTimestamp(1), vTimestamp(2))}, "Value.timestamp set 2 times"},
		"inputs not a list":        {map[int][]byte{6: vText("00h1")}, "inputHoldingCids is not a list"},
		"input not a contract":     {map[int][]byte{6: vList(vText("00h1"))}, "non-contract-id element"},
		"input contract twice":     {map[int][]byte{6: vList(cat(vCID("a"), vCID("b")))}, "Value.contract_id"},
		"input invalid UTF-8":      {map[int][]byte{6: vList(vCID("\xff"))}, "UTF-8"},
		"input ambiguous":          {map[int][]byte{6: vList(cat(vText("a"), vParty("b")))}, "more than one oneof member"},
		"inputs ambiguous":         {map[int][]byte{6: cat(vList(), vList())}, "Value.list set 2 times"},
		"bad input list":           {map[int][]byte{6: ln(11, []byte{0x80})}, "truncated"},
		"meta not a record":        {map[int][]byte{7: vText("m")}, "expected a Value.record"},
		"meta values mislabeled":   {map[int][]byte{7: vRecord(lv{"other", vTextMap()})}, `labelled "other"`},
		"meta values ambiguous":    {map[int][]byte{7: vRecord(lv{"values", cat(vTextMap(), vTextMap())})}, "Value.text_map set 2 times"},
		"bad text map":             {map[int][]byte{7: vRecord(lv{"values", ln(12, []byte{0x80})})}, "truncated"},
		"bad text map entry":       {map[int][]byte{7: vRecord(lv{"values", ln(12, ln(1, []byte{0x80}))})}, "truncated"},
		"memo key twice":           {map[int][]byte{7: vRecord(lv{"values", ln(12, ln(1, cat(st(1, "a"), st(1, "b"))))})}, "TextMap.Entry.key"},
		"memo key invalid":         {map[int][]byte{7: vRecord(lv{"values", vTextMap(lv{"\xff", vText("m")})})}, "UTF-8"},
		"memo value twice":         {map[int][]byte{7: vRecord(lv{"values", ln(12, ln(1, cat(st(1, "x402.memo"), ln(2, vText("a")), ln(2, vText("b")))))})}, "TextMap.Entry.value"},
		"memo without value":       {map[int][]byte{7: vRecord(lv{"values", ln(12, ln(1, st(1, "x402.memo")))})}, "x402.memo is not text"},
		"memo ambiguous":           {map[int][]byte{7: vRecord(lv{"values", vTextMap(lv{"x402.memo", cat(vText("a"), vText("b"))})})}, "Value.text set 2 times"},
		"memo twice":               {map[int][]byte{7: vRecord(lv{"values", vTextMap(lv{"x402.memo", vText("a")}, lv{"x402.memo", vText("a")})})}, "x402.memo twice"},
		"instrument not a record":  {map[int][]byte{3: vText("Amulet")}, "expected a Value.record"},
		"instrument mislabeled":    {map[int][]byte{3: vRecord(lv{"id", vParty(dso)})}, `labelled "id"`},
		"instrument id mislabeled": {map[int][]byte{3: vRecord(lv{"admin", vParty(dso)}, lv{"x", vText("Amulet")})}, `labelled "x"`},
		"instrument admin twice":   {map[int][]byte{3: vRecord(lv{"admin", cat(vParty(dso), vParty(dso))}, lv{"id", vText("Amulet")})}, "Value.party set 2 times"},
		"instrument id twice":      {map[int][]byte{3: vRecord(lv{"admin", vParty(dso)}, lv{"id", cat(vText("a"), vText("a"))})}, "Value.text set 2 times"},
		"sender twice":             {map[int][]byte{0: cat(vParty(sender), vParty(sender))}, "Value.party set 2 times"},
		"amount twice":             {map[int][]byte{2: cat(vNumeric("1"), vNumeric("1"))}, "Value.numeric set 2 times"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := ExtractTransfer(fullArg(tt.fields))
			require.ErrorContains(t, err, tt.err)
			require.Equal(t, canton.ErrMalformedPayload, ReasonCode(err))
		})
	}

	for _, label := range []string{"executeBefore", "inputHoldingCids", "meta"} {
		arg := vRecord(lv{"expectedAdmin", vParty(dso)}, lv{"transfer", vRecord(lv{"sender", vParty(sender)}, lv{"receiver", vParty(merchant)},
			lv{"amount", vNumeric("1")}, lv{"instrumentId", instrumentRecord(okTransfer())}, lv{label, vText("x")}, lv{"", vText("x")},
			lv{"", vText("x")}, lv{"", vText("x")})})
		_, err := ExtractTransfer(arg)
		require.ErrorContains(t, err, "label/position divergence", label)
	}
	for name, chosen := range map[string][]byte{
		"argument not a record": vText("x"),
		"transfer not a record": vRecord(lv{"", vParty(dso)}, lv{"", vText("x")}),
		"sender mislabeled":     vRecord(lv{"", vParty(dso)}, lv{"", vRecord(lv{"receiver", vParty(sender)})}),
	} {
		_, err := ExtractTransfer(chosen)
		require.Error(t, err, name)
	}
}

func TestAssertTransferAllDifferences(t *testing.T) {
	o := transferOpts{sender: "s2", receiver: "r2", amount: "2", admin: "a2", id: "i2"}
	raw := wrapTx([][]byte{honestRoot(o)}, []string{"0"}, metadata(mdOpts{actAs: []string{"s2"}}))
	e := simpleExpect()
	e.InstrumentAdmin = dso
	refused(t, raw, e, canton.ErrAmountMismatch, `^relay-prepared transfer does not match intent: sender \(got "s2", intended "agent::1220abcd"\); `+
		`receiver \(got "r2", intended "merchant\.payments::1220beef"\); amount \(got "2", intended "1\.0000000000"\); `+
		`instrumentId\.id \(got "i2", intended "Amulet"\); instrumentId\.admin \(got "a2", intended "dso\.global::nonhexNS99"\): `)

	alias := okTransfer()
	alias.admin = merchant
	refused(t, wrapTx([][]byte{honestRoot(alias)}, []string{"0"}, metadata(mdOpts{})), simpleExpect(), canton.ErrMerchantMismatch,
		`instrumentId\.admin "merchant\.payments::1220beef" equals a transfer party \(sender/receiver\)`)

	full := wrapTx([][]byte{exNode(exOpts{choice: transferChoice, chosen: fullArg(map[int][]byte{6: vList(vCID("a"), vCID("a"))})})}, []string{"0"}, metadata(mdOpts{}))
	refused(t, full, simpleExpect(), canton.ErrInsufficientInputs, "same input holding more than once")
	e = simpleExpect()
	e.RequireInputHoldings = true
	refused(t, wrapTx([][]byte{honestRoot(okTransfer())}, []string{"0"}, metadata(mdOpts{})), e, canton.ErrInsufficientInputs, "no input holdings")
	e.Memo = "m"
	tr := accepted(t, wrapTx([][]byte{exNode(exOpts{choice: transferChoice, chosen: fullArg(nil)})}, []string{"0"}, metadata(mdOpts{})), e)
	require.Equal(t, "m", *tr.Memo)
	e.Memo = "other"
	refused(t, wrapTx([][]byte{exNode(exOpts{choice: transferChoice, chosen: fullArg(nil)})}, []string{"0"}, metadata(mdOpts{})), e,
		canton.ErrMemoMismatch, `^transfer memo "m" does not match the required "other"$`)

	_, err := AssertTransferMatches([]byte{0x80}, simpleExpect())
	require.Equal(t, canton.ErrMalformedPayload, ReasonCode(err))
	e = simpleExpect()
	e.Now = time.Time{}
	_, err = AssertTransferMatches(wrapTx([][]byte{honestRoot(okTransfer())}, []string{"0"}, metadata(mdOpts{prep: u64(micros(time.Now()))})), e)
	require.NoError(t, err, "a zero Now is the current time")
}
