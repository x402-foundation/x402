package prepared

import (
	"math"
	"slices"
	"strings"
)

// PreapprovalTemplate is the Canton Coin TransferPreapproval template.
const PreapprovalTemplate = "Splice.AmuletRules:TransferPreapproval"

const (
	registryHoldingTemplate = "Utility.Registry.Holding.V0.Holding:Holding"
	selfTransferChoice      = "AllocationFactory_TransferInternal"
	timingSkewMs            = 24 * 60 * 60 * 1000
)

// consequence is a choice allowed below the transfer root. A choice defined
// on a template is allowed on any template; a choice defined on an interface
// lists the templates whose implementation is known to run.
type consequence struct {
	choice    string
	templates []string
}

var transferConsequences = []consequence{
	{choice: "Archive"},
	{choice: "TransferPreapproval_Send"},
	{choice: "TransferPreapproval_SendV2"},
	{choice: "EventLog_HoldingsChange", templates: []string{
		"Splice.ExternalPartyConfigState:ExternalPartyConfigState",
		"Splice.AmuletEventLog:AmuletEventLog",
		registryHoldingTemplate,
		registryTransferRuleTemplate,
	}},
	{choice: registryDirectTransferChoice, templates: []string{registryTransferRuleTemplate}},
}

// selfTransferConsequences adds the registry's internal transfer, through
// which a transfer to oneself settles.
var selfTransferConsequences = append(slices.Clip(transferConsequences), consequence{
	choice:    selfTransferChoice,
	templates: []string{"Utility.Registry.App.V0.Service.AllocationFactory:AllocationFactory"},
})

// providerTemplates are the payloads that may name the matched preapproval
// provider: the preapproval itself, the provider's featured app right and the
// activity marker that rewards it.
var providerTemplates = map[string]bool{
	PreapprovalTemplate:                       true,
	"Splice.Amulet:FeaturedAppRight":          true,
	"Splice.Amulet:FeaturedAppActivityMarker": true,
}

func allowedConsequence(x *StrictExercise, rules []consequence) bool {
	for _, r := range rules {
		if r.choice == x.ChoiceID && (r.templates == nil || slices.Contains(r.templates, x.TemplateQualifiedName)) {
			return true
		}
	}
	return false
}

