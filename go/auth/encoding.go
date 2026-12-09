package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"

	"github.com/tylixjs/tylix/go/clock"
)

// ErrInvalidBase64URL is returned for text that isn't canonical,
// unpadded base64url.
var ErrInvalidBase64URL = errors.New("invalid base64url")

var rawURL = base64.RawURLEncoding

// Base64URLEncode is base64url without padding, as @tylix/auth writes it.
func Base64URLEncode(b []byte) string {
	return rawURL.EncodeToString(b)
}

// Base64URLDecode is strict: no padding, no other alphabet, no line
// breaks, and canonical (the unused bits of the last character are zero).
// Without the canonical check, several strings decode to the same bytes,
// so a signed value could be altered without breaking its signature.
func Base64URLDecode(s string) ([]byte, error) {
	if len(s)%4 == 1 {
		return nil, ErrInvalidBase64URL
	}
	for i := 0; i < len(s); i++ {
		if !isBase64URLByte(s[i]) {
			return nil, ErrInvalidBase64URL
		}
	}
	b, err := rawURL.Strict().DecodeString(s)
	if err != nil {
		return nil, ErrInvalidBase64URL
	}
	return b, nil
}

func isBase64URLByte(c byte) bool {
	return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_'
}

// RandomBytes returns n bytes from the operating system's random number
// generator.
func RandomBytes(n int) []byte {
	b := make([]byte, n)
	// crypto/rand.Read never fails: on a broken system the program stops.
	_, _ = rand.Read(b)
	return b
}

// RandomToken is n random bytes, base64url encoded: URL- and cookie-safe
// (randomToken in @tylix/auth; 32 bytes = 256 bits is the usual size).
func RandomToken(n int) string {
	return Base64URLEncode(RandomBytes(n))
}

// RandomHex is n random bytes as lowercase hex.
func RandomHex(n int) string {
	return hex.EncodeToString(RandomBytes(n))
}

// TimingSafeEqual compares two strings without an early exit. Only the
// length can leak.
func TimingSafeEqual(a, b string) bool {
	return len(a) == len(b) && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// SHA256Hex is the SHA-256 of s as lowercase hex.
func SHA256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// NowSeconds is the time in seconds since the Unix epoch, as the JS side
// counts it.
func NowSeconds() int64 {
	return clock.Now().Unix()
}

// utf16Length is a string's length as JavaScript measures it (UTF-16 code
// units). Size limits are written in those units.
func utf16Length(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}
