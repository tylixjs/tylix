package tylix

import (
	"context"
	"errors"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.tylix.dev/auth"
	"go.tylix.dev/cache"
	"go.tylix.dev/db"
	"go.tylix.dev/env"
	"go.tylix.dev/mail"
	"go.tylix.dev/ordered"
	"go.tylix.dev/permissions"
	"go.tylix.dev/ratelimit"
	"go.tylix.dev/store"
	"go.tylix.dev/trace"
)

// DevAuthSecret is the default secret of a new app. It is public, so
// production refuses it (as `tylix start` does).
const DevAuthSecret = "tylix-dev-secret-change-me"

// Auth adds sign-up, login and sessions: the routes of the AuthController
// `tylix make:auth` generates for the Node backend, on the same users and
// auth_sessions tables, cookies and tokens. Someone who logs in on a Node
// server refreshes on a Go one, and the other way round.
//
//	POST /api/register                       creates the user, queues the welcome email, mails the verification link
//	POST /api/login                          signs in (throttled per account+IP, account and IP)
//	POST /api/auth/refresh                   rotates the refresh token
//	POST /api/auth/logout                    ends this session
//	POST /api/auth/logout-all                ends every session of the user
//	GET  /api/me                             the signed-in user (with access when the app has roles)
//	GET  /api/auth/sessions                  the user's devices
//	DELETE /api/auth/sessions/:id            ends one of them
//	GET  /api/auth/verify-email              the link in the verification email
//	POST /api/auth/resend-verification       a new verification link
//	POST /api/auth/forgot-password           a reset link by email
//	POST /api/auth/reset-password            sets a new password from the link
//	POST /api/auth/change-password           keeps this session, ends the others
//	GET  /api/auth/activity                  recent sign-ins and changes to the account
//	POST /api/auth/magic-link                mails a link that signs in, once
//	GET  /api/auth/magic-link                the page the link opens, with a button
//	POST /api/auth/magic-link/confirm        that button: signs in
//	GET  /api/auth/passkeys                  the user's passkeys
//	POST /api/auth/passkeys/options, /api/auth/passkeys   adds one
//	DELETE /api/auth/passkeys/:id            removes one
//	POST /api/auth/passkey/options, /api/auth/passkey/login   signs in with one
//	GET  /api/auth/two-factor                whether two-factor sign-in is on
//	POST /api/auth/two-factor, .../confirm   turns it on
//	POST /api/auth/two-factor/challenge      the second step of a sign-in: a code
//	POST /api/auth/two-factor/recovery-codes, .../disable   new recovery codes, off
//	GET  /api/auth/providers                 which social sign-ins are configured
//	GET  /api/auth/oauth/:provider           "Continue with Google / GitHub"
//	GET  /api/auth/oauth/:provider/callback  where the provider sends the user back
//
// The access token lives auth.tokenExpiresInSeconds (default 15 minutes,
// at most an hour). Routes of your own require a signed-in user with
// RequireAuth, and read it with Ctx.User.
func (a *App) Auth() *App {
	if !a.auth {
		a.auth = true
		// Registered now, in the order the app calls Auth and Routes, so
		// the description lists them without opening anything. Their
		// types stay out of the typed client, as on Rust.
		first := len(a.router.routes)
		a.Routes(authRoutes)
		for _, route := range a.router.routes[first:] {
			route.Untyped()
		}
	}
	return a
}

// services are what the app's database-backed features share.
type services struct {
	db          *db.DB
	store       *store.Store
	cache       *cache.Cache
	mailer      *mail.Mailer
	permissions *permissions.Permissions
	auth        *authState
}