// singleRootTransfer proves the transaction is one TransferFactory_Transfer
// root and its allowed consequences: every node recognized, every node
// reachable from the root, no other exercise. It returns the root.
func (d *Strict) singleRootTransfer(rules []consequence) (*StrictExercise, string, error) {
	transfers := 0
	var others []string
	for _, x := range d.Exercises {
		if x.ChoiceID == transferChoice {
			transfers++
		}
	}
	if transfers == 0 {
		return nil, "", mismatchErrorf("relay-prepared transaction contains no %s exercise: refusing to sign "+
			"(possible tampered/compromised relay)", transferChoice)
	}
	if transfers > 1 {
		return nil, "", mismatchErrorf("relay-prepared transaction contains %d transfer exercises: refusing to sign "+
			"(possible tampered/compromised relay adding a second leg)", transfers)
	}
	for _, x := range d.Exercises {
		if x.ChoiceID != transferChoice && !allowedConsequence(x, rules) {
			others = append(others, jsQuote(x.ChoiceID))
		}
	}
	if len(others) > 0 {
		return nil, "", mismatchError("relay-prepared transaction contains unexpected exercise(s) " +
			strings.Join(others, ", ") + ": refusing to sign")
	}
	for i := range d.Nodes {
		n := &d.Nodes[i]
		switch {
		case !n.RecognizedVersion:
			return nil, "", mismatchErrorf("relay-prepared transaction contains a node (id %s) carried "+
				"under an unrecognized node version: refusing to sign (cannot prove it does not move "+
				"value under the agent's authority)", jsQuote(n.ID))
		case n.Kind == NodeNone:
			return nil, "", mismatchErrorf("relay-prepared transaction contains a node (id %s) with an "+
				"unknown or ambiguous node type: refusing to sign", jsQuote(n.ID))
		case n.Kind == NodeRollback:
			// What is under it is undone, so it would prove nothing. No genuine
			// transfer has one.
			return nil, "", mismatchErrorf("relay-prepared transaction contains a rollback node (id %s): "+
				"refusing to sign", jsQuote(n.ID))
		case n.Kind == NodeExercise && n.Exercise == nil:
			return nil, "", mismatchErrorf("relay-prepared transaction contains an exercise node (id %s) "+
				"whose choice argument could not be decoded (missing choice_id/chosen_value): refusing "+
				"to sign (cannot prove it is the intended %s exercise)", jsQuote(n.ID), jsQuote(transferChoice))
		}
	}
	if len(d.Roots) != 1 {
		return nil, "", mismatchErrorf("relay-prepared transaction has %d root nodes: expected exactly one "+
			"(%s): refusing to sign (possible tampered/compromised relay adding a second root leg)",
			len(d.Roots), jsQuote(transferChoice))
	}
	byID := make(map[string]*StrictNode, len(d.Nodes))
	for i := range d.Nodes {
		n := &d.Nodes[i]
		if byID[n.ID] != nil {
			return nil, "", mismatchErrorf("relay-prepared transaction has duplicate node id %s: "+
				"refusing to sign (ambiguous node graph)", jsQuote(n.ID))
		}
		byID[n.ID] = n
	}
	rootID := d.Roots[0]
	root := byID[rootID]
	if root == nil {
		return nil, "", mismatchErrorf("relay-prepared transaction root id %s does not match any node: "+
			"refusing to sign", jsQuote(rootID))
	}
	if root.Kind != NodeExercise || root.Exercise == nil {
		return nil, "", mismatchErrorf("relay-prepared transaction root node is not a %s exercise "+
			"(got node type %s): refusing to sign", jsQuote(transferChoice), jsQuote(kindName(root.Kind)))
	}
	if root.Exercise.ChoiceID != transferChoice {
		return nil, "", mismatchErrorf("relay-prepared transaction root exercise is %s: "+
			"expected %s: refusing to sign", jsQuote(root.Exercise.ChoiceID), jsQuote(transferChoice))
	}
	// Depth first, last child first: the first missing child met is the one
	// the message names.
	reachable := make(map[string]bool, len(d.Nodes))
	stack := []string{rootID}
	for len(stack) > 0 {
		id := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if reachable[id] {
			continue
		}
		reachable[id] = true
		n := byID[id]
		if n == nil {
			return nil, "", mismatchErrorf("relay-prepared transaction references child node id %s that does not "+
				"exist: refusing to sign", jsQuote(id))
		}
		stack = append(stack, n.Children...)
	}
	var orphans []string
	for i := range d.Nodes {
		if !reachable[d.Nodes[i].ID] {
			orphans = append(orphans, jsQuote(d.Nodes[i].ID))
		}
	}
	if len(orphans) > 0 {
		return nil, "", mismatchErrorf("relay-prepared transaction contains %d node(s) not reachable from the root "+
			"(ids %s): refusing to sign (possible tampered/compromised relay hiding an extra leg)",
			len(orphans), strings.Join(orphans, ", "))
	}
	return root.Exercise, rootID, nil
}

func kindName(k NodeKind) string {
	switch k {
	case NodeCreate:
		return "create"
	case NodeFetch:
		return "fetch"
	case NodeExercise:
		return "exercise"
	case NodeRollback:
		return "rollback"
	case NodeQueryByKey:
		return "query_by_key"
	}
	return "unknown"
}

// checkSelfTransferCreates lets a transaction with the registry's internal
// transfer create only the owner's holdings: anything else is the pending
// two-step shape.
func (d *Strict) checkSelfTransferCreates() error {
	if !slices.ContainsFunc(d.Exercises, func(x *StrictExercise) bool { return x.ChoiceID == selfTransferChoice }) {
		return nil
	}
	for i := range d.Nodes {
		c := d.Nodes[i].Create
		if c == nil || c.TemplateQualifiedName == registryHoldingTemplate {
			continue
		}
		tmpl := "undefined"
		if c.TemplateQualifiedName != "" {
			tmpl = jsQuote(c.TemplateQualifiedName)
		}
		return mismatchErrorf("registry self-transfer creates %s: refusing to sign "+
			"(a self-transfer may only create the owner's %s; any other create is a pending-instruction shape)",
			tmpl, registryHoldingTemplate)
	}
	return nil
}

