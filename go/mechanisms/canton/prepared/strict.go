package prepared

import (
	"math"
	"strings"
	"unicode/utf8"
)

// maxStrictRoots bounds the roots DecodeStrict accepts.
const maxStrictRoots = 16

// Wire types the strict reader accepts. Groups are refused.
const (
	wireVarint  = 0
	wireFixed64 = 1
	wireBytes   = 2
	wireFixed32 = 5
)

// Strict is a prepared transaction as the scheme validates it. DecodeStrict
// reads it from the raw bytes and refuses encodings another parser could read
// differently: a non-repeated field given twice, a Daml value with two
// members, a tag or a length over 32 bits. Daml values stay encoded and are
// read when a check needs them, so the first failing check decides the
// outcome.
//
// Times are microseconds since the epoch. A varint whose value does not fit
// 64 bits reads as math.MaxUint64, which every check treats as far future.
type Strict struct {
	ActAs []string
	// CommandID is nil when the submitter info carries none.
	CommandID *string
	Roots     []string
	// Nodes holds every node of the transaction, recognized or not.
	Nodes []StrictNode
	// Exercises are the decoded exercises of Nodes, in node order.
	Exercises              []*StrictExercise
	SynchronizerID         *string
	PreparationTime        *uint64
	MinLedgerEffectiveTime *uint64
	MaxLedgerEffectiveTime *uint64
	MaxRecordTime          *uint64
	InputContracts         []StrictInputContract

	// inputPartyMeta are the signatories, stakeholders and key parties of
	// the input contracts.
	inputPartyMeta []string
}

// StrictNode is one node of a Strict transaction.
type StrictNode struct {
	// ID is empty when the node carries no node id.
	ID string
	// RecognizedVersion is false for a node not carried as a v1 node alone.
	RecognizedVersion bool
	// Kind is NodeNone when the v1 node sets no node type or more than one.
	Kind NodeKind
	// Exercise is nil unless the node is an exercise with a choice id and a
	// chosen value.
	Exercise *StrictExercise
	// Create is set for a create node.
	Create   *StrictCreate
	Children []string

	// values are the Daml values the node carries: the chosen value and the
	// exercise result, or the create argument.
	values [][]byte
	// partyMeta are the party lists outside values: signatories,
	// stakeholders, acting parties, choice observers and key parties.
	partyMeta []string
}

// StrictExercise is a decoded exercise node.
type StrictExercise struct {
	ChoiceID string
	// ChosenValue is the encoded Daml value of the choice argument.
	ChosenValue []byte
	// ContractID is nil when the node carries none.
	ContractID *string
	// TemplateQualifiedName is "module:entity", empty when the template id
	// does not decode.
	TemplateQualifiedName string
}

// StrictCreate is a decoded create node.
type StrictCreate struct {
	// TemplateQualifiedName is "module:entity", empty when the template id
	// does not decode.
	TemplateQualifiedName string
	// Argument is the encoded Daml value, nil when absent.
	Argument []byte
}

// StrictInputContract is one entry of the metadata's input contracts.
type StrictInputContract struct {
	ContractID            *string
	TemplateQualifiedName string
	// Argument is the encoded Daml value, nil when absent.
	Argument     []byte
	Signatories  []string
	Stakeholders []string
}

// RootExercise returns the exercise of the node the first root names, nil
// when there is none.
func (d *Strict) RootExercise() *StrictExercise {
	if len(d.Roots) == 0 {
		return nil
	}
	for i := range d.Nodes {
		if d.Nodes[i].ID == d.Roots[0] {
			return d.Nodes[i].Exercise
		}
	}
	return nil
}

// DecodeStrict reads the protobuf bytes of a PreparedTransaction. It refuses,
// with an *Error coded ErrMalformedPayload, bytes that are not a prepared
// transaction, more than 16 roots or 256 nodes, invalid UTF-8 in a field it
// reads, and an ambiguous encoding. Unknown fields are skipped.
func DecodeStrict(raw []byte) (*Strict, error) {
	if len(raw) == 0 {
		return nil, decodeError("preparedTransaction decoded to empty bytes")
	}
	top, err := decodeFields(raw)
	if err != nil {
		return nil, err
	}
	d := &Strict{}
	md, ok, err := uniqueBytes(top, 2, "PreparedTransaction.metadata")
	if err != nil {
		return nil, err
	}
	if ok {
		if err := d.readMetadata(md); err != nil {
			return nil, err
		}
	}
	tx, ok, err := uniqueBytes(top, 1, "PreparedTransaction.transaction")
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, decodeError("PreparedTransaction has no transaction")
	}
	if err := d.readTransaction(tx); err != nil {
		return nil, err
	}
	return d, nil
}

