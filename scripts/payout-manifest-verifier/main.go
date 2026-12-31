// Command payout-manifest-verifier checks a published conformance-vector file.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/x402-foundation/x402/scripts/payout-manifest-verifier/internal/conformance"
)

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }

func run(args []string, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("payout-manifest-verifier", flag.ContinueOnError)
	flags.SetOutput(stderr)
	path := flags.String("vectors", "testdata/manifest-vectors.json", "path to the published vector JSON")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	if flags.NArg() != 0 {
		fmt.Fprintln(stderr, "unexpected positional arguments")
		return 2
	}
	data, err := os.ReadFile(*path)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	suite, err := conformance.Decode(data)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	passed := 0
	for _, result := range conformance.Run(suite) {
		if result.Error != nil {
			fmt.Fprintf(stdout, "FAIL %s: %v\n", result.ID, result.Error)
		} else {
			passed++
			fmt.Fprintf(stdout, "PASS %s\n", result.ID)
		}
	}
	fmt.Fprintf(stdout, "Go: %d/%d vectors pass (release %s)\n", passed, len(suite.Vectors), suite.Release)
	if passed != len(suite.Vectors) {
		return 1
	}
	return 0
}
