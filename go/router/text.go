package router

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const upperHex = "0123456789ABCDEF"

func escapeByte(b *strings.Builder, c byte) {
	b.WriteByte('%')
	b.WriteByte(upperHex[c>>4])
	b.WriteByte(upperHex[c&15])
}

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

// DecodeURIComponent decodes as JavaScript's decodeURIComponent: every %
// must start a valid escape and the bytes must be valid UTF-8 (no overlong
// forms, no surrogates); ok is false otherwise.
func DecodeURIComponent(s string) (string, bool) {
	if !strings.Contains(s, "%") {
		return s, true
	}
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] != '%' {
			out = append(out, s[i])
			continue
		}
		if i+2 >= len(s) {
			return "", false
		}
		hi, ok1 := unhex(s[i+1])
		lo, ok2 := unhex(s[i+2])
		if !ok1 || !ok2 {
			return "", false
		}
		out = append(out, hi<<4|lo)
		i += 2
	}
	if !utf8.Valid(out) {
		return "", false
	}
	return string(out), true
}

// EncodeURIComponent encodes as JavaScript's encodeURIComponent: everything
// but A-Z a-z 0-9 - _ . ! ~ * ' ( ) is percent-encoded as UTF-8.
func EncodeURIComponent(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if isAlpha(c) || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			escapeByte(&b, c)
		}
	}
	return b.String()
}

// The WHATWG UTF-8 decoder: bad bytes become U+FFFD, one per maximal
// subpart, as browsers and Node do (strings.ToValidUTF8 would merge them).
func utf8Lossy(in []byte) string {
	var b strings.Builder
	needed, seen := 0, 0
	lower, upper := byte(0x80), byte(0xBF)
	var cp rune
	for i := 0; i < len(in); {
		c := in[i]
		if needed == 0 {
			switch {
			case c <= 0x7F:
				b.WriteByte(c)
			case c >= 0xC2 && c <= 0xDF:
				needed, cp = 1, rune(c&0x1F)
			case c >= 0xE0 && c <= 0xEF:
				if c == 0xE0 {
					lower = 0xA0
				}
				if c == 0xED {
					upper = 0x9F
				}
				needed, cp = 2, rune(c&0xF)
			case c >= 0xF0 && c <= 0xF4:
				if c == 0xF0 {
					lower = 0x90
				}
				if c == 0xF4 {
					upper = 0x8F
				}
				needed, cp = 3, rune(c&7)
			default:
				b.WriteRune(utf8.RuneError)
			}
			i++
			continue
		}
		if c < lower || c > upper {
			needed, seen, cp, lower, upper = 0, 0, 0, 0x80, 0xBF
			b.WriteRune(utf8.RuneError)
			continue // the byte starts again
		}
		lower, upper = 0x80, 0xBF
		cp = cp<<6 | rune(c&0x3F)
		seen++
		if seen == needed {
			b.WriteRune(cp)
			needed, seen, cp = 0, 0, 0
		}
		i++
	}
	if needed != 0 {
		b.WriteRune(utf8.RuneError)
	}
	return b.String()
}

// application/x-www-form-urlencoded percent-decoding: a bad escape stays as
// written, "+" is a space.
func formDecode(s string) string {
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		switch c := s[i]; c {
		case '+':
			out = append(out, ' ')
		case '%':
			if i+2 < len(s) {
				hi, ok1 := unhex(s[i+1])
				lo, ok2 := unhex(s[i+2])
				if ok1 && ok2 {
					out = append(out, hi<<4|lo)
					i += 2
					continue
				}
			}
			out = append(out, '%')
		default:
			out = append(out, c)
		}
	}
	return utf8Lossy(out)
}

// ParseQuery reads "?a=1&b=2&b=3" (the "?" optional) as URLSearchParams
// does: keys in first-seen order, each with its values in order.
func ParseQuery(search string) []QueryValue {
	search = strings.TrimPrefix(search, "?")
	var query []QueryValue
	for _, part := range strings.Split(search, "&") {
		if part == "" {
			continue
		}
		key, value, _ := strings.Cut(part, "=")
		key, value = formDecode(key), formDecode(value)
		found := false
		for i := range query {
			if query[i].Key == key {
				query[i].Values = append(query[i].Values, value)
				found = true
				break
			}
		}
		if !found {
			query = append(query, QueryValue{key, []string{value}})
		}
	}
	return query
}

func formEncode(b *strings.Builder, s string) {
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == ' ':
			b.WriteByte('+')
		case isAlpha(c) || c >= '0' && c <= '9' || c == '*' || c == '-' || c == '.' || c == '_':
			b.WriteByte(c)
		default:
			escapeByte(b, c)
		}
	}
}

// StringifyQuery writes pairs as URLSearchParams does: "?page=2&q=a+b", or
// "" when there are none.
func StringifyQuery(pairs [][2]string) string {
	var b strings.Builder
	for i, pair := range pairs {
		if i == 0 {
			b.WriteByte('?')
		} else {
			b.WriteByte('&')
		}
		formEncode(&b, pair[0])
		b.WriteByte('=')
		formEncode(&b, pair[1])
	}
	return b.String()
}

// A redirect's Location from request text: the URL "pchar" set and "%"
// stay (and "/", "?" in a query string), everything else is encoded, so a
// "\" can't turn the path into "//host".
func encodeOutside(s string, search bool) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if isAlpha(c) || c >= '0' && c <= '9' || strings.IndexByte("-._~!$&'()*+,;=:@%", c) >= 0 || search && (c == '/' || c == '?') {
			b.WriteByte(c)
		} else {
			escapeByte(&b, c)
		}
	}
	return b.String()
}

// String.prototype.toLowerCase for page file names: Unicode lowercasing
// with JavaScript's two context rules (İ, and a final Σ).
func jsLower(s string) string {
	runes := []rune(s)
	var b strings.Builder
	cased := func(r rune) bool { return unicode.IsUpper(r) || unicode.IsLower(r) || unicode.IsTitle(r) }
	for i, r := range runes {
		switch {
		case r == 'İ':
			b.WriteString("i̇")
		case r == 'Σ' && i > 0 && cased(runes[i-1]) && (i == len(runes)-1 || !cased(runes[i+1])):
			b.WriteRune('ς')
		default:
			b.WriteRune(unicode.ToLower(r))
		}
	}
	return b.String()
}
