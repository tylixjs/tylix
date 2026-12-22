package router

import "strings"

// Route rules (contract/router/README.md, "Route rules"): Cache-Control,
// rate limits and body limits declared per route in router.rules and read
// by servers from .tylix/routes.json.

// RateLimit is at most Max requests per client in any WindowMs.
type RateLimit struct {
	Max      int64 `json:"max"`
	WindowMs int64 `json:"windowMs"`
}

// ServerCache is how long a server keeps a rendered page (cache: { server,
// stale }): TTLMs, then StaleMs longer while the next one is rendered.
type ServerCache struct {
	TTLMs   int64 `json:"ttlMs"`
	StaleMs int64 `json:"staleMs"`
}

// RouteRule is one rule as .tylix/routes.json has it: one path, upper-case
// methods (nil: every method), and Index, the rule's place in the config.
type RouteRule struct {
	Path        string       `json:"path"`
	Methods     []string     `json:"methods,omitempty"`
	Cache       *string      `json:"cache,omitempty"`
	ServerCache *ServerCache `json:"serverCache,omitempty"`
	RateLimit   *RateLimit   `json:"rateLimit,omitempty"`
	BodyLimit   *int64       `json:"bodyLimit,omitempty"`
	Index       int          `json:"index"`
}

// Applied is what the rules give a request: each setting from the first
// rule that covers it and sets it. RateIndex is the index of the rule the
// rate limit came from, the key requests are counted under.
type Applied struct {
	Cache       *string
	ServerCache *ServerCache
	RateLimit   *RateLimit
	RateIndex   int
	BodyLimit   *int64
}

// Empty reports whether no rule applies.
func (a Applied) Empty() bool {
	return a.Cache == nil && a.ServerCache == nil && a.RateLimit == nil && a.BodyLimit == nil
}

// RouteRules is the rules, in order.
type RouteRules struct{ rules []RouteRule }

// NewRouteRules leaves out a rule whose path doesn't start with "/".
func NewRouteRules(rules []RouteRule) *RouteRules {
	t := &RouteRules{}
	for _, r := range rules {
		if strings.HasPrefix(r.Path, "/") {
			t.rules = append(t.rules, r)
		}
	}
	return t
}

// Len is the number of rules kept.
func (t *RouteRules) Len() int {
	if t == nil {
		return 0
	}
	return len(t.rules)
}

func trimSlashes(path string) string {
	if len(path) <= 1 {
		return path
	}
	if trimmed := strings.TrimRight(path, "/"); trimmed != "" {
		return trimmed
	}
	return "/"
}

// RulePathMatches reports whether a coverage pattern ("/x", "/x/:id",
// "/x/*", "/x/**") takes a raw path without its query string; trailing
// slashes are ignored.
func RulePathMatches(pattern, rawPath string) bool {
	path := trimSlashes(rawPath)
	pattern = trimSlashes(pattern)
	if base, ok := strings.CutSuffix(pattern, "/**"); ok {
		return base == "" || path == base || strings.HasPrefix(path, base+"/")
	}
	want := strings.Split(pattern, "/")
	have := strings.Split(path, "/")
	if len(want) != len(have) {
		return false
	}
	for i, w := range want {
		if w == "*" || (len(w) > 1 && w[0] == ':') {
			if have[i] == "" {
				return false
			}
		} else if w != have[i] {
			return false
		}
	}
	return true
}

// Find gives the settings for a request; target may carry a query string.
func (t *RouteRules) Find(method, target string) Applied {
	var out Applied
	if t == nil || len(t.rules) == 0 {
		return out
	}
	path := target
	if at := strings.IndexAny(target, "?#"); at >= 0 {
		path = target[:at]
	}
	method = strings.ToUpper(method)
	for i := range t.rules {
		r := &t.rules[i]
		if r.Methods != nil {
			found := false
			for _, m := range r.Methods {
				if m == method {
					found = true
					break
				}
			}
			if !found {
				continue
			}
		}
		if !RulePathMatches(r.Path, path) {
			continue
		}
		if out.Cache == nil {
			out.Cache = r.Cache
		}
		if out.ServerCache == nil {
			out.ServerCache = r.ServerCache
		}
		if out.RateLimit == nil && r.RateLimit != nil {
			out.RateLimit, out.RateIndex = r.RateLimit, r.Index
		}
		if out.BodyLimit == nil {
			out.BodyLimit = r.BodyLimit
		}
	}
	return out
}
