package auth

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"strings"
	"time"

	"github.com/tylixjs/tylix/go/ordered"
)

// Sealer is authenticated encryption for small values handed to the
// browser (the OAuth state cookie) or kept secret at rest (TOTP secrets),
// as createSealer in @tylix/auth makes them:
//
//	v1.<kid>.<iv>.<ciphertext>
//
// AES-256-GCM with a key per purpose (seal:<purpose>), the purpose bound
// in as additional data, and an optional expiry sealed inside
// ({"v": value, "exp": seconds}). A value sealed by one backend opens on
// every other.
type Sealer struct {
	keyring *Keyring
}

const maxSealedLength = 16384

// NewSealer makes a sealer with the keys of k.
func NewSealer(k *Keyring) *Sealer { return &Sealer{keyring: k} }

func purposeOrDefault(purpose string) string {
	if purpose == "" {
		return "default"
	}
	return purpose
}

func (s *Sealer) aead(purpose string, index int) cipher.AEAD {
	block, err := aes.NewCipher(s.keyring.AESKey("seal:"+purpose, index))
	if err != nil {
		panic("tylix/auth: AES: " + err.Error()) // the key is always 32 bytes
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		panic("tylix/auth: GCM: " + err.Error())
	}
	return gcm
}

// Seal seals value (anything JSON can hold) for purpose ("" means
// "default"), readable for expiresIn (0: for good).
func (s *Sealer) Seal(value any, purpose string, expiresIn time.Duration) (string, error) {
	purpose = purposeOrDefault(purpose)
	body := ordered.New("v", value)
	if expiresIn > 0 {
		body.Set("exp", NowSeconds()+int64(expiresIn/time.Second))
	}
	plaintext, err := ordered.Marshal(body)
	if err != nil {
		return "", err
	}
	iv := RandomBytes(12)
	ciphertext := s.aead(purpose, 0).Seal(nil, iv, plaintext, []byte(purpose))
	return "v1." + s.keyring.Kid(0) + "." + Base64URLEncode(iv) + "." + Base64URLEncode(ciphertext), nil
}

// Unseal returns the value (decoded as ordered.Decode does), or false for
// anything forged, altered, expired, sealed for another purpose or with an
// unknown key.
func (s *Sealer) Unseal(sealed, purpose string) (any, bool) {
	purpose = purposeOrDefault(purpose)
	if len(sealed) > maxSealedLength && utf16Length(sealed) > maxSealedLength {
		return nil, false
	}
	parts := strings.Split(sealed, ".")
	if len(parts) != 4 || parts[0] != "v1" {
		return nil, false
	}
	index := s.keyring.IndexOfKid(parts[1])
	if index == -1 {
		return nil, false
	}
	iv, err := Base64URLDecode(parts[2])
	if err != nil || len(iv) != 12 {
		return nil, false
	}
	ciphertext, err := Base64URLDecode(parts[3])
	if err != nil {
		return nil, false
	}
	plaintext, err := s.aead(purpose, index).Open(nil, iv, ciphertext, []byte(purpose))
	if err != nil {
		return nil, false
	}
	body, err := ordered.DecodeObject(plaintext)
	if err != nil {
		return nil, false
	}
	if exp, ok := body.Get("exp"); ok && exp != nil {
		e, isNumber := ordered.Number(exp)
		if !isNumber || float64(NowSeconds()) >= e {
			return nil, false
		}
	}
	v, _ := body.Get("v")
	return v, true
}

// UnsealInto is Unseal, decoding the value into dst with encoding/json.
func (s *Sealer) UnsealInto(sealed, purpose string, dst any) bool {
	v, ok := s.Unseal(sealed, purpose)
	if !ok {
		return false
	}
	raw, err := ordered.Marshal(v)
	if err != nil {
		return false
	}
	return json.Unmarshal(raw, dst) == nil
}
