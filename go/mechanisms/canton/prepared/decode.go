package prepared

import (
	"errors"
	"fmt"
	"unicode/utf8"

	"google.golang.org/protobuf/encoding/protowire"
)

// maxValueDepth bounds how many levels a value nests below the outermost one.
const maxValueDepth = 64

var errValueDepth = fmt.Errorf("value nests deeper than %d levels", maxValueDepth)

// Decode parses the protobuf bytes of a PreparedTransaction.
//
// It applies the protobuf merge rules: the last value of a scalar field wins,
// repeated fields append, and a message field given twice is merged. Unknown
// fields are skipped. It refuses malformed wire data, groups, a known field
// with another wire type, invalid UTF-8 and values nested deeper than 64
// levels below the outermost one.
func Decode(b []byte) (*PreparedTransaction, error) {
	p := &PreparedTransaction{}
	if err := p.merge(b); err != nil {
		return nil, fmt.Errorf("decode prepared transaction: %w", err)
	}
	return p, nil
}

// field is one field of a message as the wire carries it.
type field struct {
	num protowire.Number
	typ protowire.Type
	u   uint64 // varint and fixed values
	b   []byte // length-delimited payload
}

// fields calls f with each field of message b, in wire order.
func fields(name string, b []byte, f func(field) error) error {
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			return fmt.Errorf("%s: %w", name, protowire.ParseError(n))
		}
		if num > protowire.MaxValidNumber {
			return fmt.Errorf("%s: field number %d out of range", name, num)
		}
		b = b[n:]
		fd := field{num: num, typ: typ}
		switch typ {
		case protowire.VarintType:
			fd.u, n = protowire.ConsumeVarint(b)
		case protowire.Fixed64Type:
			fd.u, n = protowire.ConsumeFixed64(b)
		case protowire.Fixed32Type:
			var v uint32
			v, n = protowire.ConsumeFixed32(b)
			fd.u = uint64(v)
		case protowire.BytesType:
			fd.b, n = protowire.ConsumeBytes(b)
		default:
			return fmt.Errorf("%s.%d: unsupported wire type %d", name, num, typ)
		}
		if n < 0 {
			return fmt.Errorf("%s.%d: %w", name, num, protowire.ParseError(n))
		}
		b = b[n:]
		if err := f(fd); err != nil {
			return fmt.Errorf("%s.%d: %w", name, num, err)
		}
	}
	return nil
}

func (fd field) want(t protowire.Type) error {
	if fd.typ != t {
		return fmt.Errorf("wire type %d, want %d", fd.typ, t)
	}
	return nil
}

func (fd field) bytes() ([]byte, error) {
	if err := fd.want(protowire.BytesType); err != nil {
		return nil, err
	}
	return fd.b, nil
}

func (fd field) varint() (uint64, error) {
	if err := fd.want(protowire.VarintType); err != nil {
		return 0, err
	}
	return fd.u, nil
}

func (fd field) str() (string, error) {
	b, err := fd.bytes()
	if err != nil {
		return "", err
	}
	if !utf8.Valid(b) {
		return "", errors.New("invalid UTF-8")
	}
	return string(b), nil
}

func setString(fd field, dst *string) error {
	s, err := fd.str()
	if err != nil {
		return err
	}
	*dst = s
	return nil
}

func appendString(fd field, dst *[]string) error {
	s, err := fd.str()
	if err != nil {
		return err
	}
	*dst = append(*dst, s)
	return nil
}

func setBytes(fd field, dst *[]byte) error {
	b, err := fd.bytes()
	if err != nil {
		return err
	}
	*dst = append([]byte(nil), b...)
	return nil
}

func setBool(fd field, dst *bool) error {
	u, err := fd.varint()
	if err != nil {
		return err
	}
	*dst = u != 0
	return nil
}

func setUint64(fd field, dst *uint64) error {
	u, err := fd.varint()
	if err != nil {
		return err
	}
	*dst = u
	return nil
}

