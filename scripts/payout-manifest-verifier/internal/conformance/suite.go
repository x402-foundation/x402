// Package conformance runs the published manifest vectors without changing them.
package conformance

import (
	"encoding/json"
	"fmt"
	"reflect"

	"github.com/x402-foundation/x402/scripts/payout-manifest-verifier/internal/manifest"
)

// Suite is the language-neutral fixture format published with the proposal.
type Suite struct {
	Release       string   `json:"release"`
	SchemaVersion int      `json:"schema_version"`
	Vectors       []Vector `json:"vectors"`
}

// Vector describes either one check or a sequence sharing client state.
type Vector struct {
	ID       string    `json:"id"`
	Input    *Input    `json:"input"`
	Expected *Expected `json:"expected"`
}

// Input embeds one verification input and optionally a stateful sequence.
type Input struct {
	manifest.Input
	Steps []manifest.Input `json:"steps"`
}

// Expected includes the final verdict and, for sequences, each intermediate verdict.
type Expected struct {
	manifest.Result
	Steps []Step `json:"steps"`
}

// Step pins both the verdict and the state returned after a sequence step.
type Step struct {
	manifest.Result
	ClientAfter *manifest.State `json:"client_after"`
}

// CaseResult records a mismatch without preventing later vectors from running.
type CaseResult struct {
	ID    string
	Error error
}

// Decode rejects empty or incomplete suites instead of reporting a vacuous pass.
func Decode(data []byte) (Suite, error) {
	var suite Suite
	if err := json.Unmarshal(data, &suite); err != nil {
		return Suite{}, fmt.Errorf("decode vectors: %w", err)
	}
	if suite.SchemaVersion != 2 || suite.Release == "" || len(suite.Vectors) == 0 {
		return Suite{}, fmt.Errorf("expected a nonempty version-2 vector suite with a release")
	}
	seen := make(map[string]bool)
	for _, vector := range suite.Vectors {
		if vector.ID == "" || seen[vector.ID] {
			return Suite{}, fmt.Errorf("empty or duplicate vector ID %q", vector.ID)
		}
		seen[vector.ID] = true
		if vector.Input == nil || vector.Expected == nil {
			return Suite{}, fmt.Errorf("%s: missing input or expected result", vector.ID)
		}
		if !validExpected(vector.Expected.Result) {
			return Suite{}, fmt.Errorf("%s: incomplete expected result", vector.ID)
		}
		if len(vector.Input.Steps) != len(vector.Expected.Steps) {
			return Suite{}, fmt.Errorf("%s: input and expected step counts differ", vector.ID)
		}
		for _, step := range vector.Expected.Steps {
			if step.ClientAfter == nil || !validExpected(step.Result) {
				return Suite{}, fmt.Errorf("%s: incomplete expected step", vector.ID)
			}
		}
	}
	return suite, nil
}

func validExpected(result manifest.Result) bool {
	return result.Outcome != "" && result.Binding != "" && result.Rollback != ""
}

// Run checks every vector, including every state transition in multi-step cases.
func Run(suite Suite) []CaseResult {
	results := make([]CaseResult, 0, len(suite.Vectors))
	for _, vector := range suite.Vectors {
		results = append(results, CaseResult{ID: vector.ID, Error: check(vector)})
	}
	return results
}

func check(vector Vector) error {
	if len(vector.Input.Steps) == 0 {
		got, _, err := manifest.Verify(vector.Input.Input)
		if err != nil {
			return err
		}
		return compare(got, vector.Expected.Result)
	}
	state := vector.Input.Client
	var got manifest.Result
	for i, step := range vector.Input.Steps {
		step.Client = state
		var err error
		got, state, err = manifest.Verify(step)
		if err != nil {
			return fmt.Errorf("step %d: %w", i+1, err)
		}
		if err := compare(got, vector.Expected.Steps[i].Result); err != nil {
			return fmt.Errorf("step %d: %w", i+1, err)
		}
		if !reflect.DeepEqual(state, *vector.Expected.Steps[i].ClientAfter) {
			return fmt.Errorf("step %d: client state differs", i+1)
		}
	}
	return compare(got, vector.Expected.Result)
}

func compare(got, want manifest.Result) error {
	if reflect.DeepEqual(got, want) {
		return nil
	}
	actual, err := json.Marshal(got)
	if err != nil {
		return fmt.Errorf("encode actual result: %w", err)
	}
	expected, err := json.Marshal(want)
	if err != nil {
		return fmt.Errorf("encode expected result: %w", err)
	}
	return fmt.Errorf("got %s; want %s", actual, expected)
}
