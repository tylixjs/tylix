package auth

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"strconv"
	"strings"
	"time"

	"github.com/tylixjs/tylix/go/clock"
)

// Two-factor authentication with authenticator apps (TOTP, RFC 6238), as
// in @tylix/auth. Store the TOTP secret sealed (Sealer) and keep the last
// accepted time step per user: VerifyTOTP refuses a code from that step or
// earlier, so an intercepted code can't be replayed.

const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

// ErrInvalidBase32 is returned for a secret that isn't base32.
var ErrInvalidBase32 = errors.New("auth: invalid base32")

// Base32Encode is RFC 4648 base32 without padding, as authenticator apps
// expect secrets.
func Base32Encode(b []byte) string {
	var out strings.Builder
	bits, value := 0, 0
	for _, c := range b {
		value = value<<8 | int(c)
		bits += 8
		for bits >= 5 {
			out.WriteByte(base32Alphabet[(value>>(bits-5))&31])
			bits -= 5
		}
		value &= 1<<bits - 1
	}
	if bits > 0 {
		out.WriteByte(base32Alphabet[(value<<(5-bits))&31])
	}
	return out.String()
}

// Base32Decode reads base32 as people type it: any case, with spaces,
// dashes and padding ignored. Leftover bits at the end are dropped.
func Base32Decode(input string) ([]byte, error) {
	var out []byte
	bits, value := 0, 0
	for _, r := range jsUpper(input) {
		if isJSWhitespace(r) || r == '=' || r == '-' {
			continue
		}
		index := -1
		if r < 0x80 {
			index = strings.IndexByte(base32Alphabet, byte(r))
		}
		if index == -1 {
			return nil, ErrInvalidBase32
		}
		value = value<<5 | index
		bits += 5
		if bits >= 8 {
			out = append(out, byte(value>>(bits-8)))
			bits -= 8
		}
		value &= 1<<bits - 1
	}
	return out, nil
}

// GenerateTOTPSecret is a new random secret, base32: bytes long, 20 (160
// bits, as RFC 4226 recommends) when 0. Fewer than 16 bytes is refused.
func GenerateTOTPSecret(bytes int) (string, error) {
	if bytes == 0 {
		bytes = 20
	}
	if bytes < 16 {
		return "", errors.New("auth: TOTP secrets need at least 128 bits")
	}
	return Base32Encode(RandomBytes(bytes)), nil
}

// TOTPOptions are the code settings. Zero values mean the defaults every
// authenticator app uses: 6 digits, 30-second periods, SHA1, now.
type TOTPOptions struct {
	Time      time.Time
	Digits    int
	Period    int
	Algorithm string // "SHA1", "SHA256" or "SHA512"; anything else is SHA1
}

func (o TOTPOptions) withDefaults() TOTPOptions {
	if o.Time.IsZero() {
		o.Time = clock.Now()
	}
	if o.Digits <= 0 {
		o.Digits = 6
	}
	if o.Period <= 0 {
		o.Period = 30
	}
	if o.Algorithm == "" {
		o.Algorithm = "SHA1"
	}
	return o
}

func (o TOTPOptions) step() int64 {
	ms, period := o.Time.UnixMilli(), int64(o.Period)*1000
	step := ms / period
	if ms%period != 0 && ms < 0 {
		step-- // floor, like Math.floor
	}
	return step
}

// TOTPURIOptions describe the otpauth:// URI shown as a QR code.
type TOTPURIOptions struct {
	Secret, Issuer, Account string
	Digits, Period          int    // 6 and 30 when 0
	Algorithm               string // "SHA1" when ""
}

// TOTPURI is the otpauth:// URI to show as a QR code, byte for byte what
// totpUri in @tylix/auth makes.
func TOTPURI(o TOTPURIOptions) (string, error) {
	if o.Secret == "" || o.Issuer == "" || o.Account == "" {
		return "", errors.New("auth: TOTPURI needs Secret, Issuer and Account")
	}
	defaults := TOTPOptions{Digits: o.Digits, Period: o.Period, Algorithm: o.Algorithm}.withDefaults()
	label := encodeURIComponent(o.Issuer) + ":" + encodeURIComponent(o.Account)
	query := "secret=" + formEncode(o.Secret) +
		"&issuer=" + formEncode(o.Issuer) +
		"&algorithm=" + formEncode(defaults.Algorithm) +
		"&digits=" + strconv.Itoa(defaults.Digits) +
		"&period=" + strconv.Itoa(defaults.Period)
	return "otpauth://totp/" + label + "?" + query, nil
}