// buildServices opens the database, store and mailer (connections open on
// first use; /ready checks the database, as in Node), and the auth state
// when the app has Auth. Errors stop the server from starting, with the
// message.
func (a *App) buildServices(logger *slog.Logger) error {
	if a.services != nil {
		return nil
	}
	e := a.env
	d, err := db.FromEnv(e, a.baseDir)
	if err != nil {
		return err
	}
	st, err := store.FromEnv(e, d)
	if err != nil {
		return err
	}
	views := []mail.Views{}
	if a.pack != nil {
		pack := a.pack
		views = append(views, func(file string) (string, bool, error) {
			b, err := pack.Read("mail/" + file)
			return string(b), b != nil, err
		})
	}
	views = append(views, mail.ViewsFromDir(filepath.Join(a.baseDir, "resources", "mail")), mail.BuiltInViews)
	mailer := mail.FromEnv(e).WithViews(mail.FirstOf(views...)).OnSend(recordMail(d, logger))
	svc := &services{db: d, store: st, cache: cache.New(st), mailer: mailer}
	if config := e.Config(); config != nil {
		if p, ok := config.Get("permissions"); ok {
			obj, _ := p.(*ordered.Object)
			svc.permissions = permissions.New(d, obj)
			for _, r := range a.permissionRules {
				svc.permissions.Rule(r.permission, r.rule)
			}
		}
	}
	a.services = svc
	a.ReadinessCheck("database", d.Ping)
	tracing, err := trace.FromEnv(e.Get)
	if err != nil {
		return err
	}
	if tracing != nil {
		trace.Configure(tracing, logger)
		d.OnQuery(func(q db.QueryEvent) { trace.Query(q.Context, q.Driver, q.SQL, q.Duration, q.Err) })
	}
	if a.config.SlowQueryMs > 0 {
		slow := time.Duration(a.config.SlowQueryMs) * time.Millisecond
		d.OnQuery(func(q db.QueryEvent) {
			if q.Err == nil && q.Duration > slow {
				sql := q.SQL
				if len(sql) > 500 {
					sql = sql[:500] + "…"
				}
				logger.Warn("Slow query", "driver", q.Driver, "ms", q.Duration.Milliseconds(), "sql", sql)
			}
		})
	}
	if !a.auth {
		return nil
	}
	keyring, err := authKeyring(e, a.config.Production)
	if err != nil {
		return err
	}
	signer := auth.NewTokenSigner(keyring)
	appURL := strings.TrimSpace(e.Get("APP_URL"))
	checkBreached := false
	if v := strings.TrimSpace(e.Get("AUTH_CHECK_BREACHED_PASSWORDS")); v != "" {
		checkBreached = v == "true"
	} else if c := e.Config(); c != nil {
		v, _ := c.Get("auth.checkBreachedPasswords")
		checkBreached = v == true
	}
	limiter := func(name string, max int64, window time.Duration) ratelimit.Limiter {
		return ratelimit.Limiter{Name: name, Max: max, Window: window}
	}
	svc.auth = &authState{
		sessions:              newSessions(d, signer, sessionSettingsFrom(e), a.config.Production, logger),
		db:                    d,
		store:                 st,
		mailer:                mailer,
		sealer:                auth.NewSealer(keyring),
		env:                   e,
		permissions:           svc.permissions,
		log:                   logger,
		throttle:              ratelimit.NewLoginThrottle("login"),
		registerLimiter:       limiter("register", 20, time.Hour),
		changePasswordLimiter: limiter("change-password", 10, 15*time.Minute),
		forgotIPLimiter:       limiter("forgot-password-ip", 10, 15*time.Minute),
		forgotEmailLimiter:    limiter("forgot-password-email", 5, time.Hour),
		resendIPLimiter:       limiter("resend-verification-ip", 10, 15*time.Minute),
		resendEmailLimiter:    limiter("resend-verification-email", 3, time.Hour),
		oauthLimiter:          limiter("oauth-callback", 30, 15*time.Minute),
		magicIPLimiter:        limiter("magic-link-ip", 10, 15*time.Minute),
		magicEmailLimiter:     limiter("magic-link-email", 5, time.Hour),
		magicUseLimiter:       limiter("magic-link-use", 30, 15*time.Minute),
		passkeyLimiter:        limiter("passkey-login", 30, 15*time.Minute),
		twoFactorTries:        ratelimit.NewTries("two-factor", 5, 15*time.Minute),
		appURL:                strings.TrimRight(cmpOr(appURL, "http://localhost:3000"), "/"),
		appURLSet:             appURL != "",
		checkBreached:         checkBreached,
		production:            a.config.Production,
		extraProviders:        a.oauthProviders,
		hooks:                 a.hooks,
	}
	return nil
}

func cmpOr(v, fallback string) string {
	if v == "" {
		return fallback
	}
	return v
}

