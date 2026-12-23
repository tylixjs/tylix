package tylix

import (
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"go.tylix.dev/auth"
	"go.tylix.dev/clock"
	"go.tylix.dev/db"
	"go.tylix.dev/internal/jsstr"
	"go.tylix.dev/mail"
	"go.tylix.dev/ordered"
	"go.tylix.dev/queue"
)

// The handlers, one per AuthController method, with its statuses,
// messages and checks in the same order.

const emailVerifyTTL = 24 * time.Hour

func authOf(c *Ctx) *authState { return c.srv.services.auth }

// ---- replies ----

func invalid(c *Ctx, errors *ordered.Object) (any, error) {
	c.Status(422)
	return ordered.New("errors", errors), nil
}

func invalidField(c *Ctx, field string, messages ...string) (any, error) {
	list := make([]any, len(messages))
	for i, m := range messages {
		list[i] = m
	}
	return invalid(c, ordered.New(field, list))
}

func replyError(c *Ctx, status int, message string) (any, error) {
	c.Status(status)
	return ordered.New("error", message), nil
}

func tooMany(c *Ctx, retryAfter int64, message string) (any, error) {
	c.Header().Set("Retry-After", strconv.FormatInt(retryAfter, 10))
	return replyError(c, 429, message+" Try again in "+strconv.FormatInt(retryAfter, 10)+" seconds.")
}

func setCookies(c *Ctx, cookies []string) {
	for _, v := range cookies {
		c.Header().Add("Set-Cookie", v)
	}
}

func bodyField(c *Ctx, name string) any {
	if obj, ok := c.Body().(*ordered.Object); ok {
		v, _ := obj.Get(name)
		return v
	}
	return nil
}

func bodyText(c *Ctx, name string) string {
	s, _ := bodyField(c, name).(string)
	return s
}

// ---- users (the generated app/models/User) ----

// normalizeEmail: emails are compared and stored trimmed and lowercased.
func normalizeEmail(v string) string { return jsstr.Lower(jsstr.Trim(v)) }

func findUser(ctx context.Context, d *db.DB, id any) (db.Row, error) {
	return d.Table("users").Where("id", id).First(ctx)
}

func findUserByEmail(ctx context.Context, d *db.DB, email string) (db.Row, error) {
	return d.Table("users").Where("email", normalizeEmail(email)).First(ctx)
}

// safeUser is the user without the password hash (User.toSafeObject).
func safeUser(user db.Row) *ordered.Object {
	out := user.Clone()
	out.Delete("password")
	return out
}

func isVerified(user db.Row) bool {
	v, _ := user.Get("email_verified_at")
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	}
	if n, ok := db.Int64(v); ok {
		return n != 0
	}
	return true
}

func userID(user db.Row) any {
	v, _ := user.Get("id")
	return v
}

func userText(user db.Row, field string) string {
	s, _ := user.String(field)
	return s
}

// emailFingerprint: verification links are bound to the address they were
// sent to.
func emailFingerprint(email string) string {
	sum := sha256.Sum256([]byte("email-verify:" + normalizeEmail(email)))
	return hex.EncodeToString(sum[:])[:32]
}

// createUser is User.create() and the generated UserObserver's created
// hook, which queues the welcome email (`tylix queue:work` sends it).
func createUser(ctx context.Context, d *db.DB, name any, email, password string, extra ...*ordered.Object) (db.Row, error) {
	hashed, err := auth.HashPassword(password)
	if err != nil {
		return nil, err
	}
	values := ordered.New("name", name, "email", normalizeEmail(email), "password", hashed)
	for _, more := range extra {
		for _, k := range more.Keys() {
			if _, taken := values.Get(k); !taken {
				v, _ := more.Get(k)
				values.Set(k, v)
			}
		}
	}
	user, err := d.Table("users").Create(ctx, values)
	if err != nil {
		return nil, err
	}
	if _, err := queue.Dispatch(ctx, d, "SendWelcomeEmail", ordered.New("userId", userID(user)), 0); err != nil {
		return nil, err
	}
	return user, nil
}

func updatePassword(ctx context.Context, d *db.DB, id any, password string) error {
	hashed, err := auth.HashPassword(password)
	if err != nil {
		return err
	}
	_, err = d.Table("users").Where("id", id).TouchUpdate(ctx, ordered.New("password", hashed))
	return err
}

