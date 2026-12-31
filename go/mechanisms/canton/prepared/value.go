package prepared

import (
	"math/big"
	"strconv"
)

// LeafKind is the kind of a scalar Daml value that LeafOf reads.
type LeafKind uint8

// Leaf kinds. Unit, bool, date, contract id and enum values are not leaves.
const (
	LeafParty LeafKind = iota + 1
	LeafNumeric
	LeafText
	LeafInt64
	LeafTimestamp
)

// Leaf is a scalar Daml value. Value is the party, the numeric or the text,
// the decimal Int, or the timestamp in microseconds since the epoch.
type Leaf struct {
	Kind  LeafKind
	Value string
}

// RecordEntry is a field of a Daml record: its label, empty when the
// encoding carries none, and its encoded value.
type RecordEntry struct {
	Label string
	Value []byte
}

// Value members, numbered as the members of Value.sum.
const (
	valueInt64     = 3
	valueTimestamp = 5
	valueNumeric   = 6
	valueParty     = 7
	valueText      = 8
	valueCID       = 9
	valueOptional  = 10
	valueList      = 11
	valueTextMap   = 12
	valueGenMap    = 13
	valueRecord    = 14
	valueVariant   = 15
	valueEnum      = 16
)

// bytesMembers are the length-delimited members that make a value ambiguous
// when set twice or next to another one.
var bytesMembers = [...]struct {
	num  uint32
	what string
}{
	{valueNumeric, "Value.numeric"},
	{valueParty, "Value.party"},
	{valueText, "Value.text"},
	{valueRecord, "Value.record"},
	{valueOptional, "Value.optional"},
	{valueList, "Value.list"},
	{valueTextMap, "Value.text_map"},
	{valueGenMap, "Value.gen_map"},
	{valueVariant, "Value.variant"},
}

// decodeValue splits an encoded value into its fields and refuses an
// ambiguous value.
func decodeValue(b []byte) ([]wireField, error) {
	f, err := decodeFields(b)
	if err != nil {
		return nil, err
	}
	return f, checkSingleMember(f)
}

// checkSingleMember refuses a value that sets a member twice or sets two of
// the members bytesMembers, Int64 and Timestamp list.
func checkSingleMember(f []wireField) error {
	present := 0
	count := func(num uint32, typ uint8, what string) error {
		n := 0
		for _, x := range f {
			if x.num == num && x.typ == typ {
				n++
			}
		}
		if n > 1 {
			return decodeErrorf("Value oneof member %s set %d times: ambiguous encoding "+
				"(last-occurrence-wins on the participant), refusing to sign", what, n)
		}
		present += n
		return nil
	}
	for _, m := range bytesMembers {
		if err := count(m.num, wireBytes, m.what); err != nil {
			return err
		}
	}
	if err := count(valueInt64, wireVarint, "Value.int64"); err != nil {
		return err
	}
	if err := count(valueTimestamp, wireFixed64, "Value.timestamp"); err != nil {
		return err
	}
	if present > 1 {
		return decodeError("Value sets more than one oneof member: ambiguous encoding, refusing to sign")
	}
	return nil
}

// firstOf returns the first occurrence of field num with wire type typ.
func firstOf(f []wireField, num uint32, typ uint8) ([]byte, bool) {
	for _, x := range f {
		if x.num == num && x.typ == typ {
			return x.b, true
		}
	}
	return nil, false
}

// LeafOf reads the scalar leaf of an encoded Daml value: a party, numeric,
// text, Int64 or timestamp. It returns nil for any other value and an *Error
// for an ambiguous one.
func LeafOf(value []byte) (*Leaf, error) {
	f, err := decodeValue(value)
	if err != nil {
		return nil, err
	}
	return leafOf(f)
}

// leafOf reads the leaf of a value checkSingleMember accepted.
func leafOf(f []wireField) (*Leaf, error) {
	for _, m := range [...]struct {
		num  uint32
		kind LeafKind
	}{{valueParty, LeafParty}, {valueNumeric, LeafNumeric}, {valueText, LeafText}} {
		if b, ok := firstOf(f, m.num, wireBytes); ok {
			s, err := utf8String(b)
			if err != nil {
				return nil, err
			}
			return &Leaf{Kind: m.kind, Value: s}, nil
		}
	}
	if raw, ok := firstOf(f, valueInt64, wireVarint); ok {
		var u big.Int
		for i := len(raw) - 1; i >= 0; i-- {
			u.Lsh(&u, 7).Or(&u, big.NewInt(int64(raw[i]&0x7f)))
		}
		// Daml encodes Int as a zigzag sint64.
		neg := u.Bit(0) == 1
		u.Rsh(&u, 1)
		if neg {
			u.Add(&u, big.NewInt(1)).Neg(&u)
		}
		return &Leaf{Kind: LeafInt64, Value: u.String()}, nil
	}
	if raw, ok := firstOf(f, valueTimestamp, wireFixed64); ok {
		var v uint64
		for i := 7; i >= 0; i-- {
			v = v<<8 | uint64(raw[i])
		}
		return &Leaf{Kind: LeafTimestamp, Value: strconv.FormatUint(v, 10)}, nil
	}
	return nil, nil
}