func (d *Strict) readMetadata(b []byte) error {
	md, err := decodeFields(b)
	if err != nil {
		return err
	}
	si, ok, err := uniqueBytes(md, 2, "Metadata.submitter_info")
	if err != nil {
		return err
	}
	if ok {
		sf, err := decodeFields(si)
		if err != nil {
			return err
		}
		if d.ActAs, err = repeatedStrings(sf, 1); err != nil {
			return err
		}
		if d.CommandID, err = uniqueString(sf, 2, "SubmitterInfo.command_id"); err != nil {
			return err
		}
	}
	if d.SynchronizerID, err = uniqueString(md, 3, "Metadata.synchronizer_id"); err != nil {
		return err
	}
	for _, t := range []struct {
		num  uint32
		what string
		dst  **uint64
	}{
		{6, "Metadata.preparation_time", &d.PreparationTime},
		{9, "Metadata.min_ledger_effective_time", &d.MinLedgerEffectiveTime},
		{10, "Metadata.max_ledger_effective_time", &d.MaxLedgerEffectiveTime},
		{11, "Metadata.max_record_time", &d.MaxRecordTime},
	} {
		raw, ok, err := uniqueOf(md, t.num, wireVarint, "non-repeated varint field", t.what)
		if err != nil {
			return err
		}
		if ok {
			v, _ := varintValue(raw)
			*t.dst = &v
		}
	}
	for _, ic := range bytesFields(md, 7) {
		c, err := d.readInputContract(ic)
		if err != nil {
			return err
		}
		d.InputContracts = append(d.InputContracts, c)
	}
	return nil
}

func (d *Strict) readInputContract(b []byte) (StrictInputContract, error) {
	var c StrictInputContract
	icf, err := decodeFields(b)
	if err != nil {
		return c, err
	}
	v1, ok, err := uniqueBytes(icf, 1, "InputContract.v1")
	if err != nil {
		return c, err
	}
	if !ok {
		return c, decodeError("Metadata.input_contracts entry sets no known `contract` member (expected v1): " +
			"refusing to sign (uninspectable input contract that could carry a foreign party)")
	}
	cf, err := decodeFields(v1)
	if err != nil {
		return c, err
	}
	arg, hasArg, err := uniqueBytes(cf, 5, "InputContract.v1.argument")
	if err != nil {
		return c, err
	}
	if hasArg {
		c.Argument = arg
	}
	if c.Signatories, err = repeatedStrings(cf, 6); err != nil {
		return c, err
	}
	if c.Stakeholders, err = repeatedStrings(cf, 7); err != nil {
		return c, err
	}
	d.inputPartyMeta = append(d.inputPartyMeta, c.Signatories...)
	d.inputPartyMeta = append(d.inputPartyMeta, c.Stakeholders...)
	key, ok, err := uniqueBytes(cf, 8, "InputContract.v1.key")
	if err != nil {
		return c, err
	}
	if ok {
		if err := collectKeyParties(key, &d.inputPartyMeta, 0); err != nil {
			return c, err
		}
	}
	tmpl, hasTmpl, err := uniqueBytes(cf, 4, "InputContract.v1.template_id")
	if err != nil {
		return c, err
	}
	cid, hasCid, err := uniqueBytes(cf, 2, "InputContract.v1.contract_id")
	if err != nil {
		return c, err
	}
	if hasTmpl {
		if c.TemplateQualifiedName, err = qualifiedName(tmpl); err != nil {
			return c, err
		}
	}
	if hasCid {
		s, err := jsUTF8(cid)
		if err != nil {
			return c, err
		}
		c.ContractID = &s
	}
	return c, nil
}

func (d *Strict) readTransaction(b []byte) error {
	dt, err := decodeFields(b)
	if err != nil {
		return err
	}
	if d.Roots, err = repeatedStrings(dt, 2); err != nil {
		return err
	}
	if len(d.Roots) > maxStrictRoots {
		return decodeErrorf("transaction declares %d roots, over the %d cap", len(d.Roots), maxStrictRoots)
	}
	bodies := bytesFields(dt, 3)
	if len(bodies) > maxNodes {
		return decodeErrorf("transaction carries %d nodes, over the %d cap", len(bodies), maxNodes)
	}
	d.Nodes = make([]StrictNode, 0, len(bodies))
	for _, body := range bodies {
		n, err := readNode(body)
		if err != nil {
			return err
		}
		d.Nodes = append(d.Nodes, n)
		if n.Exercise != nil {
			d.Exercises = append(d.Exercises, n.Exercise)
		}
	}
	return nil
}

