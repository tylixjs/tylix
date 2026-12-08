package pages

import (
	"errors"
	"strings"

	"github.com/tylixjs/tylix/go/ordered"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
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
}

type segment struct {
	text  string
	param bool
}

type compiledRoute struct {
	entry    PageEntry
	segments []segment
}

func compileRoutes(pages []PageEntry) []compiledRoute {
	routes := make([]compiledRoute, 0, len(pages))
	for _, entry := range pages {
		var segs []segment
		for _, s := range strings.Split(entry.Route, "/") {
			if name, ok := strings.CutPrefix(s, ":"); ok {
				segs = append(segs, segment{name, true})
			} else {
				segs = append(segs, segment{s, false})
			}
		}
		routes = append(routes, compiledRoute{entry, segs})
	}
	return routes
}

// matchPage is the first page route that matches path (query string
// already removed). Segments are compared raw (still percent-encoded) and
// case-sensitively; a :param takes any non-empty segment.
func matchPage(routes []compiledRoute, path string) (*Match, error) {
	parts := strings.Split(path, "/")
	for _, route := range routes {
		if len(route.segments) != len(parts) {
			continue
		}
		fits := true
		for i, seg := range route.segments {
			if seg.param && parts[i] == "" || !seg.param && seg.text != parts[i] {
				fits = false
				break
			}
		}
		if !fits {
			continue
		}
		props := &ordered.Object{}
		for i, seg := range route.segments {
			if seg.param {
				value, err := DecodeURIComponent(parts[i])
				if err != nil {
					return nil, ErrBadParam
				}
				props.Set(seg.text, value)
			}
		}
		return &Match{Route: route.entry.Route, File: route.entry.File, Props: props}, nil
	}
	return nil, nil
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

// String.prototype.toLowerCase: Unicode default lowercasing, final sigma
// included.
var lower = cases.Lower(language.Und)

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
			parts = append(parts, lower.String(s))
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