// AssertSynchronizerMatches checks a signed synchronizer id against
// expected. A string matches the id itself, and the id followed by one
// "::<version>-<serial>" suffix, the form a participant signs a logical id
// in. expected is a decoded JSON value, since requirements carry it as one:
// any other type compares as JavaScript coerces it, so null, a bool and a
// number never match. A nil signed id never matches.
func AssertSynchronizerMatches(signed *string, expected any) error {
	if signed == nil {
		return mismatchErrorf("relay-prepared transaction has no synchronizer_id but caller intent pins "+
			"%s: refusing to sign", jsJSON(expected))
	}
	ok, err := synchronizerMatches(*signed, jsonValue(expected))
	if err != nil {
		return err
	}
	if !ok {
		return mismatchErrorf("relay-prepared transaction synchronizer_id is %s: expected "+
			"%s (optionally with a ::<version>-<serial> physical suffix): "+
			"refusing to sign (relay-chosen synchronizer/domain)", jsQuote(*signed), jsJSON(expected))
	}
	return nil
}

func synchronizerMatches(signed string, expected any) (bool, error) {
	if s, ok := expected.(string); ok {
		rest, found := strings.CutPrefix(signed, s+"::")
		return signed == s || (found && isPhysicalSuffix(rest)), nil
	}
	if !strings.HasPrefix(signed, jsString(expected)+"::") {
		return false, nil
	}
	// The suffix starts at expected.length + 2, as JavaScript computes it.
	var start float64
	switch x := expected.(type) {
	case nil:
		return false, decodeError("Cannot read properties of null (reading 'length')")
	case []any:
		start = float64(len(x)) + 2
	case map[string]any:
		l, ok := x["length"]
		if !ok {
			return false, nil
		}
		start = jsPlus2(l)
	default:
		return false, nil
	}
	return isPhysicalSuffix(jsSliceFrom(signed, start)), nil
}

// jsPlus2 is the JavaScript l + 2, as a number.
func jsPlus2(l any) float64 {
	switch x := l.(type) {
	case nil:
		return 2
	case bool:
		if x {
			return 3
		}
		return 2
	case float64:
		return x + 2
	case string, []any:
		return jsToNumber(jsString(x) + "2")
	}
	return math.NaN()
}

// isPhysicalSuffix matches "<version>-<serial>", two runs of decimal digits.
func isPhysicalSuffix(s string) bool {
	a, b, ok := strings.Cut(s, "-")
	return ok && isASCIIDigits(a) && isASCIIDigits(b)
}

func isASCIIDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// checkTiming refuses a preparation time more than 24 hours from now, a
// maximum record or ledger effective time already past, and a minimum ledger
// effective time more than 24 hours ahead.
func (d *Strict) checkTiming(nowMs float64) error {
	ms := func(micros uint64) float64 { return float64(micros / 1000) }
	if p := d.PreparationTime; p != nil {
		if t := ms(*p); t > nowMs+timingSkewMs || t < nowMs-timingSkewMs {
			return timingError(t, "relay-prepared transaction preparation_time (%s) is "+
				"implausibly far from now: refusing to sign")
		}
	}
	if p := d.MaxRecordTime; p != nil && ms(*p) <= nowMs {
		return timingError(ms(*p), "relay-prepared transaction max_record_time (%s) is "+
			"already in the past: refusing to sign (command could never be recorded)")
	}
	if p := d.MaxLedgerEffectiveTime; p != nil && ms(*p) <= nowMs {
		return timingError(ms(*p), "relay-prepared transaction max_ledger_effective_time (%s) "+
			"is already in the past: refusing to sign")
	}
	if p := d.MinLedgerEffectiveTime; p != nil && ms(*p) > nowMs+timingSkewMs {
		return timingError(ms(*p), "relay-prepared transaction min_ledger_effective_time (%s) "+
			"is implausibly far in the future: refusing to sign (command pinned to an unreachable "+
			"validity window)")
	}
	return nil
}

