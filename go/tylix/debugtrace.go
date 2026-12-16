package tylix

import (
	"fmt"
	"go/build"
	"reflect"
	"runtime"
	"strings"

	"go.tylix.dev/ordered"
)

// With APP_DEBUG, a crash's JSON answer carries where it happened, the
// shape Node's debug payload has (packages/core/src/http/debug), so the
// dev server's error page and overlay show the file, the code and the
// stack for a Go backend too:
//
//	{ "error": "...", "debug": { "status": 500, "name": "...", "message": "...",
//	  "runtime": "Go 1.24.1", "frames": [{ "fn", "file", "line", "column", "kind" }] } }
//
// A panic has the stack it panicked with. A returned error has the stack
// it carries, when it has one (a StackTrace() method, as github.com/pkg/errors
// gives), else the handler that returned it.

type traceFrame struct {
	fn   string
	file string
	line int
	kind string // app | framework | internal
}

type crashTrace struct {
	name   string
	frames []traceFrame
}

var goRoot = strings.TrimSuffix(runtime.GOROOT(), "/") + "/"
var modCache = build.Default.GOPATH + "/pkg/mod/"

func frameKind(fn, file string) string {
	switch {
	case strings.HasPrefix(file, goRoot) || strings.HasPrefix(fn, "runtime.") || !strings.Contains(file, "/"):
		return "internal"
	case strings.HasSuffix(file, "_test.go"):
		return "app"
	case strings.HasPrefix(fn, "go.tylix.dev/") || strings.HasPrefix(file, modCache):
		return "framework"
	}
	return "app"
}

func framesOf(pcs []uintptr) []traceFrame {
	out := []traceFrame{}
	frames := runtime.CallersFrames(pcs)
	for {
		f, more := frames.Next()
		if f.Function != "" || f.File != "" {
			out = append(out, traceFrame{fn: f.Function, file: f.File, line: f.Line, kind: frameKind(f.Function, f.File)})
		}
		if !more || len(out) >= 60 {
			break
		}
	}
	return out
}

// panicTrace is called in the deferred function that recovered: the
// panicking frames are still on the stack, below runtime.gopanic.
func panicTrace(p any) *crashTrace {
	pcs := make([]uintptr, 80)
	n := runtime.Callers(2, pcs)
	frames := framesOf(pcs[:n])
	for i, f := range frames {
		if f.fn == "runtime.gopanic" {
			frames = frames[i+1:]
			break
		}
	}
	name := "panic"
	if _, ok := p.(runtime.Error); ok {
		name = "runtime error"
	} else if _, ok := p.(error); ok {
		name = fmt.Sprintf("panic (%T)", p)
	}
	return &crashTrace{name: name, frames: frames}
}

// errorTrace: the stack the error carries, else the handler's own place.
func errorTrace(err error, handler uintptr) *crashTrace {
	name := fmt.Sprintf("%T", err)
	for e := err; e != nil; {
		if pcs := stackOf(e); len(pcs) > 0 {
			return &crashTrace{name: name, frames: framesOf(pcs)}
		}
		u, ok := e.(interface{ Unwrap() error })
		if !ok {
			break
		}
		e = u.Unwrap()
	}
	if handler != 0 {
		if fn := runtime.FuncForPC(handler); fn != nil {
			file, line := fn.FileLine(fn.Entry())
			return &crashTrace{name: name, frames: []traceFrame{{fn: fn.Name(), file: file, line: line, kind: frameKind(fn.Name(), file)}}}
		}
	}
	return &crashTrace{name: name}
}

// A StackTrace() method returning program counters (any slice of an
// unsigned integer type, as pkg/errors' StackTrace is).
func stackOf(err error) []uintptr {
	m := reflect.ValueOf(err).MethodByName("StackTrace")
	if !m.IsValid() || m.Type().NumIn() != 0 || m.Type().NumOut() != 1 {
		return nil
	}
	out := m.Call(nil)[0]
	if out.Kind() != reflect.Slice {
		return nil
	}
	switch out.Type().Elem().Kind() {
	case reflect.Uintptr, reflect.Uint, reflect.Uint64:
	default:
		return nil
	}
	pcs := make([]uintptr, out.Len())
	for i := range pcs {
		// pkg/errors stores return addresses + 1 (Frame(pc) - 1 is the call).
		pcs[i] = uintptr(out.Index(i).Uint())
	}
	return pcs
}

func (t *crashTrace) payload(message string) *ordered.Object {
	frames := make([]any, 0, len(t.frames))
	for _, f := range t.frames {
		frames = append(frames, ordered.New("fn", f.fn, "file", f.file, "line", f.line, "column", 0, "kind", f.kind))
	}
	return ordered.New("status", 500, "name", t.name, "message", message, "runtime", "Go "+goVersion(), "frames", frames)
}

// runtime.Version() without a GOEXPERIMENT suffix ("go1.24.1 X:..." or "-X:...").
func goVersion() string {
	v := strings.TrimPrefix(runtime.Version(), "go")
	if i := strings.IndexAny(v, " -"); i > 0 {
		v = v[:i]
	}
	return v
}
