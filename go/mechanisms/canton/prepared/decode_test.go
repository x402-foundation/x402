package prepared

import (
	"encoding/base64"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/encoding/protowire"
)

func TestDecodeTransfer(t *testing.T) {
	p, err := Decode(readFixture(t, "mainnet-transfer-preapproval-0.1.21.b64"))
	require.NoError(t, err)

	tx := p.Transaction
	require.Equal(t, "2.1", tx.Version)
	require.Equal(t, []string{"0"}, tx.Roots)
	require.Len(t, tx.Nodes, 12)
	require.Len(t, tx.NodeSeeds, 6)
	var root *Node
	for i := range tx.Nodes {
		if tx.Nodes[i].ID == "0" {
			root = &tx.Nodes[i]
		}
	}
	require.NotNil(t, root)
	require.Equal(t, NodeExercise, root.Kind)
	x := root.Exercise
	require.Equal(t, "TransferFactory_Transfer", x.ChoiceID)
	require.Equal(t, "ExternalPartyAmuletRules", x.TemplateID.EntityName)
	require.NotNil(t, x.InterfaceID)
	require.Equal(t, []string{"1", "2", "3", "4"}, x.Children)

	transfer := x.ChosenValue.Record.Fields[1]
	require.Equal(t, "transfer", transfer.Label)
	fields := transfer.Value.Record.Fields
	require.Equal(t, "agent::122028b084b415befd2fc4b82de4caed3dc71c588d861d4d79df8955e1f6964de00a", fields[0].Value.Party)
	require.Equal(t, "Cantex::122090c527c437b93a66a7aa6d44fb641ff7a8386ef95430aed57e59e8e1bba45f53", fields[1].Value.Party)
	require.Equal(t, "0.0100000000", fields[2].Value.Numeric)
	require.Equal(t, "executeBefore", fields[5].Label)
	require.Equal(t, KindTimestamp, fields[5].Value.Kind)
	require.Equal(t, int64(1785664446708000), fields[5].Value.Timestamp)

	m := p.Metadata
	require.Equal(t, []string{"agent::122028b084b415befd2fc4b82de4caed3dc71c588d861d4d79df8955e1f6964de00a"}, m.SubmitterInfo.ActAs)
	require.Equal(t, "tfpay-c15f20a9-7a6e-4bcc-b7be-9bb3fe3b6248", m.SubmitterInfo.CommandID)
	require.True(t, strings.HasPrefix(m.SynchronizerID, "global-domain::1220"))
	require.Equal(t, uint64(1785664326778187), m.PreparationTime)
	require.Equal(t, uint64(1785664325708000), *m.MinLedgerEffectiveTime)
	require.Equal(t, uint64(1785664446707999), *m.MaxLedgerEffectiveTime)
	require.Nil(t, m.MaxRecordTime)
	require.Len(t, m.InputContracts, 5)
	for _, c := range m.InputContracts {
		require.NotNil(t, c.V1)
		require.NotEmpty(t, c.EventBlob)
		require.NotZero(t, c.CreatedAt)
	}
}

// Decoding the canonical encoding of a decoded transaction gives it back.
func TestDecodeRoundTrip(t *testing.T) {
	inputs := map[string][]byte{}
	for _, v := range readVectors(t, "fixtures.json").Vectors {
		inputs[v.File] = readFixture(t, v.File)
	}
	for _, v := range readVectors(t, "synthetic.json").Vectors {
		raw, err := base64.StdEncoding.DecodeString(v.B64)
		require.NoError(t, err)
		inputs[v.Name] = raw
	}
	for name, raw := range inputs {
		p, err := Decode(raw)
		if err != nil {
			continue
		}
		again, err := Decode(encode(p))
		require.NoError(t, err, name)
		require.Equal(t, p, again, name)
	}
}

