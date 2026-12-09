// Package tylixtest tests a Tylix Go app: requests go to the app's own
// handler in-process (no server, no port), as a guest or as any user,
// through the same middleware and auth as real requests, on the app's real
// database. Each test runs in a transaction that is rolled back when it
// ends, so tests leave no data behind. Mail is faked; jobs dispatched are
// read back from the jobs table; FreezeTime moves the clock.
//
// The app's constructor goes in a function both main and the tests call:
//
//	func newApp() *tylix.App {
//		return tylix.New().Pack(pack).Auth().Routes(routes.All).Jobs(jobs.All)
//	}
//
//	func main() { newApp().Run() }
//
// and in server/main_test.go:
//
//	func TestPosts(t *testing.T) {
//		c := tylixtest.New(t, newApp)
//		res := c.Post("/api/posts", tylix.Map{"title": "Hi", "body": "..."}, tylixtest.As(1))
//		res.AssertStatus(201)
//		var post routes.Post
//		res.Bind(&post)
//	}
//
// `tylix test` (or go test ./... in server/) runs them. Tests that use
// tylixtest set environment variables, so they can't call t.Parallel.
package tylixtest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/clock"
	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/mail"
	"github.com/tylixjs/tylix/go/tylix"
)

// Client sends requests to the app under test.
type Client struct {
	// App is the app under test.
	App *tylix.App

	t       testing.TB
	handler http.Handler
	db      *db.DB
	ctx     context.Context
	mailer  *mail.Mailer
}

type options struct {
	dir  string
	keep bool
	env  map[string]string
}

// Option changes how New builds the app.
type Option func(*options)

// Dir is the app's folder (the one with tylix.config and .env). By
// default New looks for it from the test's folder upward.
func Dir(dir string) Option { return func(o *options) { o.dir = dir } }

// KeepData commits what the test writes instead of rolling it back.
func KeepData() Option { return func(o *options) { o.keep = true } }

// Env sets an environment variable for the test before the app reads its
// environment (DATABASE_DRIVER, STORE_DRIVER, ...).
func Env(name, value string) Option {
	return func(o *options) { o.env[name] = value }
}

// New builds the app with newApp from the app's folder and returns a client
// for it. Before newApp runs, the mode becomes "test" (so .env.test is
// read) unless APP_ENV or NODE_ENV is set, and the store "memory" unless
// STORE_DRIVER is set in the environment. The test then runs in a database
// transaction rolled back when it ends, with mail faked.
func New(t testing.TB, newApp func() *tylix.App, opts ...Option) *Client {
	t.Helper()
	o := &options{env: map[string]string{}}
	for _, opt := range opts {
		opt(o)
	}
	dir := o.dir
	if dir == "" {
		found, err := appDir()
		if err != nil {
			t.Fatalf("tylixtest: %v", err)
		}
		dir = found
	}
	t.Chdir(dir)
	if os.Getenv("APP_ENV") == "" && os.Getenv("NODE_ENV") == "" {
		t.Setenv("APP_ENV", "test")
	}
	if _, ok := os.LookupEnv("STORE_DRIVER"); !ok {
		t.Setenv("STORE_DRIVER", "memory")
	}
	for name, value := range o.env {
		t.Setenv(name, value)
	}

	app := newApp()
	handler, err := app.Handler()
	if err != nil {
		t.Fatalf("tylixtest: the app doesn't start: %v", err)
	}
	d, err := app.DB()
	if err != nil {
		t.Fatalf("tylixtest: %v", err)
	}
	mailer, err := app.Mailer()
	if err != nil {
		t.Fatalf("tylixtest: %v", err)
	}
	mailer.Fake()

	ctx, end, err := d.Begin(context.Background())
	if err != nil {
		t.Fatalf("tylixtest: starting the test's transaction: %v", err)
	}
	t.Cleanup(func() {
		if err := end(o.keep); err != nil {
			t.Errorf("tylixtest: ending the test's transaction: %v", err)
		}
		_ = d.Close()
		app.Documents().Close()
	})
	return &Client{App: app, t: t, handler: handler, db: d, ctx: ctx, mailer: mailer}
}

