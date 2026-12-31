package casper

import (
	"context"
	"encoding/json"
	"fmt"

	caspertypes "github.com/make-software/casper-go-sdk/v2/types"
)

type NetworkConfig struct {
	ChainName string
	RPCURL    string
}

type AssetInfo struct {
	Asset    string
	Symbol   string
	Decimals int
}

type ClientCasperSigner interface {
	AccountAddress() string
	PublicKey() string
	SignEIP712(digest [32]byte) ([65]byte, error)
}

type FacilitatorCasperSigner interface {
	GetNetworkConfig(ctx context.Context, network string) (NetworkConfig, error)
	GetAddresses(ctx context.Context, network string) []string
	GetPublicKeyHex(ctx context.Context, network string) (string, error)
	VerifyEIP712Signature(digest [32]byte, sig [65]byte, publicKey string) (bool, error)
	SignTransaction(transaction *caspertypes.TransactionV1, network string) error
	SignDeploy(deploy *caspertypes.Deploy, network string) error
	GetSpeculativeRpcUrl(network string) string
	PutTransaction(ctx context.Context, network string, transaction caspertypes.TransactionV1) (string, error)
	WaitForTransaction(ctx context.Context, network string, transactionHash string) error
}

type ExactCasperAuthorization struct {
	From        string `json:"from"`
	To          string `json:"to"`
	Value       string `json:"value"`
	ValidAfter  string `json:"validAfter"`
	ValidBefore string `json:"validBefore"`
	Nonce       string `json:"nonce"`
}

type ExactCasperPayload struct {
	Signature     string                   `json:"signature"`
	PublicKey     string                   `json:"publicKey"`
	Authorization ExactCasperAuthorization `json:"authorization"`
}

func (p *ExactCasperPayload) ToMap() map[string]interface{} {
	return map[string]interface{}{
		"signature": p.Signature,
		"publicKey": p.PublicKey,
		"authorization": map[string]interface{}{
			"from":        p.Authorization.From,
			"to":          p.Authorization.To,
			"value":       p.Authorization.Value,
			"validAfter":  p.Authorization.ValidAfter,
			"validBefore": p.Authorization.ValidBefore,
			"nonce":       p.Authorization.Nonce,
		},
	}
}

// UptoContracts holds the canonical upto Permit2 and proxy contract package
// hashes (64 hex chars, no tag) for a network.
type UptoContracts struct {
	Permit2Package string
	ProxyPackage   string
}

// GetUptoContracts returns the canonical upto contracts for a network.
func GetUptoContracts(network string) (UptoContracts, error) {
	c, ok := UptoContractsByNetwork[network]
	if !ok {
		return UptoContracts{}, fmt.Errorf("upto not deployed on network %s", network)
	}
	return c, nil
}

type UptoTokenPermissions struct {
	Token  string `json:"token"`
	Amount string `json:"amount"`
}

type UptoWitness struct {
	To          string `json:"to"`
	Facilitator string `json:"facilitator"`
	ValidAfter  string `json:"validAfter"`
}

type UptoPermit2Authorization struct {
	From      string               `json:"from"`
	Permitted UptoTokenPermissions `json:"permitted"`
	Spender   string               `json:"spender"`
	Nonce     string               `json:"nonce"`
	Deadline  string               `json:"deadline"`
	Witness   UptoWitness          `json:"witness"`
}

type UptoCasperPayload struct {
	Permit2Authorization UptoPermit2Authorization `json:"permit2Authorization"`
	PublicKey            string                   `json:"publicKey"`
	Signature            string                   `json:"signature"`
}

func (p *UptoCasperPayload) ToMap() map[string]interface{} {
	a := p.Permit2Authorization
	return map[string]interface{}{
		"permit2Authorization": map[string]interface{}{
			"from": a.From,
			"permitted": map[string]interface{}{
				"token":  a.Permitted.Token,
				"amount": a.Permitted.Amount,
			},
			"spender":  a.Spender,
			"nonce":    a.Nonce,
			"deadline": a.Deadline,
			"witness": map[string]interface{}{
				"to":          a.Witness.To,
				"facilitator": a.Witness.Facilitator,
				"validAfter":  a.Witness.ValidAfter,
			},
		},
		"publicKey": p.PublicKey,
		"signature": p.Signature,
	}
}

// UptoPayloadFromMap parses a payload map, erroring if any field is missing or empty.
func UptoPayloadFromMap(m map[string]interface{}) (*UptoCasperPayload, error) {
	data, err := json.Marshal(m)
	if err != nil {
		return nil, fmt.Errorf("marshal upto payload: %w", err)
	}
	var p UptoCasperPayload
	if err := json.Unmarshal(data, &p); err != nil {
		return nil, fmt.Errorf("unmarshal upto payload: %w", err)
	}
	a := p.Permit2Authorization
	fields := []struct{ name, val string }{
		{"permit2Authorization.from", a.From},
		{"permit2Authorization.permitted.token", a.Permitted.Token},
		{"permit2Authorization.permitted.amount", a.Permitted.Amount},
		{"permit2Authorization.spender", a.Spender},
		{"permit2Authorization.nonce", a.Nonce},
		{"permit2Authorization.deadline", a.Deadline},
		{"permit2Authorization.witness.to", a.Witness.To},
		{"permit2Authorization.witness.facilitator", a.Witness.Facilitator},
		{"permit2Authorization.witness.validAfter", a.Witness.ValidAfter},
		{"publicKey", p.PublicKey},
		{"signature", p.Signature},
	}
	for _, f := range fields {
		if f.val == "" {
			return nil, fmt.Errorf("upto payload missing field %s", f.name)
		}
	}
	return &p, nil
}
