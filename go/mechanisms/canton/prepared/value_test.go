package prepared

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestLeafOf(t *testing.T) {
	for _, tt := range []struct {
		name string
		in   []byte
		want *Leaf
	}{
		{"party", vParty("alice"), &Leaf{LeafParty, "alice"}},
		{"numeric", vNumeric("1.5"), &Leaf{LeafNumeric, "1.5"}},
		{"text", vText("hi"), &Leaf{LeafText, "hi"}},
		{"negative int", vInt64(-3), &Leaf{LeafInt64, "-3"}},
		{"int past 64 bits", cat([]byte{0x18}, []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f}), &Leaf{LeafInt64, "-590295810358705651712"}},
		{"timestamp", vTimestamp(1785664446708000), &Leaf{LeafTimestamp, "1785664446708000"}},
		{"party with unit", cat(ln(1, nil), vParty("p")), &Leaf{LeafParty, "p"}},
		{"party as a varint", vi(7, 1), nil},
		{"unit", ln(1, nil), nil},
		{"bool", vi(2, 1), nil},
		{"date", vi(4, 1), nil},
		{"contract id", vCID("00ab"), nil},
		{"enum", ln(16, nil), nil},
		{"record", vRecord(), nil},
		{"empty", []byte{}, nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got, err := LeafOf(tt.in)
			require.NoError(t, err)
			require.Equal(t, tt.want, got)
		})
	}
	for name, in := range map[string][]byte{
		"numeric twice":       cat(vNumeric("1"), vNumeric("2")),
		"two members":         cat(vNumeric("1"), vText("2")),
		"int twice":           cat(vInt64(1), vInt64(2)),
		"timestamp twice":     cat(vTimestamp(1), vTimestamp(2)),
		"int and timestamp":   cat(vInt64(1), vTimestamp(2)),
		"record and list":     cat(vRecord(), vList()),
		"invalid UTF-8 party": vParty("\xff"),
		"truncated":           {0x3a, 0x05},
	} {
		_, err := LeafOf(in)
		require.Error(t, err, name)
	}
}

func TestRecordEntries(t *testing.T) {
	entries, err := RecordEntries(vRecord(lv{"a", vText("1")}, lv{"", vText("2")}, lv{"", vText("3")}))
	require.NoError(t, err)
	require.Equal(t, []RecordEntry{{"a", vText("1")}, {"", vText("2")}, {"", vText("3")}}, entries)

	withID := ln(14, cat(ln(1, identifier("M:R")), ln(2, cat(st(1, "\ufeffb"), ln(2, vText("x"))))))
	entries, err = RecordEntries(withID)
	require.NoError(t, err)
	require.Equal(t, "b", entries[0].Label)

	for name, in := range map[string][]byte{
		"not a record":    vText("x"),
		"record twice":    cat(vRecord(), vRecord()),
		"missing value":   ln(14, ln(2, st(1, "a"))),
		"value twice":     ln(14, ln(2, cat(ln(2, vText("1")), ln(2, vText("2"))))),
		"label twice":     ln(14, ln(2, cat(st(1, "a"), st(1, "b"), ln(2, vText("1"))))),
		"duplicate label": vRecord(lv{"a", vText("1")}, lv{"a", vText("2")}),
		"invalid label":   vRecord(lv{"\xff", vText("1")}),
		"bad field":       ln(14, ln(2, []byte{0x80})),
		"bad record":      ln(14, []byte{0x80}),
	} {
		_, err := RecordEntries(in)
		require.Error(t, err, name)
	}
}

func TestEntryByDeclOrder(t *testing.T) {
	entries := []RecordEntry{{"sender", nil}, {"", nil}, {"amount", nil}}
	for _, tt := range []struct {
		position int
		label    string
		want     *RecordEntry
		err      string
	}{
		{0, "sender", &entries[0], ""},
		{1, "receiver", &entries[1], ""},
		{3, "meta", nil, ""},
		{-1, "x", nil, ""},
		{1, "sender", nil, `labelled "sender" appears at position 0`},
		{0, "owner", nil, `position 0 is labelled "sender" but "owner"`},
	} {
		got, err := EntryByDeclOrder(entries, tt.position, tt.label)
		if tt.err != "" {
			require.ErrorContains(t, err, tt.err)
			continue
		}
		require.NoError(t, err)
		require.Equal(t, tt.want, got)
	}
}

func TestCollectPartyLeaves(t *testing.T) {
	nested := vRecord(
		lv{"a", vParty("p1")},
		lv{"b", vList(vParty("p2"), vText("t"))},
		lv{"c", vOptional(vParty("p3"))},
		lv{"d", ln(15, cat(st(2, "C"), ln(3, vParty("p4"))))},
		lv{"e", vGenMap([2][]byte{vParty("p5"), vParty("p6")})},
		lv{"f", vTextMap(lv{"k", vParty("p7")})},
		lv{"g", cat(vInt64(1))},
		lv{"h", ln(10, nil)},
		lv{"i", ln(16, cat(st(2, "E")))},
	)
	var out []string
	require.NoError(t, collectPartyLeaves(nested, &out, 0))
	require.Equal(t, []string{"p1", "p2", "p3", "p4", "p5", "p6", "p7"}, out)

	out = nil
	require.NoError(t, collectPartyLeaves(nestOptional(64, vParty("deep")), &out, 0))
	require.Equal(t, []string{"deep"}, out)
	require.ErrorContains(t, collectPartyLeaves(nestOptional(65, vParty("deep")), &out, 0), "nesting too deep")

	for name, in := range map[string][]byte{
		"unknown member":       ln(17, vParty("x")),
		"unknown varint":       vi(99, 1),
		"ambiguous":            cat(vParty("a"), vParty("b")),
		"record value twice":   ln(14, ln(2, cat(ln(2, vParty("a")), ln(2, vParty("b"))))),
		"optional value twice": ln(10, cat(ln(1, vParty("a")), ln(1, vParty("b")))),
		"variant value twice":  ln(15, cat(ln(3, vParty("a")), ln(3, vParty("b")))),
		"genmap key twice":     ln(13, ln(1, cat(ln(1, vParty("a")), ln(1, vParty("b"))))),
		"textmap value twice":  ln(12, ln(1, cat(ln(2, vParty("a")), ln(2, vParty("b"))))),
		"bad list":             ln(11, []byte{0x80}),
		"bad record":           ln(14, []byte{0x80}),
		"bad genmap":           ln(13, []byte{0x80}),
		"bad textmap":          ln(12, []byte{0x80}),
		"bad optional":         ln(10, []byte{0x80}),
		"bad leaf":             vParty("\xff"),
		"bad field":            {0x80},
	} {
		require.Error(t, collectPartyLeaves(in, &out, 0), name)
	}
}
