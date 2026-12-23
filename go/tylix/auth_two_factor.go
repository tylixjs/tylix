package tylix

import (
	"context"
	"net/url"
	"strings"
	"time"

	"go.tylix.dev/auth"
	"go.tylix.dev/db"
	"go.tylix.dev/internal/jsstr"
	"go.tylix.dev/ordered"
)

// Signing in with a second step: createTwoFactor in @tylix/auth and the
// twoFactor methods of the generated AuthController, on the same table
// (auth_two_factor), cookie and counters, so a sign-in begun on a Node
// server finishes on a Go one.
//
// A password, a link or a provider proves the first step. The browser then
// gets a cookie that says so instead of a session, which starts once a code
// from the authenticator app (or a recovery code) is accepted. Each code
// works once, and an account gets five tries per 15 minutes.

const (
	twoFactorTable  = "auth_two_factor"
	twoFactorType   = "two-factor"
	twoFactorCookie = "auth.two-factor"
	twoFactorTTL    = 10 * time.Minute
	recoveryCodes   = 10
)

// twoFactorRow is the user's row, confirmed or not. Only a database without
// the table counts as "off": any other error is one, so trouble with the
// database never skips the second step.
func (st *authState) twoFactorRow(ctx context.Context, userID any) (db.Row, error) {
	row, err := st.db.Table(twoFactorTable).Where("user_id", userID).First(ctx)
	if err != nil && db.IsMissingTable(err) {
		st.twoFactorWarning.Do(func() {
			st.log.Warn(`[auth] Two-factor sign-in is off: there is no auth_two_factor table. Run "tylix make:auth" and "tylix migrate" to add it.`)
		})
		return nil, nil
	}
	return row, err
}

// twoFactorOn is the row of a user who has it on, else nil.
func (st *authState) twoFactorOn(ctx context.Context, userID any) (db.Row, error) {
	row, err := st.twoFactorRow(ctx, userID)
	if err != nil || row == nil {
		return nil, err
	}
	if _, confirmed := rowTime(row, "confirmed_at"); !confirmed {
		return nil, nil
	}
	return row, nil
}

func recoveryHashes(row db.Row) []string {
	text, _ := rowText(row, "recovery_codes")
	v, err := ordered.Decode([]byte(text))
	list, _ := v.([]any)
	if err != nil {
		return nil
	}
	hashes := make([]string, 0, len(list))
	for _, item := range list {
		if s, ok := item.(string); ok {
			hashes = append(hashes, s)
		}
	}
	return hashes
}

func hashesText(hashes []string) string {
	list := make([]any, len(hashes))
	for i, h := range hashes {
		list[i] = h
	}
	text, _ := ordered.Marshal(list)
	return string(text)
}

// twoFactorFingerprint: a new password ends sign-ins that were waiting for
// their code.
func twoFactorFingerprint(user db.Row) string {
	return sha256Hex("two-factor:" + userText(user, "password"))[:32]
}

// verifyTwoFactorSecret is the time step of a right code, 0 for a wrong one.
func (st *authState) verifyTwoFactorSecret(row db.Row, code string) int64 {
	sealed, _ := rowText(row, "secret")
	v, _ := st.sealer.Unseal(sealed, "totp")
	secret, ok := v.(string)
	if !ok {
		return 0
	}
	stored, _ := row.Get("last_step")
	last, _ := db.Int64(stored)
	return auth.VerifyTOTP(code, secret, auth.VerifyTOTPOptions{LastUsedStep: &last}).Step
}

// twoFactorResult is what a code led to.
type twoFactorResult struct {
	ok         bool
	retryAfter int64
	lastTry    bool
	recovery   bool
	left       int
	codes      []string
}

// tryCode is one try with a code, counted for the account.
func (st *authState) tryCode(ctx context.Context, userID any, verify func() (*twoFactorResult, error)) (twoFactorResult, error) {
	account := jsString(userID)
	verdict, last, err := st.twoFactorTries.Take(ctx, st.store, account)
	if err != nil {
		return twoFactorResult{}, err
	}
	if !verdict.Allowed {
		return twoFactorResult{retryAfter: verdict.RetryAfter}, nil
	}
	result, err := verify()
	if err != nil {
		return twoFactorResult{}, err
	}
	if result == nil {
		return twoFactorResult{lastTry: last}, nil
	}
	result.ok = true
	return *result, st.twoFactorTries.Reset(ctx, st.store, account)
}

