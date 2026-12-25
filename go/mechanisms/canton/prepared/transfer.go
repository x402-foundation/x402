package prepared

import (
	"strconv"
	"strings"
	"time"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

// transferChoice is the choice a payment exercises on a transfer factory.
const transferChoice = "TransferFactory_Transfer"

// memoKey is the transfer meta key that carries the merchant memo.
const memoKey = "x402.memo"

// Expectation is what a prepared TransferFactory_Transfer must carry: the
// payer's intent on the client, the payment requirements on the facilitator.
type Expectation struct {
	// Sender is the payer party: the transfer's sender and only submitter.
	Sender string
	// Receiver is the merchant party.
	Receiver string
	// Amount is the ledger Decimal intended. A shorter fraction compares
	// equal to its 10-digit form.
	Amount string
	// InstrumentID is the instrument id, "Amulet" for Canton Coin.
	InstrumentID string
	// InstrumentAdmin, when set, is a trusted instrument admin: the transfer
	// must name it, and it may then appear outside the transfer's own
	// argument. Empty leaves the admin unpinned.
	InstrumentAdmin string
	// RequireInputHoldings refuses a transfer that declares no input
	// holdings. A holding declared twice is refused either way.
	RequireInputHoldings bool
	// Memo, when set, must be the transfer's x402.memo meta entry.
	Memo string
	// SynchronizerID pins the signed synchronizer id when HasSynchronizerID
	// is set; see AssertSynchronizerMatches.
	SynchronizerID    any
	HasSynchronizerID bool
	// TemplateQualifiedName, when set, pins the template ("module:entity")
	// the transfer runs against.
	TemplateQualifiedName string
	// ExpectedContractID, when set, pins the contract the transfer runs on.
	ExpectedContractID string
	// TrustedRegistryParties are registry parties allowed, like a trusted
	// instrument admin, outside the transfer's own argument.
	TrustedRegistryParties []string
	// Now is the verification time; zero means time.Now().
	Now time.Time
}

// Transfer is the transfer a TransferFactory_Transfer choice argument
// carries.
type Transfer struct {
	Sender   string
	Receiver string
	// Amount is the ledger Decimal as signed.
	Amount          string
	InstrumentAdmin string
	InstrumentID    string
	// InputHoldingCids are the declared input holdings in wire order, empty
	// when the transfer declares none.
	InputHoldingCids []string
	// ExecuteBeforeMs is the deadline in milliseconds since the epoch, nil
	// when the transfer carries none.
	ExecuteBeforeMs *int64
	// Memo is the x402.memo meta entry, nil when absent.
	Memo *string
}

// AssertTransferMatches decodes a prepared transaction with DecodeStrict and
// checks it with AssertTransfer.
func AssertTransferMatches(raw []byte, expect Expectation) (*Transfer, error) {
	d, err := DecodeStrict(raw)
	if err != nil {
		return nil, err
	}
	return d.AssertTransfer(expect)
}

// AssertTransfer proves the transaction is exactly the transfer expect
// describes and returns it. It refuses, with an *Error, a transaction that
// is not a single TransferFactory_Transfer root with only its known
// consequences, a transfer whose inputs, memo, sender, receiver, amount or
// instrument differ from expect, a synchronizer or submitter other than
// expected, a validity window already closed or implausibly far, any party
// other than the sender, the receiver, the instrument admin and the parties
// trusted for it, outside the positions where they belong, and a contract
// created or archived under the sender's signature without the admin's.
//
// The checks run in a fixed order and the first refusal wins. Its Code is
// ErrMalformedPayload for bytes the transfer cannot be read from, else the
// ClassifyMismatch code of its message.
func (d *Strict) AssertTransfer(expect Expectation) (*Transfer, error) {
	rules := transferConsequences
	if expect.Sender == expect.Receiver {
		rules = selfTransferConsequences
	}
	root, rootID, err := d.singleRootTransfer(rules)
	if err != nil {
		return nil, err
	}
	t, err := ExtractTransfer(root.ChosenValue)
	if err != nil {
		return nil, err
	}
	if err := d.checkSelfTransferCreates(); err != nil {
		return nil, err
	}
	if expect.RequireInputHoldings && len(t.InputHoldingCids) == 0 {
		return nil, mismatchError("transfer declares no input holdings: nothing would fund it")
	}
	seen := map[string]bool{}
	for _, cid := range t.InputHoldingCids {
		if seen[cid] {
			return nil, mismatchError("transfer declares the same input holding more than once: refusing " +
				"(one holding cannot fund a transfer twice)")
		}
		seen[cid] = true
	}
	if expect.Memo != "" && (t.Memo == nil || *t.Memo != expect.Memo) {
		return nil, mismatchErrorf("transfer memo %s does not match the required %s",
			jsQuoteOptional(t.Memo), jsQuote(expect.Memo))
	}
	if err := checkIntent(t, expect); err != nil {
		return nil, err
	}
	if err := checkPins(root, expect); err != nil {
		return nil, err
	}
	if expect.HasSynchronizerID {
		if err := AssertSynchronizerMatches(d.SynchronizerID, expect.SynchronizerID); err != nil {
			return nil, err
		}
	}
	now := expect.Now
	if now.IsZero() {
		now = time.Now()
	}
	if err := d.checkTiming(float64(now.UnixMilli())); err != nil {
		return nil, err
	}
	if err := checkActAs(d.ActAs, expect.Sender); err != nil {
		return nil, err
	}
	if err := d.checkParties(rootID, t, expect); err != nil {
		return nil, err
	}
	if err := d.checkAuthority(t); err != nil {
		return nil, err
	}
	return t, nil
}

// checkIntent compares the transfer with the intent in one message, then
// refuses an instrument admin aliased to a transfer party.
func checkIntent(t *Transfer, expect Expectation) error {
	var diffs []string
	diff := func(name, got, intended string) {
		diffs = append(diffs, name+" (got "+jsQuote(got)+", intended "+jsQuote(intended)+")")
	}
	if t.Sender != expect.Sender {
		diff("sender", t.Sender, expect.Sender)
	}
	if t.Receiver != expect.Receiver {
		diff("receiver", t.Receiver, expect.Receiver)
	}
	if canton.CanonicalAmount(t.Amount) != canton.CanonicalAmount(expect.Amount) {
		diff("amount", t.Amount, expect.Amount)
	}
	if t.InstrumentID != expect.InstrumentID {
		diff("instrumentId.id", t.InstrumentID, expect.InstrumentID)
	}
	if expect.InstrumentAdmin != "" && t.InstrumentAdmin != expect.InstrumentAdmin {
		diff("instrumentId.admin", t.InstrumentAdmin, expect.InstrumentAdmin)
	}
	if len(diffs) > 0 {
		return mismatchError("relay-prepared transfer does not match intent: " + strings.Join(diffs, "; ") +
			": refusing to sign (possible tampered/compromised relay redirecting funds)")
	}
	if t.InstrumentAdmin == expect.Sender || t.InstrumentAdmin == expect.Receiver {
		return mismatchErrorf("relay-prepared transfer instrumentId.admin %s equals a transfer party "+
			"(sender/receiver): refusing to sign", jsQuote(t.InstrumentAdmin))
	}
	return nil
}

// checkPins applies the optional template and contract pins.
func checkPins(x *StrictExercise, expect Expectation) error {
	if want := expect.TemplateQualifiedName; want != "" {
		if x.TemplateQualifiedName == "" {
			return mismatchErrorf("relay-prepared exercise carries no decodable template_id but caller intent pins "+
				"%s: refusing to sign", jsQuote(want))
		}
		if x.TemplateQualifiedName != want {
			return mismatchErrorf("relay-prepared exercise runs against template %s: expected %s: "+
				"refusing to sign (template/contract confusion)", jsQuote(x.TemplateQualifiedName), jsQuote(want))
		}
	}
	if want := expect.ExpectedContractID; want != "" {
		if x.ContractID == nil {
			return mismatchErrorf("relay-prepared exercise carries no decodable contract_id but caller intent pins "+
				"%s: refusing to sign", jsQuote(want))
		}
		if *x.ContractID != want {
			return mismatchErrorf("relay-prepared exercise targets contract %s: expected %s: refusing to sign "+
				"(relay points the choice at a contract other than the one it resolved)", jsQuote(*x.ContractID), jsQuote(want))
		}
	}
	return nil
}

// ExtractTransfer reads the transfer of a TransferFactory_Transfer choice
// argument. Each field is read at its Daml declaration position, the one the
// ledger binds, and a label naming another field there or the same field
// elsewhere is refused. It returns an *Error coded ErrMalformedPayload when
// the argument does not carry a well-typed transfer.
func ExtractTransfer(chosenValue []byte) (*Transfer, error) {
	top, err := RecordEntries(chosenValue)
	if err != nil {
		return nil, err
	}
	te, err := EntryByDeclOrder(top, 1, "transfer")
	if err != nil {
		return nil, err
	}
	if te == nil {
		return nil, decodeError("could not locate transfer record in choice argument")
	}
	fields, err := RecordEntries(te.Value)
	if err != nil {
		return nil, err
	}
	var entries [4]*RecordEntry
	for i, label := range []string{"sender", "receiver", "amount", "instrumentId"} {
		if entries[i], err = EntryByDeclOrder(fields, i, label); err != nil {
			return nil, err
		}
	}
	var leaves [3]*Leaf
	for i := range leaves {
		if entries[i] == nil {
			continue
		}
		if leaves[i], err = LeafOf(entries[i].Value); err != nil {
			return nil, err
		}
	}
	switch {
	case leaves[0] == nil || leaves[0].Kind != LeafParty:
		return nil, decodeError("transfer.sender is not a party")
	case leaves[1] == nil || leaves[1].Kind != LeafParty:
		return nil, decodeError("transfer.receiver is not a party")
	case leaves[2] == nil || leaves[2].Kind != LeafNumeric:
		return nil, decodeError("transfer.amount is not numeric")
	case entries[3] == nil:
		return nil, decodeError("transfer.instrumentId missing")
	}
	admin, id, err := readInstrument(entries[3].Value)
	if err != nil {
		return nil, err
	}
	t := &Transfer{
		Sender:          leaves[0].Value,
		Receiver:        leaves[1].Value,
		Amount:          leaves[2].Value,
		InstrumentAdmin: admin,
		InstrumentID:    id,
	}
	var optional [3]*RecordEntry
	for i, label := range []string{"executeBefore", "inputHoldingCids", "meta"} {
		if len(fields) > 5+i {
			if optional[i], err = EntryByDeclOrder(fields, 5+i, label); err != nil {
				return nil, err
			}
		}
	}
	if optional[0] != nil {
		if t.ExecuteBeforeMs, err = readTimestampMs(optional[0].Value); err != nil {
			return nil, err
		}
	}
	if optional[1] != nil {
		if t.InputHoldingCids, err = readInputHoldingCids(optional[1].Value); err != nil {
			return nil, err
		}
	}
	if optional[2] != nil {
		if t.Memo, err = readMemo(optional[2].Value); err != nil {
			return nil, err
		}
	}
	return t, nil
}

// readInstrument reads instrumentId {admin: Party, id: Text}.
func readInstrument(value []byte) (string, string, error) {
	entries, err := RecordEntries(value)
	if err != nil {
		return "", "", err
	}
	adminE, err := EntryByDeclOrder(entries, 0, "admin")
	if err != nil {
		return "", "", err
	}
	idE, err := EntryByDeclOrder(entries, 1, "id")
	if err != nil {
		return "", "", err
	}
	var admin, id *Leaf
	if adminE != nil {
		if admin, err = LeafOf(adminE.Value); err != nil {
			return "", "", err
		}
	}
	if idE != nil {
		if id, err = LeafOf(idE.Value); err != nil {
			return "", "", err
		}
	}
	if admin == nil || admin.Kind != LeafParty {
		return "", "", decodeError("instrumentId.admin is not a party")
	}
	if id == nil || id.Kind != LeafText {
		return "", "", decodeError("instrumentId.id is not text")
	}
	return admin.Value, id.Value, nil
}

// readTimestampMs reads a Daml Time as milliseconds, nil for another value.
func readTimestampMs(value []byte) (*int64, error) {
	leaf, err := LeafOf(value)
	if err != nil || leaf == nil || leaf.Kind != LeafTimestamp {
		return nil, err
	}
	// leafOf formats a timestamp from a uint64.
	micros, _ := strconv.ParseUint(leaf.Value, 10, 64)
	ms := int64(micros / 1000)
	return &ms, nil
}

// readInputHoldingCids reads a list of contract ids.
func readInputHoldingCids(value []byte) ([]string, error) {
	f, err := decodeValue(value)
	if err != nil {
		return nil, err
	}
	list, ok, err := uniqueBytes(f, valueList, "Value.list")
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, decodeError("transfer.inputHoldingCids is not a list")
	}
	lf, err := decodeFields(list)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, el := range bytesFields(lf, 1) {
		ef, err := decodeValue(el)
		if err != nil {
			return nil, err
		}
		cid, ok, err := uniqueBytes(ef, valueCID, "Value.contract_id")
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, decodeError("transfer.inputHoldingCids carries a non-contract-id element")
		}
		s, err := utf8String(cid)
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, nil
}

