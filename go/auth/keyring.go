package auth

import (
	"crypto/hkdf"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"
)

// MinSecretLength is the shortest secret StrictKeyring accepts (and the
// JS side warns about in development).
const MinSecretLength = 32

const hkdfSalt = "tylix-auth/v2"

// ErrNoSecret is returned when a keyring is made without any secret.
var ErrNoSecret = errors.New("tylix-auth needs a secret: set AUTH_SECRET. Generate one with: openssl rand -base64 48")

// SecretTooShortError is returned by StrictKeyring for a secret shorter
// than MinSecretLength characters.
type SecretTooShortError struct {
	Length int
}

func (e *SecretTooShortError) Error() string {
	return fmt.Sprintf("An auth secret is only %d characters; use at least %d random characters (openssl rand -base64 48).", e.Length, MinSecretLength)
}

// Keyring holds the app's secrets and derives every key from them.
//
// One secret, or several during rotation: the first signs, all of them
// verify. To rotate, put the new secret first and keep the old one until
// the longest-lived token signed with it has expired.
//
// Each purpose gets its own key (HKDF-SHA256, salt "tylix-auth/v2", info
// "tylix-auth:hmac:<purpose>"), so a token made for one purpose can never
// pass as another even if a type check is forgotten.
//
// A Keyring is safe for concurrent use. Printing one shows only its key
// ids, never the secrets.
type Keyring struct {
	secrets []string
	kids    []string
}

// NewKeyring accepts secrets of any length (development). Empty strings
// are skipped. Use StrictKeyring in production.
func NewKeyring(secrets ...string) (*Keyring, error) {
	k := &Keyring{}
	for _, s := range secrets {
		if s == "" {
			continue
		}
		k.secrets = append(k.secrets, s)
		k.kids = append(k.kids, Base64URLEncode(DeriveKeyBytes(s, "tylix-auth:kid", 9)))
	}
	if len(k.secrets) == 0 {
		return nil, ErrNoSecret
	}
	return k, nil
}

// StrictKeyring is NewKeyring, but refuses secrets shorter than
// MinSecretLength characters, as @tylix/auth does in production.
func StrictKeyring(secrets ...string) (*Keyring, error) {
	k, err := NewKeyring(secrets...)
	if err != nil {
		return nil, err
	}
	for _, s := range k.secrets {
		if n := utf8.RuneCountInString(s); n < MinSecretLength {
			return nil, &SecretTooShortError{Length: n}
		}
	}
	return k, nil
}

// KeyringFromEnv reads AUTH_SECRET; several secrets are separated by
// commas, the newest first.
func KeyringFromEnv() (*Keyring, error) {
	parts := strings.Split(os.Getenv("AUTH_SECRET"), ",")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return NewKeyring(parts...)
}

// Len is how many secrets there are (1 outside rotation).
func (k *Keyring) Len() int { return len(k.secrets) }

// Kid is the key id of secret index: it says which secret signed a token
// without revealing anything about it.
func (k *Keyring) Kid(index int) string { return k.kids[index] }

// IndexOfKid is the index of the secret with this key id, or -1.
func (k *Keyring) IndexOfKid(kid string) int {
	for i, id := range k.kids {
		if id == kid {
			return i
		}
	}
	return -1
}

// HMACKey is the 32-byte HMAC key for purpose ("jwt:access", "refresh",
// ...) from secret index.
func (k *Keyring) HMACKey(purpose string, index int) []byte {
	return DeriveKeyBytes(k.secrets[index], "tylix-auth:hmac:"+purpose, 32)
}

// AESKey is the 32-byte AES-256 key for purpose from secret index (info
// "tylix-auth:aes:<purpose>").
func (k *Keyring) AESKey(purpose string, index int) []byte {
	return DeriveKeyBytes(k.secrets[index], "tylix-auth:aes:"+purpose, 32)
}

// PrimarySecret is the first secret as written: legacy two-part tokens
// are signed with it directly.
func (k *Keyring) PrimarySecret() string { return k.secrets[0] }

// String shows the key ids only.
func (k *Keyring) String() string { return fmt.Sprintf("Keyring{kids: %v}", k.kids) }

// GoString shows the key ids only.
func (k *Keyring) GoString() string { return k.String() }

// DeriveKeyBytes is HKDF-SHA256(secret, salt "tylix-auth/v2", info),
// length bytes long: deriveKeyBytes in @tylix/auth.
func DeriveKeyBytes(secret, info string, length int) []byte {
	key, err := hkdf.Key(sha256.New, []byte(secret), []byte(hkdfSalt), info, length)
	if err != nil {
		// Only lengths over 255 * 32 bytes fail, which no caller asks for.
		panic("tylix/auth: HKDF: " + err.Error())
	}
	return key
}

// ParseDuration reads "900", "15m", "12h", "30d" or "2w" as seconds, like
// toSeconds in @tylix/auth. Zero, negative and anything else is refused.
func ParseDuration(text string) (int64, bool) {
	text = strings.TrimSpace(text)
	split := len(text)
	for i := 0; i < len(text); i++ {
		if text[i] < '0' || text[i] > '9' {
			split = i
			break
		}
	}
	digits, unit := text[:split], strings.TrimSpace(text[split:])
	if digits == "" {
		return 0, false
	}
	value, err := strconv.ParseInt(digits, 10, 64)
	if err != nil || value <= 0 {
		return 0, false
	}
	var scale int64
	switch unit {
	case "", "s":
		scale = 1
	case "m":
		scale = 60
	case "h":
		scale = 3600
	case "d":
		scale = 86_400
	case "w":
		scale = 604_800
	default:
		return 0, false
	}
	if value > (1<<63-1)/scale {
		return 0, false
	}
	return value * scale, true
}
