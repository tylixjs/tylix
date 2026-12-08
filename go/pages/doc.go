// Package pages serves a Tylix page bundle: the pages `tylix build`
// compiled into .tylix/pages (format: contract/pages/README.md), and the
// app's public/ files. It is the Go side of tylix-pages (Rust) and of
// `tylix start` (Node); contract/http checks all three byte for byte.
//
//   - Bundle: the manifest, page routes, not-found and error pages, and the
//     pages themselves with their props written into the slot.
//   - Assets: public/ and the package folders under /_tylix/.
//   - Pack: one file holding both, compressed, for a release binary to
//     embed (//go:embed). Pages are nearly identical (each carries the
//     runtime and every component), so each is compressed against the
//     largest one as a zstd dictionary, and a page is still read on its
//     own. The format is tylix-pages', so either backend reads the other's
//     packs.
//
// A bundle is read from a folder (FromDir) or from a pack (FromPack); both
// give the same bytes.
package pages