func setOptionalUint64(fd field, dst **uint64) error {
	u, err := fd.varint()
	if err != nil {
		return err
	}
	*dst = &u
	return nil
}

// message is a model type that merges wire data into itself.
type message[T any] interface {
	*T
	merge(b []byte) error
}

// mergeMessage merges message field fd into *dst, allocating it first.
func mergeMessage[T any, P message[T]](fd field, dst **T) error {
	b, err := fd.bytes()
	if err != nil {
		return err
	}
	if *dst == nil {
		*dst = new(T)
	}
	return P(*dst).merge(b)
}

// appendMessage decodes message field fd as a new element of *dst.
func appendMessage[T any, P message[T]](fd field, dst *[]T) error {
	b, err := fd.bytes()
	if err != nil {
		return err
	}
	var v T
	if err := P(&v).merge(b); err != nil {
		return err
	}
	*dst = append(*dst, v)
	return nil
}

// mergeValue merges value field fd into *dst, a value depth levels below the
// outermost one.
func mergeValue(fd field, dst **Value, depth int) error {
	b, err := fd.bytes()
	if err != nil {
		return err
	}
	if *dst == nil {
		*dst = &Value{}
	}
	return (*dst).merge(b, depth)
}

func appendValue(fd field, dst *[]*Value, depth int) error {
	var v *Value
	if err := mergeValue(fd, &v, depth); err != nil {
		return err
	}
	*dst = append(*dst, v)
	return nil
}

func (p *PreparedTransaction) merge(b []byte) error {
	return fields("PreparedTransaction", b, func(fd field) error {
		switch fd.num {
		case 1:
			return mergeMessage(fd, &p.Transaction)
		case 2:
			return mergeMessage(fd, &p.Metadata)
		}
		return nil
	})
}

func (t *Transaction) merge(b []byte) error {
	return fields("DamlTransaction", b, func(fd field) error {
		switch fd.num {
		case 1:
			return setString(fd, &t.Version)
		case 2:
			return appendString(fd, &t.Roots)
		case 3:
			return appendMessage(fd, &t.Nodes)
		case 4:
			return appendMessage(fd, &t.NodeSeeds)
		}
		return nil
	})
}

func (s *NodeSeed) merge(b []byte) error {
	return fields("NodeSeed", b, func(fd field) error {
		switch fd.num {
		case 1:
			u, err := fd.varint()
			if err != nil {
				return err
			}
			s.NodeID = int32(u)
		case 2:
			return setBytes(fd, &s.Seed)
		}
		return nil
	})
}

func (n *Node) merge(b []byte) error {
	return fields("Node", b, func(fd field) error {
		switch fd.num {
		case 1:
			return setString(fd, &n.ID)
		case 1000:
			v1, err := fd.bytes()
			if err != nil {
				return err
			}
			return n.mergeV1(v1)
		}
		return nil
	})
}

// mergeV1 merges a v1 node. Its node type is a oneof: another member replaces
// the current one, the same member merges into it.
func (n *Node) mergeV1(b []byte) error {
	return fields("v1.Node", b, func(fd field) error {
		if fd.num < protowire.Number(NodeCreate) || fd.num > protowire.Number(NodeQueryByKey) {
			return nil
		}
		if kind := NodeKind(fd.num); n.Kind != kind {
			*n = Node{ID: n.ID, Kind: kind}
		}
		switch n.Kind {
		case NodeCreate:
			return mergeMessage(fd, &n.Create)
		case NodeFetch:
			return mergeMessage(fd, &n.Fetch)
		case NodeExercise:
			return mergeMessage(fd, &n.Exercise)
		case NodeRollback:
			return mergeMessage(fd, &n.Rollback)
		default:
			return mergeMessage(fd, &n.QueryByKey)
		}
	})
}

