package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"strings"
	"time"
)

// Refresh tokens, as createAuth in @tylix/auth issues them.
//
// The cookie holds "<sessionId>.<secret>". The database never sees the
// secret: it keeps base64url(HMAC-SHA256(key "refresh", cookie value)) in
// auth_sessions.token_hash, and the previous one in prev_token_hash for the
// grace a second tab gets during rotation.

// RotationGrace is how long a just-rotated refresh token still works (a
// parallel refresh from another tab), as on the Node side.
const RotationGrace = 30 * time.Second

// RefreshMatch is which stored hash a presented refresh token matches.
type RefreshMatch int

const (
	// RefreshNone: neither hash matches.
	RefreshNone RefreshMatch = iota
	// RefreshCurrent: the live token; rotate it.
	RefreshCurrent
	// RefreshPrevious: the one before the last rotation. Fine within
	// RotationGrace; token theft after it (revoke the session).
	RefreshPrevious
)

// HashRefreshToken is the hash stored for a refresh cookie value, with
// secret index.
func HashRefreshToken(k *Keyring, cookieValue string, index int) string {
	m := hmac.New(sha256.New, k.HMACKey("refresh", index))
	m.Write([]byte(cookieValue))
	return Base64URLEncode(m.Sum(nil))
}

// ParseRefreshCookie splits a cookie value into session id and secret.
func ParseRefreshCookie(value string) (sessionID, secret string, ok bool) {
	sessionID, secret, ok = strings.Cut(value, ".")
	if !ok || sessionID == "" || secret == "" {
		return "", "", false
	}
	return sessionID, secret, true
}

// NewRefreshToken makes a cookie value for sessionID and the hash to
// store for it.
func NewRefreshToken(k *Keyring, sessionID string) (value, hash string) {
	value = sessionID + "." + RandomToken(32)
	return value, HashRefreshToken(k, value, 0)
}

// MatchRefreshToken compares a presented cookie value with a session's
// stored hashes ("" when there is none), in constant time, trying every
// secret so rotating AUTH_SECRET keeps sessions alive.
func MatchRefreshToken(k *Keyring, cookieValue, tokenHash, prevTokenHash string) RefreshMatch {
	for index := range k.Len() {
		hash := HashRefreshToken(k, cookieValue, index)
		if tokenHash != "" && TimingSafeEqual(hash, tokenHash) {
			return RefreshCurrent
		}
		if prevTokenHash != "" && TimingSafeEqual(hash, prevTokenHash) {
			return RefreshPrevious
		}
	}
	return RefreshNone
}
