package prepared

import "google.golang.org/protobuf/encoding/protowire"

// wire builds protobuf bytes in tests.
type wire []byte

func (w wire) tag(num protowire.Number, typ protowire.Type) wire {
	return protowire.AppendTag(w, num, typ)
}

func (w wire) msg(num protowire.Number, b []byte) wire {
	return protowire.AppendBytes(w.tag(num, protowire.BytesType), b)
}

func (w wire) str(num protowire.Number, s string) wire {
	return protowire.AppendString(w.tag(num, protowire.BytesType), s)
}

func (w wire) varint(num protowire.Number, v uint64) wire {
	return protowire.AppendVarint(w.tag(num, protowire.VarintType), v)
}

func (w wire) fixed64(num protowire.Number, v uint64) wire {
	return protowire.AppendFixed64(w.tag(num, protowire.Fixed64Type), v)
}

func (w wire) optStr(num protowire.Number, s string) wire {
	if s == "" {
		return w
	}
	return w.str(num, s)
}

func (w wire) optBytes(num protowire.Number, b []byte) wire {
	if len(b) == 0 {
		return w
	}
	return w.msg(num, b)
}

func (w wire) optVarint(num protowire.Number, v uint64) wire {
	if v == 0 {
		return w
	}
	return w.varint(num, v)
}

func (w wire) optBool(num protowire.Number, b bool) wire {
	if !b {
		return w
	}
	return w.varint(num, 1)
}

func (w wire) optUint64(num protowire.Number, v *uint64) wire {
	if v == nil {
		return w
	}
	return w.varint(num, *v)
}

func (w wire) strs(num protowire.Number, ss []string) wire {
	for _, s := range ss {
		w = w.str(num, s)
	}
	return w
}

func (w wire) identifier(num protowire.Number, id *Identifier) wire {
	if id == nil {
		return w
	}
	return w.msg(num, wire(nil).optStr(1, id.PackageID).optStr(2, id.ModuleName).optStr(3, id.EntityName))
}

func (w wire) value(num protowire.Number, v *Value) wire {
	if v == nil {
		return w
	}
	return w.msg(num, encodeValue(v))
}

func (w wire) key(num protowire.Number, k *GlobalKeyWithMaintainers) wire {
	if k == nil {
		return w
	}
	return w.msg(num, wire(nil).globalKey(1, k.Key).strs(2, k.Maintainers))
}

func (w wire) globalKey(num protowire.Number, k *GlobalKey) wire {
	if k == nil {
		return w
	}
	return w.msg(num, wire(nil).identifier(1, k.TemplateID).optStr(2, k.PackageName).value(3, k.Key).optBytes(4, k.Hash))
}

// encode writes the canonical protobuf encoding of a model that Decode built.
func encode(p *PreparedTransaction) []byte {
	var w wire
	if t := p.Transaction; t != nil {
		tw := wire(nil).optStr(1, t.Version).strs(2, t.Roots)
		for i := range t.Nodes {
			tw = tw.msg(3, encodeNode(&t.Nodes[i]))
		}
		for _, s := range t.NodeSeeds {
			tw = tw.msg(4, wire(nil).optVarint(1, uint64(int64(s.NodeID))).optBytes(2, s.Seed))
		}
		w = w.msg(1, tw)
	}
	if m := p.Metadata; m != nil {
		mw := wire(nil)
		if s := m.SubmitterInfo; s != nil {
			mw = mw.msg(2, wire(nil).strs(1, s.ActAs).optStr(2, s.CommandID))
		}
		mw = mw.optStr(3, m.SynchronizerID).optVarint(4, uint64(m.MediatorGroup)).
			optStr(5, m.TransactionUUID).optVarint(6, m.PreparationTime)
		for _, c := range m.InputContracts {
			cw := wire(nil)
			if c.V1 != nil {
				cw = cw.msg(1, encodeCreate(c.V1))
			}
			mw = mw.msg(7, cw.optVarint(1000, c.CreatedAt).optBytes(1002, c.EventBlob))
		}
		for _, e := range m.GlobalKeyMapping {
			mw = mw.msg(8, wire(nil).globalKey(1, e.Key).value(2, e.Value))
		}
		w = w.msg(2, mw.optUint64(9, m.MinLedgerEffectiveTime).optUint64(10, m.MaxLedgerEffectiveTime).
			optUint64(11, m.MaxRecordTime))
	}
	return w
}