// recordMail is Mail.js's record(): a mail_logs row per send, sent or
// failed. A logging failure (no mail_logs table yet) never changes the
// send's outcome.
func recordMail(d *db.DB, logger *slog.Logger) mail.SendHook {
	return func(ctx context.Context, msg *mail.Prepared, transport, status string, err error) {
		recipients := make([]string, 0, 1)
		for _, r := range msg.Recipients() {
			recipients = append(recipients, r.Address)
		}
		body := msg.HTML
		if body == "" {
			body = msg.Text
		}
		// The /dev/mail pages pick links out of this text, so "&" stays plain.
		body = strings.ReplaceAll(body, "&amp;", "&")
		var failure any
		if err != nil {
			status, failure = "failed", err.Error()
		}
		_, dbErr := d.Table("mail_logs").Create(context.WithoutCancel(ctx), ordered.New(
			"recipient", strings.Join(recipients, ", "), "subject", msg.Subject, "body", body,
			"driver", transport, "status", status, "error", failure))
		if dbErr != nil {
			logger.Error("[mail] could not write mail log: " + dbErr.Error())
		}
	}
}

// sessionSettingsFrom: the generated AuthController's lifetimes, the
// access token from auth.tokenExpiresInSeconds (capped at an hour).
func sessionSettingsFrom(e *env.Env) sessionSettings {
	s := defaultSessionSettings()
	if c := e.Config(); c != nil {
		if v, ok := c.Get("auth.tokenExpiresInSeconds"); ok {
			if f, ok := ordered.Number(v); ok && f > 0 {
				s.accessTTL = min(time.Duration(f)*time.Second, time.Hour)
			}
		}
	}
	return s
}

// authKeyring is AUTH_SECRET (one secret, as the Node backend reads it).
// Production refuses a missing or default secret, and secrets under 32
// characters.
func authKeyring(e *env.Env, production bool) (*auth.Keyring, error) {
	secret := strings.TrimSpace(e.Get("AUTH_SECRET"))
	if production && (secret == "" || secret == DevAuthSecret) {
		return nil, errors.New("auth.secret is missing or still the public default dev secret. Set AUTH_SECRET in the environment before running the server (secrets are read from the environment only, never from tylix.config)")
	}
	if secret == "" {
		secret = DevAuthSecret
	}
	if production {
		return auth.StrictKeyring(secret)
	}
	return auth.NewKeyring(secret)
}

// AuthUser is the signed-in user of a request, as requireAuth puts it in
// req.user: the access token's claims.
type AuthUser struct {
	// UserID is req.user.userId.
	UserID any
	// SessionID is the session (req.user.sid); "" for a token of a
	// controller made before 1.5 (two parts, no session).
	SessionID string
	// Claims are every claim of the access token.
	Claims *ordered.Object
}

// User is the signed-in user, set by RequireAuth (nil on a route
// without it).
func (c *Ctx) User() *AuthUser { return c.user }

// DB is the app's database.
func (c *Ctx) DB() *db.DB {
	if c.srv == nil || c.srv.services == nil {
		return nil
	}
	return c.srv.services.db
}

// Mail is the app's mailer: MAIL_DRIVER from the environment, views from
// resources/mail (and the pack).
func (c *Ctx) Mail() *mail.Mailer {
	if c.srv == nil || c.srv.services == nil {
		return nil
	}
	return c.srv.services.mailer
}

func unauthorized(message string) (any, error) {
	return nil, JSON(401, ordered.New("error", message))
}

// RequireAuth is .auth() on a route: the request goes on only with a valid
// session, and the handler finds the user in Ctx.User.
//
//	tylix.Get(r, "/api/posts/mine", mine).Use(tylix.RequireAuth)
func RequireAuth(c *Ctx, next Next) (any, error) {
	if c.user != nil {
		return next()
	}
	if c.srv == nil || c.srv.services == nil || c.srv.services.auth == nil {
		return nil, errors.New("RequireAuth needs App.Auth()")
	}
	state := c.srv.services.auth
	// The access cookie first (the last one sent, as req.cookies), then
	// "Authorization: Bearer <token>".
	token, _ := c.Cookie(auth.AccessTokenCookie)
	if token == "" {
		parts := strings.Split(c.Request.Header.Get("Authorization"), " ")
		if len(parts) >= 2 && strings.EqualFold(parts[0], "bearer") && parts[1] != "" {
			token = parts[1]
		}
	}
	if token == "" {
		return unauthorized("Not authenticated.")
	}
	claims, err := state.sessions.signer.VerifyAccessToken(token)
	if err != nil {
		var te auth.TokenError
		if errors.As(err, &te) {
			return unauthorized(string(te))
		}
		return unauthorized(err.Error())
	}
	user := &AuthUser{Claims: claims}
	user.UserID, _ = claims.Get("userId")
	if sid, ok := claims.String("sid"); ok && strings.Count(token, ".") == 2 {
		uid, _ := claims.Get("uid")
		active, err := state.sessions.isActive(c.Context(), sid, uid)
		if err != nil {
			state.log.Error("[auth] token check failed: " + err.Error())
			return nil, JSON(500, ordered.New("error", "Couldn't check your session."))
		}
		if !active {
			return unauthorized("Session ended")
		}
		user.SessionID = sid
	}
	c.user = user
	return next()
}