func (c *Create) merge(b []byte) error {
	return fields("Create", b, func(fd field) error {
		switch fd.num {
		case 1:
			return setString(fd, &c.LFVersion)
		case 2:
			return setString(fd, &c.ContractID)
		case 3:
			return setString(fd, &c.PackageName)
		case 4:
			return mergeMessage(fd, &c.TemplateID)
		case 5:
			return mergeValue(fd, &c.Argument, 0)
		case 6:
			return appendString(fd, &c.Signatories)
		case 7:
			return appendString(fd, &c.Stakeholders)
		case 8:
			return mergeMessage(fd, &c.Key)
		}
		return nil
	})
}

func (x *Exercise) merge(b []byte) error {
	return fields("Exercise", b, func(fd field) error {
		switch fd.num {
		case 1:
			return setString(fd, &x.LFVersion)
		case 2:
			return setString(fd, &x.ContractID)
		case 3:
			return setString(fd, &x.PackageName)
		case 4:
			return mergeMessage(fd, &x.TemplateID)
		case 5:
			return appendString(fd, &x.Signatories)
		case 6:
			return appendString(fd, &x.Stakeholders)
		case 7:
			return appendString(fd, &x.ActingParties)
		case 8:
			return mergeMessage(fd, &x.InterfaceID)
		case 9:
			return setString(fd, &x.ChoiceID)
		case 10:
			return mergeValue(fd, &x.ChosenValue, 0)
		case 11:
			return setBool(fd, &x.Consuming)
		case 12:
			return appendString(fd, &x.Children)
		case 13:
			return mergeValue(fd, &x.ExerciseResult, 0)
		case 14:
			return appendString(fd, &x.ChoiceObservers)
		case 15:
			return mergeMessage(fd, &x.Key)
		case 16:
			return setBool(fd, &x.ByKey)
		}
		return nil
	})
}

func (x *Fetch) merge(b []byte) error {
	return fields("Fetch", b, func(fd field) error {
		switch fd.num {
		case 1:
			return setString(fd, &x.LFVersion)
		case 2:
			return setString(fd, &x.ContractID)
		case 3:
			return setString(fd, &x.PackageName)
		case 4:
			return mergeMessage(fd, &x.TemplateID)
		case 5:
			return appendString(fd, &x.Signatories)
		case 6:
			return appendString(fd, &x.Stakeholders)
		case 7:
			return appendString(fd, &x.ActingParties)
		case 8:
			return mergeMessage(fd, &x.InterfaceID)
		case 9:
			return mergeMessage(fd, &x.Key)
		case 10:
			return setBool(fd, &x.ByKey)
		}
		return nil
	})
}

func (r *Rollback) merge(b []byte) error {
	return fields("Rollback", b, func(fd field) error {
		if fd.num == 1 {
			return appendString(fd, &r.Children)
		}
		return nil
	})
}

func (q *QueryByKey) merge(b []byte) error {
	return fields("QueryByKey", b, func(fd field) error {
		switch fd.num {
		case 1:
			return setString(fd, &q.LFVersion)
		case 2:
			return setString(fd, &q.PackageName)
		case 3:
			return mergeMessage(fd, &q.TemplateID)
		case 4:
			return setBool(fd, &q.Exhaustive)
		case 5:
			return mergeMessage(fd, &q.Key)
		case 6:
			return appendString(fd, &q.Result)
		}
		return nil
	})
}

func (k *GlobalKeyWithMaintainers) merge(b []byte) error {
	return fields("GlobalKeyWithMaintainers", b, func(fd field) error {
		switch fd.num {
		case 1:
			return mergeMessage(fd, &k.Key)
		case 2:
			return appendString(fd, &k.Maintainers)
		}
		return nil
	})
}

func (k *GlobalKey) merge(b []byte) error {
	return fields("GlobalKey", b, func(fd field) error {
		switch fd.num {
		case 1:
			return mergeMessage(fd, &k.TemplateID)
		case 2:
			return setString(fd, &k.PackageName)
		case 3:
			return mergeValue(fd, &k.Key, 0)
		case 4:
			return setBytes(fd, &k.Hash)
		}
		return nil
	})
}

