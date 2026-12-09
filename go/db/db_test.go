package db

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/tylixjs/tylix/go/env"
	"github.com/tylixjs/tylix/go/ordered"
)

var ctx = context.Background()

func open(t *testing.T) *DB {
	t.Helper()
	d, err := OpenSQLite(filepath.Join(t.TempDir(), "test.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	_, err = d.Run(ctx, `
		CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email VARCHAR(255) NOT NULL UNIQUE, name TEXT, verified BOOLEAN, born DATE, created_at TIMESTAMP, updated_at TIMESTAMP);
		CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), title TEXT, score REAL);
	`)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func js(t *testing.T, v any) string {
	t.Helper()
	s, err := ordered.MarshalString(v)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestValuesAsNodeSqliteReadsThem(t *testing.T) {
	d := open(t)
	_, err := d.Run(ctx, "INSERT INTO users (email, name, verified, born, created_at) VALUES (?, ?, ?, ?, ?)",
		"ann@example.com", nil, true, "1990-02-03", "2026-12-08 10:00:00")
	if err != nil {
		t.Fatal(err)
	}
	row, err := d.Get(ctx, "SELECT * FROM users")
	if err != nil {
		t.Fatal(err)
	}
	// Columns in table order; DATE and TIMESTAMP text as stored.
	want := `{"id":1,"email":"ann@example.com","name":null,"verified":1,"born":"1990-02-03","created_at":"2026-12-08 10:00:00","updated_at":null}`
	if got := js(t, row); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	if row, err := d.Get(ctx, "SELECT * FROM users WHERE id = ?", 99); row != nil || err != nil {
		t.Errorf("no row: %v %v", row, err)
	}
	// Objects and arrays are stored as JSON text.
	if _, err := d.Run(ctx, "UPDATE users SET name = ? WHERE id = 1", ordered.New("a", []any{1, "x"})); err != nil {
		t.Fatal(err)
	}
	if row, _ := d.Get(ctx, "SELECT name FROM users"); js(t, row) != `{"name":"{\"a\":[1,\"x\"]}"}` {
		t.Errorf("json text: %s", js(t, row))
	}
}

func TestQueryBuilder(t *testing.T) {
	d := open(t)
	users := d.Table("users")
	ann, err := users.Create(ctx, ordered.New("email", "ann@example.com", "name", "Ann"))
	if err != nil {
		t.Fatal(err)
	}
	if k := ann.Keys(); strings.Join(k, ",") != "id,email,name,verified,born,created_at,updated_at" {
		t.Errorf("columns %v", k)
	}
	if c, _ := ann.String("created_at"); len(c) != 24 || !strings.HasSuffix(c, "Z") {
		t.Errorf("created_at %q", c)
	}
	bob, err := users.Insert(ctx, ordered.New("email", "bob@example.com", "name", "Bob"))
	if err != nil || bob != 2 {
		t.Fatalf("insert %d %v", bob, err)
	}
	for i, title := range []string{"one", "two", "three"} {
		if _, err := d.Table("posts").Insert(ctx, ordered.New("user_id", bob, "title", title, "score", float64(i)+0.5)); err != nil {
			t.Fatal(err)
		}
	}
	posts := d.Table("posts").Where("user_id", bob)
	if n, _ := posts.Count(ctx); n != 3 {
		t.Errorf("count %d", n)
	}
	rows, _ := posts.OrderBy("id", Desc).Limit(2).Get(ctx)
	if js(t, rows) != `[{"id":3,"user_id":2,"title":"three","score":2.5},{"id":2,"user_id":2,"title":"two","score":1.5}]` {
		t.Errorf("ordered %s", js(t, rows))
	}
	if rows, _ := posts.Offset(2).Get(ctx); len(rows) != 1 {
		t.Errorf("offset without limit: %d rows", len(rows))
	}
	titles, _ := posts.WhereIn("title", []any{"one", "three"}).Pluck(ctx, "title")
	if js(t, titles) != `["one","three"]` {
		t.Errorf("pluck %s", js(t, titles))
	}
	if n, _ := posts.WhereIn("title", nil).Count(ctx); n != 0 {
		t.Error("an empty IN matches nothing")
	}
	if n, _ := posts.WhereNotIn("title", nil).Count(ctx); n != 3 {
		t.Error("an empty NOT IN matches everything")
	}
	if n, _ := posts.WhereOp("title", "like", "T%").Count(ctx); n != 2 {
		t.Errorf("like matches regardless of case: %d", n)
	}
	if n, _ := posts.WhereOp("score", ">=", 1.5).Count(ctx); n != 2 {
		t.Errorf(">= %d", n)
	}
	if n, _ := users.WhereNull("verified").Count(ctx); n != 2 {
		t.Errorf("IS NULL %d", n)
	}
	if ok, _ := users.Where("email", "nobody").Exists(ctx); ok {
		t.Error("exists")
	}
	changed, err := users.Where("id", bob).TouchUpdate(ctx, ordered.New("name", "Robert"))
	if err != nil || changed != 1 {
		t.Errorf("update %d %v", changed, err)
	}
	if r, _ := users.Where("id", bob).First(ctx); r == nil {
		t.Error("first")
	} else if name, _ := r.String("name"); name != "Robert" {
		t.Errorf("name %q", name)
	}
	if _, err := users.Update(ctx, ordered.New("name", "x")); err == nil {
		t.Error("an update without a condition is refused")
	}
	if _, err := users.Delete(ctx); err == nil {
		t.Error("a delete without a condition is refused")
	}
	if n, err := d.Table("posts").Where("title", "two").Delete(ctx); n != 1 || err != nil {
		t.Errorf("delete %d %v", n, err)
	}
	// The query a builder was made from is unchanged.
	if n, _ := posts.Count(ctx); n != 2 {
		t.Errorf("reused query %d", n)
	}
}

func TestErrors(t *testing.T) {
	d := open(t)
	if _, err := d.Table("users").Insert(ctx, ordered.New("email", "a@x")); err != nil {
		t.Fatal(err)
	}
	_, err := d.Table("users").Insert(ctx, ordered.New("email", "a@x"))
	if !IsUniqueViolation(err) {
		t.Errorf("unique violation: %v", err)
	}
	_, err = d.Table("nope").Get(ctx)
	if !IsMissingTable(err) || strings.Contains(err.Error(), "SELECT") {
		t.Errorf("missing table: %v", err)
	}
	if ok, _ := d.HasTable(ctx, "users"); !ok {
		t.Error("HasTable")
	}
	if cols, _ := d.Columns(ctx, "posts"); strings.Join(cols, ",") != "id,user_id,title,score" {
		t.Errorf("columns %v", cols)
	}
	_, err = d.Table("posts").Insert(ctx, ordered.New("user_id", 42))
	if err == nil {
		t.Error("foreign keys are enforced")
	}
}

func TestConcurrentUse(t *testing.T) {
	d := open(t)
	var wg sync.WaitGroup
	for i := range 40 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := d.Table("users").Insert(ctx, ordered.New("email", strings.Repeat("x", i+1))); err != nil {
				t.Error(err)
			}
			if _, err := d.Table("users").Count(ctx); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if n, _ := d.Table("users").Count(ctx); n != 40 {
		t.Errorf("count %d", n)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := d.Get(cancelled, "SELECT 1"); err == nil {
		t.Log("a cancelled context may still get a free connection")
	}
}

func TestFromEnv(t *testing.T) {
	dir := t.TempDir()
	d, err := FromEnv(env.FromMap(map[string]string{"DATABASE_FILENAME": "app.sqlite"}), dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Ping(ctx); err != nil {
		t.Fatal(err)
	}
	_ = d.Close()
	for _, bad := range []map[string]string{
		{"DATABASE_DRIVER": "mongodb"},
		{"DATABASE_DRIVER": "oracle"},
		{"DATABASE_DRIVER": "postgres", "DATABASE_PORT": "x"},
		{"DATABASE_POOL_MAX": "0"},
		{"DATABASE_FILENAME": "missing/app.sqlite"},
	} {
		if _, err := FromEnv(env.FromMap(bad), dir); err == nil {
			t.Errorf("%v should be refused", bad)
		}
	}
}

func TestTimes(t *testing.T) {
	for _, ms := range []int64{0, 1_796_203_845_123, 951_782_400_000, 4_102_444_799_999, -1} {
		if got, ok := MsFromISO(ISOFromMs(ms)); !ok || got != ms {
			t.Errorf("%d: %d %v", ms, got, ok)
		}
	}
	if ISOFromMs(1_796_203_845_123) != "2026-12-02T09:30:45.123Z" {
		t.Error(ISOFromMs(1_796_203_845_123))
	}
	for text, want := range map[string]int64{"2026-12-02 09:30:45": 1_796_203_845_000, "2026-12-02T09:30": 1_796_203_800_000, "2026-12-02": 1_796_169_600_000, "2026-12-02T09:30:45.1239Z": 1_796_203_845_123, "2026-12-02T09:30:45.1Z": 1_796_203_845_100} {
		if got, ok := MsFromISO(text); !ok || got != want {
			t.Errorf("%s: %d %v", text, got, ok)
		}
	}
	for _, bad := range []string{"", "nope", "2026-13-01", "2026-12-02T24:00", "2026-12-02T09:30:45.", "2026-12-02T09:30:45.x"} {
		if _, ok := MsFromISO(bad); ok {
			t.Errorf("%q should fail", bad)
		}
	}
}

func TestDecode(t *testing.T) {
	type post struct {
		ID    int64   `json:"id"`
		Title string  `json:"title"`
		Cover *string `json:"cover_image"`
	}
	rows := []Row{ordered.New("id", int64(3), "title", "Hi", "cover_image", nil), ordered.New("id", int64(4), "title", "Yo", "cover_image", "/u.png")}
	got, err := DecodeAll[post](rows)
	if err != nil || len(got) != 2 || got[0].ID != 3 || got[0].Cover != nil || *got[1].Cover != "/u.png" {
		t.Fatalf("DecodeAll: %+v %v", got, err)
	}
	if _, err := Decode[post](ordered.New("id", "three")); err == nil {
		t.Error("a row that doesn't fit decodes")
	}
}