// readMemo reads meta.values["x402.memo"]: meta is a record whose field
// values is the text map. A memo given twice is refused.
func readMemo(value []byte) (*string, error) {
	entries, err := RecordEntries(value)
	if err != nil {
		return nil, err
	}
	ve, err := EntryByDeclOrder(entries, 0, "values")
	if err != nil || ve == nil {
		return nil, err
	}
	vf, err := decodeValue(ve.Value)
	if err != nil {
		return nil, err
	}
	tm, ok := firstOf(vf, valueTextMap, wireBytes)
	if !ok {
		return nil, nil
	}
	tf, err := decodeFields(tm)
	if err != nil {
		return nil, err
	}
	var found *string
	for _, entry := range bytesFields(tf, 1) {
		ef, err := decodeFields(entry)
		if err != nil {
			return nil, err
		}
		key, ok, err := uniqueBytes(ef, 1, "TextMap.Entry.key")
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		k, err := utf8String(key)
		if err != nil {
			return nil, err
		}
		if k != memoKey {
			continue
		}
		v, ok, err := uniqueBytes(ef, 2, "TextMap.Entry.value")
		if err != nil {
			return nil, err
		}
		var leaf *Leaf
		if ok {
			if leaf, err = LeafOf(v); err != nil {
				return nil, err
			}
		}
		if leaf == nil || leaf.Kind != LeafText {
			return nil, decodeError("transfer.meta x402.memo is not text")
		}
		if found != nil {
			return nil, decodeError("transfer.meta carries x402.memo twice: refusing to pick one")
		}
		found = &leaf.Value
	}
	return found, nil
}
