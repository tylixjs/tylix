package pages

import (
	"errors"
	"strings"
	"unicode/utf8"
)

// ErrURIMalformed is a URL component decodeURIComponent would refuse.
var ErrURIMalformed = errors.New("URI malformed")

func unhex(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	}
	return 0, false
}

// DecodeURIComponent percent-decodes a URL component exactly as
// JavaScript's decodeURIComponent does: every % must start a valid
// escape, and the bytes must be valid UTF-8 (no overlong forms, no
// surrogates). Anything else is ErrURIMalformed, which the server answers
// with 400. Unlike url.PathUnescape, "+" stays "+".
func DecodeURIComponent(s string) (string, error) {
	if !strings.Contains(s, "%") {
		return s, nil
	}
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] != '%' {
			out = append(out, s[i])
			continue
		}
		if i+2 >= len(s) {
			return "", ErrURIMalformed
		}
		hi, ok1 := unhex(s[i+1])
		lo, ok2 := unhex(s[i+2])
		if !ok1 || !ok2 {
			return "", ErrURIMalformed
		}
		out = append(out, hi<<4|lo)
		i += 2
	}
	// Go's UTF-8 check refuses overlong forms and surrogates, as
	// decodeURIComponent does.
	if !utf8.Valid(out) {
		return "", ErrURIMalformed
	}
	return string(out), nil
}
