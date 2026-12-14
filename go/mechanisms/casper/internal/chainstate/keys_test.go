package chainstate

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"math/big"
	"testing"

	"golang.org/x/crypto/blake2b"
)

func tagged(tag byte, fill byte) [33]byte {
	var k [33]byte
	k[0] = tag
	for i := 1; i < 33; i++ {
		k[i] = fill
	}
	return k
}

func hashHex(parts ...[]byte) string {
	sum := blake2b.Sum256(bytes.Join(parts, nil))
	return hex.EncodeToString(sum[:])
}

func TestPermit2NonceKey(t *testing.T) {
	owner := tagged(0x00, 0x55)

	maxU256 := new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 256), big.NewInt(1))
	cases := []struct {
		name  string
		nonce *big.Int
		tail  []byte
	}{
		{"seven", big.NewInt(7), []byte{0x01, 0x07}},
		{"zero", big.NewInt(0), []byte{0x00}},
		{"max", maxU256, append([]byte{0x20}, bytes.Repeat([]byte{0xff}, 32)...)},
		{"256", big.NewInt(256), []byte{0x02, 0x00, 0x01}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			want := hashHex(owner[:], tc.tail)
			if got := Permit2NonceKey(owner, tc.nonce); got != want {
				t.Fatalf("got %s want %s", got, want)
			}
		})
	}
}

func TestCEP18AllowanceKey(t *testing.T) {
	owner := tagged(0x00, 0x55)
	spender := tagged(0x01, 0x33)
	want := hashHex(owner[:], spender[:])
	if got := CEP18AllowanceKey(owner, spender); got != want {
		t.Fatalf("got %s want %s", got, want)
	}
	if CEP18AllowanceKey(spender, owner) == want {
		t.Fatal("allowance key must be order dependent")
	}
}

func TestCEP18BalanceKey(t *testing.T) {
	owner := tagged(0x00, 0x55)
	want := base64.StdEncoding.EncodeToString(owner[:])
	if got := CEP18BalanceKey(owner); got != want {
		t.Fatalf("got %s want %s", got, want)
	}
}

// The Permit2 field path [pauseable=5, is_paused=1] packs into the u32 0x51;
// pinned against the deployed testnet contract.
func TestPermit2PausedKey(t *testing.T) {
	want := hashHex([]byte{0x00, 0x00, 0x00, 0x51})
	if Permit2PausedKey != want {
		t.Fatalf("got %s want %s", Permit2PausedKey, want)
	}
	if Permit2PausedKey != "7cf4913318105bb26c19f067fd182d54163a90919ed05236f8f26f359521567b" {
		t.Fatalf("Permit2PausedKey changed: %s", Permit2PausedKey)
	}
}
