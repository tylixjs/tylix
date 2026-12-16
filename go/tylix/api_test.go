package tylix

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
)

type Base struct {
	ID        int64     `json:"id"`
	CreatedAt time.Time `json:"created_at"`
}

type Author struct {
	Name  string     `json:"name"`
	Posts []*Article `json:"posts,omitempty"`
}

type Article struct {
	Base
	Title   string            `json:"title"`
	Cover   *string           `json:"cover_image"`
	Tags    []string          `json:"tags"`
	Meta    map[string]any    `json:"meta"`
	Author  Author            `json:"author"`
	Data    []byte            `json:"data"`
	Count   int               `json:"count,string"`
	Extra   json.RawMessage   `json:"extra"`
	Weird   string            `json:"weird-name"`
	Hidden  string            `json:"-"`
	secret  string            // unexported: never in the description
	Scores  map[int][]float64 `json:"scores"`
	Inline  struct{ A bool }  `json:"inline"`
	Row     *ordered.Object   `json:"row"`
	Untyped any               `json:"untyped"`
}

var _ = Article{secret: "kept out of TYLIX_DESCRIBE"}

type Listing[T any] struct {
	Items []T  `json:"items"`
	Next  *int `json:"next"`
}

type ArticleInput struct {
	Title string `json:"title" validate:"max_length=20"`
	Draft bool   `json:"draft" validate:"optional"`
	Score int    `json:"score" validate:"optional,min=0"`
}

func TestDescribeTypes(t *testing.T) {
	app := WithEnv(env.FromMap(nil))
	app.Routes(func(r *Router) {
		Get(r, "/api/posts", func(*Ctx) (Listing[Article], error) { return Listing[Article]{}, nil })
		Get(r, "/api/posts/:id", func(*Ctx) (*Article, error) { return nil, nil }).Auth()
		PostJSON(r, "/api/posts", func(*Ctx, ArticleInput) (*ordered.Object, error) { return nil, nil })
		Delete(r, "/api/posts/:id", func(*Ctx) (*Reply, error) { return NoContent(), nil }).Use(RequireAuth)
		Get(r, "/api/any", func(*Ctx) (any, error) { return nil, nil })
		Get(r, "/api/list", func(*Ctx) ([]Author, error) { return nil, nil }).Untyped()
		r.Handle("OPTIONS", "/api/raw", http.NotFoundHandler())
	})
	got, err := ordered.MarshalString(app.Describe())
	if err != nil {
		t.Fatal(err)
	}
	var d struct {
		Version     int
		Backend     string
		Routes      []map[string]any
		Definitions []string
		Jobs        []string
	}
	if err := json.Unmarshal([]byte(got), &d); err != nil {
		t.Fatal(err)
	}
	if d.Version != 1 || d.Backend != "go" || d.Jobs == nil || len(d.Routes) != 6 {
		t.Fatalf("description: %s", got)
	}
	want := []string{
		`{"method":"GET","pattern":"/api/posts","auth":false,"permission":null,"body":null,"response":"Listing_Article"}`,
		`{"method":"GET","pattern":"/api/posts/:id","auth":true,"permission":null,"body":null,"response":"Article"}`,
		`{"method":"POST","pattern":"/api/posts","auth":false,"permission":null,"body":"ArticleInput","response":"Record<string, unknown>","validation":[{"field":"title","rules":[{"rule":"required"},{"rule":"isString"},{"rule":"maxLength","value":20}]},{"field":"draft","rules":[{"rule":"isBoolean"}]},{"field":"score","rules":[{"rule":"isInteger"},{"rule":"min","value":0}]}]}`,
		`{"method":"DELETE","pattern":"/api/posts/:id","auth":true,"permission":null,"body":null,"response":null}`,
		`{"method":"GET","pattern":"/api/any","auth":false,"permission":null,"body":null,"response":"unknown"}`,
		`{"method":"GET","pattern":"/api/list","auth":false,"permission":null,"body":null,"response":null}`,
	}
	for i, w := range want {
		b, _ := json.Marshal(d.Routes[i])
		var a, e any
		_ = json.Unmarshal(b, &a)
		_ = json.Unmarshal([]byte(w), &e)
		if ab, _ := json.Marshal(a); string(ab) != func() string { eb, _ := json.Marshal(e); return string(eb) }() {
			t.Errorf("route %d:\n got  %s\n want %s", i, b, w)
		}
	}
	defs := strings.Join(d.Definitions, "\n\n")
	wantDefs := strings.Join([]string{
		"export interface Article {\n  id: number\n  created_at: string\n  title: string\n  cover_image: string | null\n  tags: string[]\n  meta: Record<string, unknown>\n  author: Author\n  data: string\n  count: string\n  extra: unknown\n  \"weird-name\": string\n  scores: Record<string, number[]>\n  inline: { A: boolean }\n  row: Record<string, unknown>\n  untyped: unknown\n}",
		"export interface ArticleInput {\n  title: string\n  draft: boolean\n  score: number\n}",
		"export interface Author {\n  name: string\n  posts: (Article | null)[] | null\n}",
		"export interface Listing_Article {\n  items: Article[]\n  next: number | null\n}",
	}, "\n\n")
	if defs != wantDefs {
		t.Errorf("definitions:\n%s\n\nwant:\n%s", defs, wantDefs)
	}
}

func TestJSONBodies(t *testing.T) {
	app := WithEnv(env.FromMap(map[string]string{"NODE_ENV": "production", "LOG_LEVEL": "silent"}))
	app.Routes(func(r *Router) {
		PostJSON(r, "/api/posts", func(c *Ctx, in ArticleInput) (*ordered.Object, error) {
			if in.Title == "nope" {
				return nil, Invalid("title", "Give the post a title.").Add("title", "Really.")
			}
			return ordered.New("title", in.Title, "draft", in.Draft, "score", in.Score), nil
		})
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
	post := func(body string) (int, string) {
		req, _ := http.NewRequest("POST", "http://"+ln.Addr().String()+"/api/posts", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(b)
	}
	for _, tc := range []struct {
		body   string
		status int
		want   string
	}{
		{`{"title":"Hi","draft":true,"score":3}`, 200, `{"title":"Hi","draft":true,"score":3}`},
		{`{"title":5}`, 422, `{"errors":{"title":["This field must be a string."]}}`},
		{`{"title":"x","score":2.5}`, 422, `{"errors":{"score":["This field must be a whole number."]}}`},
		{`{"title":"x","draft":"yes"}`, 422, `{"errors":{"draft":["This field must be true or false."]}}`},
		{`{"title":"x","score":-1}`, 422, `{"errors":{"score":["This field must be at least 0."]}}`},
		{`{"title":"Hi","extra":1,"draft":null}`, 200, `{"title":"Hi","draft":false,"score":0}`},
		{`{"title":"nope"}`, 422, `{"errors":{"title":["Give the post a title.","Really."]}}`},
		{`[1]`, 422, `{"errors":{"title":["This field is required."]}}`},
		{``, 422, `{"errors":{"title":["This field is required."]}}`},
		{`{"title":`, 400, `{"error":"Invalid JSON body"}`},
	} {
		status, body := post(tc.body)
		if status != tc.status || body != tc.want {
			t.Errorf("%s: %d %s, want %d %s", tc.body, status, body, tc.status, tc.want)
		}
	}
}
