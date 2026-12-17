// Package router is the Tylix router's matcher for Go
// (contract/router/README.md): the same answers as @tylix/router/match and
// the Rust crate tylix-router, pinned by contract/router/vectors.json.
// Standard library only.
//
//	r, _ := router.New("/posts/new", "/posts/:id")
//	m := r.Find("/posts/a%20b") // m.Index == 1, m.Params == [{id, "a b"}]
//
// A path is split on "/" and its segments compared raw (still
// percent-encoded) and case-sensitively; ":name" takes any non-empty
// segment; of the routes that fit, the earliest wins; params are decoded
// after matching, and a bad escape is Match.BadEscape (a 400), never a
// later route.
package router

import (
	"fmt"
	"sort"
	"strings"
)

// ---- the tree ----

type entry struct{ order, value int }

type node struct {
	statics map[string]*node
	param   *node
	entry   *entry
}

func newNode() *node { return &node{statics: map[string]*node{}} }

func (n *node) add(pattern string, value, order int) {
	at := n
	for _, segment := range strings.Split(pattern, "/") {
		if strings.HasPrefix(segment, ":") {
			if at.param == nil {
				at.param = newNode()
			}
			at = at.param
			continue
		}
		next := at.statics[segment]
		if next == nil {
			next = newNode()
			at.statics[segment] = next
		}
		at = next
	}
	if at.entry == nil || order < at.entry.order {
		at.entry = &entry{order, value}
	}
}

type found struct {
	entry  *entry
	values []string
}

func (n *node) find(segments []string, captured []string) *found {
	if len(segments) == 0 {
		if n.entry == nil {
			return nil
		}
		return &found{n.entry, append([]string(nil), captured...)}
	}
	var best *found
	if next := n.statics[segments[0]]; next != nil {
		best = next.find(segments[1:], captured)
	}
	if n.param != nil && segments[0] != "" {
		via := n.param.find(segments[1:], append(captured, segments[0]))
		if via != nil && (best == nil || via.entry.order < best.entry.order) {
			best = via
		}
	}
	return best
}

// The earliest entry that matches every path the pattern `segments` matches.
func (n *node) covering(segments []string) *entry {
	if len(segments) == 0 {
		return n.entry
	}
	segment := segments[0]
	isParam := strings.HasPrefix(segment, ":")
	var best *entry
	if !isParam {
		if next := n.statics[segment]; next != nil {
			best = next.covering(segments[1:])
		}
	}
	if n.param != nil && (isParam || segment != "") {
		if via := n.param.covering(segments[1:]); via != nil && (best == nil || via.order < best.order) {
			best = via
		}
	}
	return best
}

// ParamNames are a pattern's params in order: "/a/:x/b/:y" gives x, y.
func ParamNames(pattern string) []string {
	var names []string
	for _, s := range strings.Split(pattern, "/") {
		if name, ok := strings.CutPrefix(s, ":"); ok {
			names = append(names, name)
		}
	}
	return names
}

// ---- the matcher ----

// Param is a route param, percent-decoded.
type Param struct{ Name, Value string }

// Match is a route that fits a path: its index in the table and its
// params, or BadEscape when a param has a bad % escape (servers answer 400).
type Match struct {
	Index     int
	Params    []Param
	BadEscape bool
}

// Route is a table entry for NewWithRoutes and Validate. A nil Path is an
// error ("path-type").
type Route struct {
	Path *string
	ID   string
}

// Router is a route table: the earliest route that fits wins.
type Router struct {
	root     *node
	patterns []string
	names    [][]string
	ids      map[string]int
	// Paths without params that the tree answers with that route: a
	// lookup found here skips the tree.
	exact map[string]int
}

// Error is a table Validate finds errors in.
type Error struct{ Problems []Problem }

func (e *Error) Error() string {
	var b strings.Builder
	b.WriteString("Invalid route table:")
	for _, p := range e.Problems {
		fmt.Fprintf(&b, "\n  routes[%d] %s", p.Index, p.Message)
	}
	return b.String()
}

// New is a table of patterns; an error when Validate finds one
// (unreachable routes are allowed).
func New(patterns ...string) (*Router, error) {
	routes := make([]Route, len(patterns))
	for i := range patterns {
		routes[i] = Route{Path: &patterns[i]}
	}
	return NewWithRoutes(routes)
}

