package prepared

import (
	"google.golang.org/protobuf/encoding/protowire"
)

// Builders of synthetic prepared transactions in the participant's wire
// layout. Identifiers are flat "module:entity" strings unless structured.

const (
	sender   = "agent::1220abcd"
	merchant = "merchant.payments::1220beef"
	dso      = "dso.global::nonhexNS99"
	attacker = "att.acker::1220dead"
	provider = "validator-1::1220cccc"
)

func cat(parts ...[]byte) []byte {
	var out []byte
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

func ln(num protowire.Number, b []byte) []byte { return wire(nil).msg(num, b) }
func st(num protowire.Number, s string) []byte { return wire(nil).str(num, s) }
func vi(num protowire.Number, v uint64) []byte { return wire(nil).varint(num, v) }
func strs(num protowire.Number, ss ...string) []byte {
	var out []byte
	for _, s := range ss {
		out = append(out, st(num, s)...)
	}
	return out
}

func vParty(p string) []byte      { return st(7, p) }
func vNumeric(n string) []byte    { return st(6, n) }
func vText(t string) []byte       { return st(8, t) }
func vCID(c string) []byte        { return st(9, c) }
func vTimestamp(us uint64) []byte { return wire(nil).fixed64(5, us) }
func vInt64(n int64) []byte       { return vi(3, protowire.EncodeZigZag(n)) }
func vOptional(inner []byte) []byte {
	return ln(10, ln(1, inner))
}

// lv is a record field: its label, empty for none, and its value.
type lv struct {
	label string
	value []byte
}

func vRecord(fields ...lv) []byte {
	var body []byte
	for _, f := range fields {
		rf := ln(2, f.value)
		if f.label != "" {
			rf = cat(st(1, f.label), rf)
		}
		body = append(body, ln(2, rf)...)
	}
	return ln(14, body)
}

func vList(elements ...[]byte) []byte {
	var body []byte
	for _, e := range elements {
		body = append(body, ln(1, e)...)
	}
	return ln(11, body)
}

func vGenMap(entries ...[2][]byte) []byte {
	var body []byte
	for _, e := range entries {
		body = append(body, ln(1, cat(ln(1, e[0]), ln(2, e[1])))...)
	}
	return ln(13, body)
}

// vTextMap encodes a text map from key, value pairs.
func vTextMap(entries ...lv) []byte {
	var body []byte
	for _, e := range entries {
		body = append(body, ln(1, cat(st(1, e.label), ln(2, e.value)))...)
	}
	return ln(12, body)
}

// transferOpts are the transfer fields of a TransferFactory_Transfer.
type transferOpts struct {
	sender, receiver, amount, admin, id string
	noLabels                            bool
	amountValue                         []byte
}

func okTransfer() transferOpts {
	return transferOpts{sender: sender, receiver: merchant, amount: "1.0000000000", admin: dso, id: "Amulet"}
}

func (o transferOpts) label(s string) string {
	if o.noLabels {
		return ""
	}
	return s
}

func instrumentRecord(o transferOpts) []byte {
	return vRecord(lv{o.label("admin"), vParty(o.admin)}, lv{o.label("id"), vText(o.id)})
}

func transferRecord(o transferOpts, extra ...lv) []byte {
	amount := o.amountValue
	if amount == nil {
		amount = vNumeric(o.amount)
	}
	return vRecord(append([]lv{
		{o.label("sender"), vParty(o.sender)},
		{o.label("receiver"), vParty(o.receiver)},
		{o.label("amount"), amount},
		{o.label("instrumentId"), instrumentRecord(o)},
	}, extra...)...)
}

func choiceArgument(o transferOpts, extra ...lv) []byte {
	return vRecord(
		lv{o.label("expectedAdmin"), vParty(o.admin)},
		lv{o.label("transfer"), transferRecord(o, extra...)},
		lv{o.label("extraArgs"), vRecord(lv{o.label("meta"), vRecord()})},
	)
}

// preparedOpts are the options of buildPrepared, a single transfer exercise.
type preparedOpts struct {
	transferOpts
	choiceID      string
	actAs         []string
	transferExtra []lv
	secondChoice  string
	secondArg     []byte
	sync          string
	contractID    string
}

func exerciseNode(choice string, chosen []byte, cid string) []byte {
	ex := cat(st(1, "2.1"), st(2, cid), st(9, choice), ln(10, chosen), vi(11, 1))
	return cat(st(1, "0"), ln(1000, ln(3, ex)))
}

func buildPrepared(o preparedOpts) []byte {
	choice := or(o.choiceID, transferChoice)
	nodes := [][]byte{exerciseNode(choice, choiceArgument(o.transferOpts, o.transferExtra...), or(o.contractID, "00factory"))}
	if o.secondChoice != "" {
		arg := o.secondArg
		if arg == nil {
			arg = choiceArgument(o.transferOpts)
		}
		nodes = append(nodes, exerciseNode(o.secondChoice, arg, "00factory"))
	}
	actAs := o.actAs
	if actAs == nil {
		actAs = []string{o.sender}
	}
	md := cat(ln(2, cat(strs(1, actAs...), st(2, "cmd-1"))), st(3, or(o.sync, "sync::1220aaaa")))
	return wrapTx(nodes, []string{"0"}, md)
}

func or(s, fallback string) string {
	if s == "" {
		return fallback
	}
	return s
}

func wrapTx(nodes [][]byte, roots []string, md []byte) []byte {
	dt := cat(st(1, "2.1"), strs(2, roots...))
	for _, n := range nodes {
		dt = append(dt, ln(3, n)...)
	}
	return cat(ln(1, dt), ln(2, md))
}

// exOpts are the fields of a v1 exercise node.
type exOpts struct {
	id, choice                                             string
	chosen                                                 []byte
	cid, template                                          string
	noCID, noTemplate, structured                          bool
	signatories, stakeholders, acting, observers, children []string
	result, key                                            []byte
}

func identifier(qualified string) []byte {
	for i := 0; i < len(qualified); i++ {
		if qualified[i] == ':' {
			return cat(st(1, "pkgid"), st(2, qualified[:i]), st(3, qualified[i+1:]))
		}
	}
	return st(3, qualified)
}

func templateField(num protowire.Number, template string, structured bool) []byte {
	if structured {
		return ln(num, identifier(template))
	}
	return st(num, template)
}

func exNode(o exOpts) []byte {
	ex := st(1, "2.1")
	if !o.noCID {
		ex = append(ex, st(2, or(o.cid, "00factory"))...)
	}
	ex = append(ex, st(3, "splice-amulet")...)
	if !o.noTemplate {
		ex = append(ex, templateField(4, or(o.template, "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules"), o.structured)...)
	}
	acting := o.acting
	if acting == nil {
		acting = []string{sender}
	}
	ex = cat(ex, strs(5, o.signatories...), strs(6, o.stakeholders...), strs(7, acting...), st(9, o.choice))
	if o.chosen != nil {
		ex = append(ex, ln(10, o.chosen)...)
	}
	ex = cat(ex, vi(11, 1), strs(12, o.children...))
	if o.result != nil {
		ex = append(ex, ln(13, o.result)...)
	}
	ex = append(ex, strs(14, o.observers...)...)
	if o.key != nil {
		ex = append(ex, ln(15, o.key)...)
	}
	return cat(st(1, or(o.id, "0")), ln(1000, ln(3, ex)))
}

// crOpts are the fields of a v1 create node, or of an input contract.
type crOpts struct {
	id, cid, template         string
	noCID, noTemplate         bool
	structured                bool
	arg                       []byte
	signatories, stakeholders []string
	key                       []byte
}

func createBody(o crOpts) []byte {
	c := st(1, "2.1")
	if !o.noCID {
		c = append(c, st(2, or(o.cid, "00child"))...)
	}
	c = append(c, st(3, "splice-amulet")...)
	if !o.noTemplate {
		c = append(c, templateField(4, or(o.template, "Splice.Amulet:Amulet"), o.structured)...)
	}
	if o.arg != nil {
		c = append(c, ln(5, o.arg)...)
	}
	sigs := o.signatories
	if sigs == nil {
		sigs = []string{sender}
	}
	c = cat(c, strs(6, sigs...), strs(7, o.stakeholders...))
	if o.key != nil {
		c = append(c, ln(8, o.key)...)
	}
	return c
}

func crNode(o crOpts) []byte {
	return cat(st(1, o.id), ln(1000, ln(1, createBody(o))))
}

func inputContract(o crOpts) []byte {
	return cat(ln(1, createBody(o)), vi(1000, 1), st(1002, "blob"))
}

func fetchNode(id string, signatories ...string) []byte {
	f := cat(st(1, "2.1"), st(2, "00fetched"), st(4, "Splice.Amulet:FeaturedAppRight"), strs(5, signatories...))
	return cat(st(1, id), ln(1000, ln(2, f)))
}

func gkwm(keyValue []byte, maintainers ...string) []byte {
	gk := cat(st(1, "Splice.Amulet:Amulet"), st(2, "splice-amulet"))
	if keyValue != nil {
		gk = append(gk, ln(3, keyValue)...)
	}
	return cat(ln(1, gk), strs(2, maintainers...))
}

// mdOpts are the fields of the metadata.
type mdOpts struct {
	actAs                           []string
	noCommandID, noSync             bool
	sync                            string
	prep, minLET, maxLET, maxRecord *uint64
	inputs                          [][]byte
}

func u64(v uint64) *uint64 { return &v }

func metadata(o mdOpts) []byte {
	actAs := o.actAs
	if actAs == nil {
		actAs = []string{sender}
	}
	si := strs(1, actAs...)
	if !o.noCommandID {
		si = append(si, st(2, "cmd-1")...)
	}
	md := ln(2, si)
	if !o.noSync {
		md = append(md, st(3, or(o.sync, "sync::1220aaaa"))...)
	}
	if o.prep != nil {
		md = append(md, vi(6, *o.prep)...)
	}
	for _, ic := range o.inputs {
		md = append(md, ln(7, ic)...)
	}
	for _, t := range []struct {
		num protowire.Number
		v   *uint64
	}{{9, o.minLET}, {10, o.maxLET}, {11, o.maxRecord}} {
		if t.v != nil {
			md = append(md, vi(t.num, *t.v)...)
		}
	}
	return md
}

// honestRoot is a TransferFactory_Transfer root over choiceArgument.
func honestRoot(o transferOpts, children ...string) []byte {
	return exNode(exOpts{choice: transferChoice, chosen: choiceArgument(o), children: children, template: "Splice.AmuletRules:ExternalPartyAmuletRules"})
}

func simpleExpect() Expectation {
	return Expectation{Sender: sender, Receiver: merchant, Amount: "1.0000000000", InstrumentID: "Amulet", Now: testNow}
}
