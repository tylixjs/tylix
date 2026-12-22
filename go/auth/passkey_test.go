package auth_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.tylix.dev/auth"
	"go.tylix.dev/ordered"
)

// The passkeys and idTokens sections of contract/auth/vectors.json.
type newVectors struct {
	Passkeys struct {
		Registrations []struct {
			Name, Error string
			Response    auth.PasskeyResponse
			Expected    auth.PasskeyExpected
			Credential  *auth.PasskeyCredential
		}
		Logins []struct {
			Name, Error string
			Response    auth.PasskeyResponse
			Expected    auth.PasskeyExpected
			SignCount   int64
			Stored      struct {
				PublicKey string
				SignCount int64
			}
		}
	}
	IDTokens struct {
		Keys     json.RawMessage
		Expected auth.IDTokenExpected
		Cases    []struct {
			Name, Token, Error string
			Claims             json.RawMessage
		}
	}
}

func loadNewVectors(t *testing.T) newVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "contract", "auth", "vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v newVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Passkeys.Registrations) == 0 || len(v.Passkeys.Logins) == 0 || len(v.IDTokens.Cases) == 0 {
		t.Fatal("vectors.json has no passkeys or idTokens")
	}
	return v
}

func message(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func TestPasskeyVectors(t *testing.T) {
	v := loadNewVectors(t)
	for _, c := range v.Passkeys.Registrations {
		got, err := auth.VerifyPasskeyRegistration(c.Response, c.Expected)
		if message(err) != c.Error {
			t.Errorf("registration, %s: %q, want %q", c.Name, message(err), c.Error)
			continue
		}
		a, _ := json.Marshal(got)
		b, _ := json.Marshal(c.Credential)
		if string(a) != string(b) {
			t.Errorf("registration, %s: %s, want %s", c.Name, a, b)
		}
	}
	for _, c := range v.Passkeys.Logins {
		count, err := auth.VerifyPasskeyLogin(c.Response, c.Expected, c.Stored.PublicKey, c.Stored.SignCount)
		if message(err) != c.Error || count != c.SignCount {
			t.Errorf("login, %s: %d %q, want %d %q", c.Name, count, message(err), c.SignCount, c.Error)
		}
	}
}

func TestIDTokenVectors(t *testing.T) {
	v := loadNewVectors(t)
	decoded, err := ordered.Decode(v.IDTokens.Keys)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range v.IDTokens.Cases {
		claims, err := auth.VerifyIDToken(c.Token, decoded.([]any), v.IDTokens.Expected)
		if message(err) != c.Error {
			t.Errorf("%s: %q, want %q", c.Name, message(err), c.Error)
			continue
		}
		if err == nil {
			got, _ := ordered.Marshal(claims)
			want, _ := ordered.Decode(c.Claims)
			w, _ := ordered.Marshal(want)
			if string(got) != string(w) {
				t.Errorf("%s: %s, want %s", c.Name, got, w)
			}
		}
	}
}

func TestSignES256JWT(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKCS8PrivateKey(key)
	text := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
	now := time.Now().Unix()
	token, err := auth.SignES256JWT(ordered.New("iss", "team", "aud", "apple", "sub", "app", "iat", now, "exp", now+300, "nonce", "n"), text, "key-1")
	if err != nil {
		t.Fatal(err)
	}
	pub, _ := key.PublicKey.Bytes()
	jwk := ordered.New("kty", "EC", "crv", "P-256", "kid", "key-1", "x", auth.Base64URLEncode(pub[1:33]), "y", auth.Base64URLEncode(pub[33:]))
	if _, err := auth.VerifyIDToken(token, []any{jwk}, auth.IDTokenExpected{Issuer: "team", ClientID: "apple", Nonce: "n", Now: now}); err != nil {
		t.Fatal(err)
	}
	if _, err := auth.SignES256JWT(ordered.New(), "not a key", "k"); err == nil {
		t.Fatal("a key that isn't PEM must be refused")
	}
}