func TestDecodeMergeRules(t *testing.T) {
	id := func(pkg, mod, ent string) wire { return wire(nil).optStr(1, pkg).optStr(2, mod).optStr(3, ent) }
	list := func(n string) wire { return wire(nil).msg(11, wire(nil).msg(1, wire(nil).str(6, n))) }
	first := wire(nil).str(1, "2.1").msg(4, id("p", "M", "E")).str(5, "alice").str(9, "first").msg(10, list("1")).str(12, "1")
	second := wire(nil).msg(4, id("", "", "F")).str(5, "bob").str(9, "second").msg(10, list("2")).varint(11, 1)
	node0 := wire(nil).str(1, "0").msg(1000, wire(nil).msg(3, first)).msg(1000, wire(nil).msg(3, second))
	node1 := wire(nil).str(1, "1").msg(1000, wire(nil).msg(3, first)).msg(1000, wire(nil).msg(1, wire(nil).str(3, "pkg")))
	tx1 := wire(nil).str(1, "2.0").str(2, "0").msg(3, node0)
	tx2 := wire(nil).str(1, "2.1").str(2, "1").msg(3, node1)
	md := wire(nil).msg(2, wire(nil).str(1, "alice").str(2, "c1")).msg(2, wire(nil).str(1, "bob")).
		varint(6, 1).varint(6, 2).varint(9, 0)

	p, err := Decode(wire(nil).msg(1, tx1).msg(2, md).msg(1, tx2))
	require.NoError(t, err)
	tx := p.Transaction
	require.Equal(t, "2.1", tx.Version)
	require.Equal(t, []string{"0", "1"}, tx.Roots)
	require.Len(t, tx.Nodes, 2)

	x := tx.Nodes[0].Exercise
	require.Equal(t, &Identifier{PackageID: "p", ModuleName: "M", EntityName: "F"}, x.TemplateID)
	require.Equal(t, []string{"alice", "bob"}, x.Signatories)
	require.Equal(t, "second", x.ChoiceID)
	require.True(t, x.Consuming)
	require.Equal(t, []string{"1"}, x.Children)
	require.Len(t, x.ChosenValue.List, 2)
	require.Equal(t, "2", x.ChosenValue.List[1].Numeric)

	n1 := tx.Nodes[1]
	require.Equal(t, NodeCreate, n1.Kind)
	require.Nil(t, n1.Exercise)
	require.Equal(t, "pkg", n1.Create.PackageName)

	m := p.Metadata
	require.Equal(t, []string{"alice", "bob"}, m.SubmitterInfo.ActAs)
	require.Equal(t, "c1", m.SubmitterInfo.CommandID)
	require.Equal(t, uint64(2), m.PreparationTime)
	require.NotNil(t, m.MinLedgerEffectiveTime)
	require.Zero(t, *m.MinLedgerEffectiveTime)
}

func TestDecodeValueMerge(t *testing.T) {
	text := func(s string) wire { return wire(nil).str(8, s) }
	tests := []struct {
		name string
		raw  wire
		want *Value
	}{
		{"scalar last", wire(nil).str(6, "1.0").str(6, "9999.0"), &Value{Kind: KindNumeric, Numeric: "9999.0"}},
		{"other member replaces", wire(nil).msg(14, wire(nil).msg(2, nil)).str(8, "t"), &Value{Kind: KindText, Text: "t"}},
		{"same message merges", wire(nil).msg(11, wire(nil).msg(1, text("a"))).msg(11, wire(nil).msg(1, text("b"))),
			&Value{Kind: KindList, List: []*Value{{Kind: KindText, Text: "a"}, {Kind: KindText, Text: "b"}}}},
		{"empty optional merges", wire(nil).msg(10, wire(nil).msg(1, text("a"))).msg(10, nil),
			&Value{Kind: KindOptional, Optional: &Value{Kind: KindText, Text: "a"}}},
		{"unknown member skipped", wire(nil).str(8, "t").str(17, "x").varint(18, 1), &Value{Kind: KindText, Text: "t"}},
		{"unknown member only", wire(nil).str(17, "x"), &Value{}},
		{"variant merges", wire(nil).msg(15, wire(nil).str(2, "L").msg(3, text("a"))).msg(15, wire(nil).msg(1, wire(nil).str(3, "V"))),
			&Value{Kind: KindVariant, Variant: &Variant{ID: &Identifier{EntityName: "V"}, Constructor: "L", Value: &Value{Kind: KindText, Text: "a"}}}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := &Value{}
			require.NoError(t, got.merge(tt.raw, 0))
			require.Equal(t, tt.want, got)
		})
	}
}