func hashFor(algorithm string) func() hash.Hash {
	switch algorithm {
	case "SHA256":
		return sha256.New
	case "SHA512":
		return sha512.New
	default:
		return sha1.New
	}
}

func hotp(key []byte, counter int64, digits int, algorithm string) string {
	var message [8]byte
	binary.BigEndian.PutUint64(message[:], uint64(counter))
	m := hmac.New(hashFor(algorithm), key)
	m.Write(message[:])
	mac := m.Sum(nil)
	offset := mac[len(mac)-1] & 0x0f
	code := int64(binary.BigEndian.Uint32(mac[offset:offset+4]) & 0x7fffffff)
	if digits < 10 {
		modulus := int64(1)
		for range digits {
			modulus *= 10
		}
		code %= modulus
	}
	return fmt.Sprintf("%0*d", digits, code)
}

// GenerateTOTP is the code for secret at o.Time.
func GenerateTOTP(secret string, o TOTPOptions) (string, error) {
	key, err := Base32Decode(secret)
	if err != nil {
		return "", err
	}
	o = o.withDefaults()
	return hotp(key, o.step(), o.Digits, o.Algorithm), nil
}

// VerifyTOTPOptions are TOTPOptions plus the replay and clock rules.
type VerifyTOTPOptions struct {
	TOTPOptions
	// Window is how many periods either side to accept. 0 means the
	// default, 1 (±30 s); a negative value accepts the current period only.
	Window int
	// LastUsedStep is the step stored after the user's last accepted code;
	// that step and earlier ones are refused.
	LastUsedStep *int64
}

// TOTPResult is the outcome of VerifyTOTP. Store Step as the user's last
// used step and pass it back as LastUsedStep next time.
type TOTPResult struct {
	Valid  bool
	Step   int64
	Replay bool // the code was right, but for a step already used
}

// VerifyTOTP checks a code (spaces are ignored).
func VerifyTOTP(code, secret string, o VerifyTOTPOptions) TOTPResult {
	opts := o.TOTPOptions.withDefaults()
	window := o.Window
	if window == 0 {
		window = 1
	} else if window < 0 {
		window = 0
	}
	normalized := strings.Map(func(r rune) rune {
		if isJSWhitespace(r) {
			return -1
		}
		return r
	}, code)
	if len(normalized) != opts.Digits || strings.Trim(normalized, "0123456789") != "" {
		return TOTPResult{}
	}
	key, err := Base32Decode(secret)
	if err != nil {
		return TOTPResult{}
	}
	current := opts.step()
	var matched *int64
	// Every candidate is computed and compared, so timing doesn't reveal
	// which step matched.
	for offset := -window; offset <= window; offset++ {
		step := current + int64(offset)
		expected := hotp(key, step, opts.Digits, opts.Algorithm)
		if TimingSafeEqual(expected, normalized) && matched == nil {
			matched = &step
		}
	}
	if matched == nil {
		return TOTPResult{}
	}
	if o.LastUsedStep != nil && *matched <= *o.LastUsedStep {
		return TOTPResult{Replay: true}
	}
	return TOTPResult{Valid: true, Step: *matched}
}

// isJSWhitespace is JavaScript's \s: what /\s+/ removes from a code.
func isJSWhitespace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// encodeURIComponent is JavaScript's: everything but A-Z a-z 0-9 and
// -_.!~*'() is percent-encoded as UTF-8.
func encodeURIComponent(s string) string {
	return percentEncode(s, "-_.!~*'()", false)
}

// formEncode is URLSearchParams' encoding: everything but A-Z a-z 0-9 and
// *-._ is percent-encoded, and a space becomes "+".
func formEncode(s string) string {
	return percentEncode(s, "*-._", true)
}

func percentEncode(s, safe string, spaceAsPlus bool) string {
	const upperHex = "0123456789ABCDEF"
	var out strings.Builder
	for _, b := range []byte(toWellFormed(s)) {
		switch {
		case b >= 'A' && b <= 'Z' || b >= 'a' && b <= 'z' || b >= '0' && b <= '9' || strings.IndexByte(safe, b) >= 0:
			out.WriteByte(b)
		case b == ' ' && spaceAsPlus:
			out.WriteByte('+')
		default:
			out.WriteByte('%')
			out.WriteByte(upperHex[b>>4])
			out.WriteByte(upperHex[b&15])
		}
	}
	return out.String()
}

// toWellFormed replaces bytes that aren't UTF-8 with U+FFFD, as a
// JavaScript string made from them would hold.
func toWellFormed(s string) string {
	return strings.ToValidUTF8(s, "�")
}
