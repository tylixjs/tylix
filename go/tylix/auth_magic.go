package tylix

import (
	"context"
	"net/url"
	"time"

	"go.tylix.dev/auth"
	"go.tylix.dev/db"
	"go.tylix.dev/mail"
	"go.tylix.dev/ordered"
)

// Signing in with a link sent by email: createMagicLinks in @tylix/auth.
// The link is a signed token bound to the account and its address, works
// for 15 minutes and once: the store remembers the hash of a used one.
// Mail programs open links to check them, so opening it only shows a
// button.

const magicLinkTTL = 15 * time.Minute

func magicFingerprint(email string) string {
	return sha256Hex("magic-link:" + normalizeEmail(email))[:32]
}

func (st *authState) sendMagicLink(ctx context.Context, user db.Row, returnTo string) error {
	email := userText(user, "email")
	token, err := st.sessions.signer.Sign(ordered.New("uid", userID(user), "eh", magicFingerprint(email), "r", safeRedirectPath(returnTo, "/")),
		auth.SignOptions{Type: "magic-link", ExpiresIn: magicLinkTTL})
	if err != nil {
		return err
	}
	_, err = st.mailer.Send(ctx, mail.Message{To: []string{email}, Subject: "Your sign-in link", View: "magic-link",
		Data: ordered.New("signInUrl", st.appURL+"/api/auth/magic-link?token="+token)})
	return err
}

// readMagicLink is the user a link is for and where it returns to; no user
// once it was used, expired or isn't one.
func (st *authState) readMagicLink(ctx context.Context, token string) (db.Row, string, error) {
	if token == "" || len(token) > 4096 {
		return nil, "", nil
	}
	claims, err := st.sessions.signer.Verify(token, auth.VerifyOptions{Type: "magic-link"})
	if err != nil {
		return nil, "", nil
	}
	used, _, err := st.store.Get(ctx, "magic-link:"+sha256Hex(token))
	if err != nil {
		return nil, "", err
	}
	if n, ok := db.Int64(used); ok && n > 0 {
		return nil, "", nil
	}
	uid, _ := claims.Get("uid")
	user, err := findUser(ctx, st.db, uid)
	if err != nil || user == nil {
		return nil, "", err
	}
	if eh, _ := claims.String("eh"); eh != magicFingerprint(userText(user, "email")) {
		return nil, "", nil
	}
	returnTo, _ := claims.String("r")
	return user, safeRedirectPath(returnTo, "/"), nil
}

func authMagicLink(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	ipLimit, err := st.magicIPLimiter.Hit(ctx, st.store, c.Info.IP)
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
	emailLimit, err := st.magicEmailLimiter.Hit(ctx, st.store, email)
	if err != nil {
		return nil, err
	}
	user, err := findUserByEmail(ctx, st.db, email)
	if err != nil {
		return nil, err
	}
	if user != nil && emailLimit.Allowed {
		returnTo := "/dashboard"
		if s, ok := bodyField(c, "returnTo").(string); ok {
			returnTo = s
		}
		st.later("Sign-in link email", func(ctx context.Context) error { return st.sendMagicLink(ctx, user, returnTo) })
	}
	return ordered.New("ok", true, "message", "If that email is registered, a sign-in link has been sent."), nil
}

const badMagicLink = "Invalid or expired sign-in link."

func authShowMagicLink(c *Ctx) (any, error) {
	st, token := authOf(c), c.Query("token")
	user, _, err := st.readMagicLink(c.Context(), token)
	if err != nil {
		return nil, err
	}
	c.Header().Set("Cache-Control", "no-store")
	if !fromBrowser(c.Request) {
		if user == nil {
			return replyError(c, 400, badMagicLink)
		}
		return ordered.New("ok", true), nil
	}
	if user == nil {
		page := NewStatusPage("This link no longer works", "Sign-in links work once, for 15 minutes. Ask for a new one.")
		page.Actions = [][2]string{{"Log in", "/login"}}
		return HTML(400, page.Render()), nil
	}
	page := NewStatusPage("Sign in", "Continue as "+userText(user, "email")+".")
	page.Tone, page.Actions = ToneSuccess, nil
	page.Form = [2]string{"Sign in", "/api/auth/magic-link/confirm?token=" + url.QueryEscape(token)}
	return HTML(200, page.Render()), nil
}

func authConfirmMagicLink(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	limit, err := st.magicUseLimiter.Hit(ctx, st.store, c.Info.IP)
	if err != nil {
		return nil, err
	}
	if !limit.Allowed {
		return tooMany(c, limit.RetryAfter, "Too many requests.")
	}
	token := c.Query("token")
	if token == "" {
		token = bodyText(c, "token")
	}
	user, returnTo, err := st.readMagicLink(ctx, token)
	if err != nil {
		return nil, err
	}
	if user != nil {
		uses, err := st.store.Increment(ctx, "magic-link:"+sha256Hex(token), 1, magicLinkTTL+time.Minute)
		if err != nil {
			return nil, err
		}
		if uses != 1 {
			user = nil
		}
	}
	if user == nil {
		if fromBrowser(c.Request) {
			return backToLogin(c, "link_invalid", nil)
		}
		return replyError(c, 400, badMagicLink)
	}
	// The link reached the inbox, which proves the address.
	if err := st.claim(ctx, user); err != nil {
		return nil, err
	}
	if fresh, err := findUser(ctx, st.db, userID(user)); err != nil {
		return nil, err
	} else if fresh != nil {
		user = fresh
	}
	if err := st.runLoginHooks(c, user); err != nil {
		return nil, err
	}
	cookies, err := st.startSession(c, user, "magic-link", true)
	if err != nil {
		return nil, err
	}
	if fromBrowser(c.Request) {
		return oauthRedirect(c, returnTo, cookies)
	}
	setCookies(c, cookies)
	return ordered.New("user", safeUser(user)), nil
}

// claim is AuthController.claim: an unverified account may have been
// opened by someone else. The owner, now proven, takes it over: that
// password and every session of the account stop working.
func (st *authState) claim(ctx context.Context, user db.Row) error {
	if isVerified(user) {
		return nil
	}
	id := userID(user)
	if err := updatePassword(ctx, st.db, id, auth.RandomToken(32)); err != nil {
		return err
	}
	if err := st.sessions.revokeAll(ctx, id, ""); err != nil {
		return err
	}
	return markVerified(ctx, st.db, id)
}
