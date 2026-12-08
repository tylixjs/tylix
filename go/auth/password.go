package auth

import (
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"math/bits"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"golang.org/x/crypto/scrypt"
	"golang.org/x/text/unicode/norm"
)

// Password hashes are compatible with @tylix/auth's hashPassword,
// verifyPassword and needsRehash.
//
// Format: scrypt$<N>$<r>$<p>$<salt>$<key>. The salt is 16 random bytes
// written as hex, and scrypt is given that hex TEXT as its salt (its ASCII
// bytes), not the bytes it encodes: that is what Node does with a string
// salt, and every stored hash depends on it. Input is NFC normalized first.
// Hashes from before 2.0 ("salt:key", Node's default scrypt settings)
// still verify, and NeedsRehash is true for them.
//
// One hash takes about 32 MiB and tens of milliseconds. At most
// MaxConcurrentHashes run at once (GOMAXPROCS by default), so a burst of
// logins queues instead of exhausting memory.

const (
	keyLength   = 64
	logCost     = 15 // N = 2^15, r = 8, p = 3: about 32 MiB per hash (OWASP)
	blockSize   = 8
	parallelism = 3

	// Limits when reading parameters back, so a corrupted or tampered row
	// can't make a login allocate gigabytes.
	maxLogCost     = 20
	maxBlockSize   = 32
	maxParallelism = 16
	maxKeyLength   = 128
)

// MaxPasswordBytes is the longest password accepted: hashing megabytes is
// a cheap way to burn CPU, and no real password is this long.
const MaxPasswordBytes = 1024

var (
	// ErrEmptyPassword is returned by HashPassword for "".
	ErrEmptyPassword = errors.New("auth: HashPassword needs a non-empty password")
	// ErrPasswordTooLong is returned by HashPassword past MaxPasswordBytes.
	ErrPasswordTooLong = fmt.Errorf("auth: passwords are limited to %d bytes", MaxPasswordBytes)
)

var hashSlots atomic.Pointer[chan struct{}]

func init() {
	SetMaxConcurrentHashes(runtime.GOMAXPROCS(0))
}

// SetMaxConcurrentHashes sets how many scrypt computations may run at
// once (each takes about 32 MiB). Values below 1 mean 1.
func SetMaxConcurrentHashes(n int) {
	slots := make(chan struct{}, max(n, 1))
	hashSlots.Store(&slots)
}

func derive(password, salt string, logN, r, p, length int) ([]byte, error) {
	slots := *hashSlots.Load()
	slots <- struct{}{}
	defer func() { <-slots }()
	return scrypt.Key([]byte(password), []byte(salt), 1<<logN, r, p, length)
}

// HashPassword hashes a password for storage.
func HashPassword(password string) (string, error) {
	if password == "" {
		return "", ErrEmptyPassword
	}
	if len(password) > MaxPasswordBytes {
		return "", ErrPasswordTooLong
	}
	salt := RandomHex(16)
	key, err := derive(norm.NFC.String(password), salt, logCost, blockSize, parallelism, keyLength)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("scrypt$%d$%d$%d$%s$%s", 1<<logCost, blockSize, parallelism, salt, hex.EncodeToString(key)), nil
}

type parsedHash struct {
	logN, r, p int
	salt       string
	key        []byte
}

func isHex(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F') {
			return false
		}
	}
	return true
}

func parseCurrent(stored string) (parsedHash, bool) {
	parts := strings.Split(stored, "$")
	if len(parts) != 6 || parts[0] != "scrypt" {
		return parsedHash{}, false
	}
	// JS Number() accepts things like "32768.0"; real hashes only ever
	// have plain integers, and refusing the rest is the safer side.
	n, errN := strconv.ParseUint(parts[1], 10, 64)
	r, errR := strconv.ParseUint(parts[2], 10, 32)
	p, errP := strconv.ParseUint(parts[3], 10, 32)
	salt, keyHex := parts[4], parts[5]
	if errN != nil || errR != nil || errP != nil {
		return parsedHash{}, false
	}
	if len(salt) < 16 || len(salt) > 128 || !isHex(salt) || !isHex(keyHex) {
		return parsedHash{}, false
	}
	if n < 2 || n&(n-1) != 0 || n > 1<<maxLogCost {
		return parsedHash{}, false
	}
	if r < 1 || r > maxBlockSize || p < 1 || p > maxParallelism {
		return parsedHash{}, false
	}
	// Node's Buffer.from(hex) stops at the first odd nibble; real keys are
	// even length.
	key, err := hex.DecodeString(keyHex)
	if err != nil || len(key) < 16 || len(key) > maxKeyLength {
		return parsedHash{}, false
	}
	return parsedHash{logN: bits.TrailingZeros64(n), r: int(r), p: int(p), salt: salt, key: key}, true
}

func (h parsedHash) matches(password string) bool {
	derived, err := derive(password, h.salt, h.logN, h.r, h.p, len(h.key))
	return err == nil && subtle.ConstantTimeCompare(derived, h.key) == 1
}

func verifyCurrent(password, stored string) bool {
	parsed, ok := parseCurrent(stored)
	if !ok {
		return false
	}
	normalized := norm.NFC.String(password)
	if parsed.matches(normalized) {
		return true
	}
	// Hashes made before normalization was added used the raw input.
	return normalized != password && parsed.matches(password)
}

func verifyLegacy(password, stored string) bool {
	salt, keyHex, ok := strings.Cut(stored, ":")
	if !ok || strings.Contains(keyHex, ":") || salt == "" || !isHex(keyHex) {
		return false
	}
	key, err := hex.DecodeString(keyHex)
	if err != nil || len(key) != keyLength {
		return false
	}
	// Node's scrypt defaults: N = 16384, r = 8, p = 1.
	derived, err := derive(password, salt, 14, 8, 1, keyLength)
	return err == nil && subtle.ConstantTimeCompare(derived, key) == 1
}

// A real hash of a random password, made once: verifying against it costs
// what a real verification costs.
var dummyHash = sync.OnceValue(func() string {
	h, err := HashPassword(RandomHex(24))
	if err != nil {
		panic("tylix/auth: dummy hash: " + err.Error())
	}
	return h
})

// VerifyPassword checks a password against a stored hash.
//
// Pass "" as stored when the account doesn't exist: the same scrypt work
// is still done, against a dummy hash, so response times don't reveal
// which emails are registered.
func VerifyPassword(password, stored string) bool {
	if stored == "" || password == "" || len(password) > MaxPasswordBytes {
		verifyCurrent(RandomHex(12), dummyHash())
		return false
	}
	if strings.HasPrefix(stored, "scrypt$") {
		return verifyCurrent(password, stored)
	}
	return verifyLegacy(password, stored)
}

// NeedsRehash is true when a stored hash uses an old format or weaker
// settings than HashPassword does now. Check it after a successful login
// and store a fresh hash when it says so.
func NeedsRehash(stored string) bool {
	if !strings.HasPrefix(stored, "scrypt$") {
		return true
	}
	parsed, ok := parseCurrent(stored)
	if !ok {
		return true
	}
	return parsed.logN < logCost || parsed.r < blockSize || parsed.p < parallelism || len(parsed.key) < keyLength
}