// RecordEntries reads the fields of an encoded Daml record value, in wire
// order. It refuses a value that is not a record, a field without a value
// and a non-empty label used twice.
func RecordEntries(value []byte) ([]RecordEntry, error) {
	f, err := decodeValue(value)
	if err != nil {
		return nil, err
	}
	rec, ok, err := uniqueBytes(f, valueRecord, "Value.record")
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, decodeError("expected a Value.record")
	}
	rf, err := decodeFields(rec)
	if err != nil {
		return nil, err
	}
	var entries []RecordEntry
	for _, b := range bytesFields(rf, 2) {
		ff, err := decodeFields(b)
		if err != nil {
			return nil, err
		}
		label, hasLabel, err := uniqueBytes(ff, 1, "RecordField.label")
		if err != nil {
			return nil, err
		}
		v, ok, err := uniqueBytes(ff, 2, "RecordField.value")
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, decodeError("record field missing value")
		}
		e := RecordEntry{Value: v}
		if hasLabel {
			if e.Label, err = utf8String(label); err != nil {
				return nil, err
			}
		}
		entries = append(entries, e)
	}
	seen := map[string]bool{}
	for _, e := range entries {
		if e.Label == "" {
			continue
		}
		if seen[e.Label] {
			return nil, decodeErrorf("record contains duplicate field label %s: ambiguous encoding, refusing to sign",
				jsQuote(e.Label))
		}
		seen[e.Label] = true
	}
	return entries, nil
}

// EntryByDeclOrder returns the record field at its Daml declaration
// position, which is the field the ledger binds whatever the labels say. It
// refuses a field at position labelled otherwise, and label used at another
// position. It returns nil when the record has no field at position.
func EntryByDeclOrder(entries []RecordEntry, position int, label string) (*RecordEntry, error) {
	for i, e := range entries {
		if i != position && e.Label == label {
			return nil, decodeErrorf("record field labelled %s appears at position %d but the Daml "+
				"declaration order binds it at position %d: refusing to sign "+
				"(label/position divergence, possible amount/receiver tamper)", jsQuote(label), i, position)
		}
	}
	if position < 0 || position >= len(entries) {
		return nil, nil
	}
	e := entries[position]
	if e.Label != "" && e.Label != label {
		return nil, decodeErrorf("record field at Daml declaration position %d is labelled %s "+
			"but %s is expected there: refusing to sign "+
			"(label/position divergence, possible amount/receiver tamper)", position, jsQuote(e.Label), jsQuote(label))
	}
	return &e, nil
}

// collectPartyLeaves adds every party leaf of an encoded value to out,
// descending records, lists, optionals, variants, both keys and values of
// generic maps, and values of text maps. It refuses a value member outside
// the known set, which could hide a party.
func collectPartyLeaves(value []byte, out *[]string, depth int) error {
	if depth > maxValueDepth {
		return decodeError("Value nesting too deep")
	}
	f, err := decodeFields(value)
	if err != nil {
		return err
	}
	for _, x := range f {
		if x.num < 1 || x.num > valueEnum {
			return decodeErrorf("Daml Value sets an unknown oneof member (field %d): refusing to sign "+
				"(cannot prove the member carries no foreign recipient party)", x.num)
		}
	}
	if err := checkSingleMember(f); err != nil {
		return err
	}
	leaf, err := leafOf(f)
	if err != nil {
		return err
	}
	if leaf != nil {
		if leaf.Kind == LeafParty {
			*out = append(*out, leaf.Value)
		}
		return nil
	}
	descend := func(b []byte) error { return collectPartyLeaves(b, out, depth+1) }
	if rec, ok := firstOf(f, valueRecord, wireBytes); ok {
		rf, err := decodeFields(rec)
		if err != nil {
			return err
		}
		for _, b := range bytesFields(rf, 2) {
			if err := descendField(b, 2, "RecordField.value", descend); err != nil {
				return err
			}
		}
		return nil
	}
	if list, ok := firstOf(f, valueList, wireBytes); ok {
		lf, err := decodeFields(list)
		if err != nil {
			return err
		}
		for _, b := range bytesFields(lf, 1) {
			if err := descend(b); err != nil {
				return err
			}
		}
		return nil
	}
	if opt, ok := firstOf(f, valueOptional, wireBytes); ok {
		return descendField(opt, 1, "Optional.value", descend)
	}
	if variant, ok := firstOf(f, valueVariant, wireBytes); ok {
		return descendField(variant, 3, "Variant.value", descend)
	}
	if m, ok := firstOf(f, valueGenMap, wireBytes); ok {
		mf, err := decodeFields(m)
		if err != nil {
			return err
		}
		for _, b := range bytesFields(mf, 1) {
			if err := descendField(b, 1, "GenMap.Entry.key", descend); err != nil {
				return err
			}
			if err := descendField(b, 2, "GenMap.Entry.value", descend); err != nil {
				return err
			}
		}
		return nil
	}
	if m, ok := firstOf(f, valueTextMap, wireBytes); ok {
		mf, err := decodeFields(m)
		if err != nil {
			return err
		}
		for _, b := range bytesFields(mf, 1) {
			if err := descendField(b, 2, "TextMap.Entry.value", descend); err != nil {
				return err
			}
		}
	}
	return nil
}

// descendField calls descend with the value in the non-repeated field num of
// message b, if any.
func descendField(b []byte, num uint32, what string, descend func([]byte) error) error {
	f, err := decodeFields(b)
	if err != nil {
		return err
	}
	v, ok, err := uniqueBytes(f, num, what)
	if err != nil || !ok {
		return err
	}
	return descend(v)
}