// NewWithRoutes is a table of routes with IDs, for Href.
func NewWithRoutes(routes []Route) (*Router, error) {
	var errs []Problem
	for _, p := range Validate(routes) {
		if p.Severity == SeverityError {
			errs = append(errs, p)
		}
	}
	if len(errs) > 0 {
		return nil, &Error{errs}
	}
	r := &Router{root: newNode(), ids: map[string]int{}, exact: map[string]int{}}
	for i, route := range routes {
		r.root.add(*route.Path, i, i)
		r.patterns = append(r.patterns, *route.Path)
		r.names = append(r.names, ParamNames(*route.Path))
		if route.ID != "" {
			if _, ok := r.ids[route.ID]; !ok {
				r.ids[route.ID] = i
			}
		}
	}
	for i, names := range r.names {
		p := r.patterns[i]
		if len(names) > 0 {
			continue
		}
		if _, seen := r.exact[p]; seen {
			continue
		}
		if f := r.root.find(strings.Split(p, "/"), nil); f != nil && f.entry.value == i {
			r.exact[p] = i
		}
	}
	return r, nil
}

// Len is the number of routes.
func (r *Router) Len() int { return len(r.patterns) }

// Pattern is the pattern of the route at index.
func (r *Router) Pattern(index int) string { return r.patterns[index] }

// FindRaw is the route that fits path and its params' raw (still encoded)
// segments; ok is false when none fits.
func (r *Router) FindRaw(path string) (index int, values []string, ok bool) {
	if i, hit := r.exact[path]; hit {
		return i, nil, true
	}
	f := r.root.find(strings.Split(path, "/"), nil)
	if f == nil {
		return 0, nil, false
	}
	return f.entry.value, f.values, true
}

// Find is the earliest route that fits path (no query string), or nil.
func (r *Router) Find(path string) *Match {
	index, values, ok := r.FindRaw(path)
	if !ok {
		return nil
	}
	params := make([]Param, 0, len(values))
	for i, name := range r.names[index] {
		value, ok := DecodeURIComponent(values[i])
		if !ok {
			return &Match{Index: index, BadEscape: true}
		}
		params = append(params, Param{name, value})
	}
	return &Match{Index: index, Params: params}
}

// Href is a route ID's path with params filled in (see BuildPath).
func (r *Router) Href(id string, params map[string]string) (string, error) {
	index, ok := r.ids[id]
	if !ok {
		return "", fmt.Errorf("href: no route %q", id)
	}
	return BuildPath(r.patterns[index], params, nil)
}

// ---- building paths ----

// Search is the query part of BuildPath: Text (with or without its "?"),
// or Pairs (a key given several times is repeated, in order).
type Search struct {
	Text  string
	Pairs [][2]string
}

// BuildPath fills a pattern's params, each percent-encoded as
// encodeURIComponent does: "/posts/:id" with id "a b" is "/posts/a%20b". A
// missing or empty param is an error.
func BuildPath(pattern string, params map[string]string, search *Search) (string, error) {
	segments := strings.Split(pattern, "/")
	var missing []string
	for i, segment := range segments {
		name, ok := strings.CutPrefix(segment, ":")
		if !ok {
			continue
		}
		value := params[name]
		if value == "" {
			missing = append(missing, fmt.Sprintf("%q", name))
			continue
		}
		segments[i] = EncodeURIComponent(value)
	}
	if len(missing) > 0 {
		return "", fmt.Errorf("%s needs %s", pattern, strings.Join(missing, ", "))
	}
	path := strings.Join(segments, "/")
	switch {
	case search == nil:
		return path, nil
	case search.Pairs != nil:
		return path + StringifyQuery(search.Pairs), nil
	case search.Text == "":
		return path, nil
	case strings.HasPrefix(search.Text, "?"):
		return path + search.Text, nil
	default:
		return path + "?" + search.Text, nil
	}
}

// ---- locations ----

// QueryValue is one key of a query string with its values, in order.
type QueryValue struct {
	Key    string
	Values []string
}

// Location is a request target or URL, split: Search keeps its "?" and
// Hash its "#" (empty when absent); Query is Search parsed (ParseQuery).
type Location struct {
	Pathname, Search, Hash string
	Query                  []QueryValue
}

