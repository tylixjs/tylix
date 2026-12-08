// Command tylix-pack packs an app's page bundle and public/ files into one
// file, for a Go binary to embed (//go:embed) and serve with
// tylix.App.Pack. The format is tylix-pages', so a Rust binary reads it
// too.
//
//	go run github.com/tylixjs/tylix/go/cmd/tylix-pack <app dir> <out file> [--empty]
//
// --empty writes a pack with nothing in it, for development builds
// (`tylix dev` serves the pages from Node).
package main

import (
	"fmt"
	"os"
	"time"

	"github.com/tylixjs/tylix/go/pages"
)

func main() {
	var positional []string
	var options pages.PackOptions
	for _, a := range os.Args[1:] {
		if a == "--empty" {
			options.Empty = true
		} else {
			positional = append(positional, a)
		}
	}
	if len(positional) != 2 {
		fmt.Fprintln(os.Stderr, "usage: tylix-pack <app dir> <out file> [--empty]")
		os.Exit(2)
	}
	started := time.Now()
	summary, err := pages.WritePack(positional[0], positional[1], options)
	if err != nil {
		fmt.Fprintln(os.Stderr, "✘ Could not pack the app:", err)
		os.Exit(1)
	}
	fmt.Printf("Packed %d page(s) and %d file(s): %d KB from %d KB in %.1fs\n",
		summary.Pages, summary.Files-summary.Pages, summary.PackedBytes/1024, summary.RawBytes/1024, time.Since(started).Seconds())
}
