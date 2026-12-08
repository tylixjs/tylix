// Package env reads an app's settings exactly as Node's loadEnv
// (packages/shared/src/config/loadEnv.js) reads them, so a Node app and a
// Go app in the same folder see the same values.
//
// Files are read in this order, and the first one that sets a key wins:
//
//	.env.<mode>.local   machine-specific overrides for one environment
//	.env.local          machine-specific overrides (not loaded in tests)
//	.env.<mode>         settings for one environment (production, test, ...)
//	.env                shared defaults
//
// <mode> is APP_ENV, else NODE_ENV, else APP_ENV from .env, else the
// default mode. A variable set in the shell always wins. Nothing is
// written into the process environment: read values through Env.Get.
package env

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

// Kind is how a value was written, which decides whether ${VAR} expands.
type Kind int

const (
	// Expand is unquoted or double-quoted: ${VAR} expands.
	Expand Kind = iota
	// Literal is single-quoted: exactly as written.
	Literal
	// Plain is an unterminated quote: kept as written, not expanded.
	Plain
)

// Entry is one KEY=value line of a .env file.
type Entry struct {
	Key, Value string
	Kind       Kind
}

// Env is the settings an app runs with: the shell's environment over its
// .env files, over tylix.config (see WithConfig).
type Env struct {
	vars     map[string]string
	sources  map[string]string
	shell    func(string) (string, bool)
	mode     string
	defaults map[string]string
	config   *Config
}

// Files are the .env files for a mode, highest precedence first.
func Files(mode string) []string {
	files := []string{".env." + mode + ".local"}
	if mode != "test" {
		files = append(files, ".env.local")
	}
	return append(files, ".env."+mode, ".env")
}

func isKey(key string) bool {
	for i := 0; i < len(key); i++ {
		c := key[i]
		letter := c == '_' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
		if !letter && (i == 0 || c < '0' || c > '9') {
			return false
		}
	}
	return key != ""
}

func findClose(body []rune, quote rune) int {
	for i := 0; i < len(body); i++ {
		if quote == '"' && body[i] == '\\' {
			i++
			continue
		}
		if body[i] == quote {
			return i
		}
	}
	return -1
}

// Parse reads .env text into entries, in file order.
func Parse(text string) []Entry {
	text = strings.TrimPrefix(text, "\uFEFF")
	lines := strings.Split(text, "\n")
	for i, l := range lines {
		lines[i] = strings.TrimSuffix(l, "\r")
	}
	var entries []Entry
	for i := 0; i < len(lines); {
		trimmed := strings.TrimSpace(lines[i])
		i++
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		eq := strings.IndexByte(trimmed, '=')
		if eq < 0 {
			continue
		}
		key := strings.TrimSpace(trimmed[:eq])
		if rest, ok := strings.CutPrefix(key, "export"); ok && rest != "" && unicode.IsSpace([]rune(rest)[0]) {
			key = strings.TrimLeftFunc(rest, unicode.IsSpace)
		}
		if !isKey(key) {
			continue
		}
		rest := strings.TrimSpace(trimmed[eq+1:])
		if rest != "" && (rest[0] == '\'' || rest[0] == '"') {
			quote := rune(rest[0])
			// Find the closing quote, continuing onto following lines.
			body := []rune(rest[1:])
			end := findClose(body, quote)
			for end < 0 && i < len(lines) {
				body = append(append(body, '\n'), []rune(lines[i])...)
				i++
				end = findClose(body, quote)
			}
			switch {
			case end < 0:
				entries = append(entries, Entry{key, rest, Plain})
			case quote == '\'':
				entries = append(entries, Entry{key, string(body[:end]), Literal})
			default:
				entries = append(entries, Entry{key, unescapeDouble(string(body[:end])), Expand})
			}
			continue
		}
		// Unquoted: a # after whitespace starts a comment.
		value := rest
		runes := []rune(rest)
		for j := 0; j+1 < len(runes); j++ {
			if unicode.IsSpace(runes[j]) && runes[j+1] == '#' {
				value = strings.TrimRightFunc(string(runes[:j]), unicode.IsSpace)
				break
			}
		}
		entries = append(entries, Entry{key, value, Expand})
	}
	return entries
}

