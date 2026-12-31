package canton

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"strings"
)

// IsCantonNetwork reports whether network is one of the Canton CAIP-2 identifiers.
func IsCantonNetwork(network string) bool {
	switch network {
	case CantonMainnetCAIP2, CantonTestnetCAIP2, CantonDevnetCAIP2:
		return true
	}
	return false
}

// IsCantonCoin reports whether asset names Canton Coin: by its symbol, its
// alias or its instrument, "Amulet" or "<admin>::Amulet".
func IsCantonCoin(asset string) bool {
	switch asset {
	case CantonCoinSymbol, CantonCoinAlias, CantonCoinInstrumentID:
		return true
	}
	return strings.HasSuffix(asset, "::"+CantonCoinInstrumentID)
}

// InstrumentID names a CIP-56 instrument: Canton Coin is {DSO party, "Amulet"},
// a registry token is {registrar, instrument id}.
type InstrumentID struct {
	Admin string `json:"admin"`
	ID    string `json:"id"`
}

// PrepareTransferRequest asks the payer's participant to prepare a
// TransferFactory_Transfer from the signer's party to Receiver.
type PrepareTransferRequest struct {
	Receiver string
	// Amount is a ledger Decimal, e.g. "0.2500000000".
	Amount       string
	InstrumentID InstrumentID
	// ExecuteBeforeSeconds is the deadline relative to now. Requirements carry
	// it as a JSON number, so it may be fractional.
	ExecuteBeforeSeconds float64
	// Memo is stamped as the transfer's x402.memo meta when non-empty.
	Memo string
}

// SignedPrepared is the payer's signature over the hash recomputed from the
// prepared transaction bytes.
type SignedPrepared struct {
	PreparedTxHashHex string
	SignatureB64      string
	// HashingSchemeVersion is empty for the default, V2.
	HashingSchemeVersion string
}

// ClientCantonSigner is the payer's key plus participant access. The client
// validates the prepared bytes before SignPrepared, which derives the hash from
// those exact bytes, never from a relay-supplied value.
type ClientCantonSigner interface {
	// Party returns the payer party this signer acts as.
	Party() string
	// PrepareTransfer resolves the transfer factory and interactive-prepares
	// the transfer, returning the prepared transaction bytes.
	PrepareTransfer(ctx context.Context, req PrepareTransferRequest) ([]byte, error)
	// SignPrepared recomputes the Canton hash of preparedTransaction and signs
	// it with the payer's Ed25519 key.
	SignPrepared(ctx context.Context, preparedTransaction []byte) (SignedPrepared, error)
}

// VerifySignatureRequest asks to recompute the hash of the prepared bytes,
// compare it with the claimed hash and verify the payer's signature over it.
type VerifySignatureRequest struct {
	PreparedTransactionBytes []byte
	ClaimedPreparedTxHash    string
	SignatureB64             string
	Payer                    string
	HashingSchemeVersion     string
}

// VerifySignatureResult is the outcome of VerifySignature.
type VerifySignatureResult struct {
	Verified bool
	// PreparedTxHashHex is the recomputed hash the signature covers.
	PreparedTxHashHex string
	// SigningKey is the payer's key that the signature verifies with.
	SigningKey ed25519.PublicKey
	// PublishedProtocolKeys counts the payer's usable published keys; zero
	// when not reported.
	PublishedProtocolKeys int
}

// ExecuteSubmissionRequest relays the payer-signed transaction.
type ExecuteSubmissionRequest struct {
	PreparedTransactionBytes []byte
	SignatureB64             string
	// SigningKey is the payer's key that signed, as VerifySignature returned it.
	SigningKey           ed25519.PublicKey
	Payer                string
	HashingSchemeVersion string
	// SubmissionID is derived from the transaction hash by settle.
	SubmissionID string
}

// ExecuteResult is a committed relay.
type ExecuteResult struct {
	UpdateID string
}

// LookupSubmissionRequest locates a submission whose outcome ExecuteSubmission
// could not read.
type LookupSubmissionRequest struct {
	Payer        string
	SubmissionID string
	// PreparedTxHash is the lower-case hex hash the payer signed.
	PreparedTxHash string
	BeginOffset    int64
}

// SubmissionStatus is what the ledger says about a submission whose outcome
// was not read.
type SubmissionStatus string

const (
	// SubmissionCommitted means committed under SubmissionLookup.UpdateID.
	SubmissionCommitted SubmissionStatus = "committed"
	// SubmissionRejected means definitely rejected: nothing moved.
	SubmissionRejected SubmissionStatus = "rejected"
	// SubmissionAbsent means no completion and no transaction with the signed
	// hash up to the ledger end of a participant hosting the payer. It may
	// still commit after SubmissionLookup.AbsentUntilMs.
	SubmissionAbsent SubmissionStatus = "absent"
	// SubmissionUnknown means the ledger could not be read conclusively.
	SubmissionUnknown SubmissionStatus = "unknown"
)

// SubmissionLookup is what LookupSubmission found.
type SubmissionLookup struct {
	Status   SubmissionStatus
	UpdateID string
	// AbsentUntilMs is the record time that the participant has seen of the
	// synchronizer, in milliseconds since the epoch. Zero means unknown.
	AbsentUntilMs int64
}