// ParseLocation never fails: "" is "/", a scheme and host are dropped.
func ParseLocation(target string) Location {
	rest := stripSchemeAndHost(target)
	hash := ""
	if at := strings.IndexByte(rest, '#'); at >= 0 {
		hash, rest = rest[at:], rest[:at]
	}
	search := ""
	if at := strings.IndexByte(rest, '?'); at >= 0 {
		search, rest = rest[at:], rest[:at]
	}
	if search == "?" {
		search = ""
	}
	if hash == "#" {
		hash = ""
	}
	if rest == "" {
		rest = "/"
	}
	return Location{Pathname: rest, Search: search, Hash: hash, Query: ParseQuery(search)}
}

// /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/
func stripSchemeAndHost(s string) string {
	if s == "" || !isAlpha(s[0]) {
		return s
	}
	i := 1
	for i < len(s) && (isAlpha(s[i]) || s[i] >= '0' && s[i] <= '9' || s[i] == '+' || s[i] == '.' || s[i] == '-') {
		i++
	}
	rest, ok := strings.CutPrefix(s[i:], "://")
	if !ok {
		return s
	}
	end := strings.IndexAny(rest, "/?#")
	if end < 0 {
		return ""
	}
	return rest[end:]
}

func isAlpha(c byte) bool { return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' }

// ---- folder pages ----

var pageExtensions = []string{".tyx", ".tsx", ".jsx", ".ts", ".js", ".vue", ".svelte"}

type pageSegment struct {
	text  string
	param bool
	index bool
}

// isGroupFolder: a route group folder, "_" and at least one more character.
func isGroupFolder(segment string) bool {
	return len(segment) > 1 && segment[0] == '_'
}

func pageSegments(file string) []pageSegment {
	for _, ext := range pageExtensions {
		if trimmed, ok := strings.CutSuffix(file, ext); ok {
			file = trimmed
			break
		}
	}
	all := strings.FieldsFunc(file, func(r rune) bool { return r == '/' || r == '\\' })
	// A `_name` folder is a route group: no segment in the path or the ID.
	parts := make([]string, 0, len(all))
	for i, segment := range all {
		if i == len(all)-1 || !isGroupFolder(segment) {
			parts = append(parts, segment)
		}
	}
	out := make([]pageSegment, len(parts))
	for i, segment := range parts {
		if len(segment) > 2 && segment[0] == '[' && segment[len(segment)-1] == ']' {
			out[i] = pageSegment{text: segment[1 : len(segment)-1], param: true}
			continue
		}
		out[i] = pageSegment{text: jsLower(segment), index: i == len(parts)-1 && segment == "Index"}
	}
	return out
}

// PageRoute is a page file's route (relative to the pages folder, either
// slash): "posts/[id].tyx" is "/posts/:id", "posts/Index.tyx" is "/posts".
func PageRoute(file string) string {
	var parts []string
	for _, s := range pageSegments(file) {
		switch {
		case s.param:
			parts = append(parts, ":"+s.text)
		case !s.index:
			parts = append(parts, s.text)
		}
	}
	return "/" + strings.Join(parts, "/")
}

// PageRouteID is a page file's route ID: "posts/[id]/Edit.tyx" is
// "posts.$id.edit".
func PageRouteID(file string) string {
	var parts []string
	for _, s := range pageSegments(file) {
		if s.param {
			parts = append(parts, "$"+s.text)
		} else {
			parts = append(parts, s.text)
		}
	}
	return strings.Join(parts, ".")
}

// RankPages orders folder pages for matching: fewer params first,
// discovery order within the same number. It returns the new order as
// indexes into paths.
func RankPages(paths []string) []int {
	order := make([]int, len(paths))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool {
		return len(ParamNames(paths[order[a]])) < len(ParamNames(paths[order[b]]))
	})
	return order
}

// ---- validation ----

// Severity of a Problem.
type Severity string

const (
	SeverityError   Severity = "error"
	SeverityWarning Severity = "warning"
)

// Problem is one thing wrong with a route table. Code is path-type,
// path-absolute, empty-param, duplicate-param, duplicate-id (errors) or
// unreachable (a warning). Other is the earlier route a duplicate-id or
// unreachable refers to, -1 otherwise.
type Problem struct {
	Index    int
	Code     string
	Severity Severity
	Message  string
	Other    int
}