// readNode reads a DamlTransaction.Node. A node not carried as a v1 node
// alone is kept, unrecognized, for the structure check to refuse.
func readNode(b []byte) (StrictNode, error) {
	var n StrictNode
	f, err := decodeFields(b)
	if err != nil {
		return n, err
	}
	id, err := uniqueString(f, 1, "Node.node_id")
	if err != nil {
		return n, err
	}
	if id != nil {
		n.ID = *id
	}
	v1, isV1, err := uniqueBytes(f, 1000, "Node.v1")
	if err != nil {
		return n, err
	}
	// Any other length-delimited member is a node version not known here.
	for _, x := range f {
		if x.typ == wireBytes && x.num != 1 && x.num != 1000 {
			isV1 = false
		}
	}
	if !isV1 {
		return n, nil
	}
	n.RecognizedVersion = true
	return n, n.readV1(v1)
}

// readV1 reads the node type of a v1 node: no member or several leave the
// kind NodeNone.
func (n *StrictNode) readV1(b []byte) error {
	f, err := decodeFields(b)
	if err != nil {
		return err
	}
	var members [NodeQueryByKey + 1][]byte
	present := 0
	for k, what := range []string{"v1.Node.create", "v1.Node.fetch", "v1.Node.exercise", "v1.Node.rollback", "v1.Node.query_by_key"} {
		m, ok, err := uniqueBytes(f, uint32(k+1), what)
		if err != nil {
			return err
		}
		if ok {
			members[k+1] = m
			present++
			n.Kind = NodeKind(k + 1)
		}
	}
	if present != 1 {
		n.Kind = NodeNone
		return nil
	}
	body := members[n.Kind]
	switch n.Kind {
	case NodeExercise:
		return n.readExercise(body)
	case NodeCreate:
		return n.readCreate(body)
	case NodeRollback:
		rf, err := decodeFields(body)
		if err != nil {
			return err
		}
		n.Children, err = repeatedStrings(rf, 1)
		return err
	case NodeFetch:
		ff, err := decodeFields(body)
		if err != nil {
			return err
		}
		if n.partyMeta, err = partyLists(ff, 5, 6, 7); err != nil {
			return err
		}
		return n.readKey(ff, 9, "Fetch.key")
	default:
		qf, err := decodeFields(body)
		if err != nil {
			return err
		}
		return n.readKey(qf, 5, "QueryByKey.key")
	}
}

func (n *StrictNode) readExercise(b []byte) error {
	ef, err := decodeFields(b)
	if err != nil {
		return err
	}
	choice, hasChoice, err := uniqueBytes(ef, 9, "Exercise.choice_id")
	if err != nil {
		return err
	}
	chosen, hasChosen, err := uniqueBytes(ef, 10, "Exercise.chosen_value")
	if err != nil {
		return err
	}
	result, hasResult, err := uniqueBytes(ef, 13, "Exercise.exercise_result")
	if err != nil {
		return err
	}
	if n.Children, err = repeatedStrings(ef, 12); err != nil {
		return err
	}
	tmpl, hasTmpl, err := uniqueBytes(ef, 4, "Exercise.template_id")
	if err != nil {
		return err
	}
	cid, hasCid, err := uniqueBytes(ef, 2, "Exercise.contract_id")
	if err != nil {
		return err
	}
	if hasChosen {
		n.values = append(n.values, chosen)
	}
	if hasResult {
		n.values = append(n.values, result)
	}
	if n.partyMeta, err = partyLists(ef, 5, 6, 7, 14); err != nil {
		return err
	}
	if err := n.readKey(ef, 15, "Exercise.key"); err != nil {
		return err
	}
	if !hasChoice || !hasChosen {
		return nil
	}
	x := &StrictExercise{ChosenValue: chosen}
	if x.ChoiceID, err = jsUTF8(choice); err != nil {
		return err
	}
	if hasCid {
		s, err := jsUTF8(cid)
		if err != nil {
			return err
		}
		x.ContractID = &s
	}
	if hasTmpl {
		if x.TemplateQualifiedName, err = qualifiedName(tmpl); err != nil {
			return err
		}
	}
	n.Exercise = x
	return nil
}

