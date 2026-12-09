// Package jsstr is the JavaScript string operations the Node backend's
// results depend on, so Go computes the same text.
package jsstr

import (
	"strings"
	"unicode"
	"unicode/utf16"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// Lower is String.prototype.toLowerCase: Unicode default lowercasing,
// final sigma included. (A Caser can't be shared between goroutines, so
// each call makes its own.)
func Lower(s string) string { return cases.Lower(language.Und).String(s) }

// IsSpace is JavaScript's \s (WhiteSpace and LineTerminator): unlike
// unicode.IsSpace it includes U+FEFF and leaves out U+0085.
func IsSpace(c rune) bool {
	switch c {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x2028, 0x2029, 0xfeff:
		return true
	}
	return unicode.Is(unicode.Zs, c)
}

// Trim is String.prototype.trim.
func Trim(s string) string { return strings.TrimFunc(s, IsSpace) }

// Len is a string's length in JavaScript: UTF-16 code units.
func Len(s string) int { return len(utf16.Encode([]rune(s))) }

const upperHex = "0123456789ABCDEF"

func escape(s string, keep func(c byte) bool, spacePlus bool) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case keep(c):
			b.WriteByte(c)
		case c == ' ' && spacePlus:
			b.WriteByte('+')
		default:
			b.WriteByte('%')
			b.WriteByte(upperHex[c>>4])
			b.WriteByte(upperHex[c&15])
		}
	}
	return b.String()
}

func alnum(c byte) bool { return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' }

// EncodeURIComponent is encodeURIComponent (on valid UTF-8): everything
// but A-Z a-z 0-9 - _ . ! ~ * ' ( ) is percent-encoded.
func EncodeURIComponent(s string) string {
	return escape(strings.ToValidUTF8(s, "\uFFFD"), func(c byte) bool { return alnum(c) || strings.IndexByte("-_.!~*'()", c) >= 0 }, false)
}

// FormEncode is how URLSearchParams writes a name or value
// (application/x-www-form-urlencoded): A-Z a-z 0-9 * - . _ stay, a space
// is "+", everything else is percent-encoded.
func FormEncode(s string) string {
	return escape(strings.ToValidUTF8(s, "\uFFFD"), func(c byte) bool { return alnum(c) || strings.IndexByte("*-._", c) >= 0 }, true)
}
