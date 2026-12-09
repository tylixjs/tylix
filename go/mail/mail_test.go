package mail

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tylixjs/tylix/go/ordered"
)

func data(t *testing.T, s string) any {
	t.Helper()
	v, err := ordered.Decode([]byte(s))
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestTemplates(t *testing.T) {
	cases := [][3]string{
		{"Hi {{ name }}!", `{"name":"<Ada>"}`, "Hi &lt;Ada&gt;!"},
		{"{{{ html }}}", `{"html":"<b>x</b>"}`, "<b>x</b>"},
		{"{{ user.name }}", `{"user":{"name":"Ann"}}`, "Ann"},
		{"{{ n }} {{ x }}", `{"n":3,"x":null}`, "3 "},
		{"{{#if a}}yes{{#else}}no{{/if}}", `{"a":[]}`, "no"},
		{"{{#if a}}{{#if b}}ab{{#else}}a{{/if}}{{#else}}none{{/if}}", `{"a":1,"b":0}`, "a"},
		{"{{#each items}}{{ @index }}:{{ this.t }}{{ t }},{{/each}}", `{"items":[{"t":"x"},{"t":"y"}]}`, "0:xx,1:yy,"},
		{"{{#each s}}[{{ this }}]{{/each}}", `{"s":"ab"}`, "[a][b]"},
		{"{{ list }}", `{"list":[1,null,"a"]}`, "1,,a"},
		{"{{ n }}", `{"n":1.50}`, "1.5"},
		{"{{/if}} {{#else}} { {x}", `{}`, "{{/if}} {{#else}} { {x}"},
	}
	for _, c := range cases {
		got, err := Render(c[0], data(t, c[1]), "t.html")
		if err != nil || got != c[2] {
			t.Errorf("%s with %s: %q %v, want %q", c[0], c[1], got, err, c[2])
		}
	}
	if _, err := Render("{{ nope }}", data(t, `{}`), "welcome.html"); err == nil || err.Error() != `Mail template variable "nope" was not provided in data (welcome.html).` {
		t.Errorf("missing: %v", err)
	}
	if _, err := Render("{{#if a}}x", data(t, `{"a":1}`), ""); err == nil {
		t.Error("unclosed")
	}
}

func TestSend(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "hi.html"), []byte("<p>Hi {{ name }}</p>"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "hi.txt"), []byte("Hi {{ name }}"), 0o644)
	var hooked []string
	m := New("memory", "App <noreply@example.com>").WithViews(FirstOf(ViewsFromDir(dir), BuiltInViews)).
		OnSend(func(_ context.Context, p *Prepared, transport, status string, err error) {
			hooked = append(hooked, transport+" "+status+" "+p.To[0].Address)
		})
	if _, err := m.Send(context.Background(), Message{To: []string{"Ann <ann@example.com>"}, Subject: "Hi", View: "hi", Data: ordered.New("name", "Ann & co")}); err != nil {
		t.Fatal(err)
	}
	sent := m.Sent()
	if len(sent) != 1 || sent[0].HTML != "<p>Hi Ann &amp; co</p>" || sent[0].Text != "Hi Ann &amp; co" || sent[0].From.Name != "App" {
		t.Errorf("%+v", sent[0])
	}
	if strings.Join(hooked, ";") != "memory captured ann@example.com" {
		t.Errorf("hook %v", hooked)
	}
	_, err := m.Send(context.Background(), Message{To: []string{"x@y.z"}, View: "verify-email", Data: ordered.New("verifyUrl", "http://a/b?c=1&d=2")})
	if err != nil || !strings.Contains(m.Sent()[1].HTML, `href="http://a/b?c=1&amp;d=2"`) {
		t.Errorf("built-in view: %v", err)
	}
	for _, bad := range []Message{{}, {To: []string{"nope"}}, {To: []string{"a@b.c"}, Subject: "x\ny"}, {To: []string{"a@b.c"}, View: "../x"}, {To: []string{"a@b.c"}, View: "none"}} {
		if _, err := m.Send(context.Background(), bad); err == nil {
			t.Errorf("%+v should fail", bad)
		}
	}
	if _, err := New("smtp", "a@b.c").Send(context.Background(), Message{To: []string{"x@y.z"}}); err == nil || err.Error() != "The smtp mail transport needs `host (MAIL_HOST)`" {
		t.Errorf("smtp without a host: %v", err)
	}
}

// The built-in views are copies of @tylix/auth's: they must not drift.
func TestBuiltInViewsMatchMakeAuth(t *testing.T) {
	for _, name := range []string{"verify-email", "reset-password"} {
		node, err := os.ReadFile(filepath.Join("..", "..", "packages", "auth", "src", "generators", "templates", name+"-view.html"))
		if err != nil {
			t.Skip("packages/auth isn't next to go/")
		}
		ours, _, _ := BuiltInViews(name + ".html")
		if ours != string(node) {
			t.Errorf("go/mail/views/%s.html differs from @tylix/auth's", name)
		}
	}
}
