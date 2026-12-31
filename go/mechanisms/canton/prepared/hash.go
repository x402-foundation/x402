package prepared

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"strconv"
	"strings"
)

// maxNodes bounds the number of nodes in a transaction.
const maxNodes = 256

const (
	schemeV2        = 0x02 // HASHING_SCHEME_VERSION_V2
	encodingVersion = 0x01 // of the metadata and of each node
	seedLength      = 32
)

// hashPurpose is the hash purpose of a prepared transaction.
var hashPurpose = []byte{0x00, 0x00, 0x00, 0x30}

// valueTags maps a value kind to its tag in the V2 encoding.
var valueTags = [...]byte{
	KindUnit:       0x00,
	KindBool:       0x01,
	KindInt64:      0x02,
	KindNumeric:    0x03,
	KindTimestamp:  0x04,
	KindDate:       0x05,
	KindParty:      0x06,
	KindText:       0x07,
	KindContractID: 0x08,
	KindOptional:   0x09,
	KindList:       0x0a,
	KindTextMap:    0x0b,
	KindRecord:     0x0c,
	KindVariant:    0x0d,
	KindEnum:       0x0e,
	KindGenMap:     0x0f,
}

// HashV2 computes the HASHING_SCHEME_VERSION_V2 hash of the transaction, the
// 32 bytes its submitting party signs, as the participant computes it.
//
// It refuses nodes that do not form a forest of at most 256 nodes, each
// reached exactly once from the roots, and node ids that are not a decimal
// int32 without leading zeros. Where that hasher and the participant differ,
// it follows the participant: an Int64 value is hashed exactly, and a contract
// id that is not lower case hex of even length, a seed that is not 32 bytes
// and two seeds for one node are refused. Contract keys, maxRecordTime,
// globalKeyMapping and eventBlob are not hashed, so a signature does not
// cover them.
func (p *PreparedTransaction) HashV2() ([32]byte, error) {
	if p.Transaction == nil {
		return [32]byte{}, errors.New("hash: no transaction")
	}
	if p.Metadata == nil {
		return [32]byte{}, errors.New("hash: no metadata")
	}
	f, err := newForest(p.Transaction)
	if err != nil {
		return [32]byte{}, fmt.Errorf("hash: %w", err)
	}
	tx, err := f.hash()
	if err != nil {
		return [32]byte{}, fmt.Errorf("hash: %w", err)
	}
	md, err := hashMetadata(p.Metadata)
	if err != nil {
		return [32]byte{}, fmt.Errorf("hash: metadata: %w", err)
	}
	e := newEncoder()
	e.write(hashPurpose...)
	e.write(schemeV2)
	e.write(tx[:]...)
	e.write(md[:]...)
	return e.sum(), nil
}

// forest is a transaction whose node graph newForest checked.
type forest struct {
	tx    *Transaction
	nodes map[string]*Node
	seeds map[string][]byte
}

// newForest checks that hashing reaches each node of tx exactly once and
// indexes its nodes and seeds by node id.
func newForest(tx *Transaction) (*forest, error) {
	if len(tx.Nodes) > maxNodes {
		return nil, fmt.Errorf("%d nodes, more than %d", len(tx.Nodes), maxNodes)
	}
	f := &forest{
		tx:    tx,
		nodes: make(map[string]*Node, len(tx.Nodes)),
		seeds: make(map[string][]byte, len(tx.NodeSeeds)),
	}
	for i := range tx.Nodes {
		n := &tx.Nodes[i]
		if !isNodeID(n.ID) {
			return nil, fmt.Errorf("node id %.20q is not a decimal int32 without leading zeros", n.ID)
		}
		if f.nodes[n.ID] != nil {
			return nil, fmt.Errorf("node id %s is used twice", n.ID)
		}
		f.nodes[n.ID] = n
	}

	const (
		open = iota + 1
		done
	)
	state := make(map[string]int, len(tx.Nodes))
	// Each call enters a new node, so the recursion is at most maxNodes deep.
	var visit func(id string) error
	visit = func(id string) error {
		n := f.nodes[id]
		if n == nil {
			return fmt.Errorf("node %.20q does not exist", id)
		}
		switch state[id] {
		case open:
			return fmt.Errorf("node %s is its own ancestor", id)
		case done:
			return fmt.Errorf("node %s is referenced twice", id)
		}
		state[id] = open
		for _, c := range n.children() {
			if err := visit(c); err != nil {
				return err
			}
		}
		state[id] = done
		return nil
	}
	for _, id := range tx.Roots {
		if err := visit(id); err != nil {
			return nil, err
		}
	}
	for i := range tx.Nodes {
		if state[tx.Nodes[i].ID] == 0 {
			return nil, fmt.Errorf("node %s is not reachable from a root", tx.Nodes[i].ID)
		}
	}

	for _, s := range tx.NodeSeeds {
		id := strconv.Itoa(int(s.NodeID))
		if _, ok := f.seeds[id]; ok {
			return nil, fmt.Errorf("node %s has two seeds", id)
		}
		if len(s.Seed) != seedLength {
			return nil, fmt.Errorf("seed of node %s has %d bytes, not %d", id, len(s.Seed), seedLength)
		}
		f.seeds[id] = s.Seed
	}
	return f, nil
}