// appDir is the first folder from the current one upward with a
// tylix.config file, or an .env next to a server/ folder.
func appDir() (string, error) {
	start, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for dir := start; ; {
		for _, name := range []string{"tylix.config.ts", "tylix.config.js", "tylix.config.mjs"} {
			if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
				return dir, nil
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("no tylix.config.* in %s or above it: pass tylixtest.Dir(...)", start)
		}
		dir = parent
	}
}

// Context runs in the test's transaction: use it for queries a test makes
// itself, so they see the requests' data and are rolled back with it.
//
//	user, err := c.DB().Table("users").Create(c.Context(), ordered.New("email", "ada@example.com"))
func (c *Client) Context() context.Context { return c.ctx }

// DB is the app's database.
func (c *Client) DB() *db.DB { return c.db }

// Mail is every message the app sent during the test (mail is faked).
func (c *Client) Mail() []*mail.Prepared { return c.mailer.Faked() }

// MailTo is the messages sent to address.
func (c *Client) MailTo(address string) []*mail.Prepared {
	var out []*mail.Prepared
	for _, m := range c.mailer.Faked() {
		for _, r := range m.Recipients() {
			if strings.EqualFold(r.Address, address) {
				out = append(out, m)
				break
			}
		}
	}
	return out
}

// Job is a job the app dispatched.
type Job struct {
	ID          any
	Name        string
	Payload     any
	Status      string
	AvailableAt any
}

// Dispatched is the jobs named name the app queued during the test (all
// jobs when name is ""), oldest first. They wait in the jobs table;
// nothing runs them.
func (c *Client) Dispatched(name string) []Job {
	c.t.Helper()
	q := c.db.Table("jobs").OrderBy("id", db.Asc)
	if name != "" {
		q = q.Where("job", name)
	}
	rows, err := q.Get(c.ctx)
	if err != nil {
		c.t.Fatalf("tylixtest: reading the jobs table: %v", err)
	}
	out := make([]Job, 0, len(rows))
	for _, row := range rows {
		j := Job{}
		j.ID, _ = row.Get("id")
		j.Name, _ = row.String("job")
		j.Status, _ = row.String("status")
		j.AvailableAt, _ = row.Get("available_at")
		if text, ok := row.String("payload"); ok {
			_ = json.Unmarshal([]byte(text), &j.Payload)
		}
		out = append(out, j)
	}
	return out
}

// RequestOption changes one request.
type RequestOption func(c *Client, r *http.Request) error

// As makes the request as the user with this id: it carries a short-lived
// access token signed with the app's keys, as signing in would give. Needs
// App.Auth().
func As(userID any) RequestOption {
	return func(c *Client, r *http.Request) error {
		token, err := c.App.AccessToken(userID, 5*time.Minute)
		if err != nil {
			return err
		}
		r.Header.Set("Authorization", "Bearer "+token)
		return nil
	}
}

// Header sets a request header.
func Header(name, value string) RequestOption {
	return func(_ *Client, r *http.Request) error {
		r.Header.Set(name, value)
		return nil
	}
}

// Get sends GET path.
func (c *Client) Get(path string, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.Request(http.MethodGet, path, nil, opts...)
}

// Post sends POST path with body as JSON (nil for none).
func (c *Client) Post(path string, body any, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.Request(http.MethodPost, path, body, opts...)
}

// Put sends PUT path with body as JSON.
func (c *Client) Put(path string, body any, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.Request(http.MethodPut, path, body, opts...)
}

// Patch sends PATCH path with body as JSON.
func (c *Client) Patch(path string, body any, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.Request(http.MethodPatch, path, body, opts...)
}