// Decode refuses what the protobuf format does not allow, and what protobuf-ts
// reads in a way the participant does not: protobuf-ts reads a field by its
// number whatever its wire type, keeps the low 32 bits of a tag or length,
// lets a field run past the end of its message and skips groups.
func TestDecodeRefusals(t *testing.T) {
	inValue := func(v wire) wire {
		create := wire(nil).msg(5, v)
		node := wire(nil).str(1, "0").msg(1000, wire(nil).msg(1, create))
		return wire(nil).msg(1, wire(nil).msg(3, node))
	}
	nested := func(levels int) wire {
		v := wire(nil).msg(1, nil)
		for range levels {
			v = wire(nil).msg(11, wire(nil).msg(1, v))
		}
		return v
	}
	tests := []struct {
		name string
		raw  []byte
		err  string
	}{
		{"truncated tag", []byte{0x80}, "unexpected EOF"},
		{"field number 0", []byte{0x00, 0x00}, "invalid field number"},
		{"field number over 2^29-1", protowire.AppendVarint(nil, uint64(protowire.MaxValidNumber+1)<<3), "out of range"},
		{"tag of 33 bits", []byte{0x8a, 0x80, 0x80, 0x80, 0x10, 0x00}, "out of range"},
		{"start group", wire(nil).tag(1, protowire.StartGroupType).tag(1, protowire.EndGroupType), "wire type 3"},
		{"end group", wire(nil).tag(7, protowire.EndGroupType), "wire type 4"},
		{"wire type 6", []byte{0x0e}, "wire type 6"},
		{"length past the end", []byte{0x0a, 0x05, 0x01}, "unexpected EOF"},
		{"length over 2^32", protowire.AppendVarint([]byte{0x0a}, 1<<32+1), "unexpected EOF"},
		{"varint overflow", append(wire(nil).tag(99, protowire.VarintType), 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02), "overflow"},
		{"varint of 11 bytes", append(wire(nil).tag(99, protowire.VarintType), 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x81, 0x00), "overflow"},
		{"truncated fixed64", append(wire(nil).tag(99, protowire.Fixed64Type), 1, 2, 3), "unexpected EOF"},
		{"truncated fixed32", append(wire(nil).tag(99, protowire.Fixed32Type), 1), "unexpected EOF"},
		{"field past its message", []byte{0x0a, 0x03, 0x0a, 0x05, 'a', 'b', 'c', 'd', 'e'}, "DamlTransaction.1: unexpected EOF"},
		{"message as varint", wire(nil).varint(1, 1), "wire type 0, want 2"},
		{"string as varint", wire(nil).msg(1, wire(nil).varint(1, 1)), "wire type 0, want 2"},
		{"uint64 as bytes", wire(nil).msg(2, wire(nil).str(6, "1")), "wire type 2, want 0"},
		{"node as fixed64", wire(nil).msg(1, wire(nil).msg(3, wire(nil).fixed64(1000, 1))), "wire type 1, want 2"},
		{"timestamp as varint", inValue(wire(nil).varint(5, 1)), "wire type 0, want 1"},
		{"int64 as bytes", inValue(wire(nil).str(3, "1")), "wire type 2, want 0"},
		{"bool as fixed64", inValue(wire(nil).fixed64(2, 1)), "wire type 1, want 0"},
		{"invalid UTF-8", inValue(wire(nil).str(8, "\xff")), "invalid UTF-8"},
		{"UTF-8 surrogate", inValue(wire(nil).str(7, "\xed\xa0\x80")), "invalid UTF-8"},
		{"overlong UTF-8", wire(nil).msg(1, wire(nil).str(2, "\xc0\x80")), "invalid UTF-8"},
		{"malformed unit", inValue(wire(nil).msg(1, []byte{0x80})), "Empty: unexpected EOF"},
		{"value 65 levels deep", inValue(nested(65)), "deeper than 64"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := Decode(tt.raw)
			require.ErrorContains(t, err, tt.err)
		})
	}

	_, err := Decode(inValue(nested(64)))
	require.NoError(t, err, "64 levels below the outermost value is the limit")
}

