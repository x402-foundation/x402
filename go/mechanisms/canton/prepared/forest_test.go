package prepared

import (
	"bytes"
	"strconv"
	"testing"

	"github.com/stretchr/testify/require"
)

// testTx is exercise 0 [create 1, rollback 2 [fetch 3]].
func testTx() *PreparedTransaction {
	id := func() *Identifier { return &Identifier{PackageID: "p", ModuleName: "M", EntityName: "T"} }
	return &PreparedTransaction{
		Transaction: &Transaction{
			Version: "2.1",
			Roots:   []string{"0"},
			Nodes: []Node{
				{ID: "0", Kind: NodeExercise, Exercise: &Exercise{LFVersion: "2.1", ContractID: "00ab", TemplateID: id(),
					ChoiceID: "C", ChosenValue: &Value{Kind: KindUnit}, Children: []string{"1", "2"}}},
				{ID: "1", Kind: NodeCreate, Create: &Create{LFVersion: "2.1", ContractID: "00cd", TemplateID: id(),
					Argument: &Value{Kind: KindContractID, ContractID: "00ab"}}},
				{ID: "2", Kind: NodeRollback, Rollback: &Rollback{Children: []string{"3"}}},
				{ID: "3", Kind: NodeFetch, Fetch: &Fetch{LFVersion: "2.1", ContractID: "00ef", TemplateID: id()}},
			},
			NodeSeeds: []NodeSeed{{NodeID: 0, Seed: seed(0)}, {NodeID: 1, Seed: seed(1)}},
		},
		Metadata: &Metadata{
			SubmitterInfo:  &SubmitterInfo{ActAs: []string{"alice"}, CommandID: "c"},
			InputContracts: []InputContract{{V1: &Create{ContractID: "00ab", TemplateID: id(), Argument: &Value{Kind: KindUnit}}}},
		},
	}
}

func seed(b byte) []byte {
	return bytes.Repeat([]byte{b}, seedLength)
}

func (p *PreparedTransaction) node(id string) *Node {
	for i := range p.Transaction.Nodes {
		if p.Transaction.Nodes[i].ID == id {
			return &p.Transaction.Nodes[i]
		}
	}
	panic("no node " + id)
}

func mustHash(t *testing.T, p *PreparedTransaction) [32]byte {
	t.Helper()
	h, err := p.HashV2()
	require.NoError(t, err)
	return h
}

// HashV2 refuses a node graph that is not a forest: an orphan node, two nodes
// with one id, a child with two parents and a cycle.
func TestHashV2Forest(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(p *PreparedTransaction)
		err    string
	}{
		{"own child", func(p *PreparedTransaction) { p.node("0").Exercise.Children = []string{"1", "2", "0"} }, "node 0 is its own ancestor"},
		{"cycle", func(p *PreparedTransaction) {
			*p.node("3") = Node{ID: "3", Kind: NodeRollback, Rollback: &Rollback{Children: []string{"2"}}}
		}, "node 2 is its own ancestor"},
		{"child listed twice", func(p *PreparedTransaction) { p.node("0").Exercise.Children = []string{"1", "2", "1"} }, "node 1 is referenced twice"},
		{"child of two parents", func(p *PreparedTransaction) { p.node("2").Rollback.Children = []string{"3", "1"} }, "node 1 is referenced twice"},
		{"root listed twice", func(p *PreparedTransaction) { p.Transaction.Roots = []string{"0", "0"} }, "node 0 is referenced twice"},
		{"root that is a child", func(p *PreparedTransaction) { p.Transaction.Roots = []string{"0", "3"} }, "node 3 is referenced twice"},
		{"missing child", func(p *PreparedTransaction) { p.node("2").Rollback.Children = []string{"3", "9"} }, `node "9" does not exist`},
		{"missing root", func(p *PreparedTransaction) { p.Transaction.Roots = []string{"7"} }, `node "7" does not exist`},
		{"orphan", func(p *PreparedTransaction) {
			p.Transaction.Nodes = append(p.Transaction.Nodes, Node{ID: "4", Kind: NodeRollback, Rollback: &Rollback{}})
		}, "node 4 is not reachable from a root"},
		{"duplicate id", func(p *PreparedTransaction) { p.node("3").ID = "1" }, "node id 1 is used twice"},
	}
	for _, id := range []string{"01", "00", "-1", "+1", "", " 1", "1 ", "2147483648", "1e3", "0x1"} {
		tests = append(tests, struct {
			name   string
			mutate func(p *PreparedTransaction)
			err    string
		}{"id " + strconv.Quote(id), func(p *PreparedTransaction) {
			p.node("3").ID = id
			p.node("2").Rollback.Children = []string{id}
		}, "is not a decimal int32"})
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := testTx()
			mustHash(t, p)
			tt.mutate(p)
			_, err := p.HashV2()
			require.ErrorContains(t, err, tt.err)
		})
	}

	p := testTx()
	p.node("3").ID = "2147483647"
	p.node("2").Rollback.Children = []string{"2147483647"}
	mustHash(t, p)
}