// \n \r \t \" \\ in double quotes. \$ stays until expansion.
func unescapeDouble(inner string) string {
	var out strings.Builder
	runes := []rune(inner)
	for i := 0; i < len(runes); i++ {
		if runes[i] == '\\' && i+1 < len(runes) {
			replaced, ok := map[rune]rune{'n': '\n', 'r': '\r', 't': '\t', '"': '"', '\\': '\\'}[runes[i+1]]
			if ok {
				out.WriteRune(replaced)
				i++
				continue
			}
		}
		out.WriteRune(runes[i])
	}
	return out.String()
}

// referenceAt reads a ${NAME} or ${NAME:-default} reference starting at
// s[at] (the $): the name, the default, whether there is one, and the
// reference's length in bytes.
func referenceAt(s string, at int) (name, fallback string, hasFallback bool, length int) {
	rest, ok := strings.CutPrefix(s[at:], "${")
	if !ok {
		return "", "", false, 0
	}
	n := 0
	for n < len(rest) {
		c := rest[n]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c == '_' || n > 0 && c >= '0' && c <= '9') {
			break
		}
		n++
	}
	if n == 0 {
		return "", "", false, 0
	}
	name, after := rest[:n], rest[n:]
	if strings.HasPrefix(after, "}") {
		return name, "", false, 2 + n + 1
	}
	part, ok := strings.CutPrefix(after, ":-")
	if !ok {
		return "", "", false, 0
	}
	end := strings.IndexByte(part, '}')
	if end < 0 {
		return "", "", false, 0
	}
	return name, part[:end], true, 2 + n + 2 + end + 1
}

func expand(value string, lookup func(string) (string, bool)) string {
	var out strings.Builder
	for i := 0; i < len(value); {
		if value[i] == '\\' {
			if _, _, _, n := referenceAt(value, i+1); n > 0 {
				out.WriteString(value[i+1 : i+1+n]) // escaped: kept as text
				i += 1 + n
				continue
			}
		}
		if value[i] == '$' {
			if name, fallback, _, n := referenceAt(value, i); n > 0 {
				if found, ok := lookup(name); ok && found != "" {
					out.WriteString(found)
				} else {
					out.WriteString(fallback)
				}
				i += n
				continue
			}
		}
		out.WriteByte(value[i])
		i++
	}
	return strings.ReplaceAll(out.String(), "\\$", "$")
}

// Load reads the .env files in dir. defaultMode is the mode when neither
// the shell nor .env sets APP_ENV / NODE_ENV (Node uses "development").
func Load(dir, defaultMode string) (*Env, error) {
	return LoadWithShell(dir, defaultMode, os.LookupEnv)
}

