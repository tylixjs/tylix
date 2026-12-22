package pages

import (
	"errors"
	"strings"

	"go.tylix.dev/internal/jsstr"
	"go.tylix.dev/ordered"
	"go.tylix.dev/router"
)

// ErrBadParam is returned when a route matched but one of its params has a
// bad % escape: 400.
var ErrBadParam = errors.New("pages: bad escape in a route param")

// Match is a request path that matched a page route.
type Match struct {
	Route string
	File  string
	// Props are the route params, percent-decoded, in route order.
	Props *ordered.Object
	// Permissions is the page's `permissions` block: checked on client
	// navigation when the app has roles and permissions (GuardCheck).
	Permissions []string
	// Prerendered is the page as `tylix build` rendered it
	// (contract/pages/README.md, "Prerendered pages"); empty when it is
	// rendered per request.
	Prerendered []Prerendered
}

// compiledRoutes are the page routes, matched by the router package
// (contract/router): the earliest route that fits wins, segments compared
// raw and case-sensitively, a :param takes any non-empty segment.
type compiledRoutes struct {
	router  *router.Router
	entries []PageEntry
}

func compileRoutes(pages []PageEntry) compiledRoutes {
	// A route the contract calls an error (a bundle tylix build didn't
	// write) is left out rather than refusing the whole bundle.
	routes := make([]router.Route, len(pages))
	for i := range pages {
		routes[i] = router.Route{Path: &pages[i].Route}
	}
	bad := map[int]bool{}
	for _, p := range router.Validate(routes) {
		if p.Severity == router.SeverityError {
			bad[p.Index] = true
		}
	}
	var entries []PageEntry
	var patterns []string
	for i, page := range pages {
		if !bad[i] {
			entries = append(entries, page)
			patterns = append(patterns, page.Route)
		}
	}
	r, err := router.New(patterns...)
	if err != nil {
		r, _ = router.New()
		entries = nil
	}
	return compiledRoutes{r, entries}
}

// matchPage is the first page route that matches path (query string
// already removed), with its params percent-decoded; ErrBadParam for a bad
// escape.
func matchPage(routes compiledRoutes, path string) (*Match, error) {
	m := routes.router.Find(path)
	if m == nil {
		return nil, nil
	}
	if m.BadEscape {
		return nil, ErrBadParam
	}
	entry := routes.entries[m.Index]
	props := &ordered.Object{}
	for _, p := range m.Params {
		props.Set(p.Name, p.Value)
	}
	return &Match{Route: entry.Route, File: entry.File, Props: props, Permissions: entry.Permissions, Prerendered: entry.Prerendered}, nil
}

type compiledNotFound struct {
	segments []string
	file     string
}

func compileNotFound(entries []NotFoundEntry) []compiledNotFound {
	out := make([]compiledNotFound, 0, len(entries))
	for _, e := range entries {
		var segs []string
		for _, s := range strings.Split(e.Prefix, "/") {
			if s != "" {
				segs = append(segs, s)
			}
		}
		out = append(out, compiledNotFound{segs, e.File})
	}
	return out
}

// pickNotFound is the closest _not-found page for a path (pickNotFound in
// packages/cli/src/server/pageSources.js): decoded, lowercased, the entry
// with the most matching prefix segments; the earlier one on a tie.
func pickNotFound(entries []compiledNotFound, path string) (string, bool) {
	decoded, err := DecodeURIComponent(path)
	if err != nil {
		return "", false
	}
	var parts []string
	for _, s := range strings.Split(decoded, "/") {
		if s != "" {
			parts = append(parts, jsstr.Lower(s))
		}
	}
	var best *compiledNotFound
	for i := range entries {
		entry := &entries[i]
		if len(entry.segments) > len(parts) {
			continue
		}
		fits := true
		for j, seg := range entry.segments {
			if !strings.HasPrefix(seg, ":") && seg != parts[j] {
				fits = false
				break
			}
		}
		if fits && (best == nil || len(entry.segments) > len(best.segments)) {
			best = entry
		}
	}
	if best == nil {
		return "", false
	}
	return best.file, true
}
