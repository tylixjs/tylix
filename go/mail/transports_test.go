package mail

import (
	"bufio"
	"context"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/ordered"
)

// The signature @tylix/mail's signAwsRequest (and the Rust crate) compute
// for these inputs.
func TestSigV4MatchesNode(t *testing.T) {
	u, _ := url.Parse("https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails")
	var auth string
	for _, h := range SignAWS(u, "{}", "eu-west-1", "ses", "AKIDEXAMPLE", "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "", "20261202T093000Z") {
		if h[0] == "authorization" {
			auth = h[1]
		}
	}
	want := "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261202/eu-west-1/ses/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=b6de4234d2c44eed504019b5618c268fc539efcf94213884e1b1c170e50f43cf"
	if auth != want {
		t.Errorf("got %s", auth)
	}
}

func TestMIMELikeNode(t *testing.T) {
	a, _ := ParseAddress(`"Ada L." <ada@example.com>`, "to")
	if a.Name != "Ada L." || FormatAddress(a) != `"Ada L." <ada@example.com>` {
		t.Error(FormatAddress(a))
	}
	if EncodeHeaderValue("Café") != "=?UTF-8?B?Q2Fmw6k=?=" {
		t.Error(EncodeHeaderValue("Café"))
	}
	if d := rfc5322Date(time.UnixMilli(1_795_000_000_000)); d != "Wed, 18 Nov 2026 11:06:40 +0000" {
		t.Error(d)
	}
	if got := HTMLToText(`<style>x</style><p>Hi &amp; bye</p><a href="https://x.io">Go</a><ul><li>one</li></ul>`); got != "Hi & bye\nGo (https://x.io)\n- one" {
		t.Errorf("%q", got)
	}
	m := New("memory", "App <app@example.com>")
	raw, err := m.Preview(Message{To: []string{"a@b.c"}, Bcc: []string{"hidden@b.c"}, Subject: "Report", HTML: "<p>Hi</p>",
		Headers:     []Header{{"X-Campaign", "dec"}},
		Attachments: []Attachment{Attach("r.pdf", []byte("%PDF")), Inline("logo.png", []byte("png"), "logo")}})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"multipart/mixed", "multipart/related", "multipart/alternative", `Content-Disposition: attachment; filename="r.pdf"`,
		"Content-ID: <logo>", "X-Campaign: dec", "Content-Type: application/pdf; name=\"r.pdf\""} {
		if !strings.Contains(raw, want) {
			t.Errorf("missing %q", want)
		}
	}
	if strings.Contains(raw, "hidden@") {
		t.Error("Bcc in the headers")
	}
	if _, err := m.Prepare(Message{To: []string{"a@b.c"}, Headers: []Header{{"Bad Name", "x"}}}); err == nil {
		t.Error("bad header name")
	}
}

// A fake SMTP server that keeps each message.
func smtpServer(t *testing.T, auth bool) (int, func() []string) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	var mu sync.Mutex
	var got []string
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				r := bufio.NewReader(conn)
				say := func(s string) { _, _ = io.WriteString(conn, s+"\r\n") }
				say("220 test ESMTP")
				var log []string
				for {
					line, err := r.ReadString('\n')
					if err != nil {
						return
					}
					line = strings.TrimRight(line, "\r\n")
					log = append(log, line)
					switch {
					case strings.HasPrefix(line, "EHLO"):
						if auth {
							say("250-test\r\n250 AUTH LOGIN PLAIN")
						} else {
							say("250-test\r\n250 8BITMIME")
						}
					case line == "DATA":
						say("354 go ahead")
						var data strings.Builder
						for {
							l, _ := r.ReadString('\n')
							if l == ".\r\n" {
								break
							}
							data.WriteString(l)
						}
						log = append(log, "DATA:"+data.String())
						say("250 queued")
					case line == "QUIT":
						say("221 bye")
						mu.Lock()
						got = append(got, strings.Join(log, "\n"))
						mu.Unlock()
						return
					case strings.HasPrefix(line, "AUTH PLAIN"):
						say("235 ok")
					default:
						say("250 OK")
					}
				}
			}()
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), got...)
	}
}

