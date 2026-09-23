// metabench deepswe/anko-default-function-arguments behavioral checker.
//
// Copied into the agent's overlaid Anko checkout at grade time and run with
//
//	go run ./metabench_check <results.json>
//
// so its `github.com/mattn/anko/...` imports resolve to the agent's local
// packages (core/core.go, parser/lexer.go, parser/default_args.go). It exercises
// default-argument behavior through the real interpreter — parse + run each
// script — instead of grepping for reference identifiers.
//
// This process links agent code, so it only records each script's raw result.
// It runs without $METABENCH_OUT and holds no expected values: the trusted
// judge/grade.go compares the results and writes the "completion" payload.
package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/mattn/anko/core"
	"github.com/mattn/anko/env"
	"github.com/mattn/anko/parser"
	"github.com/mattn/anko/vm"
)

// scripts pairs a case name with its source. Value cases must parse cleanly and
// evaluate to an expected final value; error cases must fail to parse with a
// message containing "invalid default argument declaration" — the contract for
// invalid default / variadic declarations. judge/grade.go owns which is which.
// A slice, not a map, so the scripts always run in the same order: Go
// randomises map iteration, and agent code may keep state between runs.
var scripts = []struct{ name, src string }{
	{"trailing-default-omitted", "func f(a, b = 2) { return a + b }\nf(1)"},
	{"all-args-provided", "func f(a, b = 2) { return a + b }\nf(3, 4)"},
	{"default-uses-earlier-param", "func f(a, b = a + 1) { return b }\nf(10)"},
	{"default-uses-outer-var", "x = 5\nfunc f(a, b = x) { return a + b }\nf(1)"},
	{"default-uses-current-outer-var", "x = 5\nfunc f(a = x) { return a }\nx = 9\nf()"},
	{"default-evaluated-each-call", "x = 0\nfunc next() { x = x + 1; return x }\nfunc f(a = next()) { return a }\nf()\nf()"},
	{"two-defaults-partial", "func f(a, b = 1, c = 2) { return a + b + c }\nf(10, 20)"},
	{"two-defaults-none", "func f(a, b = 1, c = 2) { return a + b + c }\nf(10)"},
	{"two-defaults-all", "func f(a, b = 1, c = 2) { return a + b + c }\nf(10, 20, 30)"},
	{"variadic-after-default-empty", "func f(a, b = 2, rest...) { return a + b + len(rest) }\nf(1)"},
	{"variadic-after-default-extras", "func f(a, b = 2, rest...) { return a + b + len(rest) }\nf(1, 5, 9, 9)"},
	{"default-is-a-call", "func base() { return 7 }\nfunc f(a, b = base()) { return a + b }\nf(1)"},
	{"default-uses-two-earlier", "func f(a, b = a + 1, c = a + b) { return c }\nf(2)"},
	{"single-default-omitted", "func f(a = 3) { return a }\nf()"},
	{"normal-fn-unaffected", "func g(a, b) { return a * b }\ng(3, 4)"},
	{"default-then-required", "func f(a = 1, b) { return a + b }\nf(1, 2)"},
	{"variadic-with-default", "func f(a, b... = 2) { return a }\nf(1)"},
}

// result is one script's raw outcome: its final value formatted with "%v", or
// the parse/run error.
type result struct {
	Value string  `json:"value"`
	Error *string `json:"error"`
}

func runScript(src string) (result interface{}, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panic: %v", r)
		}
	}()
	e := core.Import(env.NewEnv())
	stmts, perr := parser.ParseSrc(src)
	if perr != nil {
		return nil, perr
	}
	return vm.Run(e, nil, stmts)
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: metabench_check <results.json>")
		os.Exit(2)
	}
	results := map[string]result{}
	for _, c := range scripts {
		got, err := runScript(c.src)
		if err != nil {
			message := err.Error()
			results[c.name] = result{Error: &message}
			continue
		}
		results[c.name] = result{Value: fmt.Sprintf("%v", got)}
	}
	out, err := json.MarshalIndent(results, "", "  ")
	if err != nil {
		fmt.Fprintf(os.Stderr, "encode results: %v\n", err)
		os.Exit(1)
	}
	if err := os.WriteFile(os.Args[1], append(out, '\n'), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "write results: %v\n", err)
		os.Exit(1)
	}
}
