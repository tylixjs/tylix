package tylix

import (
	"log/slog"
	"os"

	"github.com/tylixjs/tylix/go/env"
)

// Logging is the logger the server uses unless App.Logger sets another, as
// the Node server logs: LOG_LEVEL (debug, info, warn, error or silent;
// default info) and LOG_FORMAT (json or pretty; default json in
// production), on stdout.
func Logging(e *env.Env, production bool) *slog.Logger {
	level := slog.LevelInfo
	switch e.Get("LOG_LEVEL") {
	case "debug":
		level = slog.LevelDebug
	case "warn", "warning":
		level = slog.LevelWarn
	case "error":
		level = slog.LevelError
	case "silent":
		level = slog.LevelError + 100
	}
	json := production
	switch e.Get("LOG_FORMAT") {
	case "json":
		json = true
	case "pretty":
		json = false
	}
	opts := &slog.HandlerOptions{Level: level}
	if json {
		return slog.New(slog.NewJSONHandler(os.Stdout, opts))
	}
	return slog.New(slog.NewTextHandler(os.Stdout, opts))
}
