package tylix

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/env"
	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/validate"
)

// authSchema is what `tylix make:auth` and `tylix migrate` make on SQLite,
// plus a column for a register field.
const authSchema = `
CREATE TABLE "auth_sessions" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "sid" TEXT, "user_id" INTEGER, "token_hash" TEXT, "prev_token_hash" TEXT, "rotated_at" TEXT, "last_used_at" TEXT, "expires_at" TEXT, "idle_expires_at" TEXT, "persistent" INTEGER, "ip" TEXT, "user_agent" TEXT, "data" TEXT, "created_at" TEXT, "updated_at" TEXT);
CREATE TABLE "jobs" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "job" TEXT, "payload" TEXT, "status" TEXT, "attempts" INTEGER, "error" TEXT, "available_at" TEXT, "created_at" TEXT, "updated_at" TEXT);
CREATE TABLE "mail_logs" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "recipient" TEXT, "subject" TEXT, "body" TEXT, "driver" TEXT, "status" TEXT, "error" TEXT, "created_at" TEXT, "updated_at" TEXT);
CREATE TABLE "oauth_accounts" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "provider_key" TEXT, "provider" TEXT, "provider_user_id" TEXT, "user_id" INTEGER, "email" TEXT, "created_at" TEXT, "updated_at" TEXT);
CREATE TABLE "password_resets" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "email" TEXT, "token_hash" TEXT, "expires_at" TEXT, "used_at" TEXT, "created_at" TEXT, "updated_at" TEXT);
CREATE TABLE "users" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT, "email" TEXT, "password" TEXT, "email_verified_at" TEXT, "created_at" TEXT, "updated_at" TEXT, "company" TEXT);
CREATE UNIQUE INDEX "auth_sessions_sid_unique" ON "auth_sessions" ("sid");
CREATE UNIQUE INDEX "oauth_accounts_provider_key_unique" ON "oauth_accounts" ("provider_key");
CREATE UNIQUE INDEX "password_resets_token_hash_unique" ON "password_resets" ("token_hash");
CREATE UNIQUE INDEX "users_email_unique" ON "users" ("email");`

type testClient struct {
	t    *testing.T
	base string
}

type testReply struct {
	status  int
	body    string
	header  http.Header
	cookies map[string]string
}

func (r testReply) json(t *testing.T) *ordered.Object {
	t.Helper()
	o, err := ordered.DecodeObject([]byte(r.body))
	if err != nil {
		t.Fatalf("%d %s: %v", r.status, r.body, err)
	}
	return o
}

