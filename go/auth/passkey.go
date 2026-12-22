package auth

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"math/big"
	"slices"
)

// Passkeys (WebAuthn), as mfa/passkeys.js of @tylix/auth checks them:
// ES256 and RS256, no attestation, the same refusals. A passkey added on
// one backend signs in on every other.

// PasskeyError is why a passkey's answer was refused, for the log.
type PasskeyError string

func (e PasskeyError) Error() string { return string(e) }

const (
	coseES256 = -7
	coseRS256 = -257

	flagPresent    = 0x01
	flagVerified   = 0x04
	flagBackedUp   = 0x10
	flagCredential = 0x40
	flagExtensions = 0x80
)

// PasskeyResponse is the JSON of a PublicKeyCredential: what
// navigator.credentials.create() and .get() answer.
type PasskeyResponse struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Response *struct {
		ClientDataJSON    string   `json:"clientDataJSON"`
		AttestationObject string   `json:"attestationObject"`
		AuthenticatorData string   `json:"authenticatorData"`
		Signature         string   `json:"signature"`
		Transports        []string `json:"transports"`
	} `json:"response"`
}

// PasskeyExpected is what an answer must be for.
type PasskeyExpected struct {
	Challenge string   `json:"challenge"`
	RPID      string   `json:"rpId"`
	Origins   []string `json:"origins"`
}

// PasskeyCredential is what to store of a new passkey.
type PasskeyCredential struct {
	ID         string   `json:"id"`
	PublicKey  string   `json:"publicKey"`
	SignCount  int64    `json:"signCount"`
	Transports []string `json:"transports"`
	BackedUp   bool     `json:"backedUp"`
}

func checkClientData(encoded, kind string, expected PasskeyExpected) ([]byte, error) {
	raw, err := Base64URLDecode(encoded)
	if err != nil {
		return nil, PasskeyError("malformed")
	}
	var data struct {
		Type        any `json:"type"`
		Challenge   any `json:"challenge"`
		Origin      any `json:"origin"`
		CrossOrigin any `json:"crossOrigin"`
	}
	if json.Unmarshal(raw, &data) != nil {
		return nil, PasskeyError("malformed")
	}
	if data.Type != kind {
		return nil, PasskeyError("wrong_type")
	}
	if challenge, ok := data.Challenge.(string); !ok || !TimingSafeEqual(challenge, expected.Challenge) {
		return nil, PasskeyError("challenge_mismatch")
	}
	origin, _ := data.Origin.(string)
	if !slices.Contains(expected.Origins, origin) || data.CrossOrigin == true {
		return nil, PasskeyError("origin_mismatch")
	}
	return raw, nil
}

func checkAuthenticatorData(data []byte, rpID string) (flags byte, count int64, err error) {
	if len(data) < 37 {
		return 0, 0, PasskeyError("malformed")
	}
	if hash := sha256.Sum256([]byte(rpID)); string(data[:32]) != string(hash[:]) {
		return 0, 0, PasskeyError("rp_mismatch")
	}
	flags = data[32]
	if flags&flagPresent == 0 {
		return 0, 0, PasskeyError("user_not_present")
	}
	if flags&flagVerified == 0 {
		return 0, 0, PasskeyError("user_not_verified")
	}
	return flags, int64(binary.BigEndian.Uint32(data[33:37])), nil
}

// coseKey reads a stored COSE public key: *ecdsa.PublicKey or *rsa.PublicKey.
func coseKey(raw []byte) (crypto.PublicKey, error) {
	v, end, err := decodeCBOR(raw, 0, 0)
	m, ok := v.(cborMap)
	if err != nil || !ok || end != len(raw) {
		return nil, PasskeyError("unsupported_key")
	}
	bytesAt := func(k int64) []byte { b, _ := m[k].([]byte); return b }
	kty, alg := m[int64(1)], m[int64(3)]
	switch {
	case kty == int64(2) && alg == int64(coseES256) && m[int64(-1)] == int64(1):
		if key, ok := p256Key(bytesAt(-2), bytesAt(-3)); ok {
			return key, nil
		}
	case kty == int64(3) && alg == int64(coseRS256):
		if key, ok := rsaKey(bytesAt(-1), bytesAt(-2)); ok {
			return key, nil
		}
	}
	return nil, PasskeyError("unsupported_key")
}

func p256Key(x, y []byte) (*ecdsa.PublicKey, bool) {
	if len(x) != 32 || len(y) != 32 {
		return nil, false
	}
	// Refuses a point that isn't on the curve.
	key, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), slices.Concat([]byte{4}, x, y))
	return key, err == nil
}

