package auth

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/ordered"
)

func ring(t *testing.T, secrets ...string) *Keyring {
	t.Helper()
	k, err := NewKeyring(secrets...)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestBase64URLIsStrict(t *testing.T) {
	if b, err := Base64URLDecode("AQ"); err != nil || len(b) != 1 || b[0] != 1 {
		t.Fatalf("AQ: %v %v", b, err)
	}
	for _, bad := range []string{"AR", "AQ==", "A+", "A/", "A", "AQ\n", "A\rQ", " AQ"} {
		if _, err := Base64URLDecode(bad); err == nil {
			t.Errorf("%q: accepted", bad)
		}
	}
	if b, err := Base64URLDecode(""); err != nil || len(b) != 0 {
		t.Fatalf("empty: %v %v", b, err)
	}
}

func TestDurations(t *testing.T) {
	cases := map[string]int64{"900": 900, "15m": 900, " 2 w ": 1_209_600, "12h": 43_200, "30d": 2_592_000, "5s": 5}
	for in, want := range cases {
		if got, ok := ParseDuration(in); !ok || got != want {
			t.Errorf("%q: %d %v", in, got, ok)
		}
	}
	for _, bad := range []string{"0", "1y", "-5", "", "m", "99999999999999999999", "153722867280912931w"} {
		if _, ok := ParseDuration(bad); ok {
			t.Errorf("%q: accepted", bad)
		}
	}
}

func TestSecrets(t *testing.T) {
	if _, err := NewKeyring(); !errors.Is(err, ErrNoSecret) {
		t.Fatalf("no secrets: %v", err)
	}
	if _, err := NewKeyring("", ""); !errors.Is(err, ErrNoSecret) {
		t.Fatalf("empty secrets: %v", err)
	}
	if _, err := NewKeyring("short"); err != nil {
		t.Fatal(err)
	}
	var short *SecretTooShortError
	if _, err := StrictKeyring("short"); !errors.As(err, &short) || short.Length != 5 {
		t.Fatalf("strict: %v", err)
	}
	k := ring(t, strings.Repeat("a", 40), strings.Repeat("b", 40))
	if k.Len() != 2 || k.IndexOfKid(k.Kid(1)) != 1 || k.IndexOfKid("nope") != -1 {
		t.Fatal("kids")
	}
	for _, printed := range []string{fmt.Sprint(k), fmt.Sprintf("%v %+v %#v %s", k, k, k, k)} {
		if strings.Contains(printed, "aaaa") {
			t.Fatalf("printing a keyring shows a secret: %s", printed)
		}
	}
	t.Setenv("AUTH_SECRET", " "+strings.Repeat("n", 40)+" , "+strings.Repeat("o", 40))
	env, err := KeyringFromEnv()
	if err != nil || env.Len() != 2 || env.PrimarySecret() != strings.Repeat("n", 40) {
		t.Fatalf("from env: %v %v", env, err)
	}
}

func TestHashThenVerify(t *testing.T) {
	hash, err := HashPassword("correct horse")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "scrypt$32768$8$3$") {
		t.Fatalf("hash %s", hash)
	}
	if !VerifyPassword("correct horse", hash) || VerifyPassword("wrong horse", hash) {
		t.Fatal("verify")
	}
	if NeedsRehash(hash) {
		t.Fatal("a fresh hash needs no rehash")
	}
}

func TestPasswordInput(t *testing.T) {
	if _, err := HashPassword(""); !errors.Is(err, ErrEmptyPassword) {
		t.Fatal(err)
	}
	if _, err := HashPassword(strings.Repeat("x", MaxPasswordBytes+1)); !errors.Is(err, ErrPasswordTooLong) {
		t.Fatal(err)
	}
	refused := []string{
		"",
		"scrypt$3$8$3$00$00",
		fmt.Sprintf("scrypt$%d$8$3$%s$%s", 1<<30, strings.Repeat("a", 32), strings.Repeat("b", 128)), // too costly
		fmt.Sprintf("scrypt$32768$64$3$%s$%s", strings.Repeat("a", 32), strings.Repeat("b", 128)),    // r too large
		fmt.Sprintf("scrypt$32768$8$3$%s$%s", strings.Repeat("a", 32), strings.Repeat("b", 127)),     // odd key
		fmt.Sprintf("scrypt$32768$8$3$%s$%s$", strings.Repeat("a", 32), strings.Repeat("b", 128)),    // 7 parts
		"salt:key",
		"a:b:c",
	}
	for _, stored := range refused {
		if VerifyPassword("x", stored) {
			t.Errorf("%q: verified", stored)
		}
	}
	if !NeedsRehash("salt:key") || !NeedsRehash("scrypt$garbage") {
		t.Fatal("old formats need a rehash")
	}
	weaker := fmt.Sprintf("scrypt$16384$8$1$%s$%s", strings.Repeat("a", 32), strings.Repeat("b", 128))
	if !NeedsRehash(weaker) {
		t.Fatal("weaker settings need a rehash")
	}
}