func markVerified(ctx context.Context, d *db.DB, id any) error {
	_, err := d.Table("users").Where("id", id).TouchUpdate(ctx, ordered.New("email_verified_at", db.NowISO()))
	return err
}

// ---- password resets (the generated app/models/PasswordReset) ----
// Only a SHA-256 of the link's token is stored, only the newest link
// works, and a link is used once even when two requests race.

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	}
	if n, ok := db.Int64(v); ok {
		return n != 0
	}
	return true
}

// issueReset is PasswordReset.issue(email): retires older links, stores a
// new one and returns its raw token (64 hex characters).
func issueReset(ctx context.Context, d *db.DB, email string) (string, error) {
	if err := invalidateResets(ctx, d, email); err != nil {
		return "", err
	}
	raw := auth.RandomHex(32)
	_, err := d.Table("password_resets").Create(ctx, ordered.New(
		"email", email, "token_hash", sha256Hex(raw), "expires_at", db.ISOFromMs(clock.Now().UnixMilli()+3_600_000), "used_at", nil))
	return raw, err
}

func isRawResetToken(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !(s[i] >= '0' && s[i] <= '9' || s[i] >= 'a' && s[i] <= 'f') {
			return false
		}
	}
	return true
}

// findValidReset is PasswordReset.findValid(rawToken, email).
func findValidReset(ctx context.Context, d *db.DB, raw, email string) (db.Row, error) {
	if !isRawResetToken(raw) {
		return nil, nil
	}
	record, err := d.Table("password_resets").Where("token_hash", sha256Hex(raw)).First(ctx)
	if err != nil || record == nil {
		return nil, err
	}
	used, _ := record.Get("used_at")
	if e, _ := record.String("email"); e != email || truthy(used) {
		return nil, nil
	}
	// new Date(expires_at) < now: an unreadable time counts as expired.
	expires, ok := rowTime(record, "expires_at")
	if !ok || expires < clock.Now().UnixMilli() {
		return nil, nil
	}
	return record, nil
}

// consumeReset is PasswordReset.consume(record): true for the one request
// that claims it.
func consumeReset(ctx context.Context, d *db.DB, record db.Row) (bool, error) {
	hash, _ := record.String("token_hash")
	id, _ := record.Get("id")
	n, err := d.Table("password_resets").Where("id", id).Where("token_hash", hash).
		TouchUpdate(ctx, ordered.New("token_hash", "used:"+hash, "used_at", db.NowISO()))
	return n == 1, err
}

// invalidateResets is PasswordReset.invalidateFor(email).
func invalidateResets(ctx context.Context, d *db.DB, email string) error {
	open, err := d.Table("password_resets").Where("email", email).WhereNull("used_at").Get(ctx)
	if err != nil {
		return err
	}
	for _, r := range open {
		if _, err := consumeReset(ctx, d, r); err != nil {
			return err
		}
	}
	return nil
}

// ---- mail ----

// sendVerification is sendVerificationEmail: the VerifyEmailMail of the
// generated app/mail ("Verify your email", view verify-email).
func (st *authState) sendVerification(ctx context.Context, user db.Row) error {
	email := userText(user, "email")
	token, err := st.sessions.signer.Sign(ordered.New("uid", userID(user), "eh", emailFingerprint(email)),
		auth.SignOptions{Type: "email-verify", ExpiresIn: emailVerifyTTL})
	if err != nil {
		return err
	}
	_, err = st.mailer.Send(ctx, mail.Message{To: []string{email}, Subject: "Verify your email", View: "verify-email",
		Data: ordered.New("verifyUrl", st.appURL+"/api/auth/verify-email?token="+token)})
	return err
}

// sendPasswordReset is sendPasswordResetEmail: ResetPasswordMail ("Reset
// your password", view reset-password), with the address in the link.
func (st *authState) sendPasswordReset(ctx context.Context, email, token string) error {
	link := st.appURL + "/reset-password?token=" + token + "&email=" + jsstr.EncodeURIComponent(email)
	_, err := st.mailer.Send(ctx, mail.Message{To: []string{email}, Subject: "Reset your password", View: "reset-password",
		Data: ordered.New("resetUrl", link)})
	return err
}