// isNodeID reports whether id is a node id as a participant writes it.
func isNodeID(id string) bool {
	n, err := strconv.ParseInt(id, 10, 32)
	return err == nil && n >= 0 && strconv.FormatInt(n, 10) == id
}

// children returns the ids an exercise or a rollback node lists.
func (n *Node) children() []string {
	switch {
	case n.Kind == NodeExercise && n.Exercise != nil:
		return n.Exercise.Children
	case n.Kind == NodeRollback && n.Rollback != nil:
		return n.Rollback.Children
	}
	return nil
}

func (f *forest) hash() ([32]byte, error) {
	e := newEncoder()
	e.write(hashPurpose...)
	e.writeString(f.tx.Version)
	if err := f.writeNodes(e, f.tx.Roots); err != nil {
		return [32]byte{}, err
	}
	return e.sum(), nil
}

// writeNodes writes the count and the hashes of the nodes ids.
func (f *forest) writeNodes(e *encoder, ids []string) error {
	e.writeInt32(int32(len(ids)))
	for _, id := range ids {
		h, err := f.hashNode(id)
		if err != nil {
			return err
		}
		e.write(h[:]...)
	}
	return nil
}

func (f *forest) hashNode(id string) ([32]byte, error) {
	n := f.nodes[id]
	seed := f.seeds[id]
	e := newEncoder()
	var err error
	switch {
	case n.Kind == NodeCreate && n.Create != nil:
		err = e.writeCreate(n.Create, seed)
	case n.Kind == NodeExercise && n.Exercise != nil:
		if seed == nil {
			err = errors.New("exercise node without a seed")
		} else if err = e.writeExercise(n.Exercise, seed); err == nil {
			err = f.writeNodes(e, n.Exercise.Children)
		}
	case n.Kind == NodeFetch && n.Fetch != nil:
		err = e.writeFetch(n.Fetch)
	case n.Kind == NodeRollback && n.Rollback != nil:
		e.write(encodingVersion, 0x03)
		err = f.writeNodes(e, n.Rollback.Children)
	case n.Kind == NodeQueryByKey:
		err = errors.New("hashing scheme V2 does not cover a QueryByKey node")
	default:
		err = errors.New("not a v1 node with a node type")
	}
	if err != nil {
		return [32]byte{}, fmt.Errorf("node %s: %w", id, err)
	}
	return e.sum(), nil
}

func hashMetadata(m *Metadata) ([32]byte, error) {
	e := newEncoder()
	e.write(hashPurpose...)
	e.write(encodingVersion)
	// Missing submitter info hashes as an empty one.
	si := m.SubmitterInfo
	if si == nil {
		si = &SubmitterInfo{}
	}
	e.writeStrings(si.ActAs)
	e.writeString(si.CommandID)
	e.writeString(m.TransactionUUID)
	e.writeInt32(int32(m.MediatorGroup))
	e.writeString(m.SynchronizerID)
	e.writeOptionalUint64(m.MinLedgerEffectiveTime)
	e.writeOptionalUint64(m.MaxLedgerEffectiveTime)
	e.writeInt64(int64(m.PreparationTime))
	e.writeInt32(int32(len(m.InputContracts)))
	for i := range m.InputContracts {
		c := &m.InputContracts[i]
		if c.V1 == nil {
			return [32]byte{}, fmt.Errorf("input contract %d: no v1 contract", i)
		}
		ce := newEncoder()
		if err := ce.writeCreate(c.V1, nil); err != nil {
			return [32]byte{}, fmt.Errorf("input contract %d: %w", i, err)
		}
		e.writeInt64(int64(c.CreatedAt))
		h := ce.sum()
		e.write(h[:]...)
	}
	return e.sum(), nil
}