func (n *StrictNode) readCreate(b []byte) error {
	cf, err := decodeFields(b)
	if err != nil {
		return err
	}
	arg, hasArg, err := uniqueBytes(cf, 5, "Create.argument")
	if err != nil {
		return err
	}
	tmpl, hasTmpl, err := uniqueBytes(cf, 4, "Create.template_id")
	if err != nil {
		return err
	}
	if n.partyMeta, err = partyLists(cf, 6, 7); err != nil {
		return err
	}
	if err := n.readKey(cf, 8, "Create.key"); err != nil {
		return err
	}
	c := &StrictCreate{}
	if hasArg {
		c.Argument = arg
		n.values = [][]byte{arg}
	}
	if hasTmpl {
		if c.TemplateQualifiedName, err = qualifiedName(tmpl); err != nil {
			return err
		}
	}
	n.Create = c
	return nil
}

// readKey adds the parties of the contract key in field num to partyMeta.
func (n *StrictNode) readKey(f []wireField, num uint32, what string) error {
	key, ok, err := uniqueBytes(f, num, what)
	if err != nil || !ok {
		return err
	}
	return collectKeyParties(key, &n.partyMeta, 0)
}

// partyLists concatenates the repeated string fields nums, in order.
func partyLists(f []wireField, nums ...uint32) ([]string, error) {
	var out []string
	for _, num := range nums {
		s, err := repeatedStrings(f, num)
		if err != nil {
			return nil, err
		}
		out = append(out, s...)
	}
	return out, nil
}

// collectKeyParties adds the maintainers of a GlobalKeyWithMaintainers and
// the party leaves of its key value to out.
func collectKeyParties(b []byte, out *[]string, depth int) error {
	if depth > maxValueDepth {
		return decodeError("contract key nesting too deep")
	}
	f, err := decodeFields(b)
	if err != nil {
		return err
	}
	maintainers, err := repeatedStrings(f, 2)
	if err != nil {
		return err
	}
	*out = append(*out, maintainers...)
	gk, ok, err := uniqueBytes(f, 1, "GlobalKeyWithMaintainers.key")
	if err != nil || !ok {
		return err
	}
	gf, err := decodeFields(gk)
	if err != nil {
		return err
	}
	kv, ok, err := uniqueBytes(gf, 3, "GlobalKey.key")
	if err != nil || !ok {
		return err
	}
	return collectPartyLeaves(kv, out, depth+1)
}

// qualifiedName reads an Identifier as "module:entity", dropping the package
// id. A template id written as a flat "pkg:module:entity" or "module:entity"
// string is read too. It returns "" when neither reading gives a name.
func qualifiedName(b []byte) (string, error) {
	var module, entity []byte
	var hasModule, hasEntity, hasPackage bool
	if f, err := decodeFields(b); err == nil {
		if module, hasModule, err = uniqueBytes(f, 2, "Identifier.module_name"); err == nil {
			if entity, hasEntity, err = uniqueBytes(f, 3, "Identifier.entity_name"); err == nil {
				for _, x := range f {
					hasPackage = hasPackage || x.num == 1
				}
			}
		}
	}
	if hasModule && hasEntity {
		m, err := jsUTF8(module)
		if err != nil {
			return "", err
		}
		e, err := jsUTF8(entity)
		if err != nil {
			return "", err
		}
		return m + ":" + e, nil
	}
	if hasPackage {
		return "", nil
	}
	if !utf8.Valid(b) {
		return "", nil
	}
	flat := strings.TrimPrefix(string(b), "\ufeff")
	if flat == "" || strings.Contains(flat, "\x00") {
		return "", nil
	}
	parts := strings.Split(flat, ":")
	switch {
	case len(parts) >= 3:
		return parts[len(parts)-2] + ":" + parts[len(parts)-1], nil
	case len(parts) == 2:
		return flat, nil
	}
	return "", nil
}

// wireField is one field occurrence. b is the payload of a length-delimited
// field, the bytes of a varint or the 8 bytes of a fixed64. A payload is a
// subslice of the input, so it is never nil, even when empty.
type wireField struct {
	num uint32
	typ uint8
	b   []byte
}

