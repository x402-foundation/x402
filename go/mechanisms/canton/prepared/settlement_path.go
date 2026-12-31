package prepared

import (
	"bytes"
	"math/big"
	"slices"
	"strconv"
	"time"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

// Every contract a transaction uses but does not create travels in its
// metadata's input contracts, with template, signatories and argument. The
// payer's signature covers them, and the confirming participants authenticate
// each against its contract id, so a transaction that misstates a factory, a
// holding or a preapproval cannot execute. The settlement path is therefore
// read from them, with no Scan read. Whether an input is still active is
// enforced when the transaction executes.

const (
	// amuletFactoryTemplate is Canton Coin's transfer factory, signed by the DSO alone.
	amuletFactoryTemplate = "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules"
	// registryFactoryTemplate is a Registry Utility receiver's preapproval,
	// which is that token's transfer factory.
	registryFactoryTemplate      = "Utility.Registry.App.V0.Model.TransferPreapproval:TransferPreapproval"
	registryTransferRuleTemplate = "Utility.Registry.V0.Rule.Transfer:TransferRule"
	registryDirectTransferChoice = "TransferRule_DirectTransfer"
	amuletHoldingTemplate        = "Splice.Amulet:Amulet"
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

// ProveSettlementPath proves that the transfer t, as AssertTransfer returned
// it, runs on the instrument's real factory, delivers directly to its receiver
// and spends the sender's own holdings covering the amount. trustedRegistrar
// says whether the caller settles registry tokens of the instrument admin. It
// returns the provider of the Canton Coin preapproval the transfer delivers
// through, empty for a registry token. A refusal is an *Error.
func (d *Strict) ProveSettlementPath(t *Transfer, trustedRegistrar bool, now time.Time) (string, error) {
	// A second entry under one id could disagree with the first about the contract.
	if duplicateContractIDs(d.InputContracts) {
		return "", decodeError("two input contracts share one contract id")
	}
	root := d.RootExercise()
	if root == nil || root.ContractID == nil || *root.ContractID == "" {
		return "", decodeError("the transfer names no factory contract")
	}
	kind := factoryKind(d.inputContract(root.ContractID), t, trustedRegistrar)
	provider := ""
	switch kind {
	case kindAmulet:
		var ok bool
		if provider, ok = d.proveAmuletPreapproval(t, now.UnixMilli()); !ok {
			return "", pathError(canton.ErrPreapprovalMissing, "the transfer does not go through a valid preapproval of the merchant")
		}
	case kindRegistry:
		if !d.proveRegistryDirectDelivery(root, t.InstrumentAdmin) {
			return "", pathError(canton.ErrPreapprovalMissing, "the transfer does not go through the registrar's direct rule")
		}
	default:
		return "", decodeError("the transfer does not run on a known factory of the instrument")
	}
	if !d.inputsCoverAmount(t, kind) {
		return "", pathError(canton.ErrInsufficientInputs, "the input holdings are not the payer's or do not cover the payment")
	}
	return provider, nil
}

func pathError(code, msg string) error {
	return &Error{Code: code, msg: "preparedTransaction: " + msg}
}

// factoryKind identifies the root exercise's factory, 0 when it is neither
// one. Canton Coin's is signed by the DSO alone; a registry token's is the
// receiver's own preapproval for a trusted registrar. The payer can create
// neither, so a look-alike template fails here.
func factoryKind(factory *StrictInputContract, t *Transfer, trustedRegistrar bool) transferKind {
	if factory == nil {
		return 0
	}
	switch factory.TemplateQualifiedName {
	case amuletFactoryTemplate:
		if sameParties(factory.Signatories, t.InstrumentAdmin) {
			return kindAmulet
		}
	case registryFactoryTemplate:
		fields := recordEntriesOrNil(factory.Argument)
		receiver, okReceiver := leafAt(fields, 1, "receiver", LeafParty)
		admin, okAdmin := leafAt(fields, 2, "instrumentAdmin", LeafParty)
		if trustedRegistrar && sameParties(factory.Signatories, t.Receiver) &&
			okReceiver && receiver == t.Receiver && okAdmin && admin == t.InstrumentAdmin {
			return kindRegistry
		}
	}
	return 0
}

// proveAmuletPreapproval proves a Canton Coin transfer delivers through the
// merchant's own TransferPreapproval, valid now: the only preapproval input,
// naming the receiver and the instrument admin as DSO, signed by exactly its
// DSO, receiver and provider, and exercised with TransferPreapproval_SendV2.
// It returns the provider.
func (d *Strict) proveAmuletPreapproval(t *Transfer, nowMs int64) (string, bool) {
	var pre *StrictInputContract
	for i := range d.InputContracts {
		if d.InputContracts[i].TemplateQualifiedName == PreapprovalTemplate {
			if pre != nil {
				return "", false
			}
			pre = &d.InputContracts[i]
		}
	}
	if pre == nil || pre.ContractID == nil || *pre.ContractID == "" {
		return "", false
	}
	fields := recordEntriesOrNil(pre.Argument)
	dso, okDSO := leafAt(fields, 0, "dso", LeafParty)
	receiver, okReceiver := leafAt(fields, 1, "receiver", LeafParty)
	provider, okProvider := leafAt(fields, 2, "provider", LeafParty)
	if !okDSO || dso != t.InstrumentAdmin || !okReceiver || receiver != t.Receiver || !okProvider || provider == "" {
		return "", false
	}
	if !sameParties(pre.Signatories, dso, receiver, provider) {
		return "", false
	}
	delivered := slices.ContainsFunc(d.Exercises, func(x *StrictExercise) bool {
		return x.ChoiceID == preapprovalSendChoice && x.TemplateQualifiedName == PreapprovalTemplate &&
			x.ContractID != nil && *x.ContractID == *pre.ContractID
	})
	if !delivered {
		return "", false
	}
	validFrom, okFrom := timestampMsAt(fields, 3, "validFrom")
	expiresAt, okExpires := timestampMsAt(fields, 5, "expiresAt")
	if !okFrom || !okExpires || validFrom > nowMs || expiresAt <= nowMs {
		return "", false
	}
	return provider, true
}

// proveRegistryDirectDelivery proves that the transfer runs one
// TransferRule_DirectTransfer, on the registrar's own TransferRule and with the
// transfer the root names. It settles in this transaction rather than leaving
// an instruction for the receiver to accept.
func (d *Strict) proveRegistryDirectDelivery(root *StrictExercise, admin string) bool {
	var move *StrictExercise
	for _, x := range d.Exercises {
		if x.ChoiceID == registryDirectTransferChoice {
			if move != nil {
				return false
			}
			move = x
		}
	}
	if move == nil {
		return false
	}
	rule := d.inputContract(move.ContractID)
	if rule == nil || rule.TemplateQualifiedName != registryTransferRuleTemplate || !slices.Contains(rule.Signatories, admin) {
		return false
	}
	if registrar, ok := leafAt(recordEntriesOrNil(rule.Argument), 2, "registrar", LeafParty); !ok || registrar != admin {
		return false
	}
	asked := entryAt(recordEntriesOrNil(root.ChosenValue), 1, "transfer")
	moved := entryAt(recordEntriesOrNil(move.ChosenValue), 0, "transfer")
	return asked != nil && moved != nil && bytes.Equal(asked.Value, moved.Value)
}

// inputsCoverAmount requires every declared input to be one of the sender's
// own holdings of the instrument, carried as an input contract, and the
// inputs together to cover the amount. Canton Coin counts the initial amount:
// a transfer charges no holding fee on its inputs.
func (d *Strict) inputsCoverAmount(t *Transfer, kind transferKind) bool {
	cids := t.InputHoldingCids
	seen := map[string]bool{}
	for _, cid := range cids {
		if seen[cid] {
			return false
		}
		seen[cid] = true
	}
	needed, ok := canton.LedgerDecimalToAtomic(t.Amount)
	if len(cids) == 0 || !ok {
		return false
	}
	holdingAmount := registryHoldingAmount
	if kind == kindAmulet {
		holdingAmount = amuletAmount
	}
	total := new(big.Int)
	for _, cid := range cids {
		holding := d.inputContract(&cid)
		if holding == nil {
			return false
		}
		amount, ok := holdingAmount(holding, t)
		if !ok {
			return false
		}
		total.Add(total, amount)
	}
	return total.Cmp(needed) >= 0
}

// amuletAmount reads a Canton Coin holding of the sender: Splice.Amulet:Amulet
// signed by the DSO and the owner, [0] dso [1] owner [2] amount {[0] initialAmount}.
func amuletAmount(holding *StrictInputContract, t *Transfer) (*big.Int, bool) {
	admin := t.InstrumentAdmin
	if holding.TemplateQualifiedName != amuletHoldingTemplate || !sameParties(holding.Signatories, admin, t.Sender) {
		return nil, false
	}
	fields := recordEntriesOrNil(holding.Argument)
	if dso, ok := leafAt(fields, 0, "dso", LeafParty); !ok || dso != admin {
		return nil, false
	}
	if owner, ok := leafAt(fields, 1, "owner", LeafParty); !ok || owner != t.Sender {
		return nil, false
	}
	// A label out of place disqualifies the holding, as at any other field,
	// rather than failing the request.
	amount := entryAt(fields, 2, "amount")
	if amount == nil {
		return nil, false
	}
	return numericAt(recordEntriesOrNil(amount.Value), 0, "initialAmount")
}

// registryHoldingAmount reads a registry holding of the sender: the Registry
// Utility Holding signed by the registrar and the owner, [2] registrar
// [3] owner [4] instrument {[1] id} [6] amount.
func registryHoldingAmount(holding *StrictInputContract, t *Transfer) (*big.Int, bool) {
	admin := t.InstrumentAdmin
	if holding.TemplateQualifiedName != registryHoldingTemplate || !sameParties(holding.Signatories, admin, t.Sender) {
		return nil, false
	}
	fields := recordEntriesOrNil(holding.Argument)
	if registrar, ok := leafAt(fields, 2, "registrar", LeafParty); !ok || registrar != admin {
		return nil, false
	}
	if owner, ok := leafAt(fields, 3, "owner", LeafParty); !ok || owner != t.Sender {
		return nil, false
	}
	// A label out of place disqualifies the holding, see amuletAmount.
	var instrument []RecordEntry
	if e := entryAt(fields, 4, "instrument"); e != nil {
		instrument = recordEntriesOrNil(e.Value)
	}
	if id, ok := leafAt(instrument, 1, "id", LeafText); !ok || id != t.InstrumentID {
		return nil, false
	}
	return numericAt(fields, 6, "amount")
}

// duplicateContractIDs reports two input contracts under one id; two without
// an id count as the same.
func duplicateContractIDs(contracts []StrictInputContract) bool {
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
func (d *Strict) inputContract(id *string) *StrictInputContract {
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

// entryAt returns the field at its declaration position, nil when absent or
// when a label contradicts the position.
func entryAt(fields []RecordEntry, position int, label string) *RecordEntry {
	e, err := EntryByDeclOrder(fields, position, label)
	if err != nil {
		return nil
	}
	return e
}

// leafAt reads the leaf of kind kind at a field's declaration position.
func leafAt(fields []RecordEntry, position int, label string, kind LeafKind) (string, bool) {
	e := entryAt(fields, position, label)
	if e == nil {
		return "", false
	}
	leaf, err := LeafOf(e.Value)
	if err != nil || leaf == nil || leaf.Kind != kind {
		return "", false
	}
	return leaf.Value, true
}

// numericAt reads a numeric field as atomic units.
func numericAt(fields []RecordEntry, position int, label string) (*big.Int, bool) {
	v, ok := leafAt(fields, position, label, LeafNumeric)
	if !ok {
		return nil, false
	}
	return canton.LedgerDecimalToAtomic(v)
}

// timestampMsAt reads a Daml Time field as milliseconds since the epoch.
func timestampMsAt(fields []RecordEntry, position int, label string) (int64, bool) {
	v, ok := leafAt(fields, position, label, LeafTimestamp)
	if !ok {
		return 0, false
	}
	// A timestamp leaf is the decimal form of a uint64.
	micros, _ := strconv.ParseUint(v, 10, 64)
	return int64(micros / 1000), true
}
