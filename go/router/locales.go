package router

import "strings"

// Locale-prefixed page routes (contract/router/README.md, "Locale
// prefixes"): /fr/about is the page /about in fr.

// LocalePrefix is the locales URLs may start with. All gives the default
// locale a prefix too (/en/about); otherwise it has none (/about).
type LocalePrefix struct {
	Locales []string `json:"locales"`
	Default string   `json:"default"`
	Mode    string   `json:"mode"` // "except-default" or "all"
}

// Split gives the locale and the rest of the path when its first segment
// is one of the locales (exactly); "/fr" and "/fr/" give "/".
func (s *LocalePrefix) Split(rawPath string) (locale, rest string, ok bool) {
	if s == nil || !strings.HasPrefix(rawPath, "/") {
		return "", "", false
	}
	tail := rawPath[1:]
	first, rest := tail, "/"
	if at := strings.IndexByte(tail, '/'); at >= 0 {
		first, rest = tail[:at], tail[at:]
	}
	for _, l := range s.Locales {
		if l == first {
			return l, rest, true
		}
	}
	return "", "", false
}

// Localize is a path for locale ("/about" -> "/fr/about", "/" -> "/fr").
func (s *LocalePrefix) Localize(path, locale string) string {
	if s == nil || (s.Mode != "all" && locale == s.Default) {
		return path
	}
	known := false
	for _, l := range s.Locales {
		known = known || l == locale
	}
	if !known {
		return path
	}
	if path == "/" {
		return "/" + locale
	}
	return "/" + locale + path
}

// Localized is what a page request gets: a page (the matcher's answer) in
// Locale ("" without locale settings), or a redirect.
type Localized[P any] struct {
	Page     P
	Locale   string
	Status   int // a redirect when not 0
	Location string
}

// safeLocation is a Location from the request's own path, escaped as
// redirects escape one, so a backslash (which browsers read as "/") can
// never make it point off-site.
func safeLocation(path, query string) string {
	segments := strings.Split(path, "/")
	for i, s := range segments {
		segments[i] = encodeOutside(s, false)
	}
	out := strings.Join(segments, "/")
	if query != "" {
		out += encodeOutside(query, true)
	}
	return out
}

// MatchLocalized is the answer for a page request, from matchPage (the page
// matcher's answer for a raw path; ok false for none). ok false: no page,
// the not-found lookup as before.
func MatchLocalized[P any](s *LocalePrefix, matchPage func(string) (P, bool), rawPath, search string) (Localized[P], bool) {
	query := ""
	if search != "" && search != "?" {
		query = search
		if !strings.HasPrefix(query, "?") {
			query = "?" + query
		}
	}
	if s == nil {
		page, ok := matchPage(rawPath)
		return Localized[P]{Page: page}, ok
	}
	locale, rest, split := s.Split(rawPath)
	if split {
		if page, ok := matchPage(rest); ok {
			if s.Mode != "all" && locale == s.Default {
				return Localized[P]{Status: 301, Location: safeLocation(rest, query)}, true
			}
			return Localized[P]{Page: page, Locale: locale}, true
		}
	}
	page, ok := matchPage(rawPath)
	if !ok {
		return Localized[P]{}, false
	}
	if !split && s.Mode == "all" {
		path := rawPath
		if path == "/" {
			path = ""
		}
		return Localized[P]{Status: 302, Location: safeLocation("/"+s.Default+path, query)}, true
	}
	return Localized[P]{Page: page, Locale: s.Default}, true
}
