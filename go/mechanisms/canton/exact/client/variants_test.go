package client

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

// variant returns an edited CC fixture from testdata/variants.json.
func variant(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "variants.json"))
	require.NoError(t, err)
	var variants map[string]struct {
		GzipB64 string `json:"gzipB64"`
	}
	require.NoError(t, json.Unmarshal(b, &variants))
	v, ok := variants[name]
	require.True(t, ok, name)
	gz, err := base64.StdEncoding.DecodeString(v.GzipB64)
	require.NoError(t, err)
	r, err := gzip.NewReader(bytes.NewReader(gz))
	require.NoError(t, err)
	raw, err := io.ReadAll(r)
	require.NoError(t, err)
	return raw
}