// The routes, in the generated AuthController's order.
func authRoutes(r *Router) {
	Post(r, "/api/register", authRegister)
	Post(r, "/api/login", authLogin)
	Post(r, "/api/auth/refresh", authRefresh)
	Post(r, "/api/auth/logout", authLogout)
	Get(r, "/api/auth/verify-email", authVerifyEmail)
	Post(r, "/api/auth/forgot-password", authForgotPassword)
	Post(r, "/api/auth/reset-password", authResetPassword)
	Get(r, "/api/me", authMe).Use(RequireAuth)
	Post(r, "/api/auth/resend-verification", authResendVerification)
	Get(r, "/api/auth/sessions", authSessions).Use(RequireAuth)
	Delete(r, "/api/auth/sessions/:id", authRevokeSession).Use(RequireAuth)
	Post(r, "/api/auth/logout-all", authLogoutAll).Use(RequireAuth)
	Post(r, "/api/auth/change-password", authChangePassword).Use(RequireAuth)
	Get(r, "/api/auth/providers", authProviders)
	Get(r, "/api/auth/oauth/:provider", authOAuthStart)
	Get(r, "/api/auth/oauth/:provider/callback", authOAuthCallback)
	Post(r, "/api/auth/oauth/:provider/callback", authOAuthFormCallback)
	Get(r, "/api/auth/activity", authActivity).Use(RequireAuth)
	Post(r, "/api/auth/magic-link", authMagicLink)
	Get(r, "/api/auth/magic-link", authShowMagicLink)
	Post(r, "/api/auth/magic-link/confirm", authConfirmMagicLink)
	Get(r, "/api/auth/passkeys", authPasskeys).Use(RequireAuth)
	Post(r, "/api/auth/passkeys/options", authPasskeyOptions).Use(RequireAuth)
	Post(r, "/api/auth/passkeys", authAddPasskey).Use(RequireAuth)
	Delete(r, "/api/auth/passkeys/:id", authRemovePasskey).Use(RequireAuth)
	Post(r, "/api/auth/passkey/options", authPasskeyLoginOptions)
	Post(r, "/api/auth/passkey/login", authPasskeyLogin)
	Get(r, "/api/auth/two-factor", authTwoFactorStatus).Use(RequireAuth)
	Post(r, "/api/auth/two-factor", authTwoFactorSetup).Use(RequireAuth)
	Post(r, "/api/auth/two-factor/confirm", authTwoFactorConfirm).Use(RequireAuth)
	Post(r, "/api/auth/two-factor/recovery-codes", authTwoFactorRecoveryCodes).Use(RequireAuth)
	Post(r, "/api/auth/two-factor/disable", authTwoFactorDisable).Use(RequireAuth)
	Post(r, "/api/auth/two-factor/challenge", authTwoFactorChallenge)
}

// authState is everything the auth routes share.
type authState struct {
	sessions    *sessions
	db          *db.DB
	store       *store.Store
	mailer      *mail.Mailer
	sealer      *auth.Sealer
	env         *env.Env
	permissions *permissions.Permissions
	log         *slog.Logger
	throttle    *ratelimit.LoginThrottle

	registerLimiter, changePasswordLimiter, forgotIPLimiter, forgotEmailLimiter,
	resendIPLimiter, resendEmailLimiter, oauthLimiter,
	magicIPLimiter, magicEmailLimiter, magicUseLimiter, passkeyLimiter ratelimit.Limiter

	twoFactorTries *ratelimit.Tries

	activityWarning, twoFactorWarning sync.Once

	// appURL is APP_URL, for the links in emails; appURLSet is whether it
	// was set (the OAuth callback otherwise uses the request's host, as
	// Node does).
	appURL         string
	appURLSet      bool
	checkBreached  bool
	production     bool
	extraProviders []OAuthProvider
	hooks          authHooks
}
