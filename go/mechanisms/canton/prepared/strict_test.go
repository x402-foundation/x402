package prepared

import (
	"math"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/encoding/protowire"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

// strictTx wraps nodes and a metadata body into a transaction.
func strictTx(md []byte, nodes ...[]byte) []byte {
	return wrapTx(nodes, []string{"0"}, md)
}

func TestDecodeStrictWire(t *testing.T) {
	honest := buildPrepared(preparedOpts{transferOpts: okTransfer()})
	inTx := func(junk ...byte) []byte {
		return strictTx(cat(metadata(mdOpts{}), junk), honestRoot(okTransfer()))
	}
	tenBytes := []byte{0xb8, 0x06, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f}
	for _, tt := range []struct {
		name string
		raw  []byte
		err  string
	}{
		{"empty", nil, "decoded to empty bytes"},
		{"truncated tag", []byte{0x80}, "truncated or malformed varint"},
		{"tag over 32 bits", []byte{0x8a, 0x80, 0x80, 0x80, 0x10, 0x00}, "exceeds 32 bits"},
		{"field number 0", []byte{0x02, 0x00}, "invalid field number 0"},
		{"group", []byte{0x0b}, "wire type 3"},
		{"wire type 7", []byte{0x0f}, "wire type 7"},
		{"length past the end", []byte{0x0a, 0x05, 0x01}, "overruns buffer"},
		{"length over 32 bits", []byte{0x0a, 0x80, 0x80, 0x80, 0x80, 0x10}, "exceeds 32 bits"},
		{"eleven byte varint", inTx(0xb8, 0x06, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01), "truncated or malformed varint"},
		{"short fixed64", inTx(0xb9, 0x06, 1, 2, 3), "64-bit field overruns"},
		{"short fixed32", inTx(0xbd, 0x06, 1, 2), "32-bit field overruns"},
		{"no transaction", ln(2, metadata(mdOpts{})), "has no transaction"},
		{"transaction twice", cat(honest, ln(1, nil)), "field 1 (PreparedTransaction.transaction) appears 2 times"},
		{"metadata twice", cat(honest, ln(2, nil)), "PreparedTransaction.metadata"},
		{"preparation time twice", inTx(cat(vi(6, 1), vi(6, 2))...), "non-repeated varint field 6 (Metadata.preparation_time) appears 2 times"},
		{"command id twice", strictTx(ln(2, cat(st(1, sender), st(2, "a"), st(2, "b"))), honestRoot(okTransfer())), "SubmitterInfo.command_id"},
		{"invalid UTF-8 party", strictTx(ln(2, st(1, "\xff")), honestRoot(okTransfer())), "not valid UTF-8"},
		{"input contract without v1", strictTx(metadata(mdOpts{inputs: [][]byte{vi(1000, 1)}}), honestRoot(okTransfer())), "sets no known `contract` member"},
		{"input contract key twice", strictTx(metadata(mdOpts{inputs: [][]byte{ln(1, cat(ln(8, nil), ln(8, nil)))}}), honestRoot(okTransfer())), "InputContract.v1.key"},
		{"party twice in a key value", strictTx(metadata(mdOpts{inputs: [][]byte{inputContract(crOpts{arg: vRecord(), key: gkwm(cat(vParty("a"), vParty("b")))})}}), honestRoot(okTransfer())), "Value.party set 2 times"},
		{"key nested past the limit", strictTx(metadata(mdOpts{}), honestRoot(okTransfer(), "1"), crNode(crOpts{id: "1", arg: vRecord(), key: gkwm(nestOptional(65, vText("x")))})), "Value nesting too deep"},
		{"node id twice", wrapTx([][]byte{cat(st(1, "0"), st(1, "0"))}, []string{"0"}, metadata(mdOpts{})), "Node.node_id"},
		{"v1 node twice", wrapTx([][]byte{cat(st(1, "0"), ln(1000, nil), ln(1000, nil))}, []string{"0"}, metadata(mdOpts{})), "Node.v1"},
		{"exercise member twice", wrapTx([][]byte{cat(st(1, "0"), ln(1000, cat(ln(3, nil), ln(3, nil))))}, []string{"0"}, metadata(mdOpts{})), "v1.Node.exercise"},
		{"choice id twice", strictTx(metadata(mdOpts{}), cat(st(1, "0"), ln(1000, ln(3, cat(st(9, "a"), st(9, "b")))))), "Exercise.choice_id"},
		{"create argument twice", strictTx(metadata(mdOpts{}), cat(st(1, "0"), ln(1000, ln(1, cat(ln(5, nil), ln(5, nil)))))), "Create.argument"},
		{"fetch key twice", strictTx(metadata(mdOpts{}), cat(st(1, "0"), ln(1000, ln(2, cat(ln(9, nil), ln(9, nil)))))), "Fetch.key"},
		{"invalid UTF-8 child", strictTx(metadata(mdOpts{}), cat(st(1, "0"), ln(1000, ln(4, st(1, "\xff"))))), "not valid UTF-8"},
		{"invalid UTF-8 module name", strictTx(metadata(mdOpts{}), cat(st(1, "0"), ln(1000, ln(3, cat(st(9, "c"), ln(10, nil), ln(4, cat(st(2, "\xff"), st(3, "E")))))))), "not valid UTF-8"},
		{"17 roots", wrapTx(nil, strings.Split(strings.Repeat("r,", 16)+"r", ","), metadata(mdOpts{})), "17 roots, over the 16 cap"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			_, err := DecodeStrict(tt.raw)
			require.ErrorContains(t, err, tt.err)
			require.Equal(t, canton.ErrMalformedPayload, ReasonCode(err))
		})
	}

	nodes := make([][]byte, maxNodes+1)
	for i := range nodes {
		nodes[i] = crNode(crOpts{id: "1", arg: vRecord()})
	}
	_, err := DecodeStrict(wrapTx(nodes, []string{"0"}, metadata(mdOpts{})))
	require.ErrorContains(t, err, "257 nodes, over the 256 cap")
	_, err = DecodeStrict(wrapTx(nodes[1:], []string{"0"}, metadata(mdOpts{})))
	require.NoError(t, err)

	// Non-minimal varints and a tenth varint byte past 64 bits are read, and
	// fields the checks do not use are skipped.
	nonMinimal := strictTx(metadata(mdOpts{}), honestRoot(okTransfer()))
	nonMinimal = append([]byte{0x8a, 0x80, 0x80, 0x80, 0x00}, nonMinimal[1:]...)
	for name, raw := range map[string][]byte{
		"non-minimal tag":      nonMinimal,
		"ten byte varint":      inTx(tenBytes...),
		"fixed32 field":        inTx(0xbd, 0x06, 1, 2, 3, 4),
		"unknown fields":       strictTx(cat(metadata(mdOpts{}), vi(4, 7), st(5, "uuid"), ln(8, nil), st(6, "as bytes")), honestRoot(okTransfer())),
		"seeds and version":    cat(ln(1, cat(st(1, "9.9"), st(2, "0"), ln(3, honestRoot(okTransfer())), ln(4, cat(vi(1, 0), ln(2, seed(1)))))), ln(2, metadata(mdOpts{}))),
		"node id as a varint":  wrapTx([][]byte{cat(vi(1, 5), ln(1000, ln(4, nil)))}, nil, metadata(mdOpts{})),
		"non-node transaction": wrapTx([][]byte{cat(st(1, "0"), vi(1000, 1))}, nil, metadata(mdOpts{})),
	} {
		t.Run(name, func(t *testing.T) {
			_, err := DecodeStrict(raw)
			require.NoError(t, err)
		})
	}
}

