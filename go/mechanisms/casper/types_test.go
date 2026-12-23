package casper

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	caspertypes "github.com/make-software/casper-go-sdk/v2/types"
)

func TestNetworkConfigs(t *testing.T) {
	mainnet, ok := NetworkConfigs[CasperMainnetCAIP2]
	if !ok {
		t.Fatal("mainnet config not found")
	}
	if mainnet.ChainName != "casper" {
		t.Errorf("ChainName = %q, want %q", mainnet.ChainName, "casper")
	}
	if mainnet.RPCURL == "" {
		t.Error("RPCURL must not be empty")
	}

	testnet, ok := NetworkConfigs[CasperTestnetCAIP2]
	if !ok {
		t.Fatal("testnet config not found")
	}
	if testnet.ChainName != "casper-test" {
		t.Errorf("ChainName = %q, want %q", testnet.ChainName, "casper-test")
	}
}

func TestClientCasperSignerInterface(t *testing.T) {
	var _ ClientCasperSigner = (*mockClientSigner)(nil)
}

const uptoExamplePayload = `{
  "permit2Authorization": {
    "from": "0046496b5e7422fef1a11f650abcaffbc90adf29e1c80481eb696af90600bd0a00",
    "permitted": {
      "token": "010cb6f94834c60510d532b0ae077b18b4100874a4c867396d61c2b13c790ead52",
      "amount": "100000"
    },
    "spender": "01d81c118c879d7977eccd505b2bdb5cad793170302ec13493dbbe81a92bd97e2d",
    "nonce": "55565645865130469434335311732180976303031322827051106972185107245794792940727",
    "deadline": "1793802207",
    "witness": {
      "to": "0076d080b4e769f0b29c77fc6472d6e425710840c2f46a4506e5544d2ce34f43a3",
      "facilitator": "0005a22b598f6d79cef07059ba51af296be6983fcf26eb73649cae96ab39d2a772",
      "validAfter": "1793798547"
    }
  },
  "publicKey": "0202fbda46cb1f0a3929d094349d8a942509a514127ed3d11c97dcc811a8ed2c1b67",
  "signature": "02ade0709deba2b0f059454ddcf593ae78afeabf1eb498568f7db3ea258ab6e76437ca4e3427996586f20cc5539bc3f3f3731c3ce3bce76a62b78398941a78a400"
}`

func uptoExampleMap(t *testing.T) map[string]interface{} {
	t.Helper()
	var m map[string]interface{}
	if err := json.Unmarshal([]byte(uptoExamplePayload), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestGetUptoContracts_Testnet(t *testing.T) {
	c, err := GetUptoContracts(CasperTestnetCAIP2)
	if err != nil {
		t.Fatal(err)
	}
	if c.Permit2Package != "d1549567f9fda00fd55ea3679a6014cd4c1e1fab20088b96189fb51ca1b99e30" ||
		c.ProxyPackage != "d81c118c879d7977eccd505b2bdb5cad793170302ec13493dbbe81a92bd97e2d" {
		t.Fatalf("unexpected contracts: %+v", c)
	}
}

func TestGetUptoContracts_MainnetNotDeployed(t *testing.T) {
	_, err := GetUptoContracts(CasperMainnetCAIP2)
	if err == nil || !strings.Contains(err.Error(), "not deployed") {
		t.Fatalf("expected not deployed error, got %v", err)
	}
}

func TestUptoPayload_RoundTrip(t *testing.T) {
	in := uptoExampleMap(t)
	p, err := UptoPayloadFromMap(in)
	if err != nil {
		t.Fatal(err)
	}
	if p.Permit2Authorization.Witness.ValidAfter != "1793798547" {
		t.Fatalf("bad parse: %+v", p)
	}
	if out := p.ToMap(); !reflect.DeepEqual(in, out) {
		t.Fatalf("round trip mismatch:\n%v\n%v", in, out)
	}
}

func TestUptoPayloadFromMap_MissingField(t *testing.T) {
	m := uptoExampleMap(t)
	delete(m["permit2Authorization"].(map[string]interface{})["witness"].(map[string]interface{}), "validAfter")
	if _, err := UptoPayloadFromMap(m); err == nil {
		t.Fatal("expected error for missing witness.validAfter")
	}
}

type mockClientSigner struct{}

func (m *mockClientSigner) AccountAddress() string { return "" }
func (m *mockClientSigner) PublicKey() string      { return "" }
func (m *mockClientSigner) SignEIP712(_ [32]byte) ([65]byte, error) {
	return [65]byte{}, nil
}

func TestFacilitatorCasperSignerInterface(t *testing.T) {
	var _ FacilitatorCasperSigner = (*mockFacilitatorSigner)(nil)
}

type mockFacilitatorSigner struct{}

func (m *mockFacilitatorSigner) GetNetworkConfig(_ context.Context, _ string) (NetworkConfig, error) {
	return NetworkConfig{}, nil
}
func (m *mockFacilitatorSigner) GetAddresses(_ context.Context, _ string) []string { return nil }
func (m *mockFacilitatorSigner) GetPublicKeyHex(_ context.Context, _ string) (string, error) {
	return "", nil
}
func (m *mockFacilitatorSigner) VerifyEIP712Signature(_ [32]byte, _ [65]byte, _ string) (bool, error) {
	return true, nil
}
func (m *mockFacilitatorSigner) SignTransaction(_ *caspertypes.TransactionV1, _ string) error {
	return nil
}
func (m *mockFacilitatorSigner) SignDeploy(_ *caspertypes.Deploy, _ string) error {
	return nil
}
func (m *mockFacilitatorSigner) GetSpeculativeRpcUrl(_ string) string { return "" }
func (m *mockFacilitatorSigner) PutTransaction(_ context.Context, _ string, _ caspertypes.TransactionV1) (string, error) {
	return "", nil
}
func (m *mockFacilitatorSigner) WaitForTransaction(_ context.Context, _ string, _ string) error {
	return nil
}
