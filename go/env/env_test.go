package env

import (
	"os"
	"path/filepath"
	"testing"
)

func project(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, text := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func shellOf(vars map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) { v, ok := vars[k]; return v, ok }
}

func TestParse(t *testing.T) {
	text := "\uFEFF# a comment\n" +
		"T_PLAIN=hello\n" +
		"export T_COMMENT=value # trailing comment\n" +
		"T_HASH=abc#def\n" +
		"T_SINGLE='literal ${X} \\n'\n" +
		"T_DOUBLE=\"a\\nb \\\"q\\\"\"\n" +
		"T_MULTI=\"line one\nline two\"\n" +
		"not a line\n" +
		"1BAD=x"
	got := map[string]Entry{}
	for _, e := range Parse(text) {
		got[e.Key] = e
	}
	want := map[string]Entry{
		"T_PLAIN":   {"T_PLAIN", "hello", Expand},
		"T_COMMENT": {"T_COMMENT", "value", Expand},
		"T_HASH":    {"T_HASH", "abc#def", Expand},
		"T_SINGLE":  {"T_SINGLE", "literal ${X} \\n", Literal},
		"T_DOUBLE":  {"T_DOUBLE", "a\nb \"q\"", Expand},
		"T_MULTI":   {"T_MULTI", "line one\nline two", Expand},
	}
	if len(got) != len(want) {
		t.Errorf("got %d entries, want %d: %v", len(got), len(want), got)
	}
	for k, w := range want {
		if got[k] != w {
			t.Errorf("%s: got %+v, want %+v", k, got[k], w)
		}
	}
}

func TestLayersExpansionAndSources(t *testing.T) {
	dir := project(t, map[string]string{
		".env": "T_PLAIN=base\nT_REF=${T_PLAIN}/api\nT_DEFAULT=${T_MISSING:-fallback}\nT_SHELL=from file\n" +
			"T_LOCAL=base\nT_MODE=base\nT_CYCLE_A=${T_CYCLE_B}\nT_CYCLE_B=${T_CYCLE_A}\nT_ESC=\"cost \\${T_PLAIN}\"\nAPP_ENV=staging",
		".env.local":   "T_LOCAL=local\nT_MODE=local",
		".env.staging": "T_MODE=staging\nT_PLAIN=staged",
	})
	e, err := LoadWithShell(dir, "development", shellOf(map[string]string{"T_SHELL": "from shell"}))
	if err != nil {
		t.Fatal(err)
	}
	checks := [][2]string{
		{e.Mode(), "staging"},
		{e.Get("T_PLAIN"), "staged"},
		{e.Get("T_REF"), "staged/api"},
		{e.Get("T_DEFAULT"), "fallback"},
		{e.Get("T_SHELL"), "from shell"},
		{e.Get("T_LOCAL"), "local"},
		{e.Get("T_MODE"), "local"},
		{e.Get("T_CYCLE_A"), ""},
		{e.Get("T_ESC"), "cost ${T_PLAIN}"},
		{e.Source("T_MODE"), ".env.local"},
		{e.Source("T_PLAIN"), ".env.staging"},
		{e.Source("T_SHELL"), ""},
	}
	for i, c := range checks {
		if c[0] != c[1] {
			t.Errorf("check %d: got %q, want %q", i, c[0], c[1])
		}
	}
}

func TestNoFilesAndTestMode(t *testing.T) {
	e, err := LoadWithShell(project(t, nil), "production", shellOf(nil))
	if err != nil || e.Mode() != "production" {
		t.Fatalf("mode %q, %v", e.Mode(), err)
	}
	dir := project(t, map[string]string{".env": "T_LOCAL=base", ".env.local": "T_LOCAL=local"})
	e, _ = LoadWithShell(dir, "development", shellOf(map[string]string{"APP_ENV": "test"}))
	if got := e.Get("T_LOCAL"); got != "base" {
		t.Errorf(".env.local is skipped in tests: got %q", got)
	}
}

func TestOddReferences(t *testing.T) {
	entries := Parse("A=\"never closed\nB=x")
	if len(entries) != 1 || entries[0] != (Entry{"A", "\"never closed", Plain}) {
		t.Errorf("unterminated quote: %+v", entries)
	}
	none := func(string) (string, bool) { return "", false }
	if got := expand("${A:-}x${B:x}$ ${}", none); got != "x${B:x}$ ${}" {
		t.Errorf("got %q", got)
	}
	if got := expand("a\\$b", none); got != "a$b" {
		t.Errorf("got %q", got)
	}
}

func TestConfig(t *testing.T) {
	c, err := ParseConfig([]byte(`{"version":1,"env":{"PORT":"8080","APP_DEBUG":true,"N":1e3,"X":[1]},"config":{"auth":{"tokenExpiresInSeconds":600}}}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Env) != 3 || c.Env[0] != [2]string{"PORT", "8080"} || c.Env[1] != [2]string{"APP_DEBUG", "true"} || c.Env[2] != [2]string{"N", "1000"} {
		t.Errorf("env %v", c.Env)
	}
	if v, ok := c.Get("auth.tokenExpiresInSeconds"); !ok || v == nil {
		t.Error("auth.tokenExpiresInSeconds")
	}
	if _, ok := c.Get("auth.missing"); ok {
		t.Error("auth.missing")
	}
	if _, err := ParseConfig([]byte(`{"version":2}`)); err == nil {
		t.Error("version 2 accepted")
	}
	e := FromMap(map[string]string{"PORT": "", "CSP_MODE": "off"}).WithConfig(c)
	if e.Get("PORT") != "8080" || e.Get("APP_DEBUG") != "true" || e.Get("CSP_MODE") != "off" {
		t.Errorf("layering: PORT=%q APP_DEBUG=%q CSP_MODE=%q", e.Get("PORT"), e.Get("APP_DEBUG"), e.Get("CSP_MODE"))
	}
}