func encodeNode(n *Node) wire {
	w := wire(nil).optStr(1, n.ID)
	var v1 wire
	switch n.Kind {
	case NodeCreate:
		v1 = v1.msg(1, encodeCreate(n.Create))
	case NodeFetch:
		x := n.Fetch
		v1 = v1.msg(2, wire(nil).optStr(1, x.LFVersion).optStr(2, x.ContractID).optStr(3, x.PackageName).
			identifier(4, x.TemplateID).strs(5, x.Signatories).strs(6, x.Stakeholders).strs(7, x.ActingParties).
			identifier(8, x.InterfaceID).key(9, x.Key).optBool(10, x.ByKey))
	case NodeExercise:
		x := n.Exercise
		v1 = v1.msg(3, wire(nil).optStr(1, x.LFVersion).optStr(2, x.ContractID).optStr(3, x.PackageName).
			identifier(4, x.TemplateID).strs(5, x.Signatories).strs(6, x.Stakeholders).strs(7, x.ActingParties).
			identifier(8, x.InterfaceID).optStr(9, x.ChoiceID).value(10, x.ChosenValue).optBool(11, x.Consuming).
			strs(12, x.Children).value(13, x.ExerciseResult).strs(14, x.ChoiceObservers).key(15, x.Key).
			optBool(16, x.ByKey))
	case NodeRollback:
		v1 = v1.msg(4, wire(nil).strs(1, n.Rollback.Children))
	case NodeQueryByKey:
		x := n.QueryByKey
		v1 = v1.msg(5, wire(nil).optStr(1, x.LFVersion).optStr(2, x.PackageName).identifier(3, x.TemplateID).
			optBool(4, x.Exhaustive).key(5, x.Key).strs(6, x.Result))
	default:
		return w
	}
	return w.msg(1000, v1)
}

func encodeCreate(c *Create) wire {
	return wire(nil).optStr(1, c.LFVersion).optStr(2, c.ContractID).optStr(3, c.PackageName).
		identifier(4, c.TemplateID).value(5, c.Argument).strs(6, c.Signatories).strs(7, c.Stakeholders).
		key(8, c.Key)
}

func encodeValue(v *Value) wire {
	var w wire
	switch v.Kind {
	case KindUnit:
		w = w.msg(1, nil)
	case KindBool:
		b := uint64(0)
		if v.Bool {
			b = 1
		}
		w = w.varint(2, b)
	case KindInt64:
		w = w.varint(3, protowire.EncodeZigZag(v.Int64))
	case KindDate:
		w = w.varint(4, uint64(int64(v.Date)))
	case KindTimestamp:
		w = w.fixed64(5, uint64(v.Timestamp))
	case KindNumeric:
		w = w.str(6, v.Numeric)
	case KindParty:
		w = w.str(7, v.Party)
	case KindText:
		w = w.str(8, v.Text)
	case KindContractID:
		w = w.str(9, v.ContractID)
	case KindOptional:
		w = w.msg(10, wire(nil).value(1, v.Optional))
	case KindList:
		var l wire
		for _, e := range v.List {
			l = l.value(1, e)
		}
		w = w.msg(11, l)
	case KindTextMap:
		var m wire
		for _, e := range v.TextMap {
			m = m.msg(1, wire(nil).optStr(1, e.Key).value(2, e.Value))
		}
		w = w.msg(12, m)
	case KindGenMap:
		var m wire
		for _, e := range v.GenMap {
			m = m.msg(1, wire(nil).value(1, e.Key).value(2, e.Value))
		}
		w = w.msg(13, m)
	case KindRecord:
		r := wire(nil).identifier(1, v.Record.ID)
		for _, f := range v.Record.Fields {
			r = r.msg(2, wire(nil).optStr(1, f.Label).value(2, f.Value))
		}
		w = w.msg(14, r)
	case KindVariant:
		x := v.Variant
		w = w.msg(15, wire(nil).identifier(1, x.ID).optStr(2, x.Constructor).value(3, x.Value))
	case KindEnum:
		x := v.Enum
		w = w.msg(16, wire(nil).identifier(1, x.ID).optStr(2, x.Constructor))
	}
	return w
}
