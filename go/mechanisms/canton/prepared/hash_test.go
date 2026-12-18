package prepared

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// vectorFile is a set of prepared transactions with the hash HashV2 must give
// for each, or a part of the error it must refuse it with. JSHash is the JS
// hasher's hash where it differs.
type vectorFile struct {
	Vectors []struct {
		Name   string `json:"name"`
		Note   string `json:"note"`
		File   string `json:"file"`
		B64    string `json:"b64"`
		Hash   string `json:"hash"`
		JSHash string `json:"jsHash"`
		Error  string `json:"error"`
	} `json:"vectors"`
}

func readVectors(t testing.TB, file string) vectorFile {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", file))
	require.NoError(t, err)
	var v vectorFile
	require.NoError(t, json.Unmarshal(b, &v))
	require.NotEmpty(t, v.Vectors)
	return v
}

func readFixture(t testing.TB, file string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", file))
	require.NoError(t, err)
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(b)))
	require.NoError(t, err)
	return raw
}

func hashHex(t testing.TB, raw []byte) (string, error) {
	t.Helper()
	p, err := Decode(raw)
	if err != nil {
		return "", err
	}
	h, err := p.HashV2()
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(h[:]), nil
}

// Four MainNet transfers, hashed by the JS hasher.
func TestHashV2Fixtures(t *testing.T) {
	set := readVectors(t, "fixtures.json")
	require.Len(t, set.Vectors, 4)
	for _, v := range set.Vectors {
		t.Run(v.File, func(t *testing.T) {
			got, err := hashHex(t, readFixture(t, v.File))
			require.NoError(t, err)
			require.Equal(t, v.Hash, got)
		})
	}
}

// Transactions encoded with protobuf-ts, the decoder of the JS hasher, cover
// every value kind and node type, the protobuf merge rules (written as
// concatenated encodings), unknown fields and the fields V2 does not hash.
// Two of them diverge from the JS hasher on purpose:
//   - int64-big: the JS hasher reads an Int64 through parseInt, a float64, so
//     a value beyond 2^53 loses precision and 2^63-1 wraps to -2^63. Go hashes
//     it exactly, as Canton's Python example does.
//   - value-depth-65: the JS hasher has no depth limit; Go refuses a value
//     nested deeper than 64 levels.
func TestHashV2Synthetic(t *testing.T) {
	for _, v := range readVectors(t, "synthetic.json").Vectors {
		t.Run(v.Name, func(t *testing.T) {
			raw, err := base64.StdEncoding.DecodeString(v.B64)
			require.NoError(t, err)
			got, err := hashHex(t, raw)
			if v.Error != "" {
				require.ErrorContains(t, err, v.Error)
				return
			}
			require.NoError(t, err)
			require.Equal(t, v.Hash, got, v.Note)
			if v.JSHash != "" {
				require.NotEqual(t, v.JSHash, got)
			}
		})
	}
}