func nestOptional(levels int, leaf []byte) []byte {
	v := leaf
	for range levels {
		v = vOptional(v)
	}
	return v
}

func TestDecodeStrictModel(t *testing.T) {
	icKey := gkwm(vRecord(lv{"k", vParty("keyparty")}), "maintainer")
	md := metadata(mdOpts{
		sync: "\ufeffsync::1220", prep: u64(1), minLET: u64(2), maxLET: u64(3),
		inputs: [][]byte{
			inputContract(crOpts{cid: "00ic", template: "M:T", arg: vRecord(lv{"o", vParty(sender)}), signatories: []string{"s1"}, stakeholders: []string{"o1"}, key: icKey}),
			inputContract(crOpts{noCID: true, noTemplate: true, signatories: []string{"s2"}}),
		},
	})
	md = append(md, 0x58, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f) // max record time past 2^64
	raw := wrapTx([][]byte{
		exNode(exOpts{choice: transferChoice, chosen: vRecord(), children: []string{"1", "2", "3", "4", "5", "6"}, signatories: []string{"sig"},
			stakeholders: []string{"stk"}, acting: []string{"act"}, observers: []string{"obs"}, result: vText("r"), key: gkwm(nil, "exkey"), structured: true}),
		crNode(crOpts{id: "1", template: "Splice.Amulet:Amulet", arg: vRecord(), signatories: []string{"csig"}, stakeholders: []string{"cstk"}, key: gkwm(vParty("ckey"))}),
		fetchNode("2", "fsig"),
		cat(st(1, "3"), ln(1000, ln(5, cat(st(1, "2"), ln(5, gkwm(vParty("qkey"), "qmaint")))))),
		cat(st(1, "\ufeff4"), ln(1000, cat(ln(1, nil), ln(3, nil)))),
		cat(st(1, "5"), ln(1001, nil)),
		cat(st(1, "6"), ln(1000, ln(3, cat(st(9, "Archive"))))),
	}, []string{"0"}, md)
	d, err := DecodeStrict(raw)
	require.NoError(t, err)

	require.Equal(t, "sync::1220", *d.SynchronizerID, "a leading byte order mark is dropped")
	require.Equal(t, uint64(1), *d.PreparationTime)
	require.Equal(t, uint64(2), *d.MinLedgerEffectiveTime)
	require.Equal(t, uint64(3), *d.MaxLedgerEffectiveTime)
	require.Equal(t, uint64(math.MaxUint64), *d.MaxRecordTime)
	require.Equal(t, "cmd-1", *d.CommandID)

	require.Len(t, d.InputContracts, 2)
	ic := d.InputContracts[0]
	require.Equal(t, "00ic", *ic.ContractID)
	require.Equal(t, "M:T", ic.TemplateQualifiedName)
	require.NotNil(t, ic.Argument)
	require.Nil(t, d.InputContracts[1].ContractID)
	require.Nil(t, d.InputContracts[1].Argument)
	require.Equal(t, []string{"s1", "o1", "maintainer", "keyparty", "s2"}, d.inputPartyMeta)

	kinds := []NodeKind{NodeExercise, NodeCreate, NodeFetch, NodeQueryByKey, NodeNone, NodeNone, NodeExercise}
	for i, n := range d.Nodes {
		require.Equal(t, kinds[i], n.Kind, n.ID)
	}
	root := d.Nodes[0]
	require.Equal(t, "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules", root.Exercise.TemplateQualifiedName)
	require.Equal(t, []string{"sig", "stk", "act", "obs", "exkey"}, root.partyMeta)
	require.Len(t, root.values, 2)
	require.Equal(t, []string{"csig", "cstk", "ckey"}, d.Nodes[1].partyMeta)
	require.Equal(t, "Splice.Amulet:Amulet", d.Nodes[1].Create.TemplateQualifiedName)
	require.Equal(t, []string{"fsig"}, d.Nodes[2].partyMeta)
	require.Equal(t, []string{"qmaint", "qkey"}, d.Nodes[3].partyMeta)
	require.Equal(t, "4", d.Nodes[4].ID)
	require.True(t, d.Nodes[4].RecognizedVersion)
	require.False(t, d.Nodes[5].RecognizedVersion)
	require.Nil(t, d.Nodes[6].Exercise, "an exercise without a chosen value does not decode")
	require.Len(t, d.Exercises, 1)
	require.Same(t, root.Exercise, d.RootExercise())

	d.Roots = nil
	require.Nil(t, d.RootExercise())
	d.Roots = []string{"9"}
	require.Nil(t, d.RootExercise())
}