func TestConcurrentHashesAreCapped(t *testing.T) {
	SetMaxConcurrentHashes(1)
	defer SetMaxConcurrentHashes(4)
	hash, _ := HashPassword("pw")
	var wg sync.WaitGroup
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if !VerifyPassword("pw", hash) {
				t.Error("verify under a cap of 1")
			}
		}()
	}
	wg.Wait()
}

func signer(t *testing.T) *TokenSigner {
	return NewTokenSigner(ring(t, strings.Repeat("x", 48)))
}

func TestTokenRoundTripAndTypeBinding(t *testing.T) {
	s := signer(t)
	token, err := s.Sign(ordered.New("sub", "1", "sid", "s"), SignOptions{Type: "access", ExpiresIn: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	payload, err := s.Verify(token, VerifyOptions{Type: "access"})
	if err != nil {
		t.Fatal(err)
	}
	if sid, _ := payload.String("sid"); sid != "s" {
		t.Fatalf("sid %q", sid)
	}
	if _, ok := payload.String("jti"); !ok {
		t.Fatal("no jti")
	}
	if want := []string{"sub", "sid", "iat", "exp", "jti"}; strings.Join(payload.Keys(), ",") != strings.Join(want, ",") {
		t.Fatalf("claim order %v", payload.Keys())
	}
	if _, err := s.Verify(token, VerifyOptions{Type: "email-verify"}); err != ErrWrongTokenType {
		t.Fatalf("other type: %v", err)
	}
}

func TestTokenClaimsFromStructsAndMaps(t *testing.T) {
	s := signer(t)
	type claims struct {
		UserID int    `json:"userId"`
		Role   string `json:"role"`
	}
	token, err := s.Sign(claims{7, "admin"}, SignOptions{Type: "access", ExpiresIn: time.Minute, NoJWTID: true, Subject: "7"})
	if err != nil {
		t.Fatal(err)
	}
	payload, _ := s.Verify(token, VerifyOptions{Type: "access"})
	if got := strings.Join(payload.Keys(), ","); got != "userId,role,iat,exp,sub" {
		t.Fatalf("claims %s", got)
	}
	if _, err := s.Sign(map[string]any{"a": 1}, SignOptions{Type: "access", ExpiresIn: time.Minute}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Sign([]int{1}, SignOptions{Type: "access", ExpiresIn: time.Minute}); err == nil {
		t.Fatal("an array as claims")
	}
	if _, err := s.Sign(nil, SignOptions{Type: "Access", ExpiresIn: time.Minute}); err == nil {
		t.Fatal("invalid type")
	}
	if _, err := s.Sign(nil, SignOptions{Type: "access"}); err == nil {
		t.Fatal("no expiry")
	}
}

func TestTokenExpiryAndClock(t *testing.T) {
	s := signer(t)
	token, _ := s.Sign(nil, SignOptions{Type: "access", ExpiresIn: time.Minute})
	now := NowSeconds()
	access := VerifyOptions{Type: "access"}
	if _, err := s.VerifyAt(token, access, now+60); err != nil {
		t.Fatalf("within tolerance: %v", err)
	}
	if _, err := s.VerifyAt(token, access, now+65); err != ErrTokenExpired {
		t.Fatalf("expired: %v", err)
	}
	if _, err := s.VerifyAt(token, access, now-10); err != ErrIssuedInFuture {
		t.Fatalf("future: %v", err)
	}
	if _, err := s.VerifyAt(token, VerifyOptions{Type: "access", MaxAge: 10 * time.Second}, now+30); err != ErrTokenTooOld {
		t.Fatalf("max age: %v", err)
	}
	later, _ := s.Sign(nil, SignOptions{Type: "access", ExpiresIn: time.Hour, NotBefore: time.Minute})
	if _, err := s.Verify(later, access); err != ErrNotYetValid {
		t.Fatalf("nbf: %v", err)
	}
	if _, err := s.WithClockTolerance(0).VerifyAt(token, access, now+60); err != ErrTokenExpired {
		t.Fatalf("no tolerance: %v", err)
	}
}

func TestIssuerAndAudience(t *testing.T) {
	k := ring(t, strings.Repeat("x", 48))
	a := NewTokenSigner(k).WithIssuer("flux").WithAudience("web", "cli")
	token, _ := a.Sign(nil, SignOptions{Type: "access", ExpiresIn: time.Minute})
	if _, err := a.Verify(token, VerifyOptions{Type: "access"}); err != nil {
		t.Fatal(err)
	}
	if _, err := NewTokenSigner(k).WithIssuer("other").Verify(token, VerifyOptions{Type: "access"}); err != ErrWrongIssuer {
		t.Fatal(err)
	}
	if _, err := NewTokenSigner(k).WithAudience("cli").Verify(token, VerifyOptions{Type: "access"}); err != ErrWrongAudience {
		t.Fatal(err)
	}
	listed, _ := NewTokenSigner(k).Sign(ordered.New("aud", []any{"x", "cli"}), SignOptions{Type: "access", ExpiresIn: time.Minute})
	if _, err := NewTokenSigner(k).WithAudience("cli").Verify(listed, VerifyOptions{Type: "access"}); err != nil {
		t.Fatalf("aud list: %v", err)
	}
}

func TestTokensRefuseBadInputCheaply(t *testing.T) {
	s := signer(t)
	access := VerifyOptions{Type: "access"}
	cases := map[string]error{"": ErrMalformedToken, "a.b": ErrMalformedToken, "a.b.c.d": ErrMalformedToken, strings.Repeat("a", 9000): ErrTokenTooLarge}
	for token, want := range cases {
		if _, err := s.Verify(token, access); err != want {
			t.Errorf("%.20q: %v, want %v", token, err, want)
		}
	}
	if _, err := s.Verify("x.y.z", VerifyOptions{Type: "Access"}); err != ErrInvalidTokenType {
		t.Fatal(err)
	}
	header := func(h string) string { return Base64URLEncode([]byte(h)) + ".e30.AA" }
	headers := map[string]error{
		`{"alg":"HS256","typ":"access+jwt","crit":["b64"]}`: ErrUnsupportedHeader,
		`{"alg":"HS256","typ":"access+jwt","kid":7}`:        ErrUnknownSigningKey,
		`{"alg":"HS256","typ":"access+jwt","kid":null}`:     ErrUnknownSigningKey,
		`{"alg":"HS384","typ":"access+jwt"}`:                ErrUnsupportedAlgorithm,
		`{"typ":"access+jwt"}`:                              ErrUnsupportedAlgorithm,
		`{"alg":"HS256","typ":"refresh+jwt"}`:               ErrWrongTokenType,
		`{"alg":"HS256"}`:                                   ErrWrongTokenType,
		`{"alg":"HS256","typ":"access+jwt"}`:                ErrInvalidSignature,
		`[1]`:                                               ErrMalformedToken,
		`{"alg":"HS256","typ":"access+jwt"} trailing`:       ErrMalformedToken,
		`{"alg":"HS256","typ":"access+jwt","alg":"none"}`:   ErrUnsupportedAlgorithm, // the last duplicate wins, as in JSON.parse
	}
	for h, want := range headers {
		if _, err := s.Verify(header(h), access); err != want {
			t.Errorf("%s: %v, want %v", h, err, want)
		}
	}
}

func TestTokenPayloadMustBeAnObjectWithNumbers(t *testing.T) {
	s := signer(t)
	sign := func(payload string) string {
		h := Base64URLEncode([]byte(fmt.Sprintf(`{"alg":"HS256","typ":"access+jwt","kid":"%s"}`, s.keyring.Kid(0))))
		input := h + "." + Base64URLEncode([]byte(payload))
		return input + "." + Base64URLEncode(s.mac("access", 0, input))
	}
	now := NowSeconds()
	cases := map[string]error{
		`[1]`:                  ErrInvalidPayload,
		`{}`:                   ErrNoExpiry,
		`{"exp":"9999999999"}`: ErrNoExpiry,
		`{"exp":1e999}`:        ErrNoExpiry,
		`{"exp":1}`:            ErrTokenExpired,
		fmt.Sprintf(`{"exp":%d,"nbf":"x"}`, now+60):             ErrNotYetValid,
		fmt.Sprintf(`{"exp":%d,"iat":"x"}`, now+60):             ErrIssuedInFuture,
		fmt.Sprintf(`{"exp":%d,"iat":null,"nbf":null}`, now+60): nil,
	}
	for payload, want := range cases {
		if _, err := s.Verify(sign(payload), VerifyOptions{Type: "access"}); err != want {
			t.Errorf("%s: %v, want %v", payload, err, want)
		}
	}
}

func TestRefreshIssueAndMatch(t *testing.T) {
	k := ring(t, strings.Repeat("k", 40))
	value, hash := NewRefreshToken(k, "rs_1")
	if id, _, ok := ParseRefreshCookie(value); !ok || id != "rs_1" {
		t.Fatalf("parse %s", value)
	}
	if MatchRefreshToken(k, value, hash, "") != RefreshCurrent {
		t.Fatal("current")
	}
	if MatchRefreshToken(k, value, "x", hash) != RefreshPrevious {
		t.Fatal("previous")
	}
	if MatchRefreshToken(k, "rs_1.nope", hash, "") != RefreshNone {
		t.Fatal("wrong secret")
	}
	if MatchRefreshToken(k, value, "", "") != RefreshNone {
		t.Fatal("no stored hashes")
	}
	for _, bad := range []string{"nodot", ".x", "x."} {
		if _, _, ok := ParseRefreshCookie(bad); ok {
			t.Errorf("%q parsed", bad)
		}
	}
	// Rotating AUTH_SECRET keeps the session.
	rotated := ring(t, strings.Repeat("n", 40), strings.Repeat("k", 40))
	if MatchRefreshToken(rotated, value, hash, "") != RefreshCurrent {
		t.Fatal("after rotation")
	}
}

func TestCookiesMatchTheNodeSerializer(t *testing.T) {
	if got := SetCookie(AccessTokenCookie, "abc", "/", 900, true); got != "tylix_access_token=abc; Max-Age=900; Path=/; HttpOnly; Secure; SameSite=Lax" {
		t.Fatal(got)
	}
	if got := ExpireCookie(RefreshTokenCookie, RefreshTokenPath, false); got != "tylix_refresh_token=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/api/auth; HttpOnly; SameSite=Lax" {
		t.Fatal(got)
	}
}

func TestSealRoundTrip(t *testing.T) {
	k := ring(t, strings.Repeat("s", 40))
	s := NewSealer(k)
	sealed, err := s.Seal(ordered.New("next", "/a?b=<c>", "n", 1), "oauth-state", time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	v, ok := s.Unseal(sealed, "oauth-state")
	if !ok {
		t.Fatal("refused")
	}
	if got, _ := ordered.MarshalString(v); got != `{"next":"/a?b=<c>","n":1}` {
		t.Fatal(got)
	}
	if _, ok := s.Unseal(sealed, "other"); ok {
		t.Fatal("other purpose")
	}
	var dst struct{ Next string }
	if !s.UnsealInto(sealed, "oauth-state", &dst) || dst.Next != "/a?b=<c>" {
		t.Fatalf("into: %+v", dst)
	}
	plain, _ := s.Seal("x", "", 0)
	if _, ok := s.Unseal(plain, "default"); !ok {
		t.Fatal(`"" is the default purpose`)
	}
	if _, ok := s.Unseal(strings.Repeat("a", 16385), ""); ok {
		t.Fatal("oversized")
	}
}

func TestLegacyAccessTokensOnly(t *testing.T) {
	const secret = "legacy-secret-for-tests-0123456789abcdef"
	ok, _ := SignLegacyToken(ordered.New("userId", 7), secret, time.Minute)
	claims, err := VerifyLegacyAccessToken(ok, secret)
	if err != nil {
		t.Fatal(err)
	}
	if v, _ := claims.Get("userId"); fmt.Sprint(v) != "7" {
		t.Fatalf("userId %v", v)
	}
	if _, err := VerifyLegacyAccessToken(ok, "another-secret"); err != ErrInvalidSignature {
		t.Fatal(err)
	}
	forever, _ := SignLegacyToken(ordered.New("userId", 7), secret, 0)
	if _, err := VerifyLegacyAccessToken(forever, secret); err != ErrNoExpiry {
		t.Fatal(err)
	}
	purpose, _ := SignLegacyToken(ordered.New("userId", 7, "purpose", "verify"), secret, time.Minute)
	if _, err := VerifyLegacyAccessToken(purpose, secret); err != ErrWrongTokenType {
		t.Fatal(err)
	}
	old, _ := SignLegacyToken(ordered.New("userId", 7, "exp", 1), secret, 0)
	if _, err := VerifyLegacyAccessToken(old, secret); err != ErrTokenExpired {
		t.Fatal(err)
	}
	for _, bad := range []string{"a.b.c", "a+b.c", ".x", "x."} {
		if _, err := VerifyLegacyAccessToken(bad, secret); err != ErrMalformedToken {
			t.Errorf("%q: %v", bad, err)
		}
	}
}

func TestVerifyAccessTokenTakesBothFormats(t *testing.T) {
	s := NewTokenSigner(ring(t, strings.Repeat("n", 40), strings.Repeat("o", 40)))
	jwt, _ := s.Sign(ordered.New("sid", "a"), SignOptions{Type: "access", ExpiresIn: time.Minute})
	legacy, _ := SignLegacyToken(ordered.New("userId", 1), strings.Repeat("n", 40), time.Minute)
	oldSecret, _ := SignLegacyToken(ordered.New("userId", 1), strings.Repeat("o", 40), time.Minute)
	verify, _ := s.Sign(nil, SignOptions{Type: "email-verify", ExpiresIn: time.Minute})
	cases := map[string]error{jwt: nil, legacy: nil, oldSecret: ErrInvalidSignature, verify: ErrWrongTokenType, "": ErrMalformedToken, "a.b.c.d": ErrMalformedToken, "abc": ErrMalformedToken}
	for token, want := range cases {
		if _, err := s.VerifyAccessToken(token); err != want {
			t.Errorf("%.30q: %v, want %v", token, err, want)
		}
	}
}

func TestTOTPRoundTrip(t *testing.T) {
	secret, err := GenerateTOTPSecret(0)
	if err != nil || len(secret) != 32 {
		t.Fatalf("secret %q %v", secret, err)
	}
	if _, err := GenerateTOTPSecret(10); err == nil {
		t.Fatal("80-bit secret")
	}
	at := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	code, _ := GenerateTOTP(secret, TOTPOptions{Time: at})
	r := VerifyTOTP(code, secret, VerifyTOTPOptions{TOTPOptions: TOTPOptions{Time: at.Add(25 * time.Second)}})
	if !r.Valid {
		t.Fatalf("%+v", r)
	}
	again := VerifyTOTP(code, secret, VerifyTOTPOptions{TOTPOptions: TOTPOptions{Time: at}, LastUsedStep: &r.Step})
	if again.Valid || !again.Replay {
		t.Fatalf("replay: %+v", again)
	}
	if _, err := TOTPURI(TOTPURIOptions{Secret: secret}); err == nil {
		t.Fatal("uri without issuer")
	}
}

func TestRecoveryCodesRoundTrip(t *testing.T) {
	codes, hashes := GenerateRecoveryCodes(0)
	if len(codes) != 10 || len(hashes) != 10 {
		t.Fatalf("%d codes", len(codes))
	}
	seen := map[string]bool{}
	for i, code := range codes {
		if len(code) != 11 || code[5] != '-' || strings.ContainsAny(code, "01OIL") || seen[code] {
			t.Fatalf("code %q", code)
		}
		seen[code] = true
		if got := VerifyRecoveryCode(strings.ToLower(code), hashes); got != i {
			t.Fatalf("%s: %d", code, got)
		}
	}
	if VerifyRecoveryCode(codes[0], nil) != -1 {
		t.Fatal("no hashes")
	}
}

func TestTimingSafeEqual(t *testing.T) {
	if !TimingSafeEqual("abc", "abc") || TimingSafeEqual("abc", "abd") || TimingSafeEqual("abc", "ab") || !TimingSafeEqual("", "") {
		t.Fatal("TimingSafeEqual")
	}
	if SHA256Hex("abc") != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		t.Fatal("SHA256Hex")
	}
	if len(RandomToken(32)) != 43 || len(RandomHex(16)) != 32 {
		t.Fatal("random sizes")
	}
}