// decodeFields splits a message into its fields, in wire order. It accepts
// non-minimal varints of up to 10 bytes, and refuses a tag or length over 32
// bits, field number 0, groups and a field that runs past the message.
func decodeFields(buf []byte) ([]wireField, error) {
	var out []wireField
	for pos := 0; pos < len(buf); {
		tag, n, err := readVarint32(buf[pos:])
		if err != nil {
			return nil, err
		}
		pos += n
		num, typ := uint32(tag>>3), uint8(tag&7)
		if num == 0 {
			return nil, decodeError("invalid field number 0")
		}
		switch typ {
		case wireBytes:
			l, n, err := readVarint32(buf[pos:])
			if err != nil {
				return nil, err
			}
			pos += n
			if l > uint64(len(buf)-pos) {
				return nil, decodeError("length-delimited field overruns buffer")
			}
			out = append(out, wireField{num, typ, buf[pos : pos+int(l)]})
			pos += int(l)
		case wireVarint:
			n, err := varintLen(buf[pos:])
			if err != nil {
				return nil, err
			}
			out = append(out, wireField{num, typ, buf[pos : pos+n]})
			pos += n
		case wireFixed64:
			if len(buf)-pos < 8 {
				return nil, decodeError("64-bit field overruns buffer")
			}
			out = append(out, wireField{num, typ, buf[pos : pos+8]})
			pos += 8
		case wireFixed32:
			if len(buf)-pos < 4 {
				return nil, decodeError("32-bit field overruns buffer")
			}
			out = append(out, wireField{num: num, typ: typ})
			pos += 4
		default:
			return nil, decodeErrorf("unsupported/obsolete wire type %d", typ)
		}
	}
	return out, nil
}

// varintLen returns the length of the varint b starts with: at most 10
// bytes, the last one without the continuation bit.
func varintLen(b []byte) (int, error) {
	for i := 0; i < len(b) && i < 10; i++ {
		if b[i]&0x80 == 0 {
			return i + 1, nil
		}
	}
	return 0, decodeError("truncated or malformed varint")
}

// varintValue decodes the bytes of a varint. A value over 64 bits gives
// math.MaxUint64 and false.
func varintValue(raw []byte) (uint64, bool) {
	var v uint64
	for i, c := range raw {
		x := uint64(c & 0x7f)
		if i == 9 && x > 1 {
			return math.MaxUint64, false
		}
		v |= x << (7 * i)
	}
	return v, true
}

// readVarint32 reads a tag or a length prefix, which must fit 32 bits.
func readVarint32(b []byte) (uint64, int, error) {
	n, err := varintLen(b)
	if err != nil {
		return 0, 0, err
	}
	v, ok := varintValue(b[:n])
	if !ok || v > math.MaxUint32 {
		return 0, 0, decodeError("protobuf tag/length varint exceeds 32 bits: the participant and the " +
			"official hasher read these as uint32 and would silently truncate, so " +
			"these bytes cannot be validated to mean the same thing on both sides")
	}
	return v, n, nil
}

// bytesFields returns the payloads of the length-delimited occurrences of
// field num, in order. Occurrences with another wire type are skipped.
func bytesFields(f []wireField, num uint32) [][]byte {
	var out [][]byte
	for _, x := range f {
		if x.num == num && x.typ == wireBytes {
			out = append(out, x.b)
		}
	}
	return out
}

// uniqueOf returns the only occurrence of field num with wire type typ,
// refusing a second one.
func uniqueOf(f []wireField, num uint32, typ uint8, kind, what string) ([]byte, bool, error) {
	var found []byte
	count := 0
	for _, x := range f {
		if x.num == num && x.typ == typ {
			if count == 0 {
				found = x.b
			}
			count++
		}
	}
	if count > 1 {
		return nil, false, decodeErrorf("%s %d (%s) appears %d times: ambiguous encoding "+
			"(last-occurrence-wins on the participant), refusing to sign", kind, num, what, count)
	}
	return found, count == 1, nil
}

// uniqueBytes returns the payload of a non-repeated length-delimited field.
func uniqueBytes(f []wireField, num uint32, what string) ([]byte, bool, error) {
	return uniqueOf(f, num, wireBytes, "non-repeated field", what)
}

// uniqueString reads a non-repeated string field, nil when absent.
func uniqueString(f []wireField, num uint32, what string) (*string, error) {
	b, ok, err := uniqueBytes(f, num, what)
	if err != nil || !ok {
		return nil, err
	}
	s, err := jsUTF8(b)
	if err != nil {
		return nil, err
	}
	return &s, nil
}

// repeatedStrings reads the repeated string field num.
func repeatedStrings(f []wireField, num uint32) ([]string, error) {
	var out []string
	for _, b := range bytesFields(f, num) {
		s, err := jsUTF8(b)
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, nil
}

// jsUTF8 decodes strict UTF-8 as a JavaScript TextDecoder does, dropping one
// leading byte order mark.
func jsUTF8(b []byte) (string, error) {
	if !utf8.Valid(b) {
		return "", decodeError("string field is not valid UTF-8")
	}
	return strings.TrimPrefix(string(b), "\ufeff"), nil
}