// A chain of nodes that each list the next one twice makes the JS hasher walk
// 2^n paths. HashV2 refuses it at the second reference.
func TestHashV2SharedChildrenBounded(t *testing.T) {
	const n = 200
	for _, children := range []func(i int) []string{
		func(i int) []string { return []string{strconv.Itoa(i + 1), strconv.Itoa(i + 1)} },
		func(i int) []string { return []string{strconv.Itoa(i + 1), strconv.Itoa(i + 2)} },
	} {
		p := testTx()
		p.Transaction.Nodes = nil
		for i := range n {
			var c []string
			if i+2 < n {
				c = children(i)
			}
			p.Transaction.Nodes = append(p.Transaction.Nodes, Node{ID: strconv.Itoa(i), Kind: NodeRollback, Rollback: &Rollback{Children: c}})
		}
		_, err := p.HashV2()
		require.ErrorContains(t, err, "referenced twice")
	}
}

func TestHashV2NodeLimit(t *testing.T) {
	chain := func(n int) *PreparedTransaction {
		p := testTx()
		p.Transaction.Nodes = nil
		for i := range n {
			var c []string
			if i+1 < n {
				c = []string{strconv.Itoa(i + 1)}
			}
			p.Transaction.Nodes = append(p.Transaction.Nodes, Node{ID: strconv.Itoa(i), Kind: NodeRollback, Rollback: &Rollback{Children: c}})
		}
		return p
	}
	mustHash(t, chain(maxNodes))
	_, err := chain(maxNodes + 1).HashV2()
	require.ErrorContains(t, err, "257 nodes, more than 256")
}

// HashV2 refuses seeds a participant never writes. The JS hasher hashes a
// seed of any length as raw bytes, takes the first of two seeds for a node
// where the participant takes the last, and fails on an exercise without one.
func TestHashV2Seeds(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(p *PreparedTransaction)
		err    string
	}{
		{"two seeds for one node", func(p *PreparedTransaction) {
			p.Transaction.NodeSeeds = append(p.Transaction.NodeSeeds, NodeSeed{NodeID: 0, Seed: seed(9)})
		}, "node 0 has two seeds"},
		{"seed of 31 bytes", func(p *PreparedTransaction) { p.Transaction.NodeSeeds[1].Seed = seed(1)[:31] }, "seed of node 1 has 31 bytes"},
		{"empty seed", func(p *PreparedTransaction) { p.Transaction.NodeSeeds[1].Seed = nil }, "seed of node 1 has 0 bytes"},
		{"exercise without a seed", func(p *PreparedTransaction) { p.Transaction.NodeSeeds = p.Transaction.NodeSeeds[1:] }, "node 0: exercise node without a seed"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := testTx()
			tt.mutate(p)
			_, err := p.HashV2()
			require.ErrorContains(t, err, tt.err)
		})
	}

	want := mustHash(t, testTx())
	p := testTx()
	p.Transaction.NodeSeeds = append(p.Transaction.NodeSeeds, NodeSeed{NodeID: 3, Seed: seed(3)}, NodeSeed{NodeID: -1, Seed: seed(4)}, NodeSeed{NodeID: 7, Seed: seed(7)})
	require.Equal(t, want, mustHash(t, p), "seeds of a fetch or of no node are not hashed")

	p = testTx()
	p.Transaction.NodeSeeds = p.Transaction.NodeSeeds[:1]
	require.NotEqual(t, want, mustHash(t, p), "a create without a seed hashes as absent")
}

