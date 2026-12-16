package facilitator

import (
	"math/big"
	"slices"
	"strconv"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/mechanisms/canton/prepared"
)

// Every contract a transaction uses but does not create travels in its
// metadata's input contracts, with template, signatories and argument. The
// payer's signature covers them, and the confirming participants authenticate
// each against its contract id, so a payload that misstates a factory, a
// holding or a preapproval cannot execute. Verify therefore reads the
// settlement path from them, with no Scan read. Whether an input is still
// active is enforced when the transaction executes.

const (
	// amuletFactoryTemplate is Canton Coin's transfer factory, signed by the DSO alone.
	amuletFactoryTemplate = "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules"
	// registryFactoryTemplate is a Registry Utility receiver's preapproval,
	// which is that token's transfer factory.
	registryFactoryTemplate      = "Utility.Registry.App.V0.Model.TransferPreapproval:TransferPreapproval"
	registryTransferRuleTemplate = "Utility.Registry.V0.Rule.Transfer:TransferRule"
	registryDirectTransferChoice = "TransferRule_DirectTransfer"
	amuletHoldingTemplate        = "Splice.Amulet:Amulet"
	registryHoldingTemplate      = "Utility.Registry.Holding.V0.Holding:Holding"
	// preapprovalSendChoice is the choice the Canton Coin factory delivers
	// through a preapproval with.
	preapprovalSendChoice = "TransferPreapproval_SendV2"
)

// transferKind is the instrument family a transfer settles through.
type transferKind int

const (
	kindAmulet transferKind = iota + 1
	kindRegistry
)

// settlementExpectation is what the facilitator expects of the transfer.
type settlementExpectation struct {
	payer      string
	payTo      string
	instrument canton.InstrumentID
	// amount is a ledger Decimal.
	amount           string
	inputHoldingCids []string
	// rootContractID is the contract the root exercise runs on.
	rootContractID string
	// trustedRegistrars are the registrars settled for: the keys of the
	// registry trust map.
	trustedRegistrars map[string][]string
	nowMs             int64
}

// proveSettlementPath proves the transfer runs on the instrument's real
// factory, delivers directly to payTo and spends the payer's own holdings
// covering the amount. It returns the provider of the Canton Coin preapproval
// it delivers through, empty for a registry token, or the refusal reason.
func proveSettlementPath(d *prepared.Strict, expect settlementExpectation) (string, string) {
	// A second entry under one id could disagree with the first about the contract.
	if duplicateContractIDs(d.InputContracts) {
		return "", canton.ErrMalformedPayload
	}
	factory := inputContract(d, &expect.rootContractID)
	if factory == nil {
		return "", canton.ErrMalformedPayload
	}
	kind := factoryKind(factory, expect)
	if kind == 0 {
		return "", canton.ErrMalformedPayload
	}
	provider := ""
	if kind == kindAmulet {
		var ok bool
		if provider, ok = proveAmuletPreapproval(d, expect); !ok {
			return "", canton.ErrPreapprovalMissing
		}
	} else if !proveRegistryDirectDelivery(d, expect.instrument.Admin) {
		return "", canton.ErrPreapprovalMissing
	}
	if !inputsCoverAmount(d, expect, kind) {
		return "", canton.ErrInsufficientInputs
	}
	return provider, ""
}

// factoryKind identifies the root exercise's factory, 0 when it is neither
// one. Canton Coin's is signed by the DSO alone; a registry token's is the
// receiver's own preapproval for a trusted registrar. The payer can create
// neither, so a look-alike template fails here.
func factoryKind(factory *prepared.StrictInputContract, expect settlementExpectation) transferKind {
	admin := expect.instrument.Admin
	switch {
	case factory.TemplateQualifiedName == amuletFactoryTemplate:
		if sameParties(factory.Signatories, admin) {
			return kindAmulet
		}
		return 0
	case factory.TemplateQualifiedName != registryFactoryTemplate:
		return 0
	}
	if _, trusted := expect.trustedRegistrars[admin]; !trusted || !sameParties(factory.Signatories, expect.payTo) {
		return 0
	}
	fields := readRecord(factory.Argument)
	receiver, okReceiver := leafAt(fields, 1, "receiver", prepared.LeafParty)
	instrumentAdmin, okAdmin := leafAt(fields, 2, "instrumentAdmin", prepared.LeafParty)
	if okReceiver && receiver == expect.payTo && okAdmin && instrumentAdmin == admin {
		return kindRegistry
	}
	return 0
}