func (id *Identifier) merge(b []byte) error {
	return fields("Identifier", b, func(fd field) error {
		switch fd.num {
		case 1:
			return setString(fd, &id.PackageID)
		case 2:
			return setString(fd, &id.ModuleName)
		case 3:
			return setString(fd, &id.EntityName)
		}
		return nil
	})
}

func (m *Metadata) merge(b []byte) error {
	return fields("Metadata", b, func(fd field) error {
		switch fd.num {
		case 2:
			return mergeMessage(fd, &m.SubmitterInfo)
		case 3:
			return setString(fd, &m.SynchronizerID)
		case 4:
			u, err := fd.varint()
			if err != nil {
				return err
			}
			m.MediatorGroup = uint32(u)
		case 5:
			return setString(fd, &m.TransactionUUID)
		case 6:
			return setUint64(fd, &m.PreparationTime)
		case 7:
			return appendMessage(fd, &m.InputContracts)
		case 8:
			return appendMessage(fd, &m.GlobalKeyMapping)
		case 9:
			return setOptionalUint64(fd, &m.MinLedgerEffectiveTime)
		case 10:
			return setOptionalUint64(fd, &m.MaxLedgerEffectiveTime)
		case 11:
			return setOptionalUint64(fd, &m.MaxRecordTime)
		}
		return nil
	})
}

func (s *SubmitterInfo) merge(b []byte) error {
	return fields("SubmitterInfo", b, func(fd field) error {
		switch fd.num {
		case 1:
			return appendString(fd, &s.ActAs)
		case 2:
			return setString(fd, &s.CommandID)
		}
		return nil
	})
}

func (c *InputContract) merge(b []byte) error {
	return fields("InputContract", b, func(fd field) error {
		switch fd.num {
		case 1:
			return mergeMessage(fd, &c.V1)
		case 1000:
			return setUint64(fd, &c.CreatedAt)
		case 1002:
			return setBytes(fd, &c.EventBlob)
		}
		return nil
	})
}

func (e *GlobalKeyMappingEntry) merge(b []byte) error {
	return fields("GlobalKeyMappingEntry", b, func(fd field) error {
		switch fd.num {
		case 1:
			return mergeMessage(fd, &e.Key)
		case 2:
			return mergeValue(fd, &e.Value, 0)
		}
		return nil
	})
}

// merge merges a value that nests depth levels below the outermost one.
// Value.sum is a oneof: another member replaces the current one, the same
// message member merges into it.
func (v *Value) merge(b []byte, depth int) error {
	if depth > maxValueDepth {
		return errValueDepth
	}
	return fields("Value", b, func(fd field) error {
		if fd.num < protowire.Number(KindUnit) || fd.num > protowire.Number(KindEnum) {
			return nil
		}
		if kind := ValueKind(fd.num); v.Kind != kind {
			*v = Value{Kind: kind}
		}
		switch v.Kind {
		case KindUnit:
			b, err := fd.bytes()
			if err != nil {
				return err
			}
			return fields("Empty", b, func(field) error { return nil })
		case KindBool:
			return setBool(fd, &v.Bool)
		case KindInt64:
			u, err := fd.varint()
			if err != nil {
				return err
			}
			v.Int64 = protowire.DecodeZigZag(u)
		case KindDate:
			u, err := fd.varint()
			if err != nil {
				return err
			}
			v.Date = int32(u)
		case KindTimestamp:
			if err := fd.want(protowire.Fixed64Type); err != nil {
				return err
			}
			v.Timestamp = int64(fd.u)
		case KindNumeric:
			return setString(fd, &v.Numeric)
		case KindParty:
			return setString(fd, &v.Party)
		case KindText:
			return setString(fd, &v.Text)
		case KindContractID:
			return setString(fd, &v.ContractID)
		default:
			b, err := fd.bytes()
			if err != nil {
				return err
			}
			return v.mergeComposite(b, depth+1)
		}
		return nil
	})
}

