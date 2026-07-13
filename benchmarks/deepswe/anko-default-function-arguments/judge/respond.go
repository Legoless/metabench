package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

type response struct {
	Files                    map[string]string `json:"files"`
	Missing                  []string          `json:"missing"`
	WorkspaceHistoryStripped bool              `json:"workspace_history_stripped"`
}

func main() {
	workspace := os.Getenv("METABENCH_WORKSPACE")
	if workspace == "" {
		workspace = "/workspace"
	}
	outPath := os.Getenv("METABENCH_OUT")
	if outPath == "" {
		fmt.Fprintln(os.Stderr, "METABENCH_OUT env var required")
		os.Exit(2)
	}

	payload := response{
		Files:                    map[string]string{},
		Missing:                  []string{},
		WorkspaceHistoryStripped: !exists(filepath.Join(workspace, ".git")),
	}
	for _, rel := range os.Args[1:] {
		if rel == "--" {
			continue
		}
		data, err := os.ReadFile(filepath.Join(workspace, rel))
		if err != nil {
			payload.Missing = append(payload.Missing, rel)
			continue
		}
		payload.Files[rel] = string(data)
	}

	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		fmt.Fprintf(os.Stderr, "encode response: %v\n", err)
		os.Exit(1)
	}
	if err := os.WriteFile(outPath, append(data, '\n'), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "write response: %v\n", err)
		os.Exit(1)
	}
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
