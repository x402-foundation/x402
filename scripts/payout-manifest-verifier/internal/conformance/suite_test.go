package conformance

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func fixture(t *testing.T) []byte {
	t.Helper()
	data, err := os.ReadFile("../../testdata/manifest-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestPublishedVectors(t *testing.T) {
	data := fixture(t)
	digest := sha256.Sum256(data)
	if hex.EncodeToString(digest[:]) != "5c2c1abab07f094598c192a615d62f7f7f06ec78472e90d0c42bc327a4d60aec" {
		t.Fatal("published vector bytes changed")
	}
	suite, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	if suite.Release != "1.2.0" || len(suite.Vectors) != 39 {
		t.Fatalf("unexpected suite: release=%s count=%d", suite.Release, len(suite.Vectors))
	}
	for _, result := range Run(suite) {
		t.Run(result.ID, func(t *testing.T) {
			if result.Error != nil {
				t.Fatal(result.Error)
			}
		})
	}
}

func TestDecodeRejectsIncompleteSuites(t *testing.T) {
	for _, data := range []string{``, `null`, `{}`, `{"schema_version":2,"release":"1.2.0","vectors":[]}`} {
		if _, err := Decode([]byte(data)); err == nil {
			t.Errorf("accepted %s", data)
		}
	}
	for _, tt := range []struct {
		name   string
		change func(*Suite)
	}{
		{"missing input", func(s *Suite) { s.Vectors[0].Input = nil }},
		{"missing expected", func(s *Suite) { s.Vectors[0].Expected = nil }},
		{"missing binding", func(s *Suite) { s.Vectors[0].Expected.Binding = "" }},
		{"duplicate id", func(s *Suite) { s.Vectors[1].ID = s.Vectors[0].ID }},
		{"empty id", func(s *Suite) { s.Vectors[0].ID = "" }},
		{"missing step", func(s *Suite) { s.Vectors[37].Expected.Steps = s.Vectors[37].Expected.Steps[:2] }},
		{"missing state", func(s *Suite) { s.Vectors[37].Expected.Steps[0].ClientAfter = nil }},
	} {
		t.Run(tt.name, func(t *testing.T) {
			suite, err := Decode(fixture(t))
			if err != nil {
				t.Fatal(err)
			}
			tt.change(&suite)
			data, err := json.Marshal(suite)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := Decode(data); err == nil {
				t.Fatal("accepted incomplete suite")
			}
		})
	}
}

func TestChecksEveryResultFieldAndState(t *testing.T) {
	for _, field := range []string{"Outcome", "Reason", "Freshness", "Binding", "Rollback", "RollbackReason", "state", "step", "final", "caller", "step caller"} {
		t.Run(field, func(t *testing.T) {
			suite, err := Decode(fixture(t))
			if err != nil {
				t.Fatal(err)
			}
			v := suite.Vectors[0]
			bad := "incorrect"
			switch field {
			case "Outcome":
				v.Expected.Outcome = bad
			case "Reason":
				v.Expected.Reason = &bad
			case "Freshness":
				v.Expected.Freshness = &bad
			case "Binding":
				v.Expected.Binding = "mismatch"
			case "Rollback":
				v.Expected.Rollback = bad
			case "RollbackReason":
				v.Expected.RollbackReason = &bad
			case "state":
				v = suite.Vectors[37]
				*v.Expected.Steps[0].ClientAfter.HighestSeen = 0
			case "step":
				v = suite.Vectors[37]
				v.Expected.Steps[1].Outcome = bad
			case "final":
				v = suite.Vectors[37]
				v.Expected.Outcome = bad
			case "caller":
				v.Input.Request.Resource = "/relative"
			case "step caller":
				v = suite.Vectors[37]
				v.Input.Steps[0].Request.Resource = "/relative"
			}
			if err := check(v); err == nil {
				t.Fatal("mismatch was not detected")
			}
		})
	}
}

func TestRunContinuesAfterFailure(t *testing.T) {
	suite, err := Decode(fixture(t))
	if err != nil {
		t.Fatal(err)
	}
	suite.Vectors[0].Expected.Outcome = "wrong"
	results := Run(suite)
	if len(results) != 39 || results[0].Error == nil || results[38].Error != nil {
		t.Fatal("runner stopped early or lost results")
	}
	if !strings.Contains(results[0].Error.Error(), "want") {
		t.Fatal("missing mismatch details")
	}
}