// encoder writes the V2 encoding of its input into a SHA-256 state.
type encoder struct {
	h   hash.Hash
	buf []byte
}

func newEncoder() *encoder {
	return &encoder{h: sha256.New()}
}

func (e *encoder) sum() [32]byte {
	var out [32]byte
	copy(out[:], e.h.Sum(nil))
	return out
}

func (e *encoder) write(b ...byte) {
	e.h.Write(b)
}

func (e *encoder) writeInt32(v int32) {
	e.buf = binary.BigEndian.AppendUint32(e.buf[:0], uint32(v))
	e.h.Write(e.buf)
}

func (e *encoder) writeInt64(v int64) {
	e.buf = binary.BigEndian.AppendUint64(e.buf[:0], uint64(v))
	e.h.Write(e.buf)
}

func (e *encoder) writeBool(v bool) {
	if v {
		e.write(1)
	} else {
		e.write(0)
	}
}

func (e *encoder) writeBytes(b []byte) {
	e.writeInt32(int32(len(b)))
	e.h.Write(b)
}

func (e *encoder) writeString(s string) {
	e.writeInt32(int32(len(s)))
	e.buf = append(e.buf[:0], s...)
	e.h.Write(e.buf)
}

func (e *encoder) writeStrings(ss []string) {
	e.writeInt32(int32(len(ss)))
	for _, s := range ss {
		e.writeString(s)
	}
}

func (e *encoder) writeOptionalUint64(v *uint64) {
	if v == nil {
		e.write(0)
		return
	}
	e.write(1)
	e.writeInt64(int64(*v))
}

// writeHex writes a contract id as the bytes its hex digits spell.
func (e *encoder) writeHex(s string) error {
	b, err := hex.DecodeString(s)
	if err != nil || strings.ToLower(s) != s {
		return errors.New("contract id is not lower case hex of even length")
	}
	e.writeBytes(b)
	return nil
}

func (e *encoder) writeIdentifier(id *Identifier) {
	e.writeString(id.PackageID)
	e.writeStrings(strings.Split(id.ModuleName, "."))
	e.writeStrings(strings.Split(id.EntityName, "."))
}

func (e *encoder) writeOptionalIdentifier(id *Identifier) {
	if id == nil {
		e.write(0)
		return
	}
	e.write(1)
	e.writeIdentifier(id)
}

// writeCreate writes a create node; a nil seed is written as absent.
func (e *encoder) writeCreate(c *Create, seed []byte) error {
	if c.TemplateID == nil {
		return errors.New("create without a template id")
	}
	e.write(encodingVersion)
	e.writeString(c.LFVersion)
	e.write(0x00)
	if seed == nil {
		e.write(0)
	} else {
		e.write(1)
		e.write(seed...)
	}
	if err := e.writeHex(c.ContractID); err != nil {
		return err
	}
	e.writeString(c.PackageName)
	e.writeIdentifier(c.TemplateID)
	if err := e.writeValue(c.Argument, 0); err != nil {
		return fmt.Errorf("argument: %w", err)
	}
	e.writeStrings(c.Signatories)
	e.writeStrings(c.Stakeholders)
	return nil
}

