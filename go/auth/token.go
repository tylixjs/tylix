package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/tylixjs/tylix/go/ordered"
)

// TokenError is why a token was refused. Its text is the same text
// @tylix/auth returns in `error`, so logs and API errors read the same on
// every backend. Compare with == or errors.Is.
type TokenError string

func (e TokenError) Error() string { return string(e) }

// The reasons a token is refused.
const (
	ErrInvalidTokenType     TokenError = "Invalid token type"
	ErrMalformedToken       TokenError = "Malformed token"
	ErrTokenTooLarge        TokenError = "Token too large"
	ErrUnsupportedAlgorithm TokenError = "Unsupported algorithm"
	ErrWrongTokenType       TokenError = "Wrong token type"
	ErrUnsupportedHeader    TokenError = "Unsupported token header"
	ErrUnknownSigningKey    TokenError = "Unknown signing key"
	ErrInvalidSignature     TokenError = "Invalid signature"
	ErrInvalidPayload       TokenError = "Invalid payload"
	ErrNoExpiry             TokenError = "Token has no expiry"
	ErrTokenExpired         TokenError = "Token expired"
	ErrNotYetValid          TokenError = "Token not yet valid"
	ErrIssuedInFuture       TokenError = "Token issued in the future"
	ErrTokenTooOld          TokenError = "Token too old"
	ErrWrongIssuer          TokenError = "Wrong issuer"
	ErrWrongAudience        TokenError = "Wrong audience"
)

const (
	maxTokenLength        = 8192
	defaultClockTolerance = 5 * time.Second
)

// SignOptions is what to put in a token besides its claims.
type SignOptions struct {
	// Type is "access", "email-verify", "password-reset", ...: lowercase
	// letters, digits and dashes. It is bound into the header (typ) and
	// the key, so one kind of token never passes as another.
	Type string
	// ExpiresIn is required, at least a second: tokens that never expire
	// are refused.
	ExpiresIn time.Duration
	// NotBefore, when set, makes the token valid only that long after now.
	NotBefore time.Duration
	// NoJWTID leaves out the random jti claim (added by default).
	NoJWTID bool
	// Subject sets sub.
	Subject string
}

// VerifyOptions is what a token must satisfy besides its signature and
// expiry.
type VerifyOptions struct {
	Type string
	// MaxAge, when set, refuses tokens issued longer ago than this.
	MaxAge time.Duration
}

// TokenSigner signs and verifies compact HS256 JWTs exactly like
// createTokenSigner in @tylix/auth:
//   - the algorithm is pinned ("none", RS/ES and alg confusion fail)
//   - each token type has its own key and typ ("access+jwt")
//   - exp is required; nbf and iat in the future are refused, with 5 s of
//     clock tolerance; iss and aud are checked when configured
//   - the kid header picks the secret during rotation
//   - tokens over 8 KiB are refused before any work is done
//
// A TokenSigner is safe for concurrent use. The With methods return a
// changed copy.
type TokenSigner struct {
	keyring        *Keyring
	issuer         string
	audience       []string
	clockTolerance int64
}

// NewTokenSigner makes a signer with the keys of k.
func NewTokenSigner(k *Keyring) *TokenSigner {
	return &TokenSigner{keyring: k, clockTolerance: int64(defaultClockTolerance / time.Second)}
}

// WithIssuer sets iss on signed tokens and requires it on verified ones.
func (s *TokenSigner) WithIssuer(issuer string) *TokenSigner {
	c := *s
	c.issuer = issuer
	return &c
}

// WithAudience accepts tokens for any of these audiences; the first is
// set on signed tokens.
func (s *TokenSigner) WithAudience(audience ...string) *TokenSigner {
	c := *s
	c.audience = slices.Clone(audience)
	return &c
}

// WithClockTolerance sets how far clocks may disagree (5 s by default).
func (s *TokenSigner) WithClockTolerance(d time.Duration) *TokenSigner {
	c := *s
	c.clockTolerance = int64(d / time.Second)
	return &c
}

// Keyring is the signer's keyring.
func (s *TokenSigner) Keyring() *Keyring { return s.keyring }

func validType(t string) bool {
	if t == "" || len(t) > 40 || t[0] < 'a' || t[0] > 'z' {
		return false
	}
	for i := 1; i < len(t); i++ {
		c := t[i]
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
			return false
		}
	}
	return true
}

func (s *TokenSigner) mac(tokenType string, index int, input string) []byte {
	m := hmac.New(sha256.New, s.keyring.HMACKey("jwt:"+tokenType, index))
	m.Write([]byte(input))
	return m.Sum(nil)
}

// toObject turns claims into an ordered object: *ordered.Object as is
// (copied), nil as {}, anything else through encoding/json (a struct keeps
// its field order, a map is sorted).
func toObject(claims any) (*ordered.Object, error) {
	switch c := claims.(type) {
	case nil:
		return &ordered.Object{}, nil
	case *ordered.Object:
		return c.Clone(), nil
	case ordered.Object:
		return c.Clone(), nil
	}
	raw, err := ordered.Marshal(claims)
	if err != nil {
		return nil, err
	}
	obj, err := ordered.DecodeObject(raw)
	if err != nil {
		return nil, errors.New("auth: token claims must be an object")
	}
	return obj, nil
}

func present(o *ordered.Object, key string) bool {
	v, ok := o.Get(key)
	return ok && v != nil
}