func TestQualifiedName(t *testing.T) {
	structured := func(fields ...[]byte) []byte { return cat(fields...) }
	for _, tt := range []struct {
		name string
		in   []byte
		want string
	}{
		{"structured", structured(st(1, "pkg"), st(2, "Splice.Amulet"), st(3, "Amulet")), "Splice.Amulet:Amulet"},
		{"structured without package", structured(st(2, "M"), st(3, "E")), "M:E"},
		{"package only", structured(st(1, "pkg")), ""},
		{"package as a varint", structured(vi(1, 1), st(3, "E")), ""},
		{"module twice reads as flat", structured(st(2, "a"), st(2, "b"), st(3, "E")), ""},
		{"flat with package", []byte("pkg:Splice.Amulet:Amulet"), "Splice.Amulet:Amulet"},
		{"flat qualified", []byte("Splice.AmuletRules:TransferPreapproval"), "Splice.AmuletRules:TransferPreapproval"},
		{"flat many parts", []byte("a:b:c:d"), "c:d"},
		{"flat one part", []byte("Archive"), ""},
		{"flat with NUL", []byte("a\x00:b"), ""},
		{"flat byte order mark only", []byte("\ufeff"), ""},
		{"flat with byte order mark", []byte("\ufeffM:E"), "M:E"},
		{"flat invalid UTF-8", []byte("M:\xff"), ""},
		{"empty", []byte{}, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got, err := qualifiedName(tt.in)
			require.NoError(t, err)
			require.Equal(t, tt.want, got)
		})
	}
	_, err := qualifiedName(structured(st(2, "M"), st(3, "\xff")))
	require.ErrorContains(t, err, "UTF-8")
}

func TestVarintReader(t *testing.T) {
	for _, tt := range []struct {
		raw  []byte
		want uint64
		ok   bool
	}{
		{[]byte{0x00}, 0, true},
		{[]byte{0x80, 0x00}, 0, true},
		{protowire.AppendVarint(nil, math.MaxUint64), math.MaxUint64, true},
		{[]byte{0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02}, math.MaxUint64, false},
	} {
		got, ok := varintValue(tt.raw)
		require.Equal(t, tt.want, got)
		require.Equal(t, tt.ok, ok)
	}
	_, _, err := readVarint32(protowire.AppendVarint(nil, 1<<32))
	require.ErrorContains(t, err, "exceeds 32 bits")
	v, n, err := readVarint32(protowire.AppendVarint(nil, math.MaxUint32))
	require.NoError(t, err)
	require.Equal(t, uint64(math.MaxUint32), v)
	require.Equal(t, 5, n)
}
