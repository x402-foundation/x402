package canton

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestIsCantonNetwork(t *testing.T) {
	for _, n := range []string{CantonMainnetCAIP2, CantonTestnetCAIP2, CantonDevnetCAIP2} {
		assert.True(t, IsCantonNetwork(n), n)
	}
	for _, n := range []string{CAIPFamily, "canton:", "canton:localnet", "Canton:mainnet", "eip155:1", ""} {
		assert.False(t, IsCantonNetwork(n), n)
	}
}

func TestReadRequirementsExtra(t *testing.T) {
	var extra map[string]interface{}
	require.NoError(t, json.Unmarshal([]byte(`{
		"assetTransferMethod": "transfer-factory",
		"feePayer": "facilitator::1220aa",
		"synchronizerId": "global-domain::1220bb",
		"instrumentId": {"admin": "DSO::1220cc", "id": "Amulet"},
		"executeBeforeSeconds": 120,
		"memo": "invoice-7"
	}`), &extra))
	assert.Equal(t, RequirementsExtra{
		AssetTransferMethod:  TransferMethod,
		FeePayer:             "facilitator::1220aa",
		InstrumentID:         InstrumentID{Admin: "DSO::1220cc", ID: "Amulet"},
		SynchronizerID:       "global-domain::1220bb",
		HasSynchronizerID:    true,
		ExecuteBeforeSeconds: 120,
		Memo:                 "invoice-7",
	}, ReadRequirementsExtra(extra))

	assert.Equal(t, RequirementsExtra{}, ReadRequirementsExtra(nil))
}

func TestReadRequirementsExtraKeepsJSONTypes(t *testing.T) {
	var extra map[string]interface{}
	require.NoError(t, json.Unmarshal([]byte(`{
		"assetTransferMethod": 1,
		"feePayer": null,
		"synchronizerId": null,
		"instrumentId": {"admin": 7, "id": ["Amulet"]},
		"executeBeforeSeconds": "120",
		"memo": {}
	}`), &extra))
	e := ReadRequirementsExtra(extra)
	assert.Equal(t, RequirementsExtra{HasSynchronizerID: true}, e, "null still pins the synchronizer")

	e = ReadRequirementsExtra(map[string]interface{}{"synchronizerId": "", "instrumentId": "DSO::1220cc::Amulet"})
	assert.True(t, e.HasSynchronizerID)
	assert.Equal(t, "", e.SynchronizerID)
	assert.Equal(t, InstrumentID{}, e.InstrumentID)

	for _, v := range []interface{}{90.5, float32(90.5), 90, int32(90), int64(90), uint(90), uint32(90), uint64(90), json.Number("90")} {
		got := ReadRequirementsExtra(map[string]interface{}{"executeBeforeSeconds": v}).ExecuteBeforeSeconds
		assert.InDelta(t, 90, got, 0.5, "%T", v)
	}
	assert.Zero(t, ReadRequirementsExtra(map[string]interface{}{"executeBeforeSeconds": json.Number("x")}).ExecuteBeforeSeconds)
	assert.Equal(t, -5.0, ReadRequirementsExtra(map[string]interface{}{"executeBeforeSeconds": -5}).ExecuteBeforeSeconds)
}

func TestInlinePayloadMap(t *testing.T) {
	p := &InlinePayload{
		AssetTransferMethod:  TransferMethod,
		PreparedTransaction:  "H4sI",
		PreparedTxHash:       testHash,
		Signature:            testSig,
		HashingSchemeVersion: HashingSchemeVersionV2,
	}
	m := p.ToMap()
	assert.Equal(t, map[string]interface{}{
		"assetTransferMethod":  TransferMethod,
		"preparedTransaction":  "H4sI",
		"preparedTxHash":       testHash,
		"signature":            testSig,
		"hashingSchemeVersion": HashingSchemeVersionV2,
	}, m)
	back, err := InlinePayloadFromMap(m)
	require.NoError(t, err)
	assert.Equal(t, p, back)

	p.HashingSchemeVersion = ""
	assert.NotContains(t, p.ToMap(), "hashingSchemeVersion")
	wire, err := json.Marshal(p)
	require.NoError(t, err)
	assert.JSONEq(t, `{"assetTransferMethod":"transfer-factory","preparedTransaction":"H4sI","preparedTxHash":"`+testHash+`","signature":"`+testSig+`"}`, string(wire))

	back, err = InlinePayloadFromMap(map[string]interface{}{"preparedTransaction": 5, "signature": nil, "preparedTxHash": "ab"})
	require.NoError(t, err)
	assert.Equal(t, &InlinePayload{PreparedTxHash: "ab"}, back)

	_, err = InlinePayloadFromMap(nil)
	assert.Error(t, err)
}