// FacilitatorCantonSigner is the facilitator's ledger access. Verify uses
// GetAddresses and VerifySignature; settle also relays and looks up.
type FacilitatorCantonSigner interface {
	// GetAddresses returns the facilitator parties this deployment relays as.
	GetAddresses() []string
	// VerifySignature checks the payer's signature over the hash recomputed
	// from the prepared bytes.
	VerifySignature(ctx context.Context, req VerifySignatureRequest) (VerifySignatureResult, error)
	// ExecuteSubmission relays the transaction and returns its committed
	// updateId. It returns *SubmissionOutcomeUnknownError when the transaction
	// may have been submitted but its outcome could not be read; any other
	// error means it was not committed.
	ExecuteSubmission(ctx context.Context, req ExecuteSubmissionRequest) (ExecuteResult, error)
	// LookupSubmission finds the outcome of a submission ExecuteSubmission
	// could not read: by its completion, else by its hash among the payer's
	// transactions after BeginOffset.
	LookupSubmission(ctx context.Context, req LookupSubmissionRequest) (SubmissionLookup, error)
}

// MerchantPolicy selects the merchants a facilitator relays for; it pays
// their traffic.
type MerchantPolicy string

const (
	MerchantPolicyOpen                MerchantPolicy = "open"
	MerchantPolicyProvider            MerchantPolicy = "provider"
	MerchantPolicyAllowlist           MerchantPolicy = "allowlist"
	MerchantPolicyProviderOrAllowlist MerchantPolicy = "provider-or-allowlist"
)

// SchemeConfig holds trust anchors and registry config supplied out of band,
// never derived from a relay.
type SchemeConfig struct {
	// MaxExecuteBeforeSeconds caps how far ahead executeBefore may sit. The
	// facilitator refuses a later one, with no cap when zero. The client signs
	// no later one, whatever the requirements ask for; zero means 600.
	MaxExecuteBeforeSeconds int64
	// MerchantPolicy is open when empty.
	MerchantPolicy    MerchantPolicy
	MerchantAllowlist []string
	// RegistryTrustedParties maps a CIP-56 registrar (instrument admin) to the
	// registry parties trusted to appear in its transfers. A registrar absent
	// here is not settled.
	RegistryTrustedParties map[string][]string
}

// RequirementsExtra is PaymentRequirements.Extra as the scheme reads it. A
// string field is empty unless its key holds a string. SynchronizerID keeps
// the raw value: any value under the key, null included, pins the synchronizer.
type RequirementsExtra struct {
	AssetTransferMethod string
	// FeePayer is the facilitator party that relays the transfer and pays its traffic.
	FeePayer     string
	InstrumentID InstrumentID
	// SynchronizerID is the Global Synchronizer the transfer settles on.
	SynchronizerID    interface{}
	HasSynchronizerID bool
	// ExecuteBeforeSeconds is zero unless the key holds a number.
	ExecuteBeforeSeconds float64
	// Memo must appear as the signed transfer's x402.memo when non-empty.
	Memo string
}

// ReadRequirementsExtra reads the Canton fields of PaymentRequirements.Extra.
func ReadRequirementsExtra(extra map[string]interface{}) RequirementsExtra {
	e := RequirementsExtra{}
	e.AssetTransferMethod, _ = extra["assetTransferMethod"].(string)
	e.FeePayer, _ = extra["feePayer"].(string)
	if inst, ok := extra["instrumentId"].(map[string]interface{}); ok {
		e.InstrumentID.Admin, _ = inst["admin"].(string)
		e.InstrumentID.ID, _ = inst["id"].(string)
	}
	e.SynchronizerID, e.HasSynchronizerID = extra["synchronizerId"]
	e.ExecuteBeforeSeconds, _ = number(extra["executeBeforeSeconds"])
	e.Memo, _ = extra["memo"].(string)
	return e
}

// number reads a JSON number, decoded or built in Go.
func number(v interface{}) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case float32:
		return float64(n), true
	case int:
		return float64(n), true
	case int32:
		return float64(n), true
	case int64:
		return float64(n), true
	case uint:
		return float64(n), true
	case uint32:
		return float64(n), true
	case uint64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	}
	return 0, false
}

// InlinePayload is the payment payload: the payer-signed transaction carried
// inline. Build it with EncodeInlinePaymentPayload; a facilitator decodes it
// with DecodeInlinePaymentPayload.
type InlinePayload struct {
	AssetTransferMethod string `json:"assetTransferMethod"`
	// PreparedTransaction is base64(gzip(prepared transaction)).
	PreparedTransaction string `json:"preparedTransaction"`
	// PreparedTxHash is the lower-case hex hash the payer signed.
	PreparedTxHash string `json:"preparedTxHash"`
	// Signature is the base64 Ed25519 signature over the hash.
	Signature string `json:"signature"`
	// HashingSchemeVersion is V2 when empty.
	HashingSchemeVersion string `json:"hashingSchemeVersion,omitempty"`
}

// ToMap converts the payload to the map PaymentPayload.Payload carries.
func (p *InlinePayload) ToMap() map[string]interface{} {
	m := map[string]interface{}{
		"assetTransferMethod": p.AssetTransferMethod,
		"preparedTransaction": p.PreparedTransaction,
		"preparedTxHash":      p.PreparedTxHash,
		"signature":           p.Signature,
	}
	if p.HashingSchemeVersion != "" {
		m["hashingSchemeVersion"] = p.HashingSchemeVersion
	}
	return m
}

// InlinePayloadFromMap reads the payload fields that hold strings. It does not
// validate them; DecodeInlinePaymentPayload does.
func InlinePayloadFromMap(data map[string]interface{}) (*InlinePayload, error) {
	if data == nil {
		return nil, errors.New("payload is not an object")
	}
	p := &InlinePayload{}
	p.AssetTransferMethod, _ = data["assetTransferMethod"].(string)
	p.PreparedTransaction, _ = data["preparedTransaction"].(string)
	p.PreparedTxHash, _ = data["preparedTxHash"].(string)
	p.Signature, _ = data["signature"].(string)
	p.HashingSchemeVersion, _ = data["hashingSchemeVersion"].(string)
	return p, nil
}
