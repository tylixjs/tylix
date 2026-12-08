// Package auth is Tylix authentication for Go: password hashes, signing
// keys, tokens, refresh sessions, sealed values, TOTP and recovery codes.
//
// It is byte-compatible with @tylix/auth (Node) and the tylix-auth crate
// (Rust): a password hashed by one verifies in the others, a token signed by
// one verifies in the others, and a refresh cookie or sealed value made by
// one is recognised by the others. So an app can move between backends
// without signing anyone out or locking anyone out.
// contract/auth/vectors.json, generated from the JS code, is the proof;
// contract_test.go runs it.
//
// The package stands alone: it needs no Tylix server and works in any Go
// program.
//
//   - HashPassword, VerifyPassword, NeedsRehash: scrypt hashes
//     (scrypt$N$r$p$salt$key, and legacy salt:key)
//   - Keyring: per-purpose keys derived from AUTH_SECRET (several during
//     rotation)
//   - TokenSigner: HS256 JWTs with the token type bound into header and key
//   - NewRefreshToken, MatchRefreshToken: refresh cookie values and the
//     hashes stored for them
//   - Sealer: AES-256-GCM sealed values (the OAuth state cookie, TOTP
//     secrets at rest)
//   - GenerateTOTP, VerifyTOTP, TOTPURI: authenticator-app codes
//   - GenerateRecoveryCodes, VerifyRecoveryCode: one-time recovery codes
//   - SetCookie, ExpireCookie and the cookie names: shared with Node
//   - SignLegacyToken, VerifyLegacyAccessToken: two-part tokens of
//     controllers made before 1.5
package auth
