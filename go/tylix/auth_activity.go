package tylix

import (
	"context"
	"math/rand/v2"
	"net/http"
	"strings"
	"time"

	"go.tylix.dev/auth"
	"go.tylix.dev/clock"
	"go.tylix.dev/db"
	"go.tylix.dev/mail"
	"go.tylix.dev/ordered"
)

// What happened to people's accounts, one row per event in auth_events:
// createActivity in @tylix/auth, on the same table. It also says when
// someone signs in from a browser their account hasn't seen before: one
// without the random auth.device cookie of an earlier sign-in, at another
// address or with another browser.

const (
	deviceCookie      = "auth.device"
	deviceCookieTTL   = 365 * 24 * 3600
	activityLookBack  = 100
	activityKeepDays  = 180
	activityListLimit = 50
)

// AuthEvent is one thing that happened to an account: "login.succeeded",
// "login.failed", "account.registered", "password.changed",
// "password.reset", "passkey.added", "passkey.removed", "session.revoked",
// "sessions.revoked", "two-factor.enabled", "two-factor.disabled",
// "two-factor.recovery-codes" (new ones were made) or
// "two-factor.recovery-used".
type AuthEvent struct {
	Type string
	// UserID is nil for a failed sign-in to an account that doesn't exist.
	UserID any
	// Method is how a sign-in was done: "password", "passkey",
	// "magic-link" or the provider's ID; "two-factor" for a wrong code.
	Method        string
	IP, UserAgent string
}

// OnAuthEvent runs for each event the auth routes record in auth_events:
// send your own alerts from it. It runs before the answer, so work that
// takes long belongs in a job.
func (a *App) OnAuthEvent(hook func(c *Ctx, event AuthEvent)) *App {
	a.hooks.onEvent = append(a.hooks.onEvent, hook)
	return a
}

func userAgentOf(c *Ctx) string {
	ua := c.Request.Header.Get("User-Agent")
	return strings.ToValidUTF8(ua[:min(len(ua), 512)], "")
}

func orNil(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// activityFailed: recording never breaks a sign-in. An app without the
// auth_events table yet logs one warning.
func (st *authState) activityFailed(err error) {
	st.activityWarning.Do(func() {
		st.log.Warn("[auth] Couldn't use the auth_events table (" + err.Error() + `). Run "tylix make:auth" and "tylix migrate" to add it.`)
	})
}

func (st *authState) record(c *Ctx, kind string, userID any, method, device string) AuthEvent {
	event := AuthEvent{Type: kind, UserID: userID, Method: method, IP: c.Info.IP, UserAgent: userAgentOf(c)}
	details := ordered.New()
	if method != "" {
		details.Set("method", method)
	}
	if device != "" {
		details.Set("device", device)
	}
	text, _ := ordered.Marshal(details)
	ctx := c.Context()
	_, err := st.db.Table("auth_events").Insert(ctx, ordered.New("user_id", userID, "type", kind, "ip", event.IP,
		"user_agent", orNil(event.UserAgent), "details", string(text), "created_at", db.NowISO(), "updated_at", db.NowISO()))
	if err != nil {
		st.activityFailed(err)
	} else if rand.IntN(200) == 0 {
		before := db.ISOFromMs(clock.Now().Add(-activityKeepDays * 24 * time.Hour).UnixMilli())
		if _, err := st.db.Table("auth_events").WhereOp("created_at", "<", before).Delete(ctx); err != nil {
			st.activityFailed(err)
		}
	}
	for _, hook := range st.hooks.onEvent {
		hook(c, event)
	}
	return event
}

func eventDetail(row db.Row, key string) string {
	text, _ := rowText(row, "details")
	v, err := ordered.Decode([]byte(text))
	if err != nil {
		return ""
	}
	details, _ := v.(*ordered.Object)
	if details == nil {
		return ""
	}
	s, _ := details.String(key)
	return s
}

// startSession is AuthController.startSession: a session for someone who
// proved who they are, whichever way, and a mail when the browser is new
// to their account (never on its first sign-in).
func (st *authState) startSession(c *Ctx, user db.Row, method string, persistent bool) ([]string, error) {
	id := userID(user)
	cookies, err := st.sessions.signIn(c.Context(), metaOf(c), id, persistent)
	if err != nil {
		return nil, err
	}
	secure := st.stateCookieSecure(c)
	name := hostCookieName(deviceCookie, secure)
	value := ""
	if given := cookieValues(c.Request.Header, name); len(given) > 0 && isBase64URLToken(given[0], 32) {
		value = given[0]
	} else {
		value = auth.RandomToken(24)
	}
	device := sha256Hex(value)[:32]
	earlier, err := st.db.Table("auth_events").Where("user_id", id).Where("type", "login.succeeded").
		OrderBy("id", db.Desc).Limit(activityLookBack).Get(c.Context())
	if err != nil {
		st.activityFailed(err)
	}
	known := false
	for _, e := range earlier {
		ip, _ := rowText(e, "ip")
		ua, _ := rowText(e, "user_agent")
		known = known || eventDetail(e, "device") == device || (ip == c.Info.IP && ua == userAgentOf(c))
	}
	event := st.record(c, "login.succeeded", id, method, device)
	if len(earlier) > 0 && !known {
		st.notify(user, "New sign-in to your account", "Someone signed in to your account from a browser we haven't seen before.", event)
	}
	return append(cookies, auth.SetCookie(name, value, "/", deviceCookieTTL, secure)), nil
}

// notify is sendSecurityNotice: SecurityNoticeMail (view security-notice),
// sent after the answer.
func (st *authState) notify(user db.Row, title, message string, event AuthEvent) {
	data := ordered.New("title", title, "message", message,
		"time", clock.Now().UTC().Format("2006-01-02 15:04")+" UTC",
		"ip", cmpOr(event.IP, "unknown"), "device", cmpOr(event.UserAgent, "unknown"),
		"secureUrl", st.appURL+"/forgot-password")
	st.later("Security email", func(ctx context.Context) error {
		_, err := st.mailer.Send(ctx, mail.Message{To: []string{userText(user, "email")}, Subject: title, View: "security-notice", Data: data})
		return err
	})
}

// runLoginHooks runs the app's OnLogin hooks.
func (st *authState) runLoginHooks(c *Ctx, user db.Row) error {
	for _, hook := range st.hooks.onLogin {
		if err := hook(c, user); err != nil {
			return err
		}
	}
	return nil
}

func hostCookieName(name string, secure bool) string {
	if secure {
		return "__Host-" + name
	}
	return name
}

// fromBrowser is whether a person's browser asked (a link or a form), not
// code.
func fromBrowser(r *http.Request) bool { return strings.Contains(r.Header.Get("Accept"), "text/html") }

func authActivity(c *Ctx) (any, error) {
	st := authOf(c)
	rows, err := st.db.Table("auth_events").Where("user_id", c.User().UserID).OrderBy("id", db.Desc).Limit(activityListLimit).Get(c.Context())
	if err != nil {
		st.activityFailed(err)
	}
	events := make([]any, 0, len(rows))
	for _, e := range rows {
		kind, _ := rowText(e, "type")
		ip, _ := rowText(e, "ip")
		ua, _ := rowText(e, "user_agent")
		at, _ := rowTime(e, "created_at")
		events = append(events, ordered.New("type", kind, "method", orNil(eventDetail(e, "method")),
			"ip", orNil(ip), "userAgent", orNil(ua), "at", db.ISOFromMs(at)))
	}
	return ordered.New("events", events), nil
}
