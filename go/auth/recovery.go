package auth

import (
	"strings"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// One-time recovery codes for when the authenticator app is lost, as in
// @tylix/auth: show the codes once, store only their hashes, and remove a
// hash once its code has been used.

// No 0/O/1/I/L: codes are read off paper and typed by hand.
const recoveryAlphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"

var upper = cases.Upper(language.Und)

// jsUpper is String#toUpperCase: full Unicode case mapping, not locale
// sensitive ("ß" becomes "SS").
func jsUpper(s string) string {
	return upper.String(toWellFormed(s))
}

func normalizeRecoveryCode(code string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, jsUpper(code))
}

func recoveryHash(normalized string) string {
	return SHA256Hex("tylix-recovery:" + normalized)
}

// GenerateRecoveryCodes makes count fresh codes (10 when 0), each about
// 50 bits ("ABCDE-FGHJK"). Show codes to the user once; store only hashes.
func GenerateRecoveryCodes(count int) (codes, hashes []string) {
	if count <= 0 {
		count = 10
	}
	// Rejection sampling: bytes >= 248 (31 * 8) are skipped, so every
	// character is exactly equally likely.
	limit := byte(len(recoveryAlphabet) * (256 / len(recoveryAlphabet)))
	for range count {
		raw := make([]byte, 0, 10)
		for len(raw) < 10 {
			for _, b := range RandomBytes(16) {
				if b < limit && len(raw) < 10 {
					raw = append(raw, recoveryAlphabet[int(b)%len(recoveryAlphabet)])
				}
			}
		}
		code := string(raw[:5]) + "-" + string(raw[5:])
		codes = append(codes, code)
		hashes = append(hashes, recoveryHash(normalizeRecoveryCode(code)))
	}
	return codes, hashes
}

// VerifyRecoveryCode is the index of the stored hash this code matches,
// or -1. Remove that hash afterwards: every recovery code works once.
// Case, spaces and dashes in the typed code don't matter.
func VerifyRecoveryCode(code string, hashes []string) int {
	normalized := normalizeRecoveryCode(code)
	if len(normalized) != 10 || hashes == nil {
		return -1
	}
	hash := recoveryHash(normalized)
	found := -1
	for i, stored := range hashes {
		if TimingSafeEqual(stored, hash) && found == -1 {
			found = i
		}
	}
	return found
}