// timingError formats a timing mismatch. A time beyond the range of a
// JavaScript date does not format, and is refused as malformed instead.
func timingError(ms float64, format string) error {
	iso, err := jsISOString(ms)
	if err != nil {
		return err
	}
	return mismatchErrorf(format, iso)
}

// checkActAs requires the submitters to be exactly the sender.
func checkActAs(actAs []string, sender string) error {
	if len(actAs) == 0 {
		return mismatchError("relay-prepared transaction has an empty act_as (authoritative submitter): " +
			"refusing to sign (the submitter must be positively proven to be the agent)")
	}
	for _, p := range actAs {
		if p != sender {
			return mismatchErrorf("relay-prepared transaction acts as %s: expected only %s: refusing to sign",
				jsQuoteList(actAs), jsQuote(sender))
		}
	}
	return nil
}

// partyLeaves are the parties a transaction names, by position: the root
// transfer argument, the party lists of every node and input contract, the
// values of other nodes and the input contract arguments, each tagged with
// its template.
type partyLeaves struct {
	rootArg    []string
	elsewhere  []string
	nodeValues []taggedParties
	inputArgs  []taggedParties
}

type taggedParties struct {
	template string
	parties  []string
}

func (d *Strict) splitPartyLeaves(rootID string) (*partyLeaves, error) {
	l := &partyLeaves{}
	collect := func(template string, v []byte, into *[]taggedParties) error {
		var parties []string
		if err := collectPartyLeaves(v, &parties, 0); err != nil {
			return err
		}
		if len(parties) > 0 {
			*into = append(*into, taggedParties{template, parties})
		}
		return nil
	}
	for i := range d.Nodes {
		n := &d.Nodes[i]
		template := ""
		if n.Create != nil {
			template = n.Create.TemplateQualifiedName
		}
		values := n.values
		if n.ID == rootID && n.Exercise != nil {
			if err := collectPartyLeaves(n.Exercise.ChosenValue, &l.rootArg, 0); err != nil {
				return nil, err
			}
			values = values[1:]
		}
		for _, v := range values {
			if err := collect(template, v, &l.nodeValues); err != nil {
				return nil, err
			}
		}
		l.elsewhere = append(l.elsewhere, n.partyMeta...)
	}
	for i := range d.InputContracts {
		c := &d.InputContracts[i]
		if c.Argument == nil {
			continue
		}
		if err := collect(c.TemplateQualifiedName, c.Argument, &l.inputArgs); err != nil {
			return nil, err
		}
	}
	l.elsewhere = append(l.elsewhere, d.inputPartyMeta...)
	return l, nil
}

// checkParties is the foreign-party backstop. The sender and the receiver
// may appear anywhere. The instrument admin may appear twice in the root
// argument, and elsewhere only when expect pins it. Trusted registry parties
// may appear outside the root argument. The provider of a preapproval proven
// to deliver this transfer may appear in party lists and in the payloads of
// providerTemplates. Any other party is refused.
func (d *Strict) checkParties(rootID string, t *Transfer, expect Expectation) error {
	l, err := d.splitPartyLeaves(rootID)
	if err != nil {
		return err
	}
	provider, hasProvider, err := d.preapprovalProvider(expect.Receiver, t.InstrumentAdmin)
	if err != nil {
		return err
	}
	admin := t.InstrumentAdmin
	recipient := func(p string) bool { return p == expect.Sender || p == expect.Receiver }
	outside := func(p string) bool {
		return recipient(p) || (expect.InstrumentAdmin != "" && p == admin) ||
			slices.Contains(expect.TrustedRegistryParties, p)
	}
	var foreign []string
	adminBudget := 2
	for _, p := range l.rootArg {
		switch {
		case recipient(p):
		case p == admin && adminBudget > 0:
			adminBudget--
		default:
			foreign = append(foreign, p)
		}
	}
	for _, p := range l.elsewhere {
		if !outside(p) && (!hasProvider || p != provider) {
			foreign = append(foreign, p)
		}
	}
	for _, buckets := range [][]taggedParties{l.nodeValues, l.inputArgs} {
		for _, b := range buckets {
			for _, p := range b.parties {
				if !outside(p) && (!hasProvider || p != provider || !providerTemplates[b.template]) {
					foreign = append(foreign, p)
				}
			}
		}
	}
	if len(foreign) == 0 {
		return nil
	}
	var quoted []string
	seen := map[string]bool{}
	for _, p := range foreign {
		if !seen[p] {
			seen[p] = true
			quoted = append(quoted, jsQuote(p))
		}
	}
	noun := "parties"
	if len(quoted) == 1 {
		noun = "party"
	}
	return mismatchErrorf("relay-prepared transaction references unexpected %s %s: refusing to sign "+
		"(possible tampered/compromised relay redirecting funds)", noun, strings.Join(quoted, ", "))
}

