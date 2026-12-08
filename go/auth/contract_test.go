package auth_test

// The auth contract: contract/auth/vectors.json, generated from
// @tylix/auth by scripts/auth-vectors.mjs. Every case must behave exactly
// as it does on the Node backend.

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/auth"
	"github.com/tylixjs/tylix/go/ordered"
)

type vectors struct {
	ContractVersion int `json:"contractVersion"`
	Cookies         map[string]struct {
		Name string `json:"name"`
		Path string `json:"path"`
	} `json:"cookies"`
	HKDF []struct {
		Secret, Info, Salt, Hex string
		Length                  int
	} `json:"hkdf"`
	Kids []struct {
		Secret, Kid string
	} `json:"kids"`
	Passwords []struct {
		Password, Hash, Note string
		Valid                bool
	} `json:"passwords"`
	JWTs []struct {
		Secrets                  []string
		Type, Token, Error, Note string
		Valid                    bool
		Payload                  json.RawMessage
	} `json:"jwts"`
	Refresh []struct {
		Secret, Cookie, StoredHash string
	} `json:"refresh"`
	Seals []struct {
		Secrets               []string
		Purpose, Sealed, Note string
		Value                 json.RawMessage
	} `json:"seals"`
	LegacyTokens []struct {
		Secret, Token, Error, Note string
		Valid                      bool
		Payload                    json.RawMessage
	} `json:"legacyTokens"`
	TOTP []struct {
		Secret, Algorithm, Code string
		Time                    int64
		Digits, Period          int
	} `json:"totp"`
	TOTPVerify []struct {
		Code, Secret, Note string
		Time               int64
		Window             int
		LastUsedStep       *int64
		Result             struct {
			Valid  bool
			Step   *int64
			Replay bool
		}
	} `json:"totpVerify"`
	Base32 []struct {
		Hex, Base32 string
	} `json:"base32"`
	Base32Decoding []struct {
		Text string
		Hex  *string
	} `json:"base32Decoding"`
	TOTPURIs []struct {
		Secret, Issuer, Account, Algorithm, URI string
		Digits, Period                          int
	} `json:"totpUris"`
	Recovery []struct {
		Code   string
		Hashes []string
		Index  int
	} `json:"recovery"`
}

