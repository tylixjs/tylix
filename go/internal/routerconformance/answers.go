// Package routerconformance computes Go's answers to
// contract/router/vectors.json, for contract/router/run.mjs and the router
// package's tests.
package routerconformance

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	"go.tylix.dev/router"
)

// Read parses vectors.json, keeping numbers as written.
func Read(data []byte) (map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var v map[string]any
	return v, dec.Decode(&v)
}

func list(v any) []any {
	l, _ := v.([]any)
	return l
}

// String(value) in JavaScript, for the values the vectors use; ok is false
// for null.
func jsString(v any) (string, bool) {
	switch x := v.(type) {
	case nil:
		return "", false
	case string:
		return x, true
	case json.Number:
		return x.String(), true
	default:
		return fmt.Sprint(x), true
	}
}

// Expected is what the vectors expect, in the shape Answers gives.
func Expected(v map[string]any) map[string]any {
	cases := func(group any) any {
		var out []any
		for _, c := range list(group.(map[string]any)["cases"]) {
			out = append(out, c.(map[string]any)["expect"])
		}
		return out
	}
	each := func(key string, f func(map[string]any) any) []any {
		var out []any
		for _, c := range list(v[key]) {
			out = append(out, f(c.(map[string]any)))
		}
		return out
	}
	return map[string]any{
		"matching":   each("matching", func(g map[string]any) any { return cases(g) }),
		"building":   each("building", func(c map[string]any) any { return c["expect"] }),
		"location":   each("location", func(c map[string]any) any { return c["expect"] }),
		"pages":      each("pages", func(c map[string]any) any { return map[string]any{"route": c["route"], "id": c["id"]} }),
		"ranking":    each("ranking", func(c map[string]any) any { return c["ranked"] }),
		"validation": each("validation", func(c map[string]any) any { return c["expect"] }),
		"redirects":  each("redirects", func(g map[string]any) any { return cases(g) }),
		"rules":      each("rules", func(g map[string]any) any { return cases(g) }),
		"locales":    each("locales", func(g map[string]any) any { return cases(g) }),
	}
}

// The key order of each building case's search object (Go maps don't
// keep it, and a query string depends on it).
func searchKeys(data []byte) [][]string {
	var raw struct {
		Building []struct {
			Search json.RawMessage `json:"search"`
		} `json:"building"`
	}
	if json.Unmarshal(data, &raw) != nil {
		return nil
	}
	out := make([][]string, len(raw.Building))
	for i, c := range raw.Building {
		dec := json.NewDecoder(bytes.NewReader(c.Search))
		if t, err := dec.Token(); err != nil || t != json.Delim('{') {
			continue
		}
		for dec.More() {
			key, _ := dec.Token()
			out[i] = append(out[i], key.(string))
			var skip json.RawMessage
			_ = dec.Decode(&skip)
		}
	}
	return out
}

