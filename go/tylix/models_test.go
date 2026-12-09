package tylix

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tylixjs/tylix/go/env"
)

type note struct {
	Model     `table:"notes" fillable:"title"`
	ID        int64  `json:"id"`
	Title     string `json:"title"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

// serve runs app on a free port and returns a GET function for it.
func serve(t *testing.T, app *App) func(path string) (int, string) {
	t.Helper()
	send := serveSend(t, app)
	return func(path string) (int, string) { return send("GET", path, "") }
}

// serveSend runs app on a free port and returns a function that sends it
// a request with a JSON body.
func serveSend(t *testing.T, app *App) func(method, path, body string) (int, string) {
	t.Helper()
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
	t.Cleanup(func() { srv.Close() })
	return func(method, path, body string) (int, string) {
		req, _ := http.NewRequest(method, "http://"+ln.Addr().String()+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(b)
	}
}

func TestModelsInHandlers(t *testing.T) {
	dir := t.TempDir()
	app := WithEnv(env.FromMap(map[string]string{"NODE_ENV": "production", "LOG_LEVEL": "silent", "DATABASE_FILENAME": filepath.Join(dir, "app.sqlite")}))
	app.Routes(func(r *Router) {
		Get(r, "/setup", func(c *Ctx) (*Reply, error) {
			_, err := c.DB().Run(c.Context(), `CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT UNIQUE, created_at TEXT, updated_at TEXT)`)
			return NoContent(), err
		})
		Get(r, "/notes/:id", func(c *Ctx) (*note, error) {
			id, err := c.ParamInt64("id")
			if err != nil {
				return nil, err
			}
			return FindOrFail[note](c, id)
		})
		// Two notes in one transaction; the second clashes, so neither stays.
		Get(r, "/both", func(c *Ctx) (*Reply, error) {
			err := c.Transaction(func(c *Ctx) error {
				c.Status(201)
				if _, err := Create[note](c, Map{"title": "one"}); err != nil {
					return err
				}
				_, err := Create[note](c, Map{"title": "one"})
				return err
			})
			if err == nil {
				return nil, errors.New("the clash didn't fail")
			}
			n, err := Query[note](c).Count(c.Context())
			if n != 0 || err != nil {
				return nil, errors.New("the transaction left rows")
			}
			if _, err := Create[note](c, Map{"title": "kept", "id": 50}); err != nil {
				return nil, err
			}
			return NoContent(), nil
		})
	})
	get := serve(t, app)
	if status, body := get("/setup"); status != 204 {
		t.Fatal(status, body)
	}
	if status, body := get("/both"); status != 204 {
		t.Fatal(status, body)
	}
	if status, body := get("/notes/1"); status != 200 || body[:28] != `{"id":1,"title":"kept","crea` {
		t.Errorf("found: %d %s", status, body)
	}
	if status, body := get("/notes/2"); status != 404 || body != `{"error":"Page not found"}` {
		t.Errorf("missing: %d %s", status, body)
	}
	// /ready checks the database on every app, as in Node.
	if status, body := get("/ready"); status != 200 || !strings.Contains(body, `"database":{"ok":true`) {
		t.Errorf("ready: %d %s", status, body)
	}
	// Outside a server there is no database.
	if _, err := Find[note](&Ctx{Request: (&http.Request{}).WithContext(context.Background())}, 1); !errors.Is(err, errNoDatabase) {
		t.Errorf("no database: %v", err)
	}
}

func TestUniqueBodies(t *testing.T) {
	dir := t.TempDir()
	app := WithEnv(env.FromMap(map[string]string{"NODE_ENV": "production", "LOG_LEVEL": "silent", "DATABASE_FILENAME": filepath.Join(dir, "app.sqlite")}))
	type noteInput struct {
		Title string `json:"title" validate:"unique=notes,ignore=id"`
	}
	app.Routes(func(r *Router) {
		Get(r, "/setup", func(c *Ctx) (*Reply, error) {
			if _, err := c.DB().Run(c.Context(), `CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, created_at TEXT, updated_at TEXT)`); err != nil {
				return nil, err
			}
			_, err := Create[note](c, Map{"title": "taken"})
			return NoContent(), err
		})
		PostJSON(r, "/notes", func(c *Ctx, in noteInput) (string, error) { return in.Title, nil })
		PutJSON(r, "/notes/:id", func(c *Ctx, in noteInput) (string, error) { return in.Title, nil })
	})
	send := serveSend(t, app)
	if status, body := send("GET", "/setup", ""); status != 204 {
		t.Fatal(status, body)
	}
	for _, c := range []struct{ method, path, body, want string }{
		{"POST", "/notes", `{"title":"taken"}`, `422 {"errors":{"title":["This value is already taken."]}}`},
		{"POST", "/notes", `{"title":"TAKEN"}`, `200 "TAKEN"`}, // = is exact on SQLite (Node's where too)
		{"POST", "/notes", `{"title":"free"}`, `200 "free"`},
		{"PUT", "/notes/1", `{"title":"taken"}`, `200 "taken"`}, // its own row
		{"PUT", "/notes/2", `{"title":"taken"}`, `422 {"errors":{"title":["This value is already taken."]}}`},
	} {
		status, body := send(c.method, c.path, c.body)
		if got := fmt.Sprint(status, " ", body); got != c.want {
			t.Errorf("%s %s %s: %s, want %s", c.method, c.path, c.body, got, c.want)
		}
	}
}
