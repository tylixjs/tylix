package tylix

import (
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"go.tylix.dev/ordered"
)

func isJSONType(contentType string) bool {
	t, _, _ := strings.Cut(contentType, ";")
	t = strings.ToLower(strings.TrimSpace(t))
	return t == "application/json" || strings.HasSuffix(t, "+json")
}

var errTooLarge = errors.New("request body too large")

// toWellFormed decodes bytes as UTF-8 the way Node does before parsing:
// what isn't UTF-8 becomes U+FFFD.
func toWellFormed(b []byte) []byte {
	if utf8.Valid(b) {
		return b
	}
	return []byte(strings.ToValidUTF8(string(b), string(utf8.RuneError)))
}

// readBody reads the body of a request a route matched, once, as readBody
// in @tylix/core does: 413 over MAX_BODY_BYTES, 408 past BODY_TIMEOUT_MS, 400
// for invalid JSON. The response is nil when the body was read.
func (s *server) readBody(w http.ResponseWriter, r *http.Request, path string) (raw []byte, body any, res *response) {
	empty := &ordered.Object{}
	// HTTP/1.1: a request has a body only when it says so.
	if r.ContentLength == 0 {
		return nil, empty, nil
	}
	// router.rules' bodyLimit for this route, else MAX_BODY_BYTES.
	max := s.config.MaxBodyBytes
	if limit := s.rules.Find(r.Method, path).BodyLimit; limit != nil {
		max = *limit
	}
	if r.ContentLength > max {
		return nil, nil, tooLarge()
	}
	// Not every ResponseWriter has deadlines (tests); then there is none.
	conn := http.NewResponseController(w)
	timed := s.config.BodyTimeout > 0 && conn.SetReadDeadline(time.Now().Add(s.config.BodyTimeout)) == nil
	raw, err := io.ReadAll(io.LimitReader(r.Body, max+1))
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return nil, nil, unread(408, "Request body took too long")
	}
	if timed {
		_ = conn.SetReadDeadline(time.Time{})
	}
	if err == nil && int64(len(raw)) > max {
		err = errTooLarge
	}
	if errors.Is(err, errTooLarge) {
		return nil, nil, tooLarge()
	}
	if err != nil {
		return nil, nil, jsonResponse(400, ordered.New("error", err.Error()))
	}
	if len(raw) == 0 || !isJSONType(r.Header.Get("Content-Type")) {
		return raw, empty, nil
	}
	parsed, err := ordered.Decode(toWellFormed(raw))
	if err != nil {
		return nil, nil, jsonResponse(400, ordered.New("error", "Invalid JSON body"))
	}
	return raw, parsed, nil
}

func tooLarge() *response { return unread(413, "Request body too large") }

func unread(status int, message string) *response {
	res := jsonResponse(status, ordered.New("error", message))
	// The rest of the body may still be on the wire: don't reuse the
	// connection.
	res.header.Set("Connection", "close")
	return res
}
