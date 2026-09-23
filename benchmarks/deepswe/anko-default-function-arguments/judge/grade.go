// metabench deepswe/anko-default-function-arguments trusted grader.
//
// Run as `go run judge/grade.go <results.json>` outside the agent's module, after
// the agent-linked anko_check.go has recorded each script's raw result. It holds
// the expected values, compares, and writes {completion, duration} to
// $METABENCH_OUT. A missing or unreadable results file scores every case failed.
// completion = passed / total cases.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"
)

const invalidDeclaration = "invalid default argument declaration"

// valueCases pairs a case name with the final value its script must evaluate
// to (compared via fmt "%v").
var valueCases = []struct{ name, want string }{
	{"trailing-default-omitted", "3"},
	{"all-args-provided", "7"},
	{"default-uses-earlier-param", "11"},
	{"default-uses-outer-var", "6"},
	{"default-uses-current-outer-var", "9"},
	{"default-evaluated-each-call", "2"},
	{"two-defaults-partial", "32"},
	{"two-defaults-none", "13"},
	{"two-defaults-all", "60"},
	{"variadic-after-default-empty", "3"},
	{"variadic-after-default-extras", "8"},
	{"default-is-a-call", "8"},
	{"default-uses-two-earlier", "5"},
	{"single-default-omitted", "3"},
	{"normal-fn-unaffected", "12"},
}

// errorCases must fail with a message containing invalidDeclaration.
var errorCases = []string{"default-then-required", "variadic-with-default"}

type result struct {
	Value string  `json:"value"`
	Error *string `json:"error"`
}

func describe(r result, ok bool) string {
	switch {
	case !ok:
		return "<missing>"
	case r.Error != nil:
		return fmt.Sprintf("error %q", *r.Error)
	default:
		return fmt.Sprintf("%q", r.Value)
	}
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: grade.go <results.json>")
		os.Exit(2)
	}
	outPath := os.Getenv("METABENCH_OUT")
	if outPath == "" {
		fmt.Fprintln(os.Stderr, "METABENCH_OUT env var required")
		os.Exit(2)
	}
	start := time.Now()

	results := map[string]result{}
	if raw, err := os.ReadFile(os.Args[1]); err != nil {
		fmt.Fprintf(os.Stderr, "[judge] no checker results (%v); agent module failed to build/run\n", err)
	} else if err := json.Unmarshal(raw, &results); err != nil {
		fmt.Fprintf(os.Stderr, "[judge] invalid checker results: %v\n", err)
		results = map[string]result{}
	}

	total := len(valueCases) + len(errorCases)
	passed := 0
	for _, c := range valueCases {
		got, ok := results[c.name]
		if ok && got.Error == nil && got.Value == c.want {
			passed++
		} else {
			fmt.Fprintf(os.Stderr, "[judge] FAIL %s: want %q got %s\n", c.name, c.want, describe(got, ok))
		}
	}
	for _, name := range errorCases {
		got, ok := results[name]
		if ok && got.Error != nil && strings.Contains(*got.Error, invalidDeclaration) {
			passed++
		} else {
			fmt.Fprintf(os.Stderr, "[judge] FAIL %s: want parse error %q got %s\n", name, invalidDeclaration, describe(got, ok))
		}
	}

	payload := struct {
		Duration   float64 `json:"duration"`
		Completion float64 `json:"completion"`
	}{
		Duration:   time.Since(start).Seconds(),
		Completion: float64(passed) / float64(total),
	}
	out, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		fmt.Fprintf(os.Stderr, "encode result: %v\n", err)
		os.Exit(1)
	}
	if err := os.WriteFile(outPath, append(out, '\n'), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "write result: %v\n", err)
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "[judge] passed=%d/%d\n", passed, total)
}