func TestSMTP(t *testing.T) {
	port, got := smtpServer(t, true)
	m := FromConfig(Config{Driver: "smtp", From: "App <app@x.test>", Host: "127.0.0.1", Port: port, User: "u", Password: "p"})
	sent, err := m.Send(context.Background(), Message{To: []string{"Ada <ada@x.test>"}, Cc: []string{"c@x.test"}, Bcc: []string{"b@x.test"}, Subject: "Hi", Text: ".starts with a dot"})
	if err != nil {
		t.Fatal(err)
	}
	if sent.Status != "sent" || sent.Transport != "smtp" || !strings.HasPrefix(sent.ID, "<") {
		t.Errorf("%+v", sent)
	}
	var log string
	for range 50 {
		if l := got(); len(l) > 0 {
			log = l[0]
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	for _, want := range []string{"EHLO localhost", "AUTH PLAIN " + base64.StdEncoding.EncodeToString([]byte("\x00u\x00p")), "MAIL FROM:<app@x.test>",
		"RCPT TO:<ada@x.test>", "RCPT TO:<c@x.test>", "RCPT TO:<b@x.test>", "From: App <app@x.test>"} {
		if !strings.Contains(log, want) {
			t.Errorf("missing %q in\n%s", want, log)
		}
	}
	if !strings.Contains(log, "Content-Transfer-Encoding: base64") {
		t.Error("text part")
	}
}

func TestProviders(t *testing.T) {
	type seen struct {
		path, auth, contentType string
		body                    any
	}
	var last seen
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		last = seen{path: r.URL.Path, auth: r.Header.Get("Authorization") + r.Header.Get("X-Postmark-Server-Token"), contentType: r.Header.Get("Content-Type")}
		last.body, _ = ordered.Decode(raw)
		if last.body == nil {
			last.body = string(raw)
		}
		if strings.Contains(r.URL.Path, "fail") || strings.Contains(string(raw), "reject@") {
			w.WriteHeader(422)
			_, _ = io.WriteString(w, `{"message":"bad recipient"}`)
			return
		}
		w.Header().Set("X-Message-Id", "sg-1")
		_, _ = io.WriteString(w, `{"id":"r-1","MessageID":"pm-1","MessageId":"ses-1"}`)
	}))
	defer srv.Close()
	msg := Message{To: []string{"Ada <ada@x.test>"}, Subject: "Hi", HTML: "<p>Hi</p>", Tags: map[string]string{"tag": "welcome", "plan": "pro"},
		Attachments: []Attachment{Attach("a.txt", []byte("hi"))}}
	js := func(v any) string { s, _ := ordered.MarshalString(v); return s }
	cases := []struct {
		config         Config
		path, id, auth string
		body           []string
	}{
		{Config{Driver: "resend", APIKey: "k"}, "/emails", "r-1", "Bearer k", []string{`"to":["Ada <ada@x.test>"]`, `"tags":[{"name":"plan","value":"pro"},{"name":"tag","value":"welcome"}]`, `"content_type":"text/plain"`}},
		{Config{Driver: "sendgrid", APIKey: "k"}, "/v3/mail/send", "sg-1", "Bearer k", []string{`"personalizations":[{"to":[{"email":"ada@x.test","name":"Ada"}]}]`, `"custom_args":{"plan":"pro","tag":"welcome"}`}},
		{Config{Driver: "postmark", APIKey: "k", MessageStream: "outbound"}, "/email", "pm-1", "k", []string{`"Tag":"welcome"`, `"Metadata":{"plan":"pro"}`, `"MessageStream":"outbound"`}},
		{Config{Driver: "mailgun", APIKey: "k", Domain: "mg.x.test"}, "/v3/mg.x.test/messages", "r-1", "Basic " + base64.StdEncoding.EncodeToString([]byte("api:k")), []string{`name="o:tag"`, `name="v:plan"`, `filename="a.txt"`}},
		{Config{Driver: "ses", Region: "eu-west-1", AWSAccessKeyID: "AK", AWSSecretAccessKey: "S"}, "/v2/email/outbound-emails", "ses-1", "AWS4-HMAC-SHA256 Credential=AK/", []string{`"ToAddresses":["ada@x.test"]`, `"EmailTags":[{"Name":"plan","Value":"pro"}`}},
	}
	for _, c := range cases {
		c.config.From = "App <app@x.test>"
		c.config.Endpoint = srv.URL
		sent, err := FromConfig(c.config).Send(context.Background(), msg)
		if err != nil {
			t.Errorf("%s: %v", c.config.Driver, err)
			continue
		}
		if sent.ID != c.id || last.path != c.path || !strings.HasPrefix(last.auth, c.auth) {
			t.Errorf("%s: id %q path %q auth %q", c.config.Driver, sent.ID, last.path, last.auth)
		}
		body := js(last.body)
		if s, ok := last.body.(string); ok {
			body = s
		}
		for _, want := range c.body {
			if !strings.Contains(body, want) {
				t.Errorf("%s: %s not in %s", c.config.Driver, want, body)
			}
		}
		bad := msg
		bad.To = []string{"reject@x.test"}
		if _, err := FromConfig(c.config).Send(context.Background(), bad); err == nil || !strings.Contains(err.Error(), "rejected the message (HTTP 422): bad recipient") {
			t.Errorf("%s: rejection %v", c.config.Driver, err)
		}
	}
	for driver, want := range map[string]string{"resend": "needs `apiKey (MAIL_API_KEY)`", "mailgun": "needs `apiKey", "ses": "needs `region", "nope": `Unknown mail driver "nope"`} {
		_, err := FromConfig(Config{Driver: driver, From: "a@x.test"}).Send(context.Background(), msg)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", driver, err)
		}
	}
}

func TestFakeAndConfig(t *testing.T) {
	m := New("log", "a@x.test")
	m.Fake()
	sent, err := m.Send(context.Background(), Message{To: []string{"b@x.test"}, Text: "hi"})
	if err != nil || sent.Transport != "fake" || len(m.Faked()) != 1 {
		t.Errorf("%+v %v", sent, err)
	}
	c := ConfigFromEnv(mapGetter{"MAIL_DRIVER": "ses", "AWS_REGION": "us-east-1", "MAIL_PORT": "2525", "MAIL_SECURE": "true"})
	if c.Driver != "ses" || c.Region != "us-east-1" || c.Port != 2525 || !c.Secure || c.From != "noreply@example.com" {
		t.Errorf("%+v", c)
	}
}

type mapGetter map[string]string

func (m mapGetter) Get(k string) string { return m[k] }