// writeExercise writes an exercise node up to its children.
func (e *encoder) writeExercise(x *Exercise, seed []byte) error {
	if x.TemplateID == nil {
		return errors.New("exercise without a template id")
	}
	e.write(encodingVersion)
	e.writeString(x.LFVersion)
	e.write(0x01)
	e.write(seed...)
	if err := e.writeHex(x.ContractID); err != nil {
		return err
	}
	e.writeString(x.PackageName)
	e.writeIdentifier(x.TemplateID)
	e.writeStrings(x.Signatories)
	e.writeStrings(x.Stakeholders)
	e.writeStrings(x.ActingParties)
	e.writeOptionalIdentifier(x.InterfaceID)
	e.writeString(x.ChoiceID)
	if err := e.writeValue(x.ChosenValue, 0); err != nil {
		return fmt.Errorf("chosen value: %w", err)
	}
	e.writeBool(x.Consuming)
	if err := e.writeOptionalValue(x.ExerciseResult, 0); err != nil {
		return fmt.Errorf("exercise result: %w", err)
	}
	e.writeStrings(x.ChoiceObservers)
	return nil
}

func (e *encoder) writeFetch(x *Fetch) error {
	if x.TemplateID == nil {
		return errors.New("fetch without a template id")
	}
	e.write(encodingVersion)
	e.writeString(x.LFVersion)
	e.write(0x02)
	if err := e.writeHex(x.ContractID); err != nil {
		return err
	}
	e.writeString(x.PackageName)
	e.writeIdentifier(x.TemplateID)
	e.writeStrings(x.Signatories)
	e.writeStrings(x.Stakeholders)
	e.writeOptionalIdentifier(x.InterfaceID)
	e.writeStrings(x.ActingParties)
	return nil
}

func (e *encoder) writeOptionalValue(v *Value, depth int) error {
	if v == nil {
		e.write(0)
		return nil
	}
	e.write(1)
	return e.writeValue(v, depth)
}

// writeValue writes a value that nests depth levels below the outermost one.
// A nil record, variant or enum is written as an empty one.
func (e *encoder) writeValue(v *Value, depth int) error {
	if v == nil {
		return errors.New("missing value")
	}
	if depth > maxValueDepth {
		return errValueDepth
	}
	if v.Kind == KindNone || v.Kind > KindEnum {
		return errors.New("value without a kind")
	}
	e.write(valueTags[v.Kind])
	switch v.Kind {
	case KindBool:
		e.writeBool(v.Bool)
	case KindInt64:
		e.writeInt64(v.Int64)
	case KindNumeric:
		e.writeString(v.Numeric)
	case KindTimestamp:
		e.writeInt64(v.Timestamp)
	case KindDate:
		e.writeInt32(v.Date)
	case KindParty:
		e.writeString(v.Party)
	case KindText:
		e.writeString(v.Text)
	case KindContractID:
		return e.writeHex(v.ContractID)
	case KindOptional:
		return e.writeOptionalValue(v.Optional, depth+1)
	case KindList:
		e.writeInt32(int32(len(v.List)))
		for _, el := range v.List {
			if err := e.writeValue(el, depth+1); err != nil {
				return err
			}
		}
	case KindTextMap:
		e.writeInt32(int32(len(v.TextMap)))
		for _, en := range v.TextMap {
			e.writeString(en.Key)
			if err := e.writeValue(en.Value, depth+1); err != nil {
				return err
			}
		}
	case KindGenMap:
		e.writeInt32(int32(len(v.GenMap)))
		for _, en := range v.GenMap {
			if err := e.writeValue(en.Key, depth+1); err != nil {
				return err
			}
			if err := e.writeValue(en.Value, depth+1); err != nil {
				return err
			}
		}
	case KindRecord:
		r := v.Record
		if r == nil {
			r = &Record{}
		}
		e.writeOptionalIdentifier(r.ID)
		e.writeInt32(int32(len(r.Fields)))
		for _, f := range r.Fields {
			// A label is written as present even when it is empty.
			e.write(1)
			e.writeString(f.Label)
			if err := e.writeValue(f.Value, depth+1); err != nil {
				return err
			}
		}
	case KindVariant:
		x := v.Variant
		if x == nil {
			x = &Variant{}
		}
		e.writeOptionalIdentifier(x.ID)
		e.writeString(x.Constructor)
		return e.writeValue(x.Value, depth+1)
	case KindEnum:
		x := v.Enum
		if x == nil {
			x = &Enum{}
		}
		e.writeOptionalIdentifier(x.ID)
		e.writeString(x.Constructor)
	}
	return nil
}