// later runs work after the response, as Node does for mail it doesn't
// await: waiting for the mail server only when an address exists would
// let the response time say who is registered.
func (st *authState) later(what string, work func(ctx context.Context) error) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if err := work(ctx); err != nil {
			st.log.Error(what + " failed: " + err.Error())
		}
	}()
}

// ---- password policy ----

var breachClient = &http.Client{Timeout: 2500 * time.Millisecond}

// breachCount is Have I Been Pwned's range API: 2.5 s at most, and 0 on
// any failure so an outage never blocks sign-ups.
func breachCount(ctx context.Context, password string) int64 {
	sum := sha1.Sum([]byte(password))
	hash := strings.ToUpper(hex.EncodeToString(sum[:]))
	prefix, suffix := hash[:5], hash[5:]
	base := os.Getenv("TYLIX_PWNED_RANGE_URL")
	if base == "" {
		base = "https://api.pwnedpasswords.com/range/"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+prefix, nil)
	if err != nil {
		return 0
	}
	req.Header.Set("Add-Padding", "true")
	req.Header.Set("User-Agent", "@tylix/auth")
	res, err := breachClient.Do(req)
	if err != nil {
		return 0
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return 0
	}
	var b strings.Builder
	buf := make([]byte, 32<<10)
	for {
		n, err := res.Body.Read(buf)
		b.Write(buf[:n])
		if err != nil || b.Len() > 4<<20 {
			break
		}
	}
	for _, line := range strings.Split(b.String(), "\n") {
		parts := strings.Split(strings.TrimSpace(line), ":")
		if parts[0] == suffix {
			if len(parts) > 1 {
				n, _ := strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 64)
				return n
			}
			return 0
		}
	}
	return 0
}

// passwordProblems is checkPasswordStrength, with the breach check when
// the app turned it on.
func (st *authState) passwordProblems(ctx context.Context, password string, inputs ...string) []string {
	problems := passwordRules(password, inputs)
	if len(problems) == 0 && st.checkBreached && breachCount(ctx, password) > 0 {
		problems = append(problems, "This password has appeared in a data breach. Choose a different one.")
	}
	return problems
}

// ---- handlers ----

func authRegister(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	limit, err := st.registerLimiter.Hit(ctx, st.store, c.Info.IP)
	if err != nil {
		return nil, err
	}
	if !limit.Allowed {
		return tooMany(c, limit.RetryAfter, "Too many sign-ups from this address.")
	}
	extra, errs, err := registerExtras(c, st.hooks.registerFields, validateRegister(c.Body()))
	if err != nil {
		return nil, err
	}
	if errs != nil {
		return invalid(c, errs)
	}
	email := normalizeEmail(bodyText(c, "email"))
	name := bodyField(c, "name")
	nameText, _ := name.(string)
	password := bodyText(c, "password")
	if problems := st.passwordProblems(ctx, password, email, nameText); len(problems) > 0 {
		return invalidField(c, "password", problems...)
	}
	if existing, err := findUserByEmail(ctx, st.db, email); err != nil {
		return nil, err
	} else if existing != nil {
		return invalidField(c, "email", "This email is already registered.")
	}
	var user db.Row
	if len(st.hooks.onRegister) == 0 {
		user, err = createUser(ctx, st.db, name, email, password, extra)
	} else {
		err = c.Transaction(func(c *Ctx) error {
			created, err := createUser(c.Context(), st.db, name, email, password, extra)
			if err != nil {
				return err
			}
			for _, hook := range st.hooks.onRegister {
				if err := hook(c, created); err != nil {
					return err
				}
			}
			user, err = findUser(c.Context(), st.db, userID(created))
			return err
		})
	}
	if err != nil {
		return nil, err
	}
	if err := st.sendVerification(ctx, user); err != nil {
		return nil, err
	}
	st.record(c, "account.registered", userID(user), "", "")
	c.Status(201)
	return ordered.New("user", safeUser(user),
		"message", "Registration successful. Check your email to verify your account before logging in."), nil
}