// HashV2 refuses what the JS hasher cannot hash, and contract ids that a
// participant never writes. The JS hasher reads a contract id with parseInt
// per two characters: upper case hashes like lower case, a non-hex pair
// becomes 0 and an odd length drops the last character.
func TestHashV2Refusals(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(p *PreparedTransaction)
		err    string
	}{
		{"no transaction", func(p *PreparedTransaction) { p.Transaction = nil }, "no transaction"},
		{"no metadata", func(p *PreparedTransaction) { p.Metadata = nil }, "no metadata"},
		{"upper case contract id", func(p *PreparedTransaction) { p.node("1").Create.ContractID = "00CD" }, "not lower case hex"},
		{"contract id of odd length", func(p *PreparedTransaction) { p.node("0").Exercise.ContractID = "00a" }, "not lower case hex of even length"},
		{"non-hex contract id", func(p *PreparedTransaction) { p.node("3").Fetch.ContractID = "zz" }, "not lower case hex"},
		{"upper case contract id value", func(p *PreparedTransaction) { p.node("1").Create.Argument.ContractID = "AB" }, "not lower case hex"},
		{"input contract id", func(p *PreparedTransaction) { p.Metadata.InputContracts[0].V1.ContractID = "0" }, "input contract 0: contract id is not lower case hex"},
		{"input contract without v1", func(p *PreparedTransaction) { p.Metadata.InputContracts[0].V1 = nil }, "input contract 0: no v1 contract"},
		{"create without template", func(p *PreparedTransaction) { p.node("1").Create.TemplateID = nil }, "create without a template id"},
		{"exercise without template", func(p *PreparedTransaction) { p.node("0").Exercise.TemplateID = nil }, "exercise without a template id"},
		{"fetch without template", func(p *PreparedTransaction) { p.node("3").Fetch.TemplateID = nil }, "fetch without a template id"},
		{"create without argument", func(p *PreparedTransaction) { p.node("1").Create.Argument = nil }, "argument: missing value"},
		{"exercise without chosen value", func(p *PreparedTransaction) { p.node("0").Exercise.ChosenValue = nil }, "chosen value: missing value"},
		{"value without kind", func(p *PreparedTransaction) { p.node("0").Exercise.ExerciseResult = &Value{} }, "exercise result: value without a kind"},
		{"variant without value", func(p *PreparedTransaction) {
			p.node("0").Exercise.ChosenValue = &Value{Kind: KindVariant, Variant: &Variant{Constructor: "V"}}
		}, "missing value"},
		{"query by key node", func(p *PreparedTransaction) {
			*p.node("3") = Node{ID: "3", Kind: NodeQueryByKey, QueryByKey: &QueryByKey{}}
		}, "does not cover a QueryByKey node"},
		{"node without node type", func(p *PreparedTransaction) { *p.node("3") = Node{ID: "3"} }, "node 3: not a v1 node with a node type"},
		{"node type without body", func(p *PreparedTransaction) { p.node("3").Fetch = nil }, "node 3: not a v1 node with a node type"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := testTx()
			tt.mutate(p)
			_, err := p.HashV2()
			require.ErrorContains(t, err, tt.err)
		})
	}
}

func TestHashV2ValueDepth(t *testing.T) {
	nested := func(levels int) *Value {
		v := &Value{Kind: KindUnit}
		for range levels {
			v = &Value{Kind: KindOptional, Optional: v}
		}
		return v
	}
	p := testTx()
	p.node("1").Create.Argument = nested(maxValueDepth)
	mustHash(t, p)
	p.node("1").Create.Argument = nested(maxValueDepth + 1)
	_, err := p.HashV2()
	require.ErrorIs(t, err, errValueDepth)
}

// A model built by hand hashes like its decoded form.
func TestHashV2HandBuiltModel(t *testing.T) {
	p := testTx()
	p.Metadata.SubmitterInfo = nil
	q := testTx()
	q.Metadata.SubmitterInfo = &SubmitterInfo{}
	require.Equal(t, mustHash(t, q), mustHash(t, p), "missing submitter info hashes as an empty one")

	for _, kind := range []ValueKind{KindRecord, KindEnum} {
		p := testTx()
		p.node("1").Create.Argument = &Value{Kind: kind}
		q := testTx()
		q.node("1").Create.Argument = &Value{Kind: kind, Record: &Record{}, Enum: &Enum{}}
		require.Equal(t, mustHash(t, q), mustHash(t, p), "a nil record or enum hashes as an empty one")
	}

	p = testTx()
	raw := encode(p)
	decoded, err := Decode(raw)
	require.NoError(t, err)
	require.Equal(t, mustHash(t, p), mustHash(t, decoded))
}