// swap is a check-and-set: true for the one request that changed the row
// from what it read.
func (st *authState) swapTwoFactor(ctx context.Context, row db.Row, column string, values *ordered.Object) (bool, error) {
	id, _ := row.Get("id")
	was, _ := row.Get(column)
	changed, err := st.db.Table(twoFactorTable).Where("id", id).Where(column, was).TouchUpdate(ctx, values)
	return changed == 1, err
}

// checkCode takes a code from the app, or a recovery code, and uses it up.
func (st *authState) checkCode(ctx context.Context, userID any, code string) (twoFactorResult, error) {
	return st.tryCode(ctx, userID, func() (*twoFactorResult, error) {
		row, err := st.twoFactorOn(ctx, userID)
		if err != nil || row == nil {
			return nil, err
		}
		code = strings.Join(strings.Fields(code), "")
		if len(code) == 6 && strings.Trim(code, "0123456789") == "" {
			step := st.verifyTwoFactorSecret(row, code)
			if step == 0 {
				return nil, nil
			}
			won, err := st.swapTwoFactor(ctx, row, "last_step", ordered.New("last_step", step))
			if err != nil || !won {
				return nil, err
			}
			return &twoFactorResult{}, nil
		}
		hashes := recoveryHashes(row)
		index := auth.VerifyRecoveryCode(code, hashes)
		if index == -1 {
			return nil, nil
		}
		left := append(append([]string{}, hashes[:index]...), hashes[index+1:]...)
		won, err := st.swapTwoFactor(ctx, row, "recovery_codes", ordered.New("recovery_codes", hashesText(left)))
		if err != nil || !won {
			return nil, err
		}
		return &twoFactorResult{recovery: true, left: len(left)}, nil
	})
}

func codeText(c *Ctx) string {
	switch v := bodyField(c, "code").(type) {
	case nil, bool, []any, *ordered.Object:
		return ""
	default:
		return jsString(v)
	}
}

func wrongCode(c *Ctx, result twoFactorResult) (any, error) {
	if result.retryAfter > 0 {
		return tooMany(c, result.retryAfter, "Too many wrong codes.")
	}
	return invalidField(c, "code", "This code is wrong or was used already.")
}

// signIn is AuthController.signIn, for someone who proved who they are with
// a password, a link or a provider. It starts their session or, when their
// account has two-factor sign-in, starts waiting for the code. The app's
// OnLogin hooks run once the sign-in is complete.
func (st *authState) signIn(c *Ctx, user db.Row, method string, persistent bool) (cookies []string, waiting bool, err error) {
	row, err := st.twoFactorOn(c.Context(), userID(user))
	if err != nil {
		return nil, false, err
	}
	if row != nil {
		token, err := st.sessions.signer.Sign(ordered.New("uid", userID(user), "m", method, "p", persistent, "f", twoFactorFingerprint(user)),
			auth.SignOptions{Type: twoFactorType, ExpiresIn: twoFactorTTL})
		if err != nil {
			return nil, false, err
		}
		secure := st.stateCookieSecure(c)
		return []string{auth.SetCookie(hostCookieName(twoFactorCookie, secure), token, "/", int64(twoFactorTTL/time.Second), secure)}, true, nil
	}
	if err := st.runLoginHooks(c, user); err != nil {
		return nil, false, &signInRefused{err}
	}
	cookies, err = st.startSession(c, user, method, persistent)
	return cookies, false, err
}

// signInRefused is an OnLogin hook's error.
type signInRefused struct{ err error }

func (e *signInRefused) Error() string { return e.err.Error() }
func (e *signInRefused) Unwrap() error { return e.err }

// signedInAnswer is the answer to code that signed someone in.
func signedInAnswer(user db.Row, waiting bool) any {
	if waiting {
		return ordered.New("twoFactor", true)
	}
	return ordered.New("user", safeUser(user))
}

// askForCode is the login page's second step, for a sign-in that came by a
// link or a provider.
func askForCode(returnTo string) string {
	return "/login?two_factor=1&next=" + jsstr.EncodeURIComponent(returnTo)
}

func (st *authState) clearTwoFactorCookie(c *Ctx) string {
	secure := st.stateCookieSecure(c)
	return auth.ExpireCookie(hostCookieName(twoFactorCookie, secure), "/", secure)
}

