package conformance

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"testing"
)

// These tests modify isolated source copies, not expected results or production
// modes. Each mutant must fail exactly the case IDs pinned by v1.2.0.
func TestMutationDetection(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	toolchain := exec.Command("go", "env", "GOROOT")
	toolchain.Dir = root
	goRoot, err := toolchain.Output()
	if err != nil {
		t.Fatalf("locate Go toolchain: %v", err)
	}
	missingKeyFailures := []string{"no-key-record", "rollback-v5-cold-no-floor", "rollback-v5-warm-no-floor", "stripped-record-with-valid-4524-proof"}
	tests := []struct {
		name     string
		edits    [][2]string
		failures []string
	}{
		{"collapse-rollback", [][2]string{{
			"\treturn r\n}",
			"\tif r.Rollback == \"not-checked-cold-floor\" { r.Rollback = \"checked\"; r.RollbackReason = nil }\n\treturn r\n}",
		}}, []string{"valid-v7-cold-dns-floor", "rollback-v5-cold-min-lowered", "complete-absent-excluded-cold", "rollback-cold-then-warm"}},
		{"missing-key-as-min0", [][2]string{
			{"record, ok := discoverKey(input.DNS, kid)", "record, ok := discoverKey(input.DNS, kid)\n missingKey := !ok"},
			{"return finish(\"not-checked\", \"no-key-record\", \"\")", "record = keyRecord{algorithm: alg}"},
			{"if !verifySignature(alg, pub, sig, message)", "if !missingKey && !verifySignature(alg, pub, sig, message)"},
		}, missingKeyFailures},
		{"unverified-record-accuses", [][2]string{{
			"return finish(\"not-checked\", \"no-key-record\", \"\")",
			"return finish(\"refused-rollback\", \"below-dns-min\", \"\")",
		}}, missingKeyFailures},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			temp := t.TempDir()
			for _, name := range []string{"go.mod", "go.sum", "main.go", "internal/manifest/json.go", "internal/manifest/verify.go", "internal/conformance/suite.go"} {
				data, err := os.ReadFile(filepath.Join(root, name))
				if err != nil {
					t.Fatal(err)
				}
				if name == "internal/manifest/verify.go" {
					source := strings.ReplaceAll(string(data), "\r\n", "\n")
					for _, edit := range tt.edits {
						if strings.Count(source, edit[0]) != 1 {
							t.Fatalf("mutation anchor must occur once: %q", edit[0])
						}
						source = strings.Replace(source, edit[0], edit[1], 1)
					}
					data = []byte(source)
				}
				path := filepath.Join(temp, name)
				if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			binary := "go"
			if runtime.GOOS == "windows" {
				binary += ".exe"
			}
			cmd := exec.Command(filepath.Join(strings.TrimSpace(string(goRoot)), "bin", binary), "run", ".", "-vectors", filepath.Join(root, "testdata", "manifest-vectors.json"))
			cmd.Dir = temp
			cmd.Env = append(os.Environ(), "GOPROXY=off", "GOSUMDB=off", "GOTOOLCHAIN=local", "GOWORK=off")
			output, err := cmd.CombinedOutput()
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 1 {
				t.Fatalf("mutant must exit 1: %v\n%s", err, output)
			}
			var failures []string
			for line := range strings.SplitSeq(string(output), "\n") {
				if strings.HasPrefix(line, "FAIL ") {
					id, _, _ := strings.Cut(strings.TrimPrefix(line, "FAIL "), ":")
					failures = append(failures, id)
				}
			}
			sort.Strings(failures)
			want := append([]string(nil), tt.failures...)
			sort.Strings(want)
			if !reflect.DeepEqual(failures, want) {
				t.Fatalf("failure IDs: got %v, want %v\n%s", failures, want, output)
			}
			if !strings.Contains(string(output), "Go: 35/39 vectors pass") {
				t.Fatalf("incomplete mutant run:\n%s", output)
			}
		})
	}
}