func authLogin(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	if errs := validateLogin(c.Body()); errs != nil {
		return invalid(c, errs)
	}
	email := normalizeEmail(bodyText(c, "email"))
	verdict, err := st.throttle.Check(ctx, st.store, email, c.Info.IP)
	if err != nil {
		return nil, err
	}
	if !verdict.Allowed {
		return tooMany(c, verdict.RetryAfter, "Too many failed attempts.")
	}
	user, err := findUserByEmail(ctx, st.db, email)
	if err != nil {
		return nil, err
	}
	// Without a user the same scrypt work is still done (against a dummy
	// hash), so response times don't reveal which emails are registered.
	stored := ""
	if user != nil {
		stored = userText(user, "password")
	}
	password := bodyText(c, "password")
	if !auth.VerifyPassword(password, stored) || user == nil {
		if err := st.throttle.Fail(ctx, st.store, email, c.Info.IP); err != nil {
			return nil, err
		}
		var who any
		if user != nil {
			who = userID(user)
		}
		st.record(c, "login.failed", who, "password", "")
		return replyError(c, 401, "Invalid email or password.")
	}
	if !isVerified(user) {
		c.Status(403)
		return ordered.New("error", "Please verify your email before logging in.", "code", "EMAIL_NOT_VERIFIED"), nil
	}
	if err := st.throttle.Succeed(ctx, st.store, email, c.Info.IP); err != nil {
		return nil, err
	}
	id := userID(user)
	// Old-format or weaker hashes are upgraded while we have the password.
	if auth.NeedsRehash(stored) {
		if err := updatePassword(ctx, st.db, id, password); err != nil {
			return nil, err
		}
		if fresh, err := findUser(ctx, st.db, id); err != nil {
			return nil, err
		} else if fresh != nil {
			user = fresh
		}
	}
	// "Remember me" unticked: the cookies end with the browser session.
	persistent := bodyField(c, "remember") != false
	cookies, waiting, err := st.signIn(c, user, "password", persistent)
	if err != nil {
		return nil, err
	}
	setCookies(c, cookies)
	return signedInAnswer(user, waiting), nil
}

func authRefresh(c *Ctx) (any, error) {
	st := authOf(c)
	ok, cookies, err := st.sessions.refresh(c.Context(), metaOf(c))
	if err != nil {
		return nil, err
	}
	setCookies(c, cookies)
	if !ok {
		return replyError(c, 401, "Refresh token invalid or expired.")
	}
	return ordered.New("ok", true), nil
}

func authLogout(c *Ctx) (any, error) {
	cookies, err := authOf(c).sessions.signOut(c.Context(), metaOf(c))
	if err != nil {
		return nil, err
	}
	setCookies(c, cookies)
	return NoContent(), nil
}

func authLogoutAll(c *Ctx) (any, error) {
	st := authOf(c)
	if err := st.sessions.revokeAll(c.Context(), c.User().UserID, ""); err != nil {
		return nil, err
	}
	st.record(c, "sessions.revoked", c.User().UserID, "", "")
	setCookies(c, st.sessions.clear(metaOf(c)))
	return NoContent(), nil
}

func authSessions(c *Ctx) (any, error) {
	list, err := authOf(c).sessions.list(c.Context(), c.User().UserID)
	if err != nil {
		return nil, err
	}
	out := make([]any, 0, len(list))
	for _, s := range list {
		out = append(out, ordered.New(
			"id", s.id, "current", s.id == c.User().SessionID,
			"createdAt", db.ISOFromMs(s.createdAt), "lastUsedAt", db.ISOFromMs(s.lastUsedAt), "expiresAt", db.ISOFromMs(s.expiresAt),
			"ip", s.ip, "userAgent", s.userAgent))
	}
	return ordered.New("sessions", out), nil
}

func authRevokeSession(c *Ctx) (any, error) {
	st, ctx, id := authOf(c), c.Context(), c.Param("id")
	// Only the user's own sessions; someone else's id looks unknown.
	own, err := st.sessions.list(ctx, c.User().UserID)
	if err != nil {
		return nil, err
	}
	found := false
	for _, s := range own {
		found = found || s.id == id
	}
	if !found {
		return replyError(c, 404, "Session not found.")
	}
	if err := st.sessions.revoke(ctx, id); err != nil {
		return nil, err
	}
	st.record(c, "session.revoked", c.User().UserID, "", "")
	if c.User().SessionID == id {
		setCookies(c, st.sessions.clear(metaOf(c)))
	}
	return NoContent(), nil
}