// do sends a request (cookies as given: the app's are Secure, so a jar
// wouldn't send them over http) and doesn't follow redirects.
func (tc testClient) do(method, path, body string, cookies map[string]string) testReply {
	tc.t.Helper()
	req, _ := http.NewRequest(method, tc.base+path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range cookies {
		req.AddCookie(&http.Cookie{Name: k, Value: v})
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		tc.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	got := testReply{status: res.StatusCode, body: string(b), header: res.Header, cookies: map[string]string{}}
	for _, c := range res.Cookies() {
		got.cookies[c.Name] = c.Value
	}
	return got
}

type signupExtras struct {
	Company string `json:"company" validate:"max_length=20"`
}

func TestAuthHooksAndProviders(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "app.sqlite")
	d, err := db.OpenSQLite(file)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.Run(context.Background(), authSchema); err != nil {
		t.Fatal(err)
	}
	d.Close()

	// A provider of our own, served here.
	var tokenForm url.Values
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/token":
			_ = r.ParseForm()
			tokenForm = r.PostForm
			_, _ = io.WriteString(w, `{"access_token":"tok","token_type":"Bearer"}`)
		case "/me":
			if r.Header.Get("Authorization") != "Bearer tok" {
				w.WriteHeader(401)
				return
			}
			_, _ = io.WriteString(w, `{"uid":42,"mail":"pat@example.com","display":"Pat"}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer provider.Close()

	app := WithEnv(env.FromMap(map[string]string{
		"NODE_ENV": "production", "LOG_LEVEL": "silent", "DATABASE_FILENAME": file,
		"AUTH_SECRET": "test-secret-0123456789abcdefghijklmnop", "APP_URL": "http://app.test",
		"FAKE_CLIENT_ID": "fake-id", "FAKE_CLIENT_SECRET": "fake-secret",
	}))
	app.Auth().
		RegisterFields(validate.SchemaOf[signupExtras]()).
		OnRegister(func(c *Ctx, user Row) error {
			if name, _ := user.String("name"); name == "Mallory" {
				return Invalid("name", "Not you.")
			}
			id, _ := user.Get("id")
			company, _ := user.String("company")
			_, err := c.DB().Table("users").Where("id", id).Update(c.Context(),
				ordered.New("company", strings.ToUpper(company), "email_verified_at", "2026-12-09T00:00:00.000Z"))
			return err
		}).
		OnLogin(func(c *Ctx, user Row) error {
			if company, _ := user.String("company"); company == "BANNED" {
				return JSON(403, ordered.New("error", "This account is closed."))
			}
			return nil
		}).
		MeFields(func(c *Ctx, user Row, me *ordered.Object) error {
			me.Set("plan", "pro")
			return nil
		}).
		OAuth(Discord(), OAuthProvider{
			ID: "fake", Name: "Fake",
			AuthorizationURL: provider.URL + "/authorize", TokenURL: provider.URL + "/token",
			Scopes: []string{"me"},
			Profile: func(get OAuthGet) (OAuthProfile, error) {
				v, err := get(provider.URL + "/me")
				if err != nil {
					return OAuthProfile{}, err
				}
				u := v.(*ordered.Object)
				id, _ := u.Get("uid")
				mail, _ := u.String("mail")
				name, _ := u.String("display")
				return OAuthProfile{ID: string(id.(json.Number)), Email: mail, EmailVerified: true, Name: name}, nil
			},
		})
	h, err := app.Handler()
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h}
	go srv.Serve(Listener(ln, h))
	defer srv.Close()
	c := testClient{t, "http://" + ln.Addr().String()}
	password := "correct horse battery"
	register := func(name, email, company string) testReply {
		body, _ := json.Marshal(map[string]any{"name": name, "email": email, "password": password, "company": company})
		return c.do("POST", "/api/register", string(body), nil)
	}
	login := func(email string) testReply {
		return c.do("POST", "/api/login", `{"email":"`+email+`","password":"`+password+`"}`, nil)
	}

	// Register fields: checked with the built-in ones, stored in users.
	if r := c.do("POST", "/api/register", `{"email":"x","password":"correct horse battery","company":5}`, nil); r.status != 422 ||
		r.body != `{"errors":{"name":["Enter your name."],"email":["Enter a valid email address."],"company":["This field must be a string."]}}` {
		t.Errorf("register fields: %d %s", r.status, r.body)
	}
	if r := register("Ann", "ann@example.com", "Acme Corporation Worldwide"); r.status != 422 ||
		r.body != `{"errors":{"company":["This field must be at most 20 characters."]}}` {
		t.Errorf("register field rule: %d %s", r.status, r.body)
	}
	r := register("Ann", "ann@example.com", "acme")
	user, _ := r.json(t).Get("user")
	if company, _ := user.(*ordered.Object).String("company"); r.status != 201 || company != "ACME" {
		t.Errorf("register: the reply has the user as the hook left it: %d %s", r.status, r.body)
	}

	// OnRegister refuses in the sign-up's transaction: no user is left.
	if r := register("Mallory", "mallory@example.com", "x"); r.status != 422 || r.body != `{"errors":{"name":["Not you."]}}` {
		t.Errorf("refused sign-up: %d %s", r.status, r.body)
	}
	if r := register("Mallory2", "mallory@example.com", "x"); r.status != 201 {
		t.Errorf("the refused sign-up left its user: %d %s", r.status, r.body)
	}

	// OnLogin; MeFields.
	r = login("ann@example.com")
	if r.status != 200 {
		t.Fatalf("login: %d %s", r.status, r.body)
	}
	me := c.do("GET", "/api/me", "", r.cookies).json(t)
	if plan, _ := me.String("plan"); plan != "pro" {
		t.Errorf("me fields: %s", show(me))
	}
	register("Bob", "bob@example.com", "banned")
	if r := login("bob@example.com"); r.status != 403 || r.body != `{"error":"This account is closed."}` || len(r.cookies) != 0 {
		t.Errorf("OnLogin refusal: %d %s %v", r.status, r.body, r.cookies)
	}

	// Providers: Google and GitHub first, then the app's.
	if r := c.do("GET", "/api/auth/providers", "", nil); r.body != `{"providers":[{"id":"google","name":"Google","enabled":false},{"id":"github","name":"GitHub","enabled":false},{"id":"discord","name":"Discord","enabled":false},{"id":"fake","name":"Fake","enabled":true}]}` {
		t.Errorf("providers: %s", r.body)
	}
	if r := c.do("GET", "/api/auth/oauth/discord", "", nil); r.header.Get("Location") != "/login?error=oauth_unavailable" {
		t.Errorf("discord unconfigured: %d %v", r.status, r.header)
	}
	start := c.do("GET", "/api/auth/oauth/fake?returnTo=/welcome", "", nil)
	consent, err := url.Parse(start.header.Get("Location"))
	if err != nil || !strings.HasPrefix(start.header.Get("Location"), provider.URL+"/authorize?") {
		t.Fatalf("start: %d %v", start.status, start.header)
	}
	q := consent.Query()
	if q.Get("client_id") != "fake-id" || q.Get("scope") != "me" || q.Get("redirect_uri") != "http://app.test/api/auth/oauth/fake/callback" || q.Has("nonce") {
		t.Errorf("consent URL: %s", consent)
	}
	callback := c.do("GET", "/api/auth/oauth/fake/callback?code=abc&state="+url.QueryEscape(q.Get("state")), "", start.cookies)
	if callback.status != 302 || callback.header.Get("Location") != "/welcome" {
		t.Fatalf("callback: %d %v %s", callback.status, callback.header, callback.body)
	}
	if tokenForm.Get("code") != "abc" || tokenForm.Get("client_secret") != "fake-secret" || tokenForm.Get("code_verifier") == "" {
		t.Errorf("token request: %v", tokenForm)
	}
	me = c.do("GET", "/api/me", "", callback.cookies).json(t)
	if email, _ := me.String("email"); email != "pat@example.com" {
		t.Errorf("signed in with the provider: %s", show(me))
	}

	for _, bad := range []OAuthProvider{{}, {ID: "x", AuthorizationURL: "a", TokenURL: "b"}} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("OAuth(%+v): no panic", bad)
				}
			}()
			WithEnv(env.FromMap(nil)).OAuth(bad)
		}()
	}
}

func show(v any) string {
	s, _ := ordered.MarshalString(v)
	return s
}