// Delete sends DELETE path.
func (c *Client) Delete(path string, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.Request(http.MethodDelete, path, nil, opts...)
}

// Request sends method path with body as JSON (a []byte or io.Reader is
// sent as it is), in the test's transaction.
func (c *Client) Request(method, path string, body any, opts ...RequestOption) *Response {
	c.t.Helper()
	if !strings.HasPrefix(path, "/") {
		c.t.Fatalf("tylixtest: pass a path such as \"/api/posts\", not %q", path)
	}
	var reader io.Reader
	contentType := ""
	switch b := body.(type) {
	case nil:
	case []byte:
		reader = bytes.NewReader(b)
	case io.Reader:
		reader = b
	default:
		data, err := json.Marshal(b)
		if err != nil {
			c.t.Fatalf("tylixtest: the body isn't JSON: %v", err)
		}
		reader = bytes.NewReader(data)
		contentType = "application/json"
	}
	r := httptest.NewRequestWithContext(c.ctx, method, path, reader)
	r.Header.Set("Accept", "application/json")
	if contentType != "" {
		r.Header.Set("Content-Type", contentType)
	}
	for _, opt := range opts {
		if err := opt(c, r); err != nil {
			c.t.Fatalf("tylixtest: %v", err)
		}
	}
	w := httptest.NewRecorder()
	c.handler.ServeHTTP(w, r)
	res := &Response{Status: w.Code, Header: w.Header(), Body: w.Body.Bytes(), t: c.t}
	if strings.Contains(res.Header.Get("Content-Type"), "json") && len(res.Body) > 0 {
		_ = json.Unmarshal(res.Body, &res.Data)
	}
	return res
}

// Response is what the app answered.
type Response struct {
	Status int
	Header http.Header
	Body   []byte
	// Data is the JSON body decoded (maps, slices, float64, ...), nil when
	// the body isn't JSON.
	Data any

	t testing.TB
}

// Bind decodes the JSON body into v, failing the test when it can't.
func (r *Response) Bind(v any) {
	r.t.Helper()
	if err := json.Unmarshal(r.Body, v); err != nil {
		r.t.Fatalf("tylixtest: the body doesn't fit %T: %v\n%s", v, err, r.Body)
	}
}

// Text is the body as text.
func (r *Response) Text() string { return string(r.Body) }

// Get is a value from a JSON object body by its path ("data.title",
// "errors.title.0"), nil when it isn't there.
func (r *Response) Get(path string) any {
	v := r.Data
	for _, key := range strings.Split(path, ".") {
		switch node := v.(type) {
		case map[string]any:
			v = node[key]
		case []any:
			var i int
			if _, err := fmt.Sscan(key, &i); err != nil || i < 0 || i >= len(node) {
				return nil
			}
			v = node[i]
		default:
			return nil
		}
	}
	return v
}

// AssertStatus fails the test, with the body, when the status isn't want.
func (r *Response) AssertStatus(want int) *Response {
	r.t.Helper()
	if r.Status != want {
		r.t.Fatalf("status %d, want %d: %s", r.Status, want, r.Body)
	}
	return r
}

// Clock is the time FreezeTime set.
type Clock struct {
	mu  sync.Mutex
	now time.Time
}

// Now is the frozen time.
func (c *Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

// Advance moves the frozen time forward (tokens and sessions expire, rate
// limit windows pass, delayed jobs become due).
func (c *Clock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

// Set moves the frozen time to at.
func (c *Clock) Set(at time.Time) {
	c.mu.Lock()
	c.now = at
	c.mu.Unlock()
}

// FreezeTime stops the time Tylix reads for the app's data (timestamps,
// expiry, TTLs, rate limits, when jobs are due: package clock) at at, until
// the test ends.
func FreezeTime(t testing.TB, at time.Time) *Clock {
	c := &Clock{now: at}
	restore := clock.Set(c.Now)
	t.Cleanup(restore)
	return c
}
