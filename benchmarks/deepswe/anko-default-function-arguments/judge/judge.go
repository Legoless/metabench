package main

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"strings"
	"time"
)

type responses struct {
	Files                    map[string]string `json:"files"`
	Missing                  []string          `json:"missing"`
	WorkspaceHistoryStripped bool              `json:"workspace_history_stripped"`
}

type failure struct {
	Name     string `json:"name"`
	Message  string `json:"message"`
	Expected string `json:"expected,omitempty"`
	Actual   string `json:"actual,omitempty"`
}

type result struct {
	Passed          int       `json:"passed"`
	Failed          int       `json:"failed"`
	Total           int       `json:"total"`
	Failures        []failure `json:"failures"`
	DurationSeconds float64   `json:"duration_seconds"`
	Completion      int       `json:"completion"`
	Score           int       `json:"score"`
	ScoreLabel      string    `json:"score_label"`
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: judge.go <responses.json>")
		os.Exit(2)
	}
	outPath := os.Getenv("METABENCH_OUT")
	if outPath == "" {
		fmt.Fprintln(os.Stderr, "METABENCH_OUT env var required")
		os.Exit(2)
	}

	start := time.Now()
	data, err := os.ReadFile(os.Args[1])
	if err != nil {
		fmt.Fprintf(os.Stderr, "read responses: %v\n", err)
		os.Exit(1)
	}
	var r responses
	if err := json.Unmarshal(data, &r); err != nil {
		fmt.Fprintf(os.Stderr, "parse responses: %v\n", err)
		os.Exit(1)
	}

	missing := map[string]bool{}
	for _, rel := range r.Missing {
		missing[rel] = true
	}
	failures := []failure{}
	require := func(name string, ok bool, message string, expected ...string) {
		if ok {
			return
		}
		item := failure{Name: name, Message: message}
		if len(expected) > 0 {
			item.Expected = expected[0]
		}
		if len(expected) > 1 {
			item.Actual = expected[1]
		}
		failures = append(failures, item)
	}

	core := r.Files["core/core.go"]
	lexer := r.Files["parser/lexer.go"]
	defaultArgs := r.Files["parser/default_args.go"]

	require("workspace-history-stripped", r.WorkspaceHistoryStripped, "workspace still contains .git history")
	require("default-args-file", !missing["parser/default_args.go"] && defaultArgs != "", "parser/default_args.go is missing")
	require(
		"parse-src-hook",
		strings.Contains(core, "parser.ParseSrc(string(body))") && !strings.Contains(core, "scanner.Init(string(body))"),
		"core.Import should parse module source through parser.ParseSrc",
		"parser.ParseSrc(string(body))",
	)
	require(
		"lexer-rewrite-hook",
		strings.Contains(lexer, "rewriteDefaultArgumentFunctions(string(s.src))") &&
			strings.Contains(lexer, "func ParseSrc(src string) (ast.Stmt, error)"),
		"parser/lexer.go should expose ParseSrc and run the default-argument rewrite",
	)
	for _, token := range []string{
		"func rewriteDefaultArgumentFunctions",
		"func parseDefaultArgumentParams",
		"func buildDefaultArgumentPrologue",
		"__anko_default_args_",
		"invalid default argument declaration",
	} {
		require(
			"default-args-"+token,
			strings.Contains(defaultArgs, token),
			fmt.Sprintf("parser/default_args.go does not contain required token %q", token),
			token,
		)
	}

	passed := 0
	if len(failures) == 0 {
		passed = 1
	}
	duration := math.Round(time.Since(start).Seconds()*1_000_000) / 1_000_000
	payload := result{
		Passed:          passed,
		Failed:          len(failures),
		Total:           1,
		Failures:        failures,
		DurationSeconds: duration,
		Completion:      passed * 100,
		Score:           passed * 100,
		ScoreLabel:      "deepswe_static_contract",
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
}
