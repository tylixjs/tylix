package pages

import (
	"errors"

	"go.tylix.dev/router"
)

// ErrURIMalformed is a URL component decodeURIComponent would refuse.
var ErrURIMalformed = errors.New("URI malformed")

// DecodeURIComponent percent-decodes a URL component exactly as
// JavaScript's decodeURIComponent does: every % must start a valid
// escape, and the bytes must be valid UTF-8 (no overlong forms, no
// surrogates). Anything else is ErrURIMalformed, which the server answers
// with 400. Unlike url.PathUnescape, "+" stays "+".
func DecodeURIComponent(s string) (string, error) {
	if out, ok := router.DecodeURIComponent(s); ok {
		return out, nil
	}
	return "", ErrURIMalformed
}
