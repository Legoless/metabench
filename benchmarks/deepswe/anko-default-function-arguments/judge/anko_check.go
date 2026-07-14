// metabench deepswe/anko-default-function-arguments behavioral judge.
//
// Copied into the agent's overlaid Anko checkout at grade time and run with
//     go run ./metabench_check
// so its `github.com/mattn/anko/...` imports resolve to the agent's local
// packages (core/core.go, parser/lexer.go, parser/default_args.go). It exercises
// default-argument behavior through the real interpreter — parse + run each
// script — instead of grepping for reference identifiers, then writes
// {completion, duration} to $METABENCH_OUT. completion = passed / total cases.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/mattn/anko/core"
	"github.com/mattn/anko/env"
	"github.com/mattn/anko/parser"
	"github.com/mattn/anko/vm"
)

// valueCase runs a script that must parse cleanly and whose final expression
// evaluates to want (compared via fmt "%v").
type valueCase struct {
	name string
	src  string
	want string
}

// errorCase runs a script whose parse must fail with a message containing
// "invalid default argument declaration" — the contract for invalid default /
// variadic declarations.
type errorCase struct {
	name string
	src  string
}

var valueCases = []valueCase{
	{"trailing-default-omitted", "func f(a, b = 2) { return a + b }\nf(1)", "3"},
	{"all-args-provided", "func f(a, b = 2) { return a + b }\nf(3, 4)", "7"},
	{"default-uses-earlier-param", "func f(a, b = a + 1) { return b }\nf(10)", "11"},
	{"default-uses-outer-var", "x = 5\nfunc f(a, b = x) { return a + b }\nf(1)", "6"},
	{"default-uses-current-outer-var", "x = 5\nfunc f(a = x) { return a }\nx = 9\nf()", "9"},
	{"default-evaluated-each-call", "x = 0\nfunc next() { x = x + 1; return x }\nfunc f(a = next()) { return a }\nf()\nf()", "2"},
	{"two-defaults-partial", "func f(a, b = 1, c = 2) { return a + b + c }\nf(10, 20)", "32"},
	{"two-defaults-none", "func f(a, b = 1, c = 2) { return a + b + c }\nf(10)", "13"},
	{"two-defaults-all", "func f(a, b = 1, c = 2) { return a + b + c }\nf(10, 20, 30)", "60"},
	{"variadic-after-default-empty", "func f(a, b = 2, rest...) { return a + b + len(rest) }\nf(1)", "3"},
	{"variadic-after-default-extras", "func f(a, b = 2, rest...) { return a + b + len(rest) }\nf(1, 5, 9, 9)", "8"},
	{"default-is-a-call", "func base() { return 7 }\nfunc f(a, b = base()) { return a + b }\nf(1)", "8"},
	{"default-uses-two-earlier", "func f(a, b = a + 1, c = a + b) { return c }\nf(2)", "5"},
	{"single-default-omitted", "func f(a = 3) { return a }\nf()", "3"},
	{"normal-fn-unaffected", "func g(a, b) { return a * b }\ng(3, 4)", "12"},
}

var errorCases = []errorCase{
	{"default-then-required", "func f(a = 1, b) { return a + b }\nf(1, 2)"},
	{"variadic-with-default", "func f(a, b... = 2) { return a }\nf(1)"},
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
	outPath := os.Getenv("METABENCH_OUT")
	if outPath == "" {
		fmt.Fprintln(os.Stderr, "METABENCH_OUT env var required")
		os.Exit(2)
	}
	start := time.Now()

	total := len(valueCases) + len(errorCases)
	passed := 0

	for _, c := range valueCases {
		got, err := runScript(c.src)
		if err != nil {
			fmt.Fprintf(os.Stderr, "[judge] FAIL %s: unexpected error: %v\n", c.name, err)
			continue
		}
		actual := fmt.Sprintf("%v", got)
		if actual == c.want {
			passed++
		} else {
			fmt.Fprintf(os.Stderr, "[judge] FAIL %s: want %q got %q\n", c.name, c.want, actual)
		}
	}

	for _, c := range errorCases {
		_, err := runScript(c.src)
		if err != nil && strings.Contains(err.Error(), "invalid default argument declaration") {
			passed++
		} else {
			fmt.Fprintf(os.Stderr, "[judge] FAIL %s: want parse error 'invalid default argument declaration', got %v\n", c.name, err)
		}
	}

	completion := 0.0
	if total > 0 {
		completion = float64(passed) / float64(total)
	}
	payload := struct {
		Duration   float64 `json:"duration"`
		Completion float64 `json:"completion"`
	}{
		Duration:   time.Since(start).Seconds(),
		Completion: completion,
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
