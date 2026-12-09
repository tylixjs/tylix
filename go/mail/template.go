package mail

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/tylixjs/tylix/go/ordered"
)

// Templates are rendered as @tylix/mail's template.js renders them:
//
//	{{ name }}            value, HTML-escaped
//	{{ user.name }}       dotted paths
//	{{{ html }}}          value inserted as-is (trusted HTML only)
//	{{#if cond}}…{{#else}}…{{/if}}
//	{{#each items}}…{{ this.title }} {{ @index }}…{{/each}}
//
// A placeholder whose value is missing is an error, so a typo in a
// template fails loudly instead of mailing "undefined" to a customer.

// JavaScript's \s.
const ws = `[\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]`

var (
	tagPattern       = regexp.MustCompile(`\{\{\{` + ws + `*([A-Za-z0-9_$.@]+)` + ws + `*\}\}\}|\{\{` + ws + `*(#if|#each)` + ws + `+([A-Za-z0-9_$.@]+)` + ws + `*\}\}|\{\{` + ws + `*([A-Za-z0-9_$.@]+)` + ws + `*\}\}`)
	elsePattern      = regexp.MustCompile(`\{\{` + ws + `*(#if\b|/if` + ws + `*\}\}|#else` + ws + `*\}\})`)
	closeIfPattern   = regexp.MustCompile(`\{\{` + ws + `*(#if\b|/if` + ws + `*\}\})`)
	closeEachPattern = regexp.MustCompile(`\{\{` + ws + `*(#each\b|/each` + ws + `*\}\})`)
)

// TemplateError is a template that can't be rendered (a missing variable,
// an unclosed block).
type TemplateError struct{ Message string }

func (e *TemplateError) Error() string { return e.Message }

// EscapeHTML is escapeHtml: & < > " '.
func EscapeHTML(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#39;").Replace(s)
}

// jsString is String(value) in JavaScript, for what a template prints.
func jsString(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case bool:
		return strconv.FormatBool(x)
	case []any:
		parts := make([]string, len(x))
		for i, item := range x {
			if item != nil {
				parts[i] = jsString(item)
			}
		}
		return strings.Join(parts, ",")
	case *ordered.Object, map[string]any:
		return "[object Object]"
	}
	if f, ok := ordered.Number(v); ok {
		return ordered.FormatNumber(f)
	}
	return fmt.Sprint(v)
}

// JavaScript truthiness.
func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case []any:
		return len(x) > 0
	case *ordered.Object, map[string]any:
		return true
	}
	if f, ok := ordered.Number(v); ok {
		return f != 0
	}
	return true
}

// member is `key in value` and value[key] for JSON values.
func member(v any, key string) (any, bool) {
	switch x := v.(type) {
	case *ordered.Object:
		return x.Get(key)
	case map[string]any:
		out, ok := x[key]
		return out, ok
	case []any:
		if key == "length" {
			return int64(len(x)), true
		}
		i, err := strconv.Atoi(key)
		if err != nil || i < 0 || i >= len(x) || strconv.Itoa(i) != key {
			return nil, false
		}
		return x[i], true
	case string:
		if key == "length" {
			return int64(len(utf16.Encode([]rune(x)))), true
		}
	}
	return nil, false
}

// dig is the value for a dotted path; missing intermediate values give
// undefined (ok false).
func dig(v any, ok bool, parts []string) (any, bool) {
	for _, p := range parts {
		if !ok || v == nil {
			return nil, false
		}
		v, ok = member(v, p)
	}
	return v, ok
}

func isContainer(v any) bool {
	switch v.(type) {
	case *ordered.Object, map[string]any, []any:
		return true
	}
	return false
}

func missing(expr, name string) error {
	at := ""
	if name != "" {
		at = " (" + name + ")"
	}
	return &TemplateError{fmt.Sprintf("Mail template variable %q was not provided in data%s.", expr, at)}
}