// Sign signs claims (a JSON object: *ordered.Object, a map or a struct)
// into a token.
func (s *TokenSigner) Sign(claims any, options SignOptions) (string, error) {
	if !validType(options.Type) {
		return "", errors.New("auth: invalid token type " + quote(options.Type) + ": use lowercase letters, digits and dashes")
	}
	if options.ExpiresIn < time.Second {
		return "", errors.New("auth: Sign needs ExpiresIn: tokens that never expire are refused")
	}
	payload, err := toObject(claims)
	if err != nil {
		return "", err
	}
	now := NowSeconds()
	payload.Set("iat", now)
	payload.Set("exp", now+int64(options.ExpiresIn/time.Second))
	if options.Subject != "" {
		payload.Set("sub", options.Subject)
	}
	if options.NotBefore > 0 {
		payload.Set("nbf", now+int64(options.NotBefore/time.Second))
	}
	if !options.NoJWTID && !present(payload, "jti") {
		payload.Set("jti", RandomToken(16))
	}
	if s.issuer != "" && !present(payload, "iss") {
		payload.Set("iss", s.issuer)
	}
	if len(s.audience) > 0 && !present(payload, "aud") {
		payload.Set("aud", s.audience[0])
	}

	header, err := ordered.Marshal(ordered.New("alg", "HS256", "typ", options.Type+"+jwt", "kid", s.keyring.Kid(0)))
	if err != nil {
		return "", err
	}
	body, err := ordered.Marshal(payload)
	if err != nil {
		return "", err
	}
	input := Base64URLEncode(header) + "." + Base64URLEncode(body)
	return input + "." + Base64URLEncode(s.mac(options.Type, 0, input)), nil
}

func quote(s string) string {
	q, _ := ordered.MarshalString(s)
	return q
}

// Verify checks a token and returns its claims.
func (s *TokenSigner) Verify(token string, options VerifyOptions) (*ordered.Object, error) {
	return s.VerifyAt(token, options, NowSeconds())
}

func decodeSegment(segment string) (*ordered.Object, bool) {
	b, err := Base64URLDecode(segment)
	if err != nil {
		return nil, false
	}
	obj, err := ordered.DecodeObject(b)
	return obj, err == nil
}

// VerifyAt is Verify as if the time were now (Unix seconds).
func (s *TokenSigner) VerifyAt(token string, options VerifyOptions, now int64) (*ordered.Object, error) {
	if !validType(options.Type) {
		return nil, ErrInvalidTokenType
	}
	if token == "" {
		return nil, ErrMalformedToken
	}
	if len(token) > maxTokenLength && utf16Length(token) > maxTokenLength {
		return nil, ErrTokenTooLarge
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, ErrMalformedToken
	}
	header, ok := decodeSegment(parts[0])
	if !ok {
		return nil, ErrMalformedToken
	}
	signature, err := Base64URLDecode(parts[2])
	if err != nil {
		return nil, ErrMalformedToken
	}

	if alg, ok := header.String("alg"); !ok || alg != "HS256" {
		return nil, ErrUnsupportedAlgorithm
	}
	if typ, ok := header.String("typ"); !ok || typ != options.Type+"+jwt" {
		return nil, ErrWrongTokenType
	}
	if header.Has("crit") {
		return nil, ErrUnsupportedHeader
	}

	// With a key id, only that secret is tried; an unknown id is refused
	// rather than tried against every key.
	var indexes []int
	if kidValue, ok := header.Get("kid"); ok {
		kid, isString := kidValue.(string)
		index := -1
		if isString {
			index = s.keyring.IndexOfKid(kid)
		}
		if index == -1 {
			return nil, ErrUnknownSigningKey
		}
		indexes = []int{index}
	} else {
		for i := range s.keyring.Len() {
			indexes = append(indexes, i)
		}
	}

	input := parts[0] + "." + parts[1]
	verified := false
	for _, index := range indexes {
		if hmac.Equal(s.mac(options.Type, index, input), signature) { // constant time
			verified = true
			break
		}
	}
	if !verified {
		return nil, ErrInvalidSignature
	}

	payload, ok := decodeSegment(parts[1])
	if !ok {
		return nil, ErrInvalidPayload
	}

	t := float64(now)
	tolerance := float64(s.clockTolerance)
	expValue, _ := payload.Get("exp")
	exp, ok := ordered.Number(expValue)
	if !ok {
		return nil, ErrNoExpiry
	}
	if t-tolerance >= exp {
		return nil, ErrTokenExpired
	}
	if present(payload, "nbf") {
		v, _ := payload.Get("nbf")
		if nbf, ok := ordered.Number(v); !ok || nbf > t+tolerance {
			return nil, ErrNotYetValid
		}
	}
	iatValue, _ := payload.Get("iat")
	iat, iatOK := ordered.Number(iatValue)
	if present(payload, "iat") && (!iatOK || iat > t+tolerance) {
		return nil, ErrIssuedInFuture
	}
	if options.MaxAge > 0 && (!iatOK || t-iat > float64(options.MaxAge/time.Second)) {
		return nil, ErrTokenTooOld
	}
	if s.issuer != "" {
		if iss, ok := payload.String("iss"); !ok || iss != s.issuer {
			return nil, ErrWrongIssuer
		}
	}
	if len(s.audience) > 0 {
		var got []any
		switch aud, _ := payload.Get("aud"); a := aud.(type) {
		case []any:
			got = a
		default:
			got = []any{a}
		}
		matched := false
		for _, a := range got {
			if str, ok := a.(string); ok && slices.Contains(s.audience, str) {
				matched = true
				break
			}
		}
		if !matched {
			return nil, ErrWrongAudience
		}
	}
	return payload, nil
}