// proveAmuletPreapproval proves a Canton Coin transfer delivers through the
// merchant's own TransferPreapproval, valid now: the only preapproval input,
// naming payTo as receiver and the instrument admin as DSO, signed by exactly
// its DSO, receiver and provider, and exercised with TransferPreapproval_SendV2.
// It returns the provider.
func proveAmuletPreapproval(d *prepared.Strict, expect settlementExpectation) (string, bool) {
	var pre *prepared.StrictInputContract
	for i := range d.InputContracts {
		if d.InputContracts[i].TemplateQualifiedName == prepared.PreapprovalTemplate {
			if pre != nil {
				return "", false
			}
			pre = &d.InputContracts[i]
		}
	}
	if pre == nil || pre.ContractID == nil || *pre.ContractID == "" {
		return "", false
	}
	fields := readRecord(pre.Argument)
	dso, okDSO := leafAt(fields, 0, "dso", prepared.LeafParty)
	receiver, okReceiver := leafAt(fields, 1, "receiver", prepared.LeafParty)
	provider, okProvider := leafAt(fields, 2, "provider", prepared.LeafParty)
	if !okDSO || dso != expect.instrument.Admin || !okReceiver || receiver != expect.payTo || !okProvider || provider == "" {
		return "", false
	}
	if !sameParties(pre.Signatories, dso, receiver, provider) {
		return "", false
	}
	delivered := slices.ContainsFunc(d.Exercises, func(x *prepared.StrictExercise) bool {
		return x.ChoiceID == preapprovalSendChoice && x.TemplateQualifiedName == prepared.PreapprovalTemplate &&
			x.ContractID != nil && *x.ContractID == *pre.ContractID
	})
	if !delivered {
		return "", false
	}
	validFrom, okFrom := timestampMsAt(fields, 3, "validFrom")
	expiresAt, okExpires := timestampMsAt(fields, 5, "expiresAt")
	if !okFrom || !okExpires || validFrom > expect.nowMs || expiresAt <= expect.nowMs {
		return "", false
	}
	return provider, true
}

// proveRegistryDirectDelivery proves the transfer runs TransferRule_DirectTransfer
// on the registrar's own TransferRule, which settles in this transaction rather
// than leaving an instruction for the receiver to accept.
func proveRegistryDirectDelivery(d *prepared.Strict, admin string) bool {
	for _, x := range d.Exercises {
		if x.ChoiceID != registryDirectTransferChoice || x.TemplateQualifiedName != registryTransferRuleTemplate {
			continue
		}
		rule := inputContract(d, x.ContractID)
		if rule == nil || rule.TemplateQualifiedName != registryTransferRuleTemplate || !slices.Contains(rule.Signatories, admin) {
			continue
		}
		if registrar, ok := leafAt(readRecord(rule.Argument), 2, "registrar", prepared.LeafParty); ok && registrar == admin {
			return true
		}
	}
	return false
}

// inputsCoverAmount requires every declared input to be one of the payer's
// own holdings of the instrument, carried as an input contract, and the
// inputs together to cover the amount. Canton Coin counts the initial amount:
// a transfer charges no holding fee on its inputs.
func inputsCoverAmount(d *prepared.Strict, expect settlementExpectation, kind transferKind) bool {
	cids := expect.inputHoldingCids
	seen := map[string]bool{}
	for _, cid := range cids {
		if seen[cid] {
			return false
		}
		seen[cid] = true
	}
	needed, ok := canton.LedgerDecimalToAtomic(expect.amount)
	if len(cids) == 0 || !ok {
		return false
	}
	holdingAmount := registryHoldingAmount
	if kind == kindAmulet {
		holdingAmount = amuletAmount
	}
	total := new(big.Int)
	for _, cid := range cids {
		holding := inputContract(d, &cid)
		if holding == nil {
			return false
		}
		amount, ok := holdingAmount(holding, expect)
		if !ok {
			return false
		}
		total.Add(total, amount)
	}
	return total.Cmp(needed) >= 0
}

// amuletAmount reads a Canton Coin holding of the payer: Splice.Amulet:Amulet
// signed by the DSO and the owner, [0] dso [1] owner [2] amount {[0] initialAmount}.
func amuletAmount(holding *prepared.StrictInputContract, expect settlementExpectation) (*big.Int, bool) {
	admin := expect.instrument.Admin
	if holding.TemplateQualifiedName != amuletHoldingTemplate || !sameParties(holding.Signatories, admin, expect.payer) {
		return nil, false
	}
	fields := readRecord(holding.Argument)
	if dso, ok := leafAt(fields, 0, "dso", prepared.LeafParty); !ok || dso != admin {
		return nil, false
	}
	if owner, ok := leafAt(fields, 1, "owner", prepared.LeafParty); !ok || owner != expect.payer {
		return nil, false
	}
	// A label out of place disqualifies the holding, as at any other field,
	// rather than failing the request.
	amount := entryAt(fields, 2, "amount")
	if amount == nil {
		return nil, false
	}
	return numericAt(readRecord(amount.Value), 0, "initialAmount")
}