func authMe(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	user, err := findUser(ctx, st.db, c.User().UserID)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return replyError(c, 404, "User not found.")
	}
	body := safeUser(user)
	// withAccess: with roles and permissions, the user carries its access
	// snapshot for can() and hasRole() in the browser.
	if id, _ := body.Get("id"); st.permissions != nil && id != nil {
		access, err := st.permissions.Access(ctx, body, "")
		if err != nil {
			st.log.Error("[permissions] could not load access for /api/me: " + err.Error())
		} else {
			body.Set("access", access.Object())
		}
	}
	for _, add := range st.hooks.meFields {
		if err := add(c, user, body); err != nil {
			return nil, err
		}
	}
	return body, nil
}

func authResendVerification(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	ipLimit, err := st.resendIPLimiter.Hit(ctx, st.store, c.Info.IP)
	if err != nil {
		return nil, err
	}
	if !ipLimit.Allowed {
		return tooMany(c, ipLimit.RetryAfter, "Too many requests.")
	}
	if errs := validateEmailOnly(c.Body()); errs != nil {
		return invalid(c, errs)
	}
	email := normalizeEmail(bodyText(c, "email"))
	emailLimit, err := st.resendEmailLimiter.Hit(ctx, st.store, email)
	if err != nil {
		return nil, err
	}
	user, err := findUserByEmail(ctx, st.db, email)
	if err != nil {
		return nil, err
	}
	if user != nil && emailLimit.Allowed && !isVerified(user) {
		st.later("Verification email", func(ctx context.Context) error { return st.sendVerification(ctx, user) })
	}
	return ordered.New("ok", true, "message", "If that email needs verifying, a new link has been sent."), nil
}

func authForgotPassword(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	ipLimit, err := st.forgotIPLimiter.Hit(ctx, st.store, c.Info.IP)
	if err != nil {
		return nil, err
	}
	if !ipLimit.Allowed {
		return tooMany(c, ipLimit.RetryAfter, "Too many requests.")
	}
	if errs := validateEmailOnly(c.Body()); errs != nil {
		return invalid(c, errs)
	}
	email := normalizeEmail(bodyText(c, "email"))
	// Counted for every address, registered or not, so hitting the limit
	// reveals nothing; when it is hit, the answer is the same but nothing
	// is sent.
	emailLimit, err := st.forgotEmailLimiter.Hit(ctx, st.store, email)
	if err != nil {
		return nil, err
	}
	user, err := findUserByEmail(ctx, st.db, email)
	if err != nil {
		return nil, err
	}
	if user != nil && emailLimit.Allowed {
		st.later("Password reset email", func(ctx context.Context) error {
			address := userText(user, "email")
			token, err := issueReset(ctx, st.db, address)
			if err != nil {
				return err
			}
			return st.sendPasswordReset(ctx, address, token)
		})
	}
	// The same answer whether or not the email exists.
	return ordered.New("ok", true, "message", "If that email is registered, a reset link has been sent."), nil
}

func authResetPassword(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	if errs := validateResetPassword(c.Body()); errs != nil {
		return invalid(c, errs)
	}
	// An unknown email gets the same answer as a bad token.
	user, err := findUserByEmail(ctx, st.db, bodyText(c, "email"))
	if err != nil {
		return nil, err
	}
	var record db.Row
	if user != nil {
		if record, err = findValidReset(ctx, st.db, bodyText(c, "token"), userText(user, "email")); err != nil {
			return nil, err
		}
	}
	if user == nil || record == nil {
		return replyError(c, 400, "Invalid or expired reset link.")
	}
	// Checked before the link is used up, so a rejected password can be
	// retried.
	password := bodyText(c, "password")
	if problems := st.passwordProblems(ctx, password, userText(user, "email"), userText(user, "name")); len(problems) > 0 {
		return invalidField(c, "password", problems...)
	}
	if ok, err := consumeReset(ctx, st.db, record); err != nil {
		return nil, err
	} else if !ok {
		return replyError(c, 400, "Invalid or expired reset link.")
	}
	id := userID(user)
	if err := updatePassword(ctx, st.db, id, password); err != nil {
		return nil, err
	}
	if err := invalidateResets(ctx, st.db, userText(user, "email")); err != nil {
		return nil, err
	}
	// The link reached the inbox, which proves the address.
	if !isVerified(user) {
		if err := markVerified(ctx, st.db, id); err != nil {
			return nil, err
		}
	}
	// Every session ends, in case the reset is because of a compromise.
	if err := st.sessions.revokeAll(ctx, id, ""); err != nil {
		return nil, err
	}
	// For the same reason, passkeys go too: someone else may have added
	// one. People add theirs again after signing in.
	if _, err := st.db.Table("passkeys").Where("user_id", id).Delete(ctx); err != nil {
		st.log.Warn("[auth] Couldn't remove the passkeys: " + err.Error())
	}
	setCookies(c, st.sessions.clear(metaOf(c)))
	event := st.record(c, "password.reset", id, "", "")
	st.notify(user, "Your password was changed", "The password of your account was reset with a link sent to this address. Every device was signed out.", event)
	return ordered.New("ok", true, "message", "Password updated. Please log in again."), nil
}

