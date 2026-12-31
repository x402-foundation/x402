package prepared

import (
	"encoding/base64"
	"testing"

	"github.com/stretchr/testify/require"
)

// Decode and HashV2 never panic, and a decoded transaction keeps its model and
// its hash through its canonical encoding.
func FuzzDecode(f *testing.F) {
	for _, v := range readVectors(f, "fixtures.json").Vectors {
		f.Add(readFixture(f, v.File))
	}
	for _, v := range readVectors(f, "synthetic.json").Vectors {
		raw, err := base64.StdEncoding.DecodeString(v.B64)
		require.NoError(f, err)
		f.Add(raw)
	}
	f.Fuzz(func(t *testing.T, raw []byte) {
		p, err := Decode(raw)
		if err != nil {
			return
		}
		again, err := Decode(encode(p))
		require.NoError(t, err)
		require.Equal(t, p, again)
		h1, err1 := p.HashV2()
		h2, err2 := again.HashV2()
		require.Equal(t, err1, err2)
		require.Equal(t, h1, h2)
	})
}