func load(t *testing.T) vectors {
	t.Helper()
	path := filepath.Join("..", "..", "contract", "auth", "vectors.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading %s: %v", path, err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	return v
}

func keyring(t *testing.T, secrets ...string) *auth.Keyring {
	t.Helper()
	k, err := auth.NewKeyring(secrets...)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// canonical rewrites JSON so that two documents with the same values and
// key order compare equal as strings.
func canonical(t *testing.T, raw []byte) string {
	t.Helper()
	v, err := ordered.Decode(raw)
	if err != nil {
		t.Fatalf("decoding %s: %v", raw, err)
	}
	s, err := ordered.MarshalString(v)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestContractVersion(t *testing.T) {
	if v := load(t).ContractVersion; v != 1 {
		t.Fatalf("contractVersion %d: a new contract version needs this package updated", v)
	}
}

func TestHKDFKeys(t *testing.T) {
	for _, c := range load(t).HKDF {
		if c.Salt != "tylix-auth/v2" {
			t.Fatalf("salt %q", c.Salt)
		}
		got := hex.EncodeToString(auth.DeriveKeyBytes(c.Secret, c.Info, c.Length))
		if got != c.Hex {
			t.Errorf("HKDF %s: got %s, want %s", c.Info, got, c.Hex)
		}
	}
}

func TestKeyIDs(t *testing.T) {
	for _, c := range load(t).Kids {
		if got := keyring(t, c.Secret).Kid(0); got != c.Kid {
			t.Errorf("kid: got %s, want %s", got, c.Kid)
		}
	}
}

func TestPasswords(t *testing.T) {
	t.Parallel()
	for _, c := range load(t).Passwords {
		if got := auth.VerifyPassword(c.Password, c.Hash); got != c.Valid {
			t.Errorf("password %q against %s (%s): got %v", c.Password, c.Hash, c.Note, got)
		}
	}
}

func TestTokens(t *testing.T) {
	for _, c := range load(t).JWTs {
		label := c.Note
		if label == "" {
			label = c.Error
		}
		signer := auth.NewTokenSigner(keyring(t, c.Secrets...))
		payload, err := signer.Verify(c.Token, auth.VerifyOptions{Type: c.Type})
		if c.Valid {
			if err != nil {
				t.Errorf("%s: refused (%v) a token Node accepts", label, err)
				continue
			}
			got, _ := ordered.MarshalString(payload)
			if want := canonical(t, c.Payload); got != want {
				t.Errorf("%s: payload %s, want %s", label, got, want)
			}
			continue
		}
		if err == nil {
			t.Errorf("%s: accepted a token Node refuses", label)
		} else if err.Error() != c.Error {
			t.Errorf("%s: error %q, want %q", label, err, c.Error)
		}
	}
}

func TestTokensSignedHereVerifyWithTheSameKeys(t *testing.T) {
	v := load(t)
	signer := auth.NewTokenSigner(keyring(t, v.JWTs[0].Secrets...))
	token, err := signer.Sign(ordered.New("sub", "42"), auth.SignOptions{Type: "access", ExpiresIn: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	var header struct{ Alg, Typ, Kid string }
	raw, _ := auth.Base64URLDecode(token[:indexByte(token, '.')])
	if err := json.Unmarshal(raw, &header); err != nil {
		t.Fatal(err)
	}
	if header.Alg != "HS256" || header.Typ != "access+jwt" || header.Kid != v.Kids[0].Kid {
		t.Fatalf("header %+v", header)
	}
	payload, err := signer.Verify(token, auth.VerifyOptions{Type: "access"})
	if err != nil {
		t.Fatal(err)
	}
	if sub, _ := payload.String("sub"); sub != "42" {
		t.Fatalf("sub %q", sub)
	}
}

func indexByte(s string, c byte) int {
	for i := 0; i < len(s); i++ {
		if s[i] == c {
			return i
		}
	}
	return -1
}

func TestRefreshTokens(t *testing.T) {
	for _, c := range load(t).Refresh {
		k := keyring(t, c.Secret)
		if got := auth.HashRefreshToken(k, c.Cookie, 0); got != c.StoredHash {
			t.Errorf("refresh hash %s, want %s", got, c.StoredHash)
		}
		if m := auth.MatchRefreshToken(k, c.Cookie, c.StoredHash, ""); m != auth.RefreshCurrent {
			t.Errorf("refresh match %v", m)
		}
	}
	if got := auth.Base64URLEncode([]byte{0xfb, 0xff}); got != "-_8" {
		t.Errorf("base64url alphabet: %s", got)
	}
}

func TestCookies(t *testing.T) {
	v := load(t)
	if c := v.Cookies["access"]; c.Name != auth.AccessTokenCookie || c.Path != auth.AccessTokenPath {
		t.Errorf("access cookie %+v", c)
	}
	if c := v.Cookies["refresh"]; c.Name != auth.RefreshTokenCookie || c.Path != auth.RefreshTokenPath {
		t.Errorf("refresh cookie %+v", c)
	}
}

func TestSealedValues(t *testing.T) {
	v := load(t)
	if len(v.Seals) == 0 {
		t.Fatal("no seal vectors")
	}
	for _, c := range v.Seals {
		label := c.Note
		if label == "" {
			label = c.Purpose
		}
		got, ok := auth.NewSealer(keyring(t, c.Secrets...)).Unseal(c.Sealed, c.Purpose)
		want := canonical(t, c.Value)
		if want == "null" {
			if ok {
				t.Errorf("%s: opened a value Node refuses", label)
			}
			continue
		}
		if !ok {
			t.Errorf("%s: refused a value Node opens", label)
			continue
		}
		if s, _ := ordered.MarshalString(got); s != want {
			t.Errorf("%s: got %s, want %s", label, s, want)
		}
	}
}

func TestLegacyTokens(t *testing.T) {
	v := load(t)
	if len(v.LegacyTokens) == 0 {
		t.Fatal("no legacy token vectors")
	}
	for _, c := range v.LegacyTokens {
		label := c.Note
		if label == "" {
			label = c.Error
		}
		payload, err := auth.VerifyLegacyAccessToken(c.Token, c.Secret)
		if c.Valid {
			if err != nil {
				t.Errorf("%s: refused (%v)", label, err)
				continue
			}
			got, _ := ordered.MarshalString(payload)
			if want := canonical(t, c.Payload); got != want {
				t.Errorf("payload %s, want %s", got, want)
			}
			continue
		}
		if err == nil || err.Error() != c.Error {
			t.Errorf("%s: got %v, want %q", label, err, c.Error)
		}
	}
}

func TestTOTPCodes(t *testing.T) {
	v := load(t)
	if len(v.TOTP) == 0 {
		t.Fatal("no TOTP vectors")
	}
	for _, c := range v.TOTP {
		code, err := auth.GenerateTOTP(c.Secret, auth.TOTPOptions{
			Time: time.UnixMilli(c.Time), Digits: c.Digits, Period: c.Period, Algorithm: c.Algorithm,
		})
		if err != nil || code != c.Code {
			t.Errorf("%s at %d: got %s (%v), want %s", c.Algorithm, c.Time, code, err, c.Code)
		}
	}
}

func TestTOTPVerify(t *testing.T) {
	for _, c := range load(t).TOTPVerify {
		label := c.Note
		if label == "" {
			label = c.Code
		}
		window := c.Window
		if window == 0 {
			window = -1 // the vectors' 0 is JS's window 0: the current period only
		}
		got := auth.VerifyTOTP(c.Code, c.Secret, auth.VerifyTOTPOptions{
			TOTPOptions:  auth.TOTPOptions{Time: time.UnixMilli(c.Time)},
			Window:       window,
			LastUsedStep: c.LastUsedStep,
		})
		want := c.Result
		if got.Valid != want.Valid || got.Replay != want.Replay || (want.Step != nil && got.Step != *want.Step) {
			t.Errorf("%s: got %+v, want valid=%v step=%v replay=%v", label, got, want.Valid, want.Step, want.Replay)
		}
	}
}

func TestBase32(t *testing.T) {
	v := load(t)
	for _, c := range v.Base32 {
		raw, _ := hex.DecodeString(c.Hex)
		if got := auth.Base32Encode(raw); got != c.Base32 {
			t.Errorf("encode %s: got %s, want %s", c.Hex, got, c.Base32)
		}
	}
	for _, c := range v.Base32Decoding {
		got, err := auth.Base32Decode(c.Text)
		switch {
		case c.Hex == nil && err == nil:
			t.Errorf("decode %q: accepted, Node refuses", c.Text)
		case c.Hex != nil && err != nil:
			t.Errorf("decode %q: %v", c.Text, err)
		case c.Hex != nil && hex.EncodeToString(got) != *c.Hex:
			t.Errorf("decode %q: got %x, want %s", c.Text, got, *c.Hex)
		}
	}
}

func TestTOTPURIs(t *testing.T) {
	for _, c := range load(t).TOTPURIs {
		got, err := auth.TOTPURI(auth.TOTPURIOptions{
			Secret: c.Secret, Issuer: c.Issuer, Account: c.Account,
			Digits: c.Digits, Period: c.Period, Algorithm: c.Algorithm,
		})
		if err != nil || got != c.URI {
			t.Errorf("got %s (%v)\nwant %s", got, err, c.URI)
		}
	}
}

func TestRecoveryCodes(t *testing.T) {
	v := load(t)
	if len(v.Recovery) == 0 {
		t.Fatal("no recovery code vectors")
	}
	for _, c := range v.Recovery {
		if got := auth.VerifyRecoveryCode(c.Code, c.Hashes); got != c.Index {
			t.Errorf("%q: got %d, want %d", c.Code, got, c.Index)
		}
	}
}
