package tylixtest_test

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/mail"
	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/tylix"
	"github.com/tylixjs/tylix/go/tylixtest"
)

type NoteInput struct {
	Title string `json:"title" validate:"max_length=20"`
}

type Note struct {
	ID    int64  `json:"id"`
	Title string `json:"title"`
}

type Who struct {
	UserID any `json:"user_id"`
}

func routes(r *tylix.Router) {
	tylix.PostJSON(r, "/api/notes", func(c *tylix.Ctx, in NoteInput) (*Note, error) {
		row, err := c.DB().Table("notes").Create(c.Context(), ordered.New("title", in.Title))
		if err != nil {
			return nil, err
		}
		if _, err := c.Dispatch("NoteCreated", tylix.Map{"title": in.Title}, time.Minute); err != nil {
			return nil, err
		}
		if _, err := c.Mail().Send(c.Context(), mail.Message{To: []string{"ada@example.com"}, Subject: "New note", HTML: "<p>" + in.Title + "</p>"}); err != nil {
			return nil, err
		}
		c.Status(201)
		note, err := db.Decode[Note](row)
		return &note, err
	})
	tylix.Get(r, "/api/notes", func(c *tylix.Ctx) ([]Note, error) {
		rows, err := c.DB().Table("notes").Get(c.Context())
		if err != nil {
			return nil, err
		}
		return db.DecodeAll[Note](rows)
	})
	tylix.Get(r, "/api/who", func(c *tylix.Ctx) (Who, error) {
		return Who{UserID: c.User().UserID}, nil
	}).Auth()
	tylix.Get(r, "/api/now", func(c *tylix.Ctx) (map[string]string, error) {
		return map[string]string{"now": db.NowISO()}, nil
	})
}

// An app folder with a SQLite database that has the tables the routes use.
func appFolder(t *testing.T) string {
	dir := t.TempDir()
	files := map[string]string{
		"tylix.config.js": "export default { backend: 'go' }\n",
		".env":            "DATABASE_DRIVER=sqlite\nDATABASE_FILENAME=test.sqlite\nMAIL_FROM=app@example.com\n",
	}
	for name, text := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	server := filepath.Join(dir, "server")
	if err := os.Mkdir(server, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Chdir(server) // where go test runs an app's tests
	return dir
}

func newApp() *tylix.App { return tylix.New().Auth().Routes(routes) }

func createTables(t *testing.T, c *tylixtest.Client) {
	t.Helper()
	for _, sql := range []string{
		`CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, created_at TEXT, updated_at TEXT)`,
		`CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT, payload TEXT, status TEXT, attempts INTEGER, error TEXT, available_at TEXT, created_at TEXT, updated_at TEXT)`,
		`CREATE TABLE IF NOT EXISTS mail_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, "to" TEXT, subject TEXT, status TEXT, error TEXT, sent_at TEXT, created_at TEXT, updated_at TEXT)`,
	} {
		if _, err := c.DB().Run(c.Context(), sql); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRequestsRunInARolledBackTransaction(t *testing.T) {
	appFolder(t)
	t.Run("writes", func(t *testing.T) {
		c := tylixtest.New(t, newApp)
		createTables(t, c)
		res := c.Post("/api/notes", tylix.Map{"title": "First"}).AssertStatus(201)
		var note Note
		res.Bind(&note)
		if note.Title != "First" || note.ID == 0 {
			t.Fatalf("note %+v", note)
		}
		list := c.Get("/api/notes").AssertStatus(200)
		if list.Get("0.title") != "First" {
			t.Fatalf("list %s", list.Body)
		}
		invalid := c.Post("/api/notes", tylix.Map{"title": "a title far longer than twenty"}).AssertStatus(422)
		if invalid.Get("errors.title.0") == nil {
			t.Fatalf("422 body %s", invalid.Body)
		}

		jobs := c.Dispatched("NoteCreated")
		if len(jobs) != 1 || jobs[0].Payload.(map[string]any)["title"] != "First" || jobs[0].Status != "pending" {
			t.Fatalf("jobs %+v", jobs)
		}
		if sent := c.MailTo("ADA@example.com"); len(sent) != 1 || sent[0].Subject != "New note" {
			t.Fatalf("mail %+v", c.Mail())
		}
	})
	t.Run("sees nothing of the last test", func(t *testing.T) {
		c := tylixtest.New(t, newApp)
		// The tables were made in the last test's transaction too.
		if exists, _ := c.DB().HasTable(c.Context(), "notes"); exists {
			t.Fatal("the notes table survived the rollback")
		}
	})
}

func TestAsSignsInAUser(t *testing.T) {
	appFolder(t)
	c := tylixtest.New(t, newApp)
	c.Get("/api/who").AssertStatus(401)
	res := c.Get("/api/who", tylixtest.As(42)).AssertStatus(200)
	if res.Get("user_id") != float64(42) {
		t.Fatalf("who %s", res.Body)
	}
}

func TestFreezeTime(t *testing.T) {
	appFolder(t)
	c := tylixtest.New(t, newApp)
	clock := tylixtest.FreezeTime(t, time.Date(2031, 5, 6, 7, 8, 9, 0, time.UTC))
	if got := c.Get("/api/now").Get("now"); got != "2031-05-06T07:08:09.000Z" {
		t.Fatalf("now %v", got)
	}
	clock.Advance(time.Hour)
	if got := c.Get("/api/now").Get("now"); got != "2031-05-06T08:08:09.000Z" {
		t.Fatalf("after Advance %v", got)
	}
	// A token signed now has expired ten minutes later.
	token, err := c.App.AccessToken(1, 5*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	c.Get("/api/who", tylixtest.Header("Authorization", "Bearer "+token)).AssertStatus(200)
	clock.Advance(10 * time.Minute)
	expired := c.Get("/api/who", tylixtest.Header("Authorization", "Bearer "+token)).AssertStatus(401)
	if expired.Get("error") != "Token expired" {
		t.Fatalf("expired %s", expired.Body)
	}
}
