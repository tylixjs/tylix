package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"strings"
	"time"

	"github.com/tylixjs/tylix/go/ordered"
)

// The original Tylix token format, "<base64url payload>.<HMAC-SHA256>",
// signed with AUTH_SECRET itself: what controllers generated before 1.5
// (and the test helper) issue. requireAuth still accepts them, as
// verifyAccessToken in @tylix/auth does, but only real access tokens:
// anything carrying a purpose or type, or without an expiry, is refused.

func legacySign(payload, secret string) []byte {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(payload))
	return m.Sum(nil)
}

// lenientDecode is Buffer.from(text, "base64url"): trailing bits are
// ignored, and so is a dangling last character.
func lenientDecode(text string) []byte {
	if len(text)%4 == 1 {
		text = text[:len(text)-1]
	}
	b, err := base64.RawURLEncoding.DecodeString(text)
	if err != nil {
		return nil
	}
	return b
}

func isBase64URL(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isBase64URLByte(s[i]) {
			return false
		}
	}
	return true
}

// SignLegacyToken is signToken(payload, secret, { expiresInSeconds }), for
// tests and tools; new code uses TokenSigner. expiresIn 0 sets no exp.
func SignLegacyToken(claims any, secret string, expiresIn time.Duration) (string, error) {
	payload, err := toObject(claims)
	if err != nil {
		return "", err
	}
	if seconds := int64(expiresIn / time.Second); seconds > 0 {
		payload.Set("exp", NowSeconds()+seconds)
	}
	body, err := ordered.Marshal(payload)
	if err != nil {
		return "", err
	}
	encoded := Base64URLEncode(body)
	return encoded + "." + Base64URLEncode(legacySign(encoded, secret)), nil
}

// VerifyLegacyAccessToken is verifyToken plus the access-token checks of
// verifyAccessToken. The error is the message requireAuth answers with.
func VerifyLegacyAccessToken(token, secret string) (*ordered.Object, error) {
	if len(token) > maxTokenLength && utf16Length(token) > maxTokenLength {
		return nil, ErrMalformedToken
	}
	parts := strings.Split(token, ".")
	if len(parts) != 2 || !isBase64URL(parts[0]) || !isBase64URL(parts[1]) {
		return nil, ErrMalformedToken
	}
	payload, signature := parts[0], parts[1]
	given := lenientDecode(signature)
	if Base64URLEncode(given) != signature {
		return nil, ErrMalformedToken
	}
	if !hmac.Equal(given, legacySign(payload, secret)) {
		return nil, ErrInvalidSignature
	}
	claims, err := ordered.DecodeObject(lenientDecode(payload))
	if err != nil {
		return nil, ErrInvalidPayload
	}
	if exp, ok := claims.Get("exp"); ok && exp != nil {
		e, isNumber := ordered.Number(exp)
		if !isNumber || float64(NowSeconds()) >= e {
			return nil, ErrTokenExpired
		}
	}
	if present(claims, "purpose") || present(claims, "typ") {
		return nil, ErrWrongTokenType
	}
	if exp, _ := claims.Get("exp"); exp == nil {
		return nil, ErrNoExpiry
	}
	return claims, nil
}

// VerifyAccessToken is what requireAuth checks a request's token with, as
// verifyAccessToken in @tylix/auth: a JWT access token (three parts) is
// verified by s; a legacy two-part token with the keyring's first secret,
// and only as an access token. Whether the token's session still exists
// is the caller's check.
func (s *TokenSigner) VerifyAccessToken(token string) (*ordered.Object, error) {
	switch strings.Count(token, ".") {
	case 2:
		return s.Verify(token, VerifyOptions{Type: "access"})
	case 1:
		return VerifyLegacyAccessToken(token, s.keyring.PrimarySecret())
	}
	return nil, ErrMalformedToken
}
