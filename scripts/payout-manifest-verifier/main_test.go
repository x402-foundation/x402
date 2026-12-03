package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRun(t *testing.T) {
	for _, tt := range []struct {
		name   string
		args   []string
		code   int
		output string
	}{
		{"published suite", nil, 0, "Go: 39/39 vectors pass (release 1.2.0)"},
		{"help", []string{"-help"}, 0, ""},
		{"missing file", []string{"-vectors", "does-not-exist.json"}, 2, ""},
		{"unknown flag", []string{"-unknown"}, 2, ""},
		{"positional argument", []string{"extra"}, 2, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var out, stderr bytes.Buffer
			if code := run(tt.args, &out, &stderr); code != tt.code {
				t.Fatalf("exit %d, want %d: %s", code, tt.code, stderr.String())
			}
			if tt.code != 0 && stderr.Len() == 0 {
				t.Fatal("missing diagnostic")
			}
			if tt.output != "" && !strings.Contains(out.String(), tt.output) {
				t.Fatalf("missing summary: %s", out.String())
			}
		})
	}
}

func TestRunFailureAndInvalidSuite(t *testing.T) {
	data, err := os.ReadFile("testdata/manifest-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		name, body string
		code       int
	}{
		{"invalid", `{}`, 2},
		{"mismatch", strings.Replace(string(data), `"outcome": "verified"`, `"outcome": "incorrect"`, 1), 1},
	} {
		t.Run(tt.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "vectors.json")
			if err := os.WriteFile(path, []byte(tt.body), 0600); err != nil {
				t.Fatal(err)
			}
			var out, stderr bytes.Buffer
			if code := run([]string{"-vectors", path}, &out, &stderr); code != tt.code {
				t.Fatalf("exit=%d, want=%d, stdout=%s stderr=%s", code, tt.code, &out, &stderr)
			}
		})
	}
}