// verifyReply: browsers (the link in the email) get a themed page, API
// clients JSON.
func verifyReply(c *Ctx, status int, body *ordered.Object) (any, error) {
	if !c.Info.WantsHTML {
		c.Status(status)
		return body, nil
	}
	success := false
	if v, _ := body.Get("ok"); v == true {
		success = true
	}
	message, ok := body.String("message")
	if !ok {
		if message, ok = body.String("error"); !ok {
			message = "This link is invalid or has expired."
		}
	}
	page := NewStatusPage("Verification failed", message)
	page.Tone = ToneError
	if success {
		page.Title, page.Tone = "Email verified", ToneSuccess
		page.Actions = [][2]string{{"Log in", "/login"}, {"Go home", "/"}}
	}
	return HTML(status, page.Render()), nil
}

func authVerifyEmail(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	invalidLink := func() (any, error) {
		return verifyReply(c, 400, ordered.New("error", "Invalid or expired verification link."))
	}
	token := c.Query("token")
	if token == "" {
		return verifyReply(c, 400, ordered.New("error", "Missing verification token."))
	}
	claims, err := st.sessions.signer.Verify(token, auth.VerifyOptions{Type: "email-verify"})
	if err != nil {
		return invalidLink()
	}
	uid, _ := claims.Get("uid")
	user, err := findUser(ctx, st.db, uid)
	if err != nil {
		return nil, err
	}
	if eh, _ := claims.String("eh"); user == nil || eh != emailFingerprint(userText(user, "email")) {
		return invalidLink()
	}
	if !isVerified(user) {
		if err := markVerified(ctx, st.db, userID(user)); err != nil {
			return nil, err
		}
	}
	return verifyReply(c, 200, ordered.New("ok", true, "message", "Email verified. You can now log in."))
}

func authChangePassword(c *Ctx) (any, error) {
	st, ctx, me := authOf(c), c.Context(), c.User()
	limit, err := st.changePasswordLimiter.Hit(ctx, st.store, jsString(me.UserID))
	if err != nil {
		return nil, err
	}
	if !limit.Allowed {
		return tooMany(c, limit.RetryAfter, "Too many requests.")
	}
	if errs := validateChangePassword(c.Body()); errs != nil {
		return invalid(c, errs)
	}
	user, err := findUser(ctx, st.db, me.UserID)
	if err != nil {
		return nil, err
	}
	if user == nil || !auth.VerifyPassword(bodyText(c, "currentPassword"), userText(user, "password")) {
		return invalidField(c, "currentPassword", "Your current password is incorrect.")
	}
	password := bodyText(c, "password")
	if problems := st.passwordProblems(ctx, password, userText(user, "email"), userText(user, "name")); len(problems) > 0 {
		return invalidField(c, "password", problems...)
	}
	id := userID(user)
	if err := updatePassword(ctx, st.db, id, password); err != nil {
		return nil, err
	}
	if err := st.sessions.revokeAll(ctx, id, me.SessionID); err != nil {
		return nil, err
	}
	event := st.record(c, "password.changed", id, "", "")
	st.notify(user, "Your password was changed", "The password of your account was changed. Other devices were signed out.", event)
	return ordered.New("ok", true, "message", "Password changed. You have been signed out on other devices."), nil
}
