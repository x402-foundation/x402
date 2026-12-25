package client

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
	"github.com/x402-foundation/x402/go/v2/types"
)

// fixturesDir holds the MainNet prepared transactions of the prepared package.
const fixturesDir = "../../prepared/testdata"

// Parties of the MainNet fixtures.
const (
	fxDSO            = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc"
	fxSync           = "global-domain::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc"
	fxCantex         = "Cantex::122090c527c437b93a66a7aa6d44fb641ff7a8386ef95430aed57e59e8e1bba45f53"
	fxCCSender       = "agent::122028b084b415befd2fc4b82de4caed3dc71c588d861d4d79df8955e1f6964de00a"
	fxProviderSender = "agent::1220ee6e28beea64a00657dc7ccc47f8502d21a2c29a56375456b2c61907758ec45d"
	fxSelfMerchant   = "caf5e4e35cfd1669::12209e866b13a9428411eb9db7448726ec31cf0bcf027d0d642a0c38653ba72515a5"
	fxUSDCxAdmin     = "decentralized-usdc-interchain-rep::12208115f1e168dd7e792320be9c4ca720c751a02a3053c7606e1c1cd3dad9bf60ef"
	fxUSDCxSender    = "usdcx-merchant::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9"
	fxUSDCxReceiver  = "devilXXX::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9"
	fxOperator       = "auth0_007c6643538f2eadd3e573dd05b9::12205bcc106efa0eaa7f18dc491e5c6f5fb9b0cc68dc110ae66f4ed6467475d7c78e"
	fxBridge         = "Bridge-Operator::1220c8448890a70e65f6906bd48d797ee6551f094e9e6a53e329fd5b2b549334f13f"
)

// fixture is a MainNet prepared transfer and the 402 it pays.
type fixture struct {
	file       string
	sender     string
	receiver   string
	amount     string
	asset      string
	instrument canton.InstrumentID
	// nowMs is a clock inside the transfer's validity window.
	nowMs int64
	// hash is its V2 hash.
	hash string
	// trusted are the registry parties its admin needs trusted.
	trusted []string
}

var (
	fxCC = fixture{
		file: "mainnet-transfer-preapproval-0.1.21.b64", sender: fxCCSender, receiver: fxCantex,
		amount: "100000000", asset: "CC", instrument: canton.InstrumentID{Admin: fxDSO, ID: "Amulet"},
		nowMs: 1785664327778, hash: "8fc9359ed6eac326515bb3ab564a82e3248e930e6b104218c95312832f0b9173",
	}
	fxUSDCx = fixture{
		file: "mainnet-usdcx-transfer-preapproval.b64", sender: fxUSDCxSender, receiver: fxUSDCxReceiver,
		amount: "10000000", asset: "USDCx", instrument: canton.InstrumentID{Admin: fxUSDCxAdmin, ID: "USDCx"},
		nowMs: 1797952595000, hash: "bbc6162813866f085649b140c41e47b35b3d957a66b8b75be05696c40c87292b",
		trusted: []string{fxOperator, fxBridge},
	}
	fxDistinct = fixture{
		file: "mainnet-preapproval-distinct-provider.b64", sender: fxProviderSender, receiver: fxCantex,
		amount: "1000000", asset: "CC", instrument: canton.InstrumentID{Admin: fxDSO, ID: "Amulet"},
		nowMs: 1785242230000, hash: "ffbbc9fe84ec1b951f37760bcbc62fec0dac6db20c3f17d8eef2611e36defb30",
	}
	fxSelf = fixture{
		file: "mainnet-preapproval-self-provider.b64", sender: fxProviderSender, receiver: fxSelfMerchant,
		amount: "1000000", asset: "CC", instrument: canton.InstrumentID{Admin: fxDSO, ID: "Amulet"},
		nowMs: 1785242230000, hash: "5a6be644aa2e828c77c97e757ae37bf695c965015e564c5be2fd26607236f81f",
	}
)

func readFixture(t *testing.T, file string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(fixturesDir, file))
	require.NoError(t, err)
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(b)))
	require.NoError(t, err)
	return raw
}

// config trusts the fixture's registry parties for its admin, or is nil.
func (f fixture) config() *canton.SchemeConfig {
	if f.trusted == nil {
		return nil
	}
	return &canton.SchemeConfig{RegistryTrustedParties: map[string][]string{f.instrument.Admin: f.trusted}}
}

// requirements is the 402 the fixture pays; edit adjusts its extra.
func (f fixture) requirements(edit func(extra map[string]interface{})) types.PaymentRequirements {
	extra := map[string]interface{}{
		"instrumentId":         map[string]interface{}{"admin": f.instrument.Admin, "id": f.instrument.ID},
		"executeBeforeSeconds": float64(120),
	}
	if edit != nil {
		edit(extra)
	}
	return types.PaymentRequirements{
		Scheme:            canton.SchemeExact,
		Network:           canton.CantonMainnetCAIP2,
		Amount:            f.amount,
		Asset:             f.asset,
		PayTo:             f.receiver,
		MaxTimeoutSeconds: 60,
		Extra:             extra,
	}
}

// stubSigner prepares a fixed transaction and records what it was asked.
type stubSigner struct {
	party      string
	prepared   []byte
	prepareErr error
	signed     canton.SignedPrepared
	signErr    error
	// sign, when set, replaces signed and signErr.
	sign func(preparedTransaction []byte) (canton.SignedPrepared, error)

	prepareReqs []canton.PrepareTransferRequest
	signInputs  [][]byte
	contexts    []context.Context
}

func (s *stubSigner) Party() string {
	return s.party
}

func (s *stubSigner) PrepareTransfer(ctx context.Context, req canton.PrepareTransferRequest) ([]byte, error) {
	s.contexts = append(s.contexts, ctx)
	s.prepareReqs = append(s.prepareReqs, req)
	if s.prepareErr != nil {
		return nil, s.prepareErr
	}
	return s.prepared, nil
}

func (s *stubSigner) SignPrepared(ctx context.Context, preparedTransaction []byte) (canton.SignedPrepared, error) {
	s.contexts = append(s.contexts, ctx)
	s.signInputs = append(s.signInputs, preparedTransaction)
	if s.sign != nil {
		return s.sign(preparedTransaction)
	}
	if s.signErr != nil {
		return canton.SignedPrepared{}, s.signErr
	}
	return s.signed, nil
}

// testSigned is a fixed signature over a fixed hash.
var testSigned = canton.SignedPrepared{
	PreparedTxHashHex:    strings.Repeat("ab", 32),
	SignatureB64:         base64.StdEncoding.EncodeToString([]byte(strings.Repeat("\x03", 64))),
	HashingSchemeVersion: canton.HashingSchemeVersionV2,
}

// signerFor prepares the fixture as its payer and signs with testSigned.
func signerFor(t *testing.T, f fixture) *stubSigner {
	t.Helper()
	return &stubSigner{party: f.sender, prepared: readFixture(t, f.file), signed: testSigned}
}

// schemeAt is the client scheme with its clock fixed at nowMs.
func schemeAt(signer canton.ClientCantonSigner, config *canton.SchemeConfig, nowMs int64) *ExactCantonScheme {
	s := NewExactCantonScheme(signer, config)
	s.now = func() time.Time { return time.UnixMilli(nowMs) }
	return s
}