// registryHoldingAmount reads a registry holding of the payer: the Registry
// Utility Holding signed by the registrar and the owner, [2] registrar
// [3] owner [4] instrument {[1] id} [6] amount.
func registryHoldingAmount(holding *prepared.StrictInputContract, expect settlementExpectation) (*big.Int, bool) {
	admin := expect.instrument.Admin
	if holding.TemplateQualifiedName != registryHoldingTemplate || !sameParties(holding.Signatories, admin, expect.payer) {
		return nil, false
	}
	fields := readRecord(holding.Argument)
	if registrar, ok := leafAt(fields, 2, "registrar", prepared.LeafParty); !ok || registrar != admin {
		return nil, false
	}
	if owner, ok := leafAt(fields, 3, "owner", prepared.LeafParty); !ok || owner != expect.payer {
		return nil, false
	}
	// A label out of place disqualifies the holding, see amuletAmount.
	var instrument []prepared.RecordEntry
	if e := entryAt(fields, 4, "instrument"); e != nil {
		instrument = readRecord(e.Value)
	}
	if id, ok := leafAt(instrument, 1, "id", prepared.LeafText); !ok || id != expect.instrument.ID {
		return nil, false
	}
	return numericAt(fields, 6, "amount")
}

// duplicateContractIDs reports two input contracts under one id; two without
// an id count as the same.
func duplicateContractIDs(contracts []prepared.StrictInputContract) bool {
	seen := map[string]bool{}
	withoutID := false
	for _, c := range contracts {
		if c.ContractID == nil {
			if withoutID {
				return true
			}
			withoutID = true
			continue
		}
		if seen[*c.ContractID] {
			return true
		}
		seen[*c.ContractID] = true
	}
	return false
}

// inputContract returns the first input contract with contract id id. A nil id
// finds an input contract that carries none.
func inputContract(d *prepared.Strict, id *string) *prepared.StrictInputContract {
	for i := range d.InputContracts {
		c := &d.InputContracts[i]
		if (c.ContractID == nil && id == nil) || (c.ContractID != nil && id != nil && *c.ContractID == *id) {
			return c
		}
	}
	return nil
}

// sameParties reports whether actual and expected name the same set of parties.
func sameParties(actual []string, expected ...string) bool {
	a := map[string]bool{}
	for _, p := range actual {
		a[p] = true
	}
	e := map[string]bool{}
	for _, p := range expected {
		e[p] = true
	}
	if len(a) != len(e) {
		return false
	}
	for p := range e {
		if !a[p] {
			return false
		}
	}
	return true
}

// readRecord returns the fields of an encoded record value, nil when the value
// is absent or not a well-formed record.
func readRecord(value []byte) []prepared.RecordEntry {
	fields, err := prepared.RecordEntries(value)
	if err != nil {
		return nil
	}
	return fields
}

// entryAt returns the field at its declaration position, nil when absent or
// when a label contradicts the position.
func entryAt(fields []prepared.RecordEntry, position int, label string) *prepared.RecordEntry {
	e, err := prepared.EntryByDeclOrder(fields, position, label)
	if err != nil {
		return nil
	}
	return e
}

// leafAt reads the leaf of kind kind at a field's declaration position.
func leafAt(fields []prepared.RecordEntry, position int, label string, kind prepared.LeafKind) (string, bool) {
	e := entryAt(fields, position, label)
	if e == nil {
		return "", false
	}
	leaf, err := prepared.LeafOf(e.Value)
	if err != nil || leaf == nil || leaf.Kind != kind {
		return "", false
	}
	return leaf.Value, true
}

// numericAt reads a numeric field as atomic units.
func numericAt(fields []prepared.RecordEntry, position int, label string) (*big.Int, bool) {
	v, ok := leafAt(fields, position, label, prepared.LeafNumeric)
	if !ok {
		return nil, false
	}
	return canton.LedgerDecimalToAtomic(v)
}

// timestampMsAt reads a Daml Time field as milliseconds since the epoch.
func timestampMsAt(fields []prepared.RecordEntry, position int, label string) (int64, bool) {
	v, ok := leafAt(fields, position, label, prepared.LeafTimestamp)
	if !ok {
		return 0, false
	}
	// A timestamp leaf is the decimal form of a uint64.
	micros, _ := strconv.ParseUint(v, 10, 64)
	return int64(micros / 1000), true
}
