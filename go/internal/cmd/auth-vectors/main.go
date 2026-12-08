// Command auth-vectors prints password hashes, tokens, a refresh hash,
// sealed values, legacy tokens, TOTP codes and recovery codes made by the
// Go auth package, as JSON, for the Node side to verify (the other
// direction of the contract):
//
//	cd go && go run ./internal/cmd/auth-vectors | node ../scripts/auth-vectors.mjs --verify-go
package main

import (
	"fmt"
	"os"
	"time"

	"github.com/tylixjs/tylix/go/auth"
	"github.com/tylixjs/tylix/go/ordered"
)

// The same fixed secrets as contract/auth/vectors.json.
const (
	secretA = "tylix-contract-secret-A-0123456789abcdefghijklmn"
	secretB = "tylix-contract-secret-B-0123456789abcdefghijklmn"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "auth-vectors:", err)
		os.Exit(1)
	}
}

func must[T any](v T, err error) T {
	if err != nil {
		fmt.Fprintln(os.Stderr, "auth-vectors:", err)
		os.Exit(1)
	}
	return v
}

func run() error {
	ringA := must(auth.NewKeyring(secretA))
	ringBA := must(auth.NewKeyring(secretB, secretA))
	signer := auth.NewTokenSigner(ringA)
	hour := time.Hour

	access := must(signer.Sign(ordered.New("sub", "7", "sid", "sess_go", "note", "<é &  >"), auth.SignOptions{Type: "access", ExpiresIn: hour}))
	verify := must(signer.Sign(nil, auth.SignOptions{Type: "email-verify", ExpiresIn: hour}))
	rotated := must(auth.NewTokenSigner(ringBA).Sign(nil, auth.SignOptions{Type: "access", ExpiresIn: hour}))
	cookie, storedHash := auth.NewRefreshToken(ringA, "rs_go")

	sealerA := auth.NewSealer(ringA)
	sealed := must(sealerA.Seal(ordered.New("next", "/dashboard?tab=1", "n", 1.5), "oauth-state", 0))
	sealedExpiring := must(sealerA.Seal("JBSWY3DPEHPK3PXP", "totp", hour))
	sealedRotated := must(auth.NewSealer(ringBA).Seal([]any{1, "two"}, "", 0))

	legacy := must(auth.SignLegacyToken(ordered.New("userId", 7), secretA, hour))

	totpSecret := must(auth.GenerateTOTPSecret(0))
	var totp []any
	for _, c := range []struct {
		ms             int64
		digits, period int
		algorithm      string
	}{
		{59_000, 8, 30, "SHA1"}, {1_111_111_109_000, 8, 30, "SHA256"}, {20_000_000_000_000, 8, 30, "SHA512"},
		{time.Now().UnixMilli(), 6, 30, "SHA1"}, {time.Now().UnixMilli(), 6, 60, "SHA1"},
	} {
		code := must(auth.GenerateTOTP(totpSecret, auth.TOTPOptions{Time: time.UnixMilli(c.ms), Digits: c.digits, Period: c.period, Algorithm: c.algorithm}))
		totp = append(totp, ordered.New("secret", totpSecret, "time", c.ms, "digits", c.digits, "period", c.period, "algorithm", c.algorithm, "code", code))
	}
	var uris []any
	for _, o := range []auth.TOTPURIOptions{
		{Secret: totpSecret, Issuer: "Acme & Co (EU)", Account: "Ada Lovelace+1@example.test"},
		{Secret: totpSecret, Issuer: "it's ~*.-_!", Account: "zoë/ü?#=", Digits: 8, Period: 60, Algorithm: "SHA512"},
	} {
		uri := must(auth.TOTPURI(o))
		entry := ordered.New("secret", o.Secret, "issuer", o.Issuer, "account", o.Account)
		if o.Digits != 0 {
			entry.Set("digits", o.Digits)
			entry.Set("period", o.Period)
			entry.Set("algorithm", o.Algorithm)
		}
		entry.Set("uri", uri)
		uris = append(uris, entry)
	}
	codes, hashes := auth.GenerateRecoveryCodes(10)

	out := ordered.New(
		"secretA", secretA,
		"secretB", secretB,
		"passwords", []any{
			ordered.New("password", "correct horse battery staple", "hash", must(auth.HashPassword("correct horse battery staple"))),
			ordered.New("password", "café-pässword", "hash", must(auth.HashPassword("café-pässword")), "note", "NFD in, NFC hashed"),
		},
		"tokens", []any{
			ordered.New("secrets", []any{secretA}, "type", "access", "token", access, "sub", "7"),
			ordered.New("secrets", []any{secretA}, "type", "email-verify", "token", verify),
			ordered.New("secrets", []any{secretA, secretB}, "type", "access", "token", rotated),
		},
		"refresh", ordered.New("secret", secretA, "cookie", cookie, "storedHash", storedHash),
		"seals", []any{
			ordered.New("secrets", []any{secretA}, "purpose", "oauth-state", "sealed", sealed, "value", ordered.New("next", "/dashboard?tab=1", "n", 1.5)),
			ordered.New("secrets", []any{secretA}, "purpose", "totp", "sealed", sealedExpiring, "value", "JBSWY3DPEHPK3PXP"),
			ordered.New("secrets", []any{secretA, secretB}, "purpose", "default", "sealed", sealedRotated, "value", []any{1, "two"}),
		},
		"legacyTokens", []any{ordered.New("secret", secretA, "token", legacy, "userId", 7)},
		"totp", totp,
		"totpUris", uris,
		"recovery", ordered.New("codes", toAny(codes), "hashes", toAny(hashes)),
	)
	text, err := ordered.Marshal(out)
	if err != nil {
		return err
	}
	_, err = fmt.Println(string(text))
	return err
}

func toAny(list []string) []any {
	out := make([]any, len(list))
	for i, s := range list {
		out[i] = s
	}
	return out
}
