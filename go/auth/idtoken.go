package auth

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"math/big"
	"slices"
	"strings"

	"go.tylix.dev/ordered"
)

// ID tokens (OpenID Connect), as oauth/idToken.js of @tylix/auth checks
// them: RS256 or ES256 with the provider's published keys, for this app,
// this sign-in and now.

const idTokenSkew = 60

// IDTokenError is why an ID token was refused, for the log.
type IDTokenError string

func (e IDTokenError) Error() string { return string(e) }

// IDTokenExpected is who an ID token must be from and for.
type IDTokenExpected struct {
	Issuer   string `json:"issuer"`
	ClientID string `json:"clientId"`
	Nonce    string `json:"nonce"`
	// Now is the time in seconds.
	Now int64 `json:"now"`
}

func tokenPart(s string) *ordered.Object {
	raw, err := Base64URLDecode(s)
	if err != nil {
		return nil
	}
	v, err := ordered.Decode(raw)
	if err != nil {
		return nil
	}
	o, _ := v.(*ordered.Object)
	return o
}

// JWKForToken is the key of a JWKS ("keys") that a token names, nil when
// there is none.
func JWKForToken(keys []any, token string) *ordered.Object {
	head, _, _ := strings.Cut(token, ".")
	header := tokenPart(head)
	if header == nil {
		return nil
	}
	alg, _ := header.String("alg")
	kty := map[string]string{"RS256": "RSA", "ES256": "EC"}[alg]
	var usable []*ordered.Object
	for _, k := range keys {
		key, _ := k.(*ordered.Object)
		if key == nil || kty == "" {
			continue
		}
		is := func(name, want string) bool {
			v, there := key.Get(name)
			return !there || v == want
		}
		if t, _ := key.String("kty"); t == kty && is("use", "sig") && is("alg", alg) {
			usable = append(usable, key)
		}
	}
	if kid, there := header.Get("kid"); there {
		for _, key := range usable {
			if v, _ := key.Get("kid"); v == kid {
				return key
			}
		}
		return nil
	}
	if len(usable) == 1 {
		return usable[0]
	}
	return nil
}

func seconds(o *ordered.Object, key string) (float64, bool) {
	v, _ := o.Get(key)
	return ordered.Number(v)
}

// VerifyIDToken returns the token's claims. The error is an IDTokenError.
func VerifyIDToken(token string, keys []any, expected IDTokenExpected) (*ordered.Object, error) {
	parts := strings.Split(token, ".")
	if len(token) > 16384 || len(parts) != 3 {
		return nil, IDTokenError("malformed")
	}
	header, claims := tokenPart(parts[0]), tokenPart(parts[1])
	signature, err := Base64URLDecode(parts[2])
	if header == nil || claims == nil || err != nil {
		return nil, IDTokenError("malformed")
	}
	alg, _ := header.String("alg")
	// Only these two: never "none", never HS256 with a public key as secret.
	if _, crit := header.Get("crit"); (alg != "RS256" && alg != "ES256") || crit {
		return nil, IDTokenError("unsupported_algorithm")
	}
	jwk := JWKForToken(keys, token)
	if jwk == nil {
		return nil, IDTokenError("unknown_key")
	}
	number := func(name string) []byte {
		s, _ := jwk.String(name)
		b, _ := Base64URLDecode(s)
		return b
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	valid := false
	if alg == "RS256" {
		if key, ok := rsaKey(number("n"), number("e")); ok {
			valid = rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], signature) == nil
		}
	} else if crv, _ := jwk.String("crv"); crv == "P-256" && len(signature) == 64 {
		if key, ok := p256Key(number("x"), number("y")); ok {
			valid = ecdsa.Verify(key, digest[:], new(big.Int).SetBytes(signature[:32]), new(big.Int).SetBytes(signature[32:]))
		}
	}
	if !valid {
		return nil, IDTokenError("bad_signature")
	}
	if iss, _ := claims.String("iss"); iss != expected.Issuer {
		return nil, IDTokenError("wrong_issuer")
	}
	aud, _ := claims.Get("aud")
	audience, isList := aud.([]any)
	if !isList {
		audience = []any{aud}
	}
	azp, hasAzp := claims.Get("azp")
	if !slices.Contains(audience, any(expected.ClientID)) || ((len(audience) > 1 || hasAzp) && azp != expected.ClientID) {
		return nil, IDTokenError("wrong_audience")
	}
	if exp, ok := seconds(claims, "exp"); !ok || float64(expected.Now) >= exp+idTokenSkew {
		return nil, IDTokenError("expired")
	}
	if iat, ok := seconds(claims, "iat"); !ok || iat > float64(expected.Now+idTokenSkew) {
		return nil, IDTokenError("not_yet_valid")
	}
	if nonce, ok := claims.String("nonce"); !ok || !TimingSafeEqual(nonce, expected.Nonce) {
		return nil, IDTokenError("wrong_nonce")
	}
	if sub, _ := claims.String("sub"); sub == "" {
		return nil, IDTokenError("malformed")
	}
	return claims, nil
}

// SignES256JWT signs claims with a PKCS #8 P-256 key (PEM, "\n" allowed
// for its line ends): Apple's client secret.
func SignES256JWT(claims *ordered.Object, privateKey, keyID string) (string, error) {
	block, _ := pem.Decode([]byte(strings.ReplaceAll(privateKey, `\n`, "\n")))
	if block == nil {
		return "", errors.New("auth: the private key is not PEM")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return "", err
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok || key.Curve.Params().BitSize != 256 {
		return "", errors.New("auth: the private key is not a P-256 key")
	}
	header, err := ordered.Marshal(ordered.New("alg", "ES256", "kid", keyID))
	if err != nil {
		return "", err
	}
	payload, err := ordered.Marshal(claims)
	if err != nil {
		return "", err
	}
	body := Base64URLEncode(header) + "." + Base64URLEncode(payload)
	digest := sha256.Sum256([]byte(body))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		return "", err
	}
	signature := make([]byte, 64)
	r.FillBytes(signature[:32])
	s.FillBytes(signature[32:])
	return body + "." + Base64URLEncode(signature), nil
}