// Validate lists what is wrong with a route table.
func Validate(routes []Route) []Problem {
	var problems []Problem
	ids := map[string]int{}
	earlier := newNode()
	for index, route := range routes {
		add := func(code string, severity Severity, message string, other int) {
			problems = append(problems, Problem{index, code, severity, message, other})
		}
		if route.Path == nil {
			add("path-type", SeverityError, "has no path", -1)
			continue
		}
		path := *route.Path
		if !strings.HasPrefix(path, "/") {
			add("path-absolute", SeverityError, fmt.Sprintf("path %q must start with \"/\"", path), -1)
		}
		names := ParamNames(path)
		for _, n := range names {
			if n == "" {
				add("empty-param", SeverityError, fmt.Sprintf("path %q has a \":\" without a name", path), -1)
				break
			}
		}
		seen := map[string]bool{}
		for _, n := range names {
			if n != "" && seen[n] {
				add("duplicate-param", SeverityError, fmt.Sprintf("path %q uses the param %q twice", path, n), -1)
			}
			seen[n] = true
		}
		if route.ID != "" {
			if first, ok := ids[route.ID]; ok {
				add("duplicate-id", SeverityError, fmt.Sprintf("id %q is also routes[%d]", route.ID, first), first)
			} else {
				ids[route.ID] = index
			}
		}
		if cover := earlier.covering(strings.Split(path, "/")); cover != nil {
			other := ""
			if p := routes[cover.value].Path; p != nil {
				other = *p
			}
			add("unreachable", SeverityWarning, fmt.Sprintf("path %q can never match: routes[%d] (%q) comes first and matches every path it does", path, cover.value, other), cover.value)
		}
		earlier.add(path, index, index)
	}
	return problems
}

// ---- redirects ----

// Redirect is a redirect (contract/router/README.md, "Redirects"): To is a
// same-origin path pattern whose params come from From.
type Redirect struct {
	From   string `json:"from"`
	To     string `json:"to"`
	Status int    `json:"status"`
}

// DefaultRedirectStatus is the status of a redirect that names none.
const DefaultRedirectStatus = 302

// Redirects is a redirect table: the earliest From that fits wins.
type Redirects struct {
	root      *node
	redirects []Redirect
	names     [][]string
}

// NewRedirects leaves out a redirect that could point off-site or uses a
// param its From lacks (the CLI refuses those before a server sees them).
func NewRedirects(redirects []Redirect) *Redirects {
	t := &Redirects{root: newNode()}
	for _, r := range redirects {
		have := map[string]bool{}
		for _, n := range ParamNames(r.From) {
			have[n] = true
		}
		ok := strings.HasPrefix(r.From, "/") && strings.HasPrefix(r.To, "/") && !strings.HasPrefix(r.To, "//") && !strings.ContainsAny(r.To, "\\?#")
		for _, n := range ParamNames(r.To) {
			ok = ok && have[n]
		}
		if !ok {
			continue
		}
		if r.Status == 0 {
			r.Status = DefaultRedirectStatus
		}
		index := len(t.redirects)
		t.root.add(r.From, index, index)
		t.redirects = append(t.redirects, r)
		t.names = append(t.names, ParamNames(r.From))
	}
	return t
}

// Len is the number of redirects kept.
func (t *Redirects) Len() int { return len(t.redirects) }

// Find is the redirect for a request path and its query string (with or
// without its "?"): its status and the Location to send.
func (t *Redirects) Find(path, search string) (status int, location string, ok bool) {
	f := t.root.find(strings.Split(path, "/"), nil)
	if f == nil {
		return 0, "", false
	}
	r := t.redirects[f.entry.value]
	raw := map[string]string{}
	for i, name := range t.names[f.entry.value] {
		raw[name] = f.values[i]
	}
	segments := strings.Split(r.To, "/")
	for i, s := range segments {
		if name, ok := strings.CutPrefix(s, ":"); ok {
			segments[i] = encodeOutside(raw[name], false)
		}
	}
	location = strings.Join(segments, "/")
	if search != "" && search != "?" {
		if !strings.HasPrefix(search, "?") {
			search = "?" + search
		}
		location += encodeOutside(search, true)
	}
	return r.Status, location, true
}