func lookup(scopes []any, expr, name string) (any, bool, error) {
	parts := strings.Split(expr, ".")
	for _, scope := range scopes {
		if !isContainer(scope) {
			continue
		}
		if parts[0] == "this" {
			v, ok := member(scope, "this")
			v, ok = dig(v, ok, parts[1:])
			return v, ok, nil
		}
		if _, ok := member(scope, parts[0]); ok {
			v, ok := dig(scope, true, parts)
			return v, ok, nil
		}
	}
	return nil, false, missing(expr, name)
}

func findClose(src, kind string, from int) (int, int, error) {
	re := closeIfPattern
	if kind == "each" {
		re = closeEachPattern
	}
	depth := 1
	for _, m := range re.FindAllStringSubmatchIndex(src[from:], -1) {
		if strings.HasPrefix(src[from+m[2]:from+m[3]], "#") {
			depth++
		} else {
			depth--
		}
		if depth == 0 {
			return from + m[0], from + m[1], nil
		}
	}
	return 0, 0, &TemplateError{fmt.Sprintf("Unclosed {{#%s}} in mail template", kind)}
}

func splitElse(body string) (string, string) {
	depth := 0
	for _, m := range elsePattern.FindAllStringSubmatchIndex(body, -1) {
		g := body[m[2]:m[3]]
		switch {
		case strings.HasPrefix(g, "#if"):
			depth++
		case strings.HasPrefix(g, "/if"):
			depth--
		case depth == 0:
			return body[:m[0]], body[m[1]:]
		}
	}
	return body, ""
}

func render(src string, scopes []any, name string) (string, error) {
	var out strings.Builder
	i := 0
	for {
		m := tagPattern.FindStringSubmatchIndex(src[i:])
		if m == nil {
			break
		}
		at, after := i+m[0], i+m[1]
		out.WriteString(src[i:at])
		group := func(n int) (string, bool) {
			if m[2*n] < 0 {
				return "", false
			}
			return src[i+m[2*n] : i+m[2*n+1]], true
		}
		if expr, ok := group(1); ok { // {{{ raw }}}: String(value ?? '')
			v, _, err := lookup(scopes, expr, name)
			if err != nil {
				return "", err
			}
			if v != nil {
				out.WriteString(jsString(v))
			}
			i = after
		} else if kind, ok := group(2); ok {
			kind = kind[1:]
			closeStart, closeEnd, err := findClose(src, kind, after)
			if err != nil {
				return "", err
			}
			body := src[after:closeStart]
			expr, _ := group(3)
			v, found, err := lookup(scopes, expr, name)
			if err != nil {
				return "", err
			}
			if kind == "if" {
				yes, no := splitElse(body)
				pick := no
				if found && truthy(v) {
					pick = yes
				}
				text, err := render(pick, scopes, name)
				if err != nil {
					return "", err
				}
				out.WriteString(text)
			} else {
				// Array.from(value): items of a list, characters of text.
				var items []any
				switch x := v.(type) {
				case []any:
					items = x
				case string:
					for _, c := range x {
						items = append(items, string(c))
					}
				}
				for index, item := range items {
					frame := ordered.New("this", item, "@index", int64(index))
					inner := append([]any{frame, item}, scopes...)
					text, err := render(body, inner, name)
					if err != nil {
						return "", err
					}
					out.WriteString(text)
				}
			}
			i = closeEnd
		} else {
			expr, _ := group(4)
			v, found, err := lookup(scopes, expr, name)
			if err != nil {
				return "", err
			}
			if !found {
				return "", missing(expr, name)
			}
			if v != nil {
				out.WriteString(EscapeHTML(jsString(v)))
			}
			i = after
		}
	}
	out.WriteString(src[i:])
	return out.String(), nil
}

// Render renders a template with data (name names the file in errors).
func Render(template string, data any, name string) (string, error) {
	return render(template, []any{data}, name)
}