// Every field of the model survives encoding and decoding, including those
// the V2 hash does not read: contract keys, byKey, QueryByKey nodes,
// maxRecordTime, globalKeyMapping and eventBlob.
func TestDecodeEveryField(t *testing.T) {
	id := &Identifier{PackageID: "p", ModuleName: "A.B", EntityName: "C"}
	u64 := func(v uint64) *uint64 { return &v }
	text := &Value{Kind: KindText, Text: "t"}
	key := &GlobalKeyWithMaintainers{Key: &GlobalKey{TemplateID: id, PackageName: "pkg", Key: text, Hash: seed(5)}, Maintainers: []string{"alice"}}
	all := &Value{Kind: KindRecord, Record: &Record{ID: id, Fields: []RecordField{
		{Label: "unit", Value: &Value{Kind: KindUnit}},
		{Label: "bool", Value: &Value{Kind: KindBool, Bool: true}},
		{Label: "int", Value: &Value{Kind: KindInt64, Int64: -5}},
		{Label: "date", Value: &Value{Kind: KindDate, Date: -719162}},
		{Label: "time", Value: &Value{Kind: KindTimestamp, Timestamp: -1}},
		{Label: "num", Value: &Value{Kind: KindNumeric, Numeric: "1.5"}},
		{Label: "party", Value: &Value{Kind: KindParty, Party: "bob"}},
		{Label: "text", Value: text},
		{Label: "cid", Value: &Value{Kind: KindContractID, ContractID: "00ab"}},
		{Label: "none", Value: &Value{Kind: KindOptional}},
		{Label: "some", Value: &Value{Kind: KindOptional, Optional: text}},
		{Label: "list", Value: &Value{Kind: KindList, List: []*Value{text, {Kind: KindUnit}}}},
		{Label: "textMap", Value: &Value{Kind: KindTextMap, TextMap: []TextMapEntry{{Key: "k", Value: text}}}},
		{Label: "genMap", Value: &Value{Kind: KindGenMap, GenMap: []GenMapEntry{{Key: text, Value: text}}}},
		{Label: "variant", Value: &Value{Kind: KindVariant, Variant: &Variant{ID: id, Constructor: "V", Value: text}}},
		{Label: "enum", Value: &Value{Kind: KindEnum, Enum: &Enum{ID: id, Constructor: "E"}}},
		{Value: &Value{Kind: KindNone}},
	}}}
	p := &PreparedTransaction{
		Transaction: &Transaction{
			Version: "2.1",
			Roots:   []string{"0"},
			Nodes: []Node{
				{ID: "0", Kind: NodeExercise, Exercise: &Exercise{LFVersion: "2.1", ContractID: "00", PackageName: "pkg", TemplateID: id,
					Signatories: []string{"alice"}, Stakeholders: []string{"alice", "bob"}, ActingParties: []string{"alice"}, InterfaceID: id,
					ChoiceID: "C", ChosenValue: all, Consuming: true, Children: []string{"1", "2", "3", "4"}, ExerciseResult: text,
					ChoiceObservers: []string{"carol"}, Key: key, ByKey: true}},
				{ID: "1", Kind: NodeCreate, Create: &Create{LFVersion: "2.1", ContractID: "01", PackageName: "pkg", TemplateID: id,
					Argument: all, Signatories: []string{"alice"}, Stakeholders: []string{"alice"}, Key: key}},
				{ID: "2", Kind: NodeFetch, Fetch: &Fetch{LFVersion: "2.1", ContractID: "02", PackageName: "pkg", TemplateID: id,
					Signatories: []string{"alice"}, Stakeholders: []string{"alice"}, ActingParties: []string{"alice"}, InterfaceID: id, Key: key, ByKey: true}},
				{ID: "3", Kind: NodeRollback, Rollback: &Rollback{Children: []string{"5"}}},
				{ID: "4", Kind: NodeQueryByKey, QueryByKey: &QueryByKey{LFVersion: "2", PackageName: "pkg", TemplateID: id, Exhaustive: true, Key: key, Result: []string{"03"}}},
				{ID: "5"},
			},
			NodeSeeds: []NodeSeed{{NodeID: 0, Seed: seed(0)}, {NodeID: -1, Seed: seed(1)}},
		},
		Metadata: &Metadata{
			SubmitterInfo:          &SubmitterInfo{ActAs: []string{"alice"}, CommandID: "c"},
			SynchronizerID:         "sync",
			MediatorGroup:          1 << 31,
			TransactionUUID:        "uuid",
			PreparationTime:        1 << 63,
			InputContracts:         []InputContract{{V1: &Create{ContractID: "04", TemplateID: id, Argument: text}, CreatedAt: 7, EventBlob: []byte{1}}, {}},
			GlobalKeyMapping:       []GlobalKeyMappingEntry{{Key: key.Key, Value: text}, {}},
			MinLedgerEffectiveTime: u64(0),
			MaxLedgerEffectiveTime: u64(9),
			MaxRecordTime:          u64(10),
		},
	}
	got, err := Decode(encode(p))
	require.NoError(t, err)
	require.Equal(t, p, got)
}
