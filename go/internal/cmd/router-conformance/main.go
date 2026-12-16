// Command router-conformance prints Go's answers to
// contract/router/vectors.json, for contract/router/run.mjs:
//
//	router-conformance <vectors.json>
package main

import (
	"encoding/json"
	"fmt"
	"os"

	"go.tylix.dev/internal/routerconformance"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: router-conformance <vectors.json>")
		os.Exit(2)
	}
	data, err := os.ReadFile(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	answers, err := routerconformance.Answers(data)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := json.NewEncoder(os.Stdout).Encode(answers); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