// checkAuthority refuses to create or archive a contract that the sender signs
// without the instrument admin.
func (d *Strict) checkAuthority(t *Transfer) error {
	for i := range d.Nodes {
		n := &d.Nodes[i]
		archives := n.Exercise != nil && n.Exercise.ChoiceID == "Archive"
		if (n.Create != nil || archives) && slices.Contains(n.signatories, t.Sender) &&
			!slices.Contains(n.signatories, t.InstrumentAdmin) {
			return mismatchError("relay-prepared transaction creates or archives a contract that the sender signs " +
				"without the token's admin: refusing to sign (use of the payer's authority beyond the transfer)")
		}
	}
	return nil
}

// preapprovalProvider returns the provider of the preapproval this transfer
// delivers through: the only preapproval input, for the receiver and the
// instrument admin, signed by exactly its dso, receiver and provider, and
// exercised with TransferPreapproval_Send or _SendV2 by a consequence.
func (d *Strict) preapprovalProvider(receiver, admin string) (string, bool, error) {
	var pre *StrictInputContract
	for i := range d.InputContracts {
		if d.InputContracts[i].TemplateQualifiedName == PreapprovalTemplate {
			if pre != nil {
				return "", false, nil
			}
			pre = &d.InputContracts[i]
		}
	}
	if pre == nil || pre.Argument == nil || pre.ContractID == nil {
		return "", false, nil
	}
	parties, err := readPreapprovalParties(pre.Argument)
	if err != nil || parties == nil {
		return "", false, err
	}
	dso, recv, provider := parties[0], parties[1], parties[2]
	if recv != receiver || dso != admin {
		return "", false, nil
	}
	sigs := map[string]bool{}
	for _, p := range pre.Signatories {
		sigs[p] = true
	}
	if len(sigs) != 3 || !sigs[dso] || !sigs[recv] || !sigs[provider] {
		return "", false, nil
	}
	delivered := slices.ContainsFunc(d.Exercises, func(x *StrictExercise) bool {
		return (x.ChoiceID == "TransferPreapproval_Send" || x.ChoiceID == "TransferPreapproval_SendV2") &&
			x.TemplateQualifiedName == PreapprovalTemplate && x.ContractID != nil && *x.ContractID == *pre.ContractID
	})
	if !delivered {
		return "", false, nil
	}
	return provider, true, nil
}

// readPreapprovalParties reads [0] dso, [1] receiver and [2] provider of a
// TransferPreapproval argument, nil when the argument has another shape.
// A label at the wrong position is still refused.
func readPreapprovalParties(arg []byte) ([]string, error) {
	entries := recordEntriesOrNil(arg)
	var es [3]*RecordEntry
	for i, label := range []string{"dso", "receiver", "provider"} {
		var err error
		if es[i], err = EntryByDeclOrder(entries, i, label); err != nil {
			return nil, err
		}
	}
	if es[0] == nil || es[1] == nil || es[2] == nil {
		return nil, nil
	}
	parties := make([]string, 3)
	var leaves [3]*Leaf
	for i, e := range es {
		var err error
		if leaves[i], err = LeafOf(e.Value); err != nil {
			return nil, err
		}
	}
	for i, leaf := range leaves {
		if leaf == nil || leaf.Kind != LeafParty {
			return nil, nil
		}
		parties[i] = leaf.Value
	}
	return parties, nil
}

// recordEntriesOrNil is RecordEntries, nil for a value that is not a
// well-formed record.
func recordEntriesOrNil(value []byte) []RecordEntry {
	entries, err := RecordEntries(value)
	if err != nil {
		return nil
	}
	return entries
}
