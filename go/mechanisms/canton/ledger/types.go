package ledger

import (
	"encoding/json"
	"time"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

// TransferFactoryTemplateID is the interface a transfer is exercised on.
const TransferFactoryTemplateID = "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferFactory"

// FormatTimestamp formats t as JavaScript's Date.toISOString does.
func FormatTimestamp(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

// Meta is token-standard metadata. It encodes as {"values": {...}}.
type Meta map[string]string

// MarshalJSON encodes nil as no values.
func (m Meta) MarshalJSON() ([]byte, error) {
	values := map[string]string(m)
	if values == nil {
		values = map[string]string{}
	}
	return encodeJSON(struct {
		Values map[string]string `json:"values"`
	}{values})
}

// Transfer is the token-standard transfer of TransferFactory_Transfer.
type Transfer struct {
	Sender           string              `json:"sender"`
	Receiver         string              `json:"receiver"`
	Amount           string              `json:"amount"`
	InstrumentID     canton.InstrumentID `json:"instrumentId"`
	RequestedAt      string              `json:"requestedAt"`
	ExecuteBefore    string              `json:"executeBefore"`
	InputHoldingCids []string            `json:"inputHoldingCids"`
	Meta             Meta                `json:"meta"`
}

// MarshalJSON encodes nil InputHoldingCids as an empty list.
func (t Transfer) MarshalJSON() ([]byte, error) {
	type plain Transfer
	p := plain(t)
	if p.InputHoldingCids == nil {
		p.InputHoldingCids = []string{}
	}
	return encodeJSON(p)
}

// TransferChoiceArgument is the TransferFactory_Transfer choice argument.
type TransferChoiceArgument struct {
	ExpectedAdmin string    `json:"expectedAdmin"`
	Transfer      Transfer  `json:"transfer"`
	ExtraArgs     ExtraArgs `json:"extraArgs"`
}

// ExtraArgs carries the registry's choice context; a nil Context is left out.
type ExtraArgs struct {
	Context json.RawMessage `json:"context,omitempty"`
	Meta    Meta            `json:"meta"`
}

// ExerciseCommand is one exercise, sent as {"ExerciseCommand": {...}}.
type ExerciseCommand struct {
	TemplateID     string `json:"templateId"`
	ContractID     string `json:"contractId"`
	Choice         string `json:"choice"`
	ChoiceArgument any    `json:"choiceArgument"`
}

// PrepareRequest is an interactive prepare; the client adds its user and synchronizer.
type PrepareRequest struct {
	CommandID string
	ActAs     []string
	Commands  []ExerciseCommand
	// DisclosedContracts is passed through as is; nil leaves it out.
	DisclosedContracts json.RawMessage
}

// Holding is an unlocked HoldingV1 holding.
type Holding struct {
	ContractID string `json:"cid"`
	// Amount is the ledger Decimal as the interface view carries it.
	Amount string `json:"amount"`
}

// TransferFactoryRequest is the transfer a factory is resolved for.
type TransferFactoryRequest struct {
	Sender           string
	Receiver         string
	Amount           string
	Instrument       canton.InstrumentID
	InputHoldingCids []string
	Meta             Meta
}

// TransferFactory is a resolved transfer factory and what exercising it needs.
// The choice context and disclosed contracts are passed through as Scan sent
// them; nil when absent.
type TransferFactory struct {
	FactoryID          string          `json:"factoryId"`
	ChoiceContextData  json.RawMessage `json:"choiceContextData,omitempty"`
	DisclosedContracts json.RawMessage `json:"disclosedContracts,omitempty"`
}