// LoadWithShell is Load with another environment than the process's (for
// tests and tools).
func LoadWithShell(dir, defaultMode string, shell func(string) (string, bool)) (*Env, error) {
	read := func(name string) (string, bool, error) {
		b, err := os.ReadFile(filepath.Join(dir, name))
		if errors.Is(err, fs.ErrNotExist) {
			return "", false, nil
		}
		return string(b), err == nil, err
	}
	baseText, _, err := read(".env")
	if err != nil {
		return nil, err
	}
	base := Parse(baseText)
	nonEmpty := func(v string, ok bool) (string, bool) { return v, ok && v != "" }
	mode, ok := nonEmpty(shell("APP_ENV"))
	if !ok {
		mode, ok = nonEmpty(shell("NODE_ENV"))
	}
	if !ok {
		for i := len(base) - 1; i >= 0; i-- {
			if base[i].Key == "APP_ENV" {
				mode, ok = base[i].Value, base[i].Value != ""
				break
			}
		}
	}
	if !ok {
		mode = defaultMode
	}

	type chosenEntry struct {
		Entry
		file string
	}
	chosen := map[string]chosenEntry{}
	var order []string
	for _, file := range Files(mode) {
		entries := base
		if file != ".env" {
			text, found, err := read(file)
			if err != nil {
				return nil, err
			}
			if !found {
				continue
			}
			entries = Parse(text)
		}
		// The last one in a file wins; the first file that has a key wins.
		var seen []Entry
		at := map[string]int{}
		for _, e := range entries {
			if i, ok := at[e.Key]; ok {
				seen[i] = e
			} else {
				at[e.Key] = len(seen)
				seen = append(seen, e)
			}
		}
		for _, e := range seen {
			if _, ok := chosen[e.Key]; !ok {
				order = append(order, e.Key)
				chosen[e.Key] = chosenEntry{e, file}
			}
		}
	}

	resolved := map[string]string{}
	resolving := map[string]bool{}
	var lookup func(string) (string, bool)
	lookup = func(name string) (string, bool) {
		if v, ok := shell(name); ok {
			return v, true
		}
		if v, ok := resolved[name]; ok {
			return v, true
		}
		e, ok := chosen[name]
		if !ok || resolving[name] {
			return "", false // unknown, or a cycle
		}
		resolving[name] = true
		value := e.Value
		if e.Kind == Expand {
			value = expand(value, lookup)
		}
		delete(resolving, name)
		resolved[name] = value
		return value, true
	}

	env := &Env{vars: map[string]string{}, sources: map[string]string{}, shell: shell, mode: mode, defaults: map[string]string{}}
	for _, key := range order {
		if _, ok := shell(key); ok {
			continue // the shell wins
		}
		env.vars[key], _ = lookup(key)
		env.sources[key] = chosen[key].file
	}
	return env, nil
}

// FromMap is only these values: no files, no process environment.
func FromMap(vars map[string]string) *Env {
	copied := make(map[string]string, len(vars))
	for k, v := range vars {
		copied[k] = v
	}
	return &Env{
		vars:     copied,
		sources:  map[string]string{},
		shell:    func(string) (string, bool) { return "", false },
		mode:     "development",
		defaults: map[string]string{},
	}
}

// Lookup is a setting and whether it is set: the shell's value, else the
// .env files', else the default (also used when the setting is empty).
func (e *Env) Lookup(key string) (string, bool) {
	v, ok := e.shell(key)
	if !ok {
		v, ok = e.vars[key]
	}
	if d, has := e.defaults[key]; has && (!ok || v == "") {
		return d, true
	}
	return v, ok
}

// Get is a setting, "" when unset.
func (e *Env) Get(key string) string {
	v, _ := e.Lookup(key)
	return v
}

// IsTrue is true only when the setting is exactly "true", as in Node.
func (e *Env) IsTrue(key string) bool {
	return e.Get(key) == "true"
}

// WithDefault is a copy where key has value when nothing sets it (or sets
// it empty).
func (e *Env) WithDefault(key, value string) *Env {
	c := e.clone()
	c.defaults[key] = value
	return c
}

// WithConfig is a copy with a resolved tylix.config layered under the
// environment: each of its settings applies when no .env file or shell
// variable sets it (as in Node, where the environment beats the config
// file). It replaces a config layered before.
func (e *Env) WithConfig(config *Config) *Env {
	c := e.clone()
	if e.config != nil {
		for _, kv := range e.config.Env {
			delete(c.defaults, kv[0])
		}
	}
	for _, kv := range config.Env {
		c.defaults[kv[0]] = kv[1]
	}
	c.config = config
	return c
}

// Config is the tylix.config layered with WithConfig, or nil.
func (e *Env) Config() *Config {
	return e.config
}

// Source is which .env file set key, "" when unset or set in the shell.
func (e *Env) Source(key string) string {
	if _, ok := e.shell(key); ok {
		return ""
	}
	return e.sources[key]
}

// Mode is the mode the files were chosen for (APP_ENV, NODE_ENV, ...).
func (e *Env) Mode() string {
	return e.mode
}

func (e *Env) clone() *Env {
	c := *e
	c.defaults = make(map[string]string, len(e.defaults)+1)
	for k, v := range e.defaults {
		c.defaults[k] = v
	}
	return &c
}