// Answers are Go's answers to every vector in data (vectors.json), each in
// the shape of its expect.
func Answers(data []byte) (map[string]any, error) {
	v, err := Read(data)
	if err != nil {
		return nil, err
	}
	keys := searchKeys(data)
	out := map[string]any{}

	var matching []any
	for _, g := range list(v["matching"]) {
		group := g.(map[string]any)
		var patterns []string
		for _, r := range list(group["routes"]) {
			patterns = append(patterns, r.(string))
		}
		r, err := router.New(patterns...)
		if err != nil {
			panic(err)
		}
		got := []any{}
		for _, c := range list(group["cases"]) {
			m := r.Find(c.(map[string]any)["path"].(string))
			switch {
			case m == nil:
				got = append(got, nil)
			case m.BadEscape:
				got = append(got, map[string]any{"route": json.Number(fmt.Sprint(m.Index)), "error": "bad-escape"})
			default:
				params := map[string]any{}
				for _, p := range m.Params {
					params[p.Name] = p.Value
				}
				got = append(got, map[string]any{"route": json.Number(fmt.Sprint(m.Index)), "params": params})
			}
		}
		matching = append(matching, got)
	}
	out["matching"] = matching

	var building []any
	for n, c := range list(v["building"]) {
		cs := c.(map[string]any)
		params := map[string]string{}
		for k, val := range cs["params"].(map[string]any) {
			if s, ok := jsString(val); ok {
				params[k] = s
			}
		}
		var search *router.Search
		switch s := cs["search"].(type) {
		case string:
			search = &router.Search{Text: s}
		case map[string]any:
			// Object key order, as the vectors write it.
			pairs := [][2]string{}
			for _, key := range keys[n] {
				val := s[key]
				if items, ok := val.([]any); ok {
					for _, item := range items {
						if str, ok := jsString(item); ok {
							pairs = append(pairs, [2]string{key, str})
						}
					}
				} else if str, ok := jsString(val); ok {
					pairs = append(pairs, [2]string{key, str})
				}
			}
			search = &router.Search{Pairs: pairs}
		}
		path, err := router.BuildPath(cs["pattern"].(string), params, search)
		if err != nil {
			building = append(building, map[string]any{"error": true})
		} else {
			building = append(building, map[string]any{"path": path})
		}
	}
	out["building"] = building

	var locations []any
	for _, c := range list(v["location"]) {
		l := router.ParseLocation(c.(map[string]any)["target"].(string))
		query := map[string]any{}
		for _, q := range l.Query {
			if len(q.Values) == 1 {
				query[q.Key] = q.Values[0]
			} else {
				values := []any{}
				for _, s := range q.Values {
					values = append(values, s)
				}
				query[q.Key] = values
			}
		}
		locations = append(locations, map[string]any{"pathname": l.Pathname, "search": l.Search, "hash": l.Hash, "query": query})
	}
	out["location"] = locations

	var pages []any
	for _, c := range list(v["pages"]) {
		file := c.(map[string]any)["file"].(string)
		pages = append(pages, map[string]any{"route": router.PageRoute(file), "id": router.PageRouteID(file)})
	}
	out["pages"] = pages

	var ranking []any
	for _, c := range list(v["ranking"]) {
		var found []string
		for _, p := range list(c.(map[string]any)["discovered"]) {
			found = append(found, p.(string))
		}
		ranked := []any{}
		for _, i := range router.RankPages(found) {
			ranked = append(ranked, found[i])
		}
		ranking = append(ranking, ranked)
	}
	out["ranking"] = ranking

	var validation []any
	for _, c := range list(v["validation"]) {
		var routes []router.Route
		for _, r := range list(c.(map[string]any)["routes"]) {
			rm := r.(map[string]any)
			var route router.Route
			if p, ok := rm["path"].(string); ok {
				route.Path = &p
			}
			route.ID, _ = rm["id"].(string)
			routes = append(routes, route)
		}
		got := []any{}
		for _, p := range router.Validate(routes) {
			got = append(got, map[string]any{"index": json.Number(fmt.Sprint(p.Index)), "code": p.Code})
		}
		validation = append(validation, got)
	}
	out["validation"] = validation

	var redirects []any
	for _, g := range list(v["redirects"]) {
		group := g.(map[string]any)
		var table []router.Redirect
		for _, r := range list(group["redirects"]) {
			rm := r.(map[string]any)
			status := 0
			if n, ok := rm["status"].(json.Number); ok {
				i, _ := n.Int64()
				status = int(i)
			}
			table = append(table, router.Redirect{From: rm["from"].(string), To: rm["to"].(string), Status: status})
		}
		t := router.NewRedirects(table)
		got := []any{}
		for _, c := range list(group["cases"]) {
			target := c.(map[string]any)["target"].(string)
			path, search := target, ""
			if at := strings.IndexByte(target, '?'); at >= 0 {
				path, search = target[:at], target[at:]
			}
			if status, location, ok := t.Find(path, search); ok {
				got = append(got, map[string]any{"status": json.Number(fmt.Sprint(status)), "location": location})
			} else {
				got = append(got, nil)
			}
		}
		redirects = append(redirects, got)
	}
	out["redirects"] = redirects

	var rules []any
	for _, g := range list(v["rules"]) {
		group := g.(map[string]any)
		raw, _ := json.Marshal(group["rules"])
		var table []router.RouteRule
		if err := json.Unmarshal(raw, &table); err != nil {
			return nil, err
		}
		t := router.NewRouteRules(table)
		got := []any{}
		for _, c := range list(group["cases"]) {
			cm := c.(map[string]any)
			a := t.Find(cm["method"].(string), cm["target"].(string))
			answer := map[string]any{}
			if a.Cache != nil {
				answer["cache"] = *a.Cache
			}
			if a.ServerCache != nil {
				answer["serverCache"] = map[string]any{
					"ttlMs":   json.Number(fmt.Sprint(a.ServerCache.TTLMs)),
					"staleMs": json.Number(fmt.Sprint(a.ServerCache.StaleMs)),
				}
			}
			if a.RateLimit != nil {
				answer["rateLimit"] = map[string]any{
					"max":      json.Number(fmt.Sprint(a.RateLimit.Max)),
					"windowMs": json.Number(fmt.Sprint(a.RateLimit.WindowMs)),
					"index":    json.Number(fmt.Sprint(a.RateIndex)),
				}
			}
			if a.BodyLimit != nil {
				answer["bodyLimit"] = json.Number(fmt.Sprint(*a.BodyLimit))
			}
			got = append(got, answer)
		}
		rules = append(rules, got)
	}
	out["rules"] = rules

	var locales []any
	for _, g := range list(v["locales"]) {
		group := g.(map[string]any)
		var patterns []string
		for _, r := range list(group["routes"]) {
			patterns = append(patterns, r.(string))
		}
		rt, err := router.New(patterns...)
		if err != nil {
			return nil, err
		}
		var settings *router.LocalePrefix
		if group["settings"] != nil {
			raw, _ := json.Marshal(group["settings"])
			settings = &router.LocalePrefix{}
			if err := json.Unmarshal(raw, settings); err != nil {
				return nil, err
			}
		}
		got := []any{}
		for _, c := range list(group["cases"]) {
			target := c.(map[string]any)["target"].(string)
			path, search := target, ""
			if at := strings.IndexByte(target, '?'); at >= 0 {
				path, search = target[:at], target[at:]
			}
			res, ok := router.MatchLocalized(settings, func(p string) (*router.Match, bool) {
				m := rt.Find(p)
				return m, m != nil
			}, path, search)
			if !ok {
				got = append(got, nil)
				continue
			}
			if res.Status != 0 {
				got = append(got, map[string]any{"redirect": map[string]any{"status": json.Number(fmt.Sprint(res.Status)), "location": res.Location}})
				continue
			}
			var locale any
			if settings != nil {
				locale = res.Locale
			}
			answer := map[string]any{"route": json.Number(fmt.Sprint(res.Page.Index)), "locale": locale}
			if res.Page.BadEscape {
				answer["error"] = "bad-escape"
			} else {
				params := map[string]any{}
				for _, p := range res.Page.Params {
					params[p.Name] = p.Value
				}
				answer["params"] = params
			}
			got = append(got, answer)
		}
		locales = append(locales, got)
	}
	out["locales"] = locales
	return out, nil
}