func (st *authState) twoFactorChanged(c *Ctx, kind, title, message string) error {
	event := st.record(c, kind, c.User().UserID, "", "")
	user, err := findUser(c.Context(), st.db, c.User().UserID)
	if user != nil {
		st.notify(user, title, message, event)
	}
	return err
}

func authTwoFactorStatus(c *Ctx) (any, error) {
	row, err := authOf(c).twoFactorOn(c.Context(), c.User().UserID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return ordered.New("enabled", false, "confirmedAt", nil, "recoveryCodesLeft", 0), nil
	}
	at, _ := rowTime(row, "confirmed_at")
	return ordered.New("enabled", true, "confirmedAt", db.ISOFromMs(at), "recoveryCodesLeft", len(recoveryHashes(row))), nil
}

func authTwoFactorSetup(c *Ctx) (any, error) {
	st, ctx, me := authOf(c), c.Context(), c.User()
	limit, err := st.changePasswordLimiter.Hit(ctx, st.store, jsString(me.UserID))
	if err != nil {
		return nil, err
	}
	if !limit.Allowed {
		return tooMany(c, limit.RetryAfter, "Too many requests.")
	}
	user, err := findUser(ctx, st.db, me.UserID)
	if err != nil {
		return nil, err
	}
	if user == nil || !auth.VerifyPassword(bodyText(c, "password"), userText(user, "password")) {
		return invalidField(c, "password", "Your current password is incorrect.")
	}
	const alreadyOn = "Two-factor sign-in is already on."
	id := userID(user)
	if row, err := st.twoFactorOn(ctx, id); err != nil {
		return nil, err
	} else if row != nil {
		return replyError(c, 409, alreadyOn)
	}
	secret, err := auth.GenerateTOTPSecret(0)
	if err != nil {
		return nil, err
	}
	sealed, err := st.sealer.Seal(secret, "totp", 0)
	if err != nil {
		return nil, err
	}
	if _, err := st.db.Table(twoFactorTable).Where("user_id", id).WhereNull("confirmed_at").Delete(ctx); err != nil {
		return nil, err
	}
	_, err = st.db.Table(twoFactorTable).Insert(ctx, ordered.New("user_id", id, "secret", sealed, "last_step", 0, "recovery_codes", "[]",
		"created_at", db.NowISO(), "updated_at", db.NowISO()))
	if err != nil {
		// user_id is unique: another request was first.
		if row, _ := st.twoFactorOn(ctx, id); row != nil {
			return replyError(c, 409, alreadyOn)
		}
		return nil, err
	}
	uri, err := auth.TOTPURI(auth.TOTPURIOptions{Secret: secret, Issuer: st.issuer(), Account: userText(user, "email")})
	if err != nil {
		return nil, err
	}
	c.Header().Set("Cache-Control", "no-store")
	return ordered.New("secret", secret, "uri", uri), nil
}

// issuer is the app's name in the authenticator app.
func (st *authState) issuer() string {
	host := "localhost"
	if u, err := url.Parse(st.appURL); st.appURLSet && err == nil && u.Hostname() != "" {
		host = u.Hostname()
	}
	return cmpOr(st.env.Get("APP_NAME"), host)
}

func authTwoFactorConfirm(c *Ctx) (any, error) {
	st, ctx, id := authOf(c), c.Context(), c.User().UserID
	result, err := st.tryCode(ctx, id, func() (*twoFactorResult, error) {
		row, err := st.twoFactorRow(ctx, id)
		if err != nil || row == nil {
			return nil, err
		}
		if _, confirmed := rowTime(row, "confirmed_at"); confirmed {
			return nil, nil
		}
		step := st.verifyTwoFactorSecret(row, codeText(c))
		if step == 0 {
			return nil, nil
		}
		codes, hashes := auth.GenerateRecoveryCodes(recoveryCodes)
		won, err := st.swapTwoFactor(ctx, row, "last_step", ordered.New("confirmed_at", db.NowISO(), "last_step", step, "recovery_codes", hashesText(hashes)))
		if err != nil || !won {
			return nil, err
		}
		return &twoFactorResult{codes: codes}, nil
	})
	if err != nil {
		return nil, err
	}
	if !result.ok {
		return wrongCode(c, result)
	}
	if err := st.twoFactorChanged(c, "two-factor.enabled", "Two-factor sign-in is on", "Signing in to your account now also needs a code from your authenticator app."); err != nil {
		return nil, err
	}
	c.Header().Set("Cache-Control", "no-store")
	return ordered.New("ok", true, "recoveryCodes", result.codes), nil
}