// rsaKey is a key of 2048 to 8192 bits.
func rsaKey(n, e []byte) (*rsa.PublicKey, bool) {
	exponent := new(big.Int).SetBytes(e)
	if len(n) < 256 || len(n) > 1024 || !exponent.IsInt64() || exponent.Int64() < 3 || exponent.Int64() > 1<<31-1 {
		return nil, false
	}
	return &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(exponent.Int64())}, true
}

var knownTransports = []string{"ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"}

// VerifyPasskeyRegistration checks what a device answered to
// navigator.credentials.create(). The error is a PasskeyError.
func VerifyPasskeyRegistration(response PasskeyResponse, expected PasskeyExpected) (*PasskeyCredential, error) {
	malformed := PasskeyError("malformed")
	r := response.Response
	if response.Type != "public-key" || r == nil {
		return nil, malformed
	}
	if _, err := checkClientData(r.ClientDataJSON, "webauthn.create", expected); err != nil {
		return nil, err
	}
	raw, err := Base64URLDecode(r.AttestationObject)
	if err != nil {
		return nil, malformed
	}
	v, end, err := decodeCBOR(raw, 0, 0)
	attestation, ok := v.(cborMap)
	if err != nil || !ok || end != len(raw) {
		return nil, malformed
	}
	data, ok := attestation["authData"].([]byte)
	if !ok {
		return nil, malformed
	}
	flags, count, err := checkAuthenticatorData(data, expected.RPID)
	if err != nil {
		return nil, err
	}
	// aaguid (16), the credential id's length (2), the id, the public key.
	if flags&flagCredential == 0 || len(data) < 55 {
		return nil, malformed
	}
	n := int(binary.BigEndian.Uint16(data[53:55]))
	if n == 0 || n > 1023 || 55+n >= len(data) {
		return nil, malformed
	}
	id := Base64URLEncode(data[55 : 55+n])
	if id != response.ID {
		return nil, malformed
	}
	_, end, err = decodeCBOR(data, 55+n, 0)
	if err != nil || (end != len(data) && flags&flagExtensions == 0) {
		return nil, malformed
	}
	publicKey := data[55+n : end]
	if _, err := coseKey(publicKey); err != nil {
		return nil, err
	}
	transports := []string{}
	for _, t := range knownTransports {
		if slices.Contains(r.Transports, t) {
			transports = append(transports, t)
		}
	}
	return &PasskeyCredential{ID: id, PublicKey: Base64URLEncode(publicKey), SignCount: count,
		Transports: transports, BackedUp: flags&flagBackedUp != 0}, nil
}

// VerifyPasskeyLogin checks what a device answered to
// navigator.credentials.get() against the stored credential, and returns
// the count to store. The error is a PasskeyError.
func VerifyPasskeyLogin(response PasskeyResponse, expected PasskeyExpected, publicKey string, signCount int64) (int64, error) {
	r := response.Response
	if response.Type != "public-key" || r == nil {
		return 0, PasskeyError("malformed")
	}
	client, err := checkClientData(r.ClientDataJSON, "webauthn.get", expected)
	if err != nil {
		return 0, err
	}
	data, err := Base64URLDecode(r.AuthenticatorData)
	if err != nil {
		return 0, PasskeyError("malformed")
	}
	_, count, err := checkAuthenticatorData(data, expected.RPID)
	if err != nil {
		return 0, err
	}
	stored, err := Base64URLDecode(publicKey)
	if err != nil {
		return 0, PasskeyError("malformed")
	}
	key, err := coseKey(stored)
	if err != nil {
		return 0, err
	}
	signature, err := Base64URLDecode(r.Signature)
	if err != nil {
		return 0, PasskeyError("malformed")
	}
	clientHash := sha256.Sum256(client)
	digest := sha256.Sum256(slices.Concat(data, clientHash[:]))
	valid := false
	switch key := key.(type) {
	case *ecdsa.PublicKey:
		valid = ecdsa.VerifyASN1(key, digest[:], signature)
	case *rsa.PublicKey:
		valid = rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], signature) == nil
	}
	if !valid {
		return 0, PasskeyError("bad_signature")
	}
	// Devices that count never repeat a number; two that do share one key,
	// so one is a copy. Synced passkeys always say 0.
	if (count > 0 || signCount > 0) && count <= signCount {
		return 0, PasskeyError("counter")
	}
	return count, nil
}
