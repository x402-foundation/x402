// Package prepared decodes Canton prepared transactions, the protobuf
// PreparedTransaction that /v2/interactive-submission/prepare returns, and
// computes their HASHING_SCHEME_VERSION_V2 signing hash.
package prepared

// PreparedTransaction is a decoded com.daml.ledger.api.v2.interactive.PreparedTransaction.
// Throughout the model, a nil message field was absent on the wire.
type PreparedTransaction struct {
	Transaction *Transaction
	Metadata    *Metadata
}

// Transaction is a DamlTransaction: a forest of nodes and the seeds of its
// create and exercise nodes.
type Transaction struct {
	Version   string
	Roots     []string
	Nodes     []Node
	NodeSeeds []NodeSeed
}

// NodeSeed is the seed of the node whose id is the decimal form of NodeID.
type NodeSeed struct {
	NodeID int32
	Seed   []byte
}

// NodeKind is the node type of a v1 node.
type NodeKind uint8

// Node kinds, numbered as the members of the v1 node type. NodeNone marks a
// node that carries no v1 node or no node type.
const (
	NodeNone NodeKind = iota
	NodeCreate
	NodeFetch
	NodeExercise
	NodeRollback
	NodeQueryByKey
)

// Node is a DamlTransaction.Node. The field that Kind names is set.
type Node struct {
	ID         string
	Kind       NodeKind
	Create     *Create
	Fetch      *Fetch
	Exercise   *Exercise
	Rollback   *Rollback
	QueryByKey *QueryByKey
}

// Create is a create node, or an input contract.
type Create struct {
	LFVersion    string
	ContractID   string
	PackageName  string
	TemplateID   *Identifier
	Argument     *Value
	Signatories  []string
	Stakeholders []string
	Key          *GlobalKeyWithMaintainers
}

// Exercise is an exercise node. Children are node ids.
type Exercise struct {
	LFVersion       string
	ContractID      string
	PackageName     string
	TemplateID      *Identifier
	Signatories     []string
	Stakeholders    []string
	ActingParties   []string
	InterfaceID     *Identifier
	ChoiceID        string
	ChosenValue     *Value
	Consuming       bool
	Children        []string
	ExerciseResult  *Value
	ChoiceObservers []string
	Key             *GlobalKeyWithMaintainers
	ByKey           bool
}

// Fetch is a fetch node.
type Fetch struct {
	LFVersion     string
	ContractID    string
	PackageName   string
	TemplateID    *Identifier
	Signatories   []string
	Stakeholders  []string
	ActingParties []string
	InterfaceID   *Identifier
	Key           *GlobalKeyWithMaintainers
	ByKey         bool
}

// Rollback is a rollback node. Children are node ids.
type Rollback struct {
	Children []string
}

// QueryByKey is a contract key lookup node.
type QueryByKey struct {
	LFVersion   string
	PackageName string
	TemplateID  *Identifier
	Exhaustive  bool
	Key         *GlobalKeyWithMaintainers
	Result      []string
}

// GlobalKeyWithMaintainers is a contract key with its maintainers.
type GlobalKeyWithMaintainers struct {
	Key         *GlobalKey
	Maintainers []string
}

// GlobalKey is a contract key.
type GlobalKey struct {
	TemplateID  *Identifier
	PackageName string
	Key         *Value
	Hash        []byte
}

// Identifier names a template, interface or data type.
type Identifier struct {
	PackageID  string
	ModuleName string
	EntityName string
}

// Metadata is the metadata of a prepared transaction. Times are microseconds
// since the epoch, as the uint64 the wire carries.
type Metadata struct {
	SubmitterInfo          *SubmitterInfo
	SynchronizerID         string
	MediatorGroup          uint32
	TransactionUUID        string
	PreparationTime        uint64
	InputContracts         []InputContract
	GlobalKeyMapping       []GlobalKeyMappingEntry
	MinLedgerEffectiveTime *uint64
	MaxLedgerEffectiveTime *uint64
	MaxRecordTime          *uint64
}

// SubmitterInfo names the submitting parties and the command id.
type SubmitterInfo struct {
	ActAs     []string
	CommandID string
}

// InputContract is a contract the transaction uses, as a v1 create node.
type InputContract struct {
	V1        *Create
	CreatedAt uint64
	EventBlob []byte
}

// GlobalKeyMappingEntry maps a contract key to an optional contract id value.
type GlobalKeyMappingEntry struct {
	Key   *GlobalKey
	Value *Value
}

// ValueKind is the member set in a Value.
type ValueKind uint8

// Value kinds, numbered as the members of Value.sum. KindNone marks a value
// with no member set.
const (
	KindNone ValueKind = iota
	KindUnit
	KindBool
	KindInt64
	KindDate
	KindTimestamp
	KindNumeric
	KindParty
	KindText
	KindContractID
	KindOptional
	KindList
	KindTextMap
	KindGenMap
	KindRecord
	KindVariant
	KindEnum
)

// Value is a Daml value. Only the field that Kind names is set.
type Value struct {
	Kind ValueKind
	Bool bool
	// Int64 is a Daml Int.
	Int64 int64
	// Date is days since 1970-01-01.
	Date int32
	// Timestamp is microseconds since the epoch.
	Timestamp  int64
	Numeric    string
	Party      string
	Text       string
	ContractID string
	// Optional is the value of Some, nil for None.
	Optional *Value
	List     []*Value
	TextMap  []TextMapEntry
	GenMap   []GenMapEntry
	Record   *Record
	Variant  *Variant
	Enum     *Enum
}

// Record is a record value.
type Record struct {
	ID     *Identifier
	Fields []RecordField
}

// RecordField is a field of a record value.
type RecordField struct {
	Label string
	Value *Value
}

// Variant is a variant value.
type Variant struct {
	ID          *Identifier
	Constructor string
	Value       *Value
}

// Enum is an enum value.
type Enum struct {
	ID          *Identifier
	Constructor string
}

// TextMapEntry is an entry of a text map value.
type TextMapEntry struct {
	Key   string
	Value *Value
}

// GenMapEntry is an entry of a generic map value.
type GenMapEntry struct {
	Key   *Value
	Value *Value
}
