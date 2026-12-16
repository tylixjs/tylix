package tylix

import (
	"errors"
	"fmt"
	"strconv"

	"go.tylix.dev/ordered"
	"go.tylix.dev/permissions"
)

// The titles and messages error pages show, as STATUS_TEXT and
// STATUS_MESSAGE in packages/core/src/http/HttpError.js.
var statusText = map[int]string{
	400: "Bad request", 401: "Sign in required", 402: "Payment required", 403: "Access denied",
	404: "Page not found", 405: "Method not allowed", 408: "Request timed out", 409: "Conflict",
	410: "Gone", 413: "Upload too large", 419: "Page expired", 422: "Unprocessable request",
	429: "Too many requests", 500: "Something went wrong", 501: "Not implemented",
	502: "Bad gateway", 503: "Service unavailable", 504: "Gateway timeout",
}

var statusMessage = map[int]string{
	400: "The request couldn't be understood. Check the link and try again.",
	401: "Sign in to see this page.",
	402: "This needs an active plan.",
	403: "You don't have permission to see this page.",
	404: "The page you're looking for doesn't exist or has been moved.",
	405: "This address doesn't accept that kind of request.",
	408: "The request took too long. Please try again.",
	409: "Something changed while you were working. Reload and try again.",
	410: "This page has been removed.",
	413: "What you sent is too large.",
	419: "This page expired. Reload it and try again.",
	422: "Some of what you sent isn't valid.",
	429: "You're going a little fast. Wait a moment and try again.",
	500: "The server hit an unexpected error. Please try again in a moment.",
	501: "This isn't available yet.",
	502: "A service this page depends on did not answer properly.",
	503: "We're down for maintenance or overloaded. Please try again shortly.",
	504: "A service this page depends on took too long to answer.",
}

// DescribeStatus is the title and message of an error page for any
// status: the status's own, else its family's (400 or 500). A message
// given replaces the default one.
func DescribeStatus(status int, message string, hasMessage bool) (title, text string) {
	family := 400
	if status >= 500 {
		family = 500
	}
	title, ok := statusText[status]
	if !ok {
		title = statusText[family]
	}
	if hasMessage {
		return title, message
	}
	text, ok = statusMessage[status]
	if !ok {
		text = statusMessage[family]
	}
	return title, text
}

// HTTPError is an error that knows its HTTP status, like HttpError /
// abort() in @tylix/core. Return it from a handler and the server answers
// with that status: JSON ({"error": ...}) for API clients, the app's error
// page (app/pages/errors/<status>.tyx) for browsers.
//
// 4xx messages are shown to the visitor, so keep secrets out of them. A
// 5xx message is only shown when Expose(true) is set.
type HTTPError struct {
	status     int
	message    string
	hasMessage bool
	expose     bool
	headers    [][2]string
}

// NewHTTPError is an error with this status. Anything outside 400-599
// becomes 500.
func NewHTTPError(status int) *HTTPError {
	if status < 400 || status > 599 {
		status = 500
	}
	return &HTTPError{status: status, expose: status < 500}
}

// Abort is NewHTTPError with an optional message: Abort(404),
// Abort(403, "This post isn't yours.").
func Abort(status int, message ...string) *HTTPError {
	e := NewHTTPError(status)
	if len(message) > 0 {
		e.message, e.hasMessage = message[0], true
	}
	return e
}

// Message sets the message (shown to the visitor for 4xx, see Expose).
func (e *HTTPError) Message(message string) *HTTPError {
	e.message, e.hasMessage = message, true
	return e
}

// Expose sets whether the message may be shown (default: 4xx only).
func (e *HTTPError) Expose(expose bool) *HTTPError {
	e.expose = expose
	return e
}

// Header adds a response header (Retry-After, WWW-Authenticate, ...).
func (e *HTTPError) Header(name, value string) *HTTPError {
	e.headers = append(e.headers, [2]string{name, value})
	return e
}

// Status is the HTTP status.
func (e *HTTPError) Status() int { return e.status }

// Headers are the response headers added with Header.
func (e *HTTPError) Headers() [][2]string { return e.headers }

// ShownMessage is the message the visitor may see.
func (e *HTTPError) ShownMessage() (string, bool) {
	return e.message, e.expose && e.hasMessage
}

func (e *HTTPError) Error() string {
	if e.hasMessage {
		return e.message
	}
	if t, ok := statusText[e.status]; ok {
		return t
	}
	return "Error"
}

// JSONError answers with a JSON body chosen by the handler, as
// res.status(status).json(body) does in a Node controller.
type JSONError struct {
	Status int
	Body   any
}

func (e *JSONError) Error() string { return fmt.Sprintf("%d %v", e.Status, e.Body) }

// JSON is a *JSONError: return JSON(409, body) from a handler.
func JSON(status int, body any) error {
	return &JSONError{Status: status, Body: body}
}

// failure is what went wrong in a request. The server turns it into the
// final response (JSON or an error page) after the handler, since only it
// knows whether a browser is asking.
type failure struct {
	http       *HTTPError
	badRequest bool
	internal   string // a crash: 500, logged
	json       *JSONError
	trace      *crashTrace // with APP_DEBUG: where the crash happened
}

func failureOf(err error) *failure {
	var h *HTTPError
	if errors.As(err, &h) {
		return &failure{http: h}
	}
	var j *JSONError
	if errors.As(err, &j) {
		return &failure{json: j}
	}
	var f *permissions.Forbidden
	if errors.As(err, &f) {
		return &failure{json: &JSONError{Status: 403, Body: ordered.New("error", permissions.ForbiddenMessage, "required", f.Permission)}}
	}
	return &failure{internal: err.Error()}
}

func (f *failure) status() int {
	switch {
	case f.http != nil:
		return f.http.status
	case f.badRequest:
		return 400
	case f.json != nil:
		return f.json.Status
	}
	return 500
}

func itoa(n int) string { return strconv.Itoa(n) }