func authTwoFactorRecoveryCodes(c *Ctx) (any, error) {
	st, ctx, id := authOf(c), c.Context(), c.User().UserID
	result, err := st.checkCode(ctx, id, codeText(c))
	if err != nil {
		return nil, err
	}
	if !result.ok {
		return wrongCode(c, result)
	}
	codes, hashes := auth.GenerateRecoveryCodes(recoveryCodes)
	if _, err := st.db.Table(twoFactorTable).Where("user_id", id).TouchUpdate(ctx, ordered.New("recovery_codes", hashesText(hashes))); err != nil {
		return nil, err
	}
	if err := st.twoFactorChanged(c, "two-factor.recovery-codes", "New recovery codes were made", "The earlier recovery codes of your account no longer work."); err != nil {
		return nil, err
	}
	c.Header().Set("Cache-Control", "no-store")
	return ordered.New("recoveryCodes", codes), nil
}

func authTwoFactorDisable(c *Ctx) (any, error) {
	st, ctx, id := authOf(c), c.Context(), c.User().UserID
	result, err := st.checkCode(ctx, id, codeText(c))
	if err != nil {
		return nil, err
	}
	if !result.ok {
		return wrongCode(c, result)
	}
	if _, err := st.db.Table(twoFactorTable).Where("user_id", id).Delete(ctx); err != nil {
		return nil, err
	}
	if err := st.twoFactorChanged(c, "two-factor.disabled", "Two-factor sign-in is off", "Signing in to your account no longer needs a code from your authenticator app."); err != nil {
		return nil, err
	}
	return ordered.New("ok", true), nil
}

// pendingSignIn is the sign-in this browser began: whose, how, and whether
// it is to be remembered. No user when there is none, or it expired.
func (st *authState) pendingSignIn(c *Ctx) (user db.Row, method string, persistent bool, err error) {
	given := cookieValues(c.Request.Header, hostCookieName(twoFactorCookie, st.stateCookieSecure(c)))
	if len(given) == 0 {
		return nil, "", false, nil
	}
	claims, invalid := st.sessions.signer.Verify(given[0], auth.VerifyOptions{Type: twoFactorType})
	if invalid != nil {
		return nil, "", false, nil
	}
	uid, _ := claims.Get("uid")
	user, err = findUser(c.Context(), st.db, uid)
	if err != nil || user == nil {
		return nil, "", false, err
	}
	if f, _ := claims.String("f"); f != twoFactorFingerprint(user) {
		return nil, "", false, nil
	}
	method, _ = claims.String("m")
	p, _ := claims.Get("p")
	return user, cmpOr(method, "password"), p != false, nil
}

func authTwoFactorChallenge(c *Ctx) (any, error) {
	st := authOf(c)
	user, method, persistent, err := st.pendingSignIn(c)
	if err != nil {
		return nil, err
	}
	if user == nil {
		setCookies(c, []string{st.clearTwoFactorCookie(c)})
		c.Status(400)
		return ordered.New("error", "This sign-in has expired. Log in again.", "code", "TWO_FACTOR_EXPIRED"), nil
	}
	id := userID(user)
	result, err := st.checkCode(c.Context(), id, codeText(c))
	if err != nil {
		return nil, err
	}
	if !result.ok {
		event := st.record(c, "login.failed", id, "two-factor", "")
		if result.lastTry {
			st.notify(user, "Wrong codes for your account", "Someone got past the first step of signing in to your account, then entered several wrong codes. If it wasn't you, change your password.", event)
		}
		return wrongCode(c, result)
	}
	if result.recovery {
		event := st.record(c, "two-factor.recovery-used", id, "", "")
		st.notify(user, "A recovery code was used", "Someone signed in to your account with a recovery code. "+jsString(int64(result.left))+" left.", event)
	}
	if err := st.runLoginHooks(c, user); err != nil {
		return nil, err
	}
	cookies, err := st.startSession(c, user, method, persistent)
	if err != nil {
		return nil, err
	}
	setCookies(c, append([]string{st.clearTwoFactorCookie(c)}, cookies...))
	return ordered.New("user", safeUser(user)), nil
}
