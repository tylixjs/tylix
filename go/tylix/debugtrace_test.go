package tylix

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"

	"go.tylix.dev/env"
)

type stackErr struct{ pcs []uintptr }

func (e stackErr) Error() string          { return "with a stack" }
func (e stackErr) StackTrace() []uintptr { return e.pcs }

func debugGet(t *testing.T, debug string, path string) (int, map[string]any) {
	t.Helper()
	app := WithEnv(env.FromMap(map[string]string{"NODE_ENV": "development", "LOG_LEVEL": "silent", "APP_DEBUG": debug}))
	app.Routes(func(r *Router) {
		Get(r, "/api/panic", func(c *Ctx) (any, error) {
			var m map[string]int
			m["x"] = 1 // panics: assignment to entry in nil map
			return nil, nil
		})
		Get(r, "/api/fail", failingHandler)
		Get(r, "/api/stack", func(c *Ctx) (any, error) {
			return nil, makeStackErr()
		})
	})
	h, err := app.Handler()
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Header.Set("Accept", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	body, _ := io.ReadAll(rec.Body)
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("%s: %s", err, body)
	}
	return rec.Code, out
}

func failingHandler(c *Ctx) (any, error) {
	return nil, errors.New("the database is gone")
}

func makeStackErr() error {
	pcs := make([]uintptr, 10)
	n := runtimeCallers(pcs)
	return stackErr{pcs: pcs[:n]}
}

func firstApp(t *testing.T, debug map[string]any) map[string]any {
	t.Helper()
	frames, _ := debug["frames"].([]any)
	for _, f := range frames {
		if m := f.(map[string]any); m["kind"] == "app" {
			return m
		}
	}
	t.Fatalf("no app frame in %v", frames)
	return nil
}

func TestDebugPayloadPlacesAPanic(t *testing.T) {
	status, out := debugGet(t, "true", "/api/panic")
	if status != 500 {
		t.Fatal(status)
	}
	debug, ok := out["debug"].(map[string]any)
	if !ok {
		t.Fatalf("no debug: %v", out)
	}
	if debug["name"] != "runtime error" || !strings.Contains(debug["message"].(string), "nil map") {
		t.Errorf("name/message: %v %v", debug["name"], debug["message"])
	}
	if !strings.HasPrefix(debug["runtime"].(string), "Go ") {
		t.Errorf("runtime: %v", debug["runtime"])
	}
	f := firstApp(t, debug)
	if !strings.HasSuffix(f["file"].(string), "debugtrace_test.go") || f["line"].(float64) != 27 {
		t.Errorf("panic placed at %v:%v", f["file"], f["line"])
	}
}

func TestDebugPayloadPlacesAReturnedError(t *testing.T) {
	_, out := debugGet(t, "true", "/api/fail")
	debug := out["debug"].(map[string]any)
	f := firstApp(t, debug)
	if !strings.HasSuffix(f["file"].(string), "debugtrace_test.go") || f["fn"] != "go.tylix.dev/tylix.failingHandler" {
		t.Errorf("handler: %v %v", f["fn"], f["file"])
	}
	_, out = debugGet(t, "true", "/api/stack")
	f = firstApp(t, out["debug"].(map[string]any))
	if f["fn"] != "go.tylix.dev/tylix.makeStackErr" {
		t.Errorf("the error's own stack: %v", f["fn"])
	}
}

func TestNoDebugPayloadWithoutAppDebug(t *testing.T) {
	_, out := debugGet(t, "false", "/api/panic")
	if _, ok := out["debug"]; ok {
		t.Error("debug without APP_DEBUG")
	}
}

func runtimeCallers(pcs []uintptr) int { return runtime.Callers(2, pcs) }