// mergeComposite merges the message of a composite value whose own values
// nest depth levels below the outermost one.
func (v *Value) mergeComposite(b []byte, depth int) error {
	switch v.Kind {
	case KindOptional:
		return fields("Optional", b, func(fd field) error {
			if fd.num == 1 {
				return mergeValue(fd, &v.Optional, depth)
			}
			return nil
		})
	case KindList:
		return fields("List", b, func(fd field) error {
			if fd.num == 1 {
				return appendValue(fd, &v.List, depth)
			}
			return nil
		})
	case KindTextMap:
		return fields("TextMap", b, func(fd field) error {
			if fd.num == 1 {
				return appendNested(fd, &v.TextMap, depth)
			}
			return nil
		})
	case KindGenMap:
		return fields("GenMap", b, func(fd field) error {
			if fd.num == 1 {
				return appendNested(fd, &v.GenMap, depth)
			}
			return nil
		})
	case KindRecord:
		if v.Record == nil {
			v.Record = &Record{}
		}
		return v.Record.merge(b, depth)
	case KindVariant:
		if v.Variant == nil {
			v.Variant = &Variant{}
		}
		return v.Variant.merge(b, depth)
	default:
		if v.Enum == nil {
			v.Enum = &Enum{}
		}
		return v.Enum.merge(b)
	}
}

// nested is a part of a value that holds values depth levels below the
// outermost one.
type nested[T any] interface {
	*T
	merge(b []byte, depth int) error
}

// appendNested decodes field fd as a new element of *dst.
func appendNested[T any, P nested[T]](fd field, dst *[]T, depth int) error {
	b, err := fd.bytes()
	if err != nil {
		return err
	}
	var v T
	if err := P(&v).merge(b, depth); err != nil {
		return err
	}
	*dst = append(*dst, v)
	return nil
}

func (e *TextMapEntry) merge(b []byte, depth int) error {
	return fields("TextMap.Entry", b, func(fd field) error {
		switch fd.num {
		case 1:
			return setString(fd, &e.Key)
		case 2:
			return mergeValue(fd, &e.Value, depth)
		}
		return nil
	})
}

func (e *GenMapEntry) merge(b []byte, depth int) error {
	return fields("GenMap.Entry", b, func(fd field) error {
		switch fd.num {
		case 1:
			return mergeValue(fd, &e.Key, depth)
		case 2:
			return mergeValue(fd, &e.Value, depth)
		}
		return nil
	})
}

func (r *Record) merge(b []byte, depth int) error {
	return fields("Record", b, func(fd field) error {
		switch fd.num {
		case 1:
			return mergeMessage(fd, &r.ID)
		case 2:
			return appendNested(fd, &r.Fields, depth)
		}
		return nil
	})
}

func (f *RecordField) merge(b []byte, depth int) error {
	return fields("RecordField", b, func(fd field) error {
		switch fd.num {
		case 1:
			return setString(fd, &f.Label)
		case 2:
			return mergeValue(fd, &f.Value, depth)
		}
		return nil
	})
}

func (x *Variant) merge(b []byte, depth int) error {
	return fields("Variant", b, func(fd field) error {
		switch fd.num {
		case 1:
			return mergeMessage(fd, &x.ID)
		case 2:
			return setString(fd, &x.Constructor)
		case 3:
			return mergeValue(fd, &x.Value, depth)
		}
		return nil
	})
}

func (x *Enum) merge(b []byte) error {
	return fields("Enum", b, func(fd field) error {
		switch fd.num {
		case 1:
			return mergeMessage(fd, &x.ID)
		case 2:
			return setString(fd, &x.Constructor)
		}
		return nil
	})
}
