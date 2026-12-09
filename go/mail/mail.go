// Package mail sends mail from a Tylix app as Mail.send() does in Node:
// MAIL_DRIVER picks the transport, views are resources/mail/<view>.html
// (rendered as @tylix/mail renders them), and an app records every send in
// the mail_logs table that /dev/mail and `tylix tinker` read (see
// Mailer.OnSend).
//
// Transports in the Go backend so far: log (the default: prints the
// message) and memory (keeps it, for tests). SMTP and the provider APIs
// (Resend, SendGrid, Postmark, Mailgun, SES) follow in step G5 of
// rfcs/0002-go-and-java-backends.md; until then such a mailer fails on
// send with a message saying so.
package mail

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/tylixjs/tylix/go/env"
)

// Message is one email. Set HTML, Text or View (+ Data).
type Message struct {
	From    string
	To      []string
	Cc      []string
	Bcc     []string
	ReplyTo []string
	Subject string
	HTML    string
	Text    string
	// View is a template in resources/mail ("welcome" is welcome.html,
	// with welcome.txt as the text part when it exists).
	View string
	Data any
}

// Address is one mail address.
type Address struct {
	Name, Address string
}

// String is formatAddress, for plain names (enough for logs).
func (a Address) String() string {
	if a.Name == "" {
		return a.Address
	}
	return a.Name + " <" + a.Address + ">"
}

// Prepared is a message checked and with its view rendered: what a
// transport sends.
type Prepared struct {
	From                 Address
	To, Cc, Bcc, ReplyTo []Address
	Subject, HTML, Text  string
	View                 string
	Data                 any
}

// Recipients are To, Cc and Bcc.
func (p *Prepared) Recipients() []Address {
	return append(append(append([]Address{}, p.To...), p.Cc...), p.Bcc...)
}

// InvalidError is a message that can't be sent as it is.
type InvalidError struct{ Message string }

func (e *InvalidError) Error() string { return e.Message }

var (
	named = regexp.MustCompile(`^\s*(.*?)\s*<([^<>]+)>\s*$`)
	email = regexp.MustCompile(`^[^\s@<>]+@[^\s@<>]+$`)
)

func noLineBreaks(value, label string) error {
	if strings.ContainsAny(value, "\r\n") {
		return &InvalidError{fmt.Sprintf("Invalid %s: line breaks are not allowed", label)}
	}
	return nil
}

// ParseAddress reads "ada@example.com" or "Ada Lovelace <ada@example.com>".
func ParseAddress(input, label string) (Address, error) {
	var a Address
	if m := named.FindStringSubmatch(input); m != nil {
		a.Name, a.Address = m[1], m[2]
		if len(a.Name) >= 2 && strings.HasPrefix(a.Name, `"`) && strings.HasSuffix(a.Name, `"`) {
			a.Name = a.Name[1 : len(a.Name)-1]
		}
	} else {
		a.Address = strings.TrimSpace(input)
	}
	if err := noLineBreaks(a.Address, label); err != nil {
		return a, err
	}
	if err := noLineBreaks(a.Name, label+" name"); err != nil {
		return a, err
	}
	if !email.MatchString(a.Address) {
		return a, &InvalidError{fmt.Sprintf("Invalid %s: %q is not an email address", label, a.Address)}
	}
	return a, nil
}

func parseList(items []string, label string) ([]Address, error) {
	out := make([]Address, 0, len(items))
	for _, s := range items {
		a, err := ParseAddress(s, label)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, nil
}

// Views reads a view file ("welcome.html"); ok false when it doesn't
// exist.
type Views func(file string) (text string, ok bool, err error)

// ViewsFromDir reads views from a folder (resources/mail).
func ViewsFromDir(dir string) Views {
	return func(file string) (string, bool, error) {
		b, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(file)))
		if errors.Is(err, fs.ErrNotExist) {
			return "", false, nil
		}
		return string(b), err == nil, err
	}
}

//go:embed views/*.html
var builtIn embed.FS

// BuiltInViews are the views `tylix make:auth` writes (verify-email,
// reset-password), for an app that has none of its own.
func BuiltInViews(file string) (string, bool, error) {
	b, err := builtIn.ReadFile("views/" + file)
	if err != nil {
		return "", false, nil
	}
	return string(b), true, nil
}

// FirstOf reads a view from the first source that has it.
func FirstOf(sources ...Views) Views {
	return func(file string) (string, bool, error) {
		for _, s := range sources {
			if text, ok, err := s(file); err != nil || ok {
				return text, ok, err
			}
		}
		return "", false, nil
	}
}

// SendHook is called after every send attempt with the message, the
// transport's name and the status ("captured", "sent") or the error.
type SendHook func(ctx context.Context, msg *Prepared, transport, status string, err error)

// Mailer sends mail. Safe for concurrent use.
type Mailer struct {
	driver string
	from   string
	views  Views
	onSend SendHook
	mu     sync.Mutex
	kept   []*Prepared
}

// FromEnv is the mailer .env describes: MAIL_DRIVER (default log) and
// MAIL_FROM (default noreply@example.com).
func FromEnv(e *env.Env) *Mailer {
	driver := strings.TrimSpace(e.Get("MAIL_DRIVER"))
	if driver == "" {
		driver = "log"
	}
	from := strings.TrimSpace(e.Get("MAIL_FROM"))
	if from == "" {
		from = "noreply@example.com"
	}
	return &Mailer{driver: driver, from: from}
}

// New is a mailer over a transport ("log" or "memory").
func New(driver, from string) *Mailer { return &Mailer{driver: driver, from: from} }

// WithViews sets where views are read from.
func (m *Mailer) WithViews(v Views) *Mailer {
	m.views = v
	return m
}

// OnSend sets the hook called after every send.
func (m *Mailer) OnSend(h SendHook) *Mailer {
	m.onSend = h
	return m
}

// Transport is the transport's name.
func (m *Mailer) Transport() string { return m.driver }

// Sent are the messages the memory transport kept.
func (m *Mailer) Sent() []*Prepared {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]*Prepared(nil), m.kept...)
}

func (m *Mailer) render(view string, data any) (string, string, error) {
	if strings.HasPrefix(view, "..") || strings.Contains(view, "/..") || strings.Contains(view, `\..`) {
		return "", "", &InvalidError{fmt.Sprintf("Invalid mail view %q", view)}
	}
	if m.views == nil {
		return "", "", fmt.Errorf("message uses view %q but the mailer has no views", view)
	}
	htmlFile := view + ".html"
	src, ok, err := m.views(htmlFile)
	if err != nil {
		return "", "", &TemplateError{htmlFile + ": " + err.Error()}
	}
	if !ok {
		return "", "", &TemplateError{"Mail view resources/mail/" + htmlFile + " doesn't exist."}
	}
	html, err := Render(src, data, htmlFile)
	if err != nil {
		return "", "", err
	}
	textFile := view + ".txt"
	src, ok, err = m.views(textFile)
	if err != nil || !ok {
		return html, "", err
	}
	text, err := Render(src, data, textFile)
	return html, text, err
}

// Prepare checks a message and renders its view; nothing is sent.
func (m *Mailer) Prepare(msg Message) (*Prepared, error) {
	html, text := msg.HTML, msg.Text
	if msg.View != "" {
		h, t, err := m.render(msg.View, msg.Data)
		if err != nil {
			return nil, err
		}
		if html == "" {
			html = h
		}
		if text == "" {
			text = t
		}
	}
	from := msg.From
	if from == "" {
		from = m.from
	}
	p := &Prepared{Subject: msg.Subject, HTML: html, Text: text, View: msg.View, Data: msg.Data}
	var err error
	if p.From, err = ParseAddress(from, "from address"); err != nil {
		return nil, err
	}
	if p.To, err = parseList(msg.To, "to address"); err != nil {
		return nil, err
	}
	if p.Cc, err = parseList(msg.Cc, "cc address"); err != nil {
		return nil, err
	}
	if p.Bcc, err = parseList(msg.Bcc, "bcc address"); err != nil {
		return nil, err
	}
	if len(p.To)+len(p.Cc)+len(p.Bcc) == 0 {
		return nil, &InvalidError{"A message needs at least one recipient"}
	}
	if p.ReplyTo, err = parseList(msg.ReplyTo, "replyTo address"); err != nil {
		return nil, err
	}
	if err := noLineBreaks(p.Subject, "subject"); err != nil {
		return nil, err
	}
	return p, nil
}

// Send sends a message.
func (m *Mailer) Send(ctx context.Context, msg Message) error {
	p, err := m.Prepare(msg)
	if err != nil {
		return err
	}
	status, err := m.transport(p)
	if m.onSend != nil {
		m.onSend(ctx, p, m.driver, status, err)
	}
	return err
}

func (m *Mailer) transport(p *Prepared) (string, error) {
	switch m.driver {
	case "log":
		to := make([]string, 0, 3)
		for _, a := range p.Recipients() {
			to = append(to, a.String())
		}
		body := p.HTML
		if body == "" {
			body = p.Text
		}
		fmt.Printf("\n📧 [mail:log] To: %s\n   Subject: %s\n%s\n\n", strings.Join(to, ", "), p.Subject, body)
		return "captured", nil
	case "memory":
		m.mu.Lock()
		m.kept = append(m.kept, p)
		m.mu.Unlock()
		return "captured", nil
	}
	return "", fmt.Errorf("MAIL_DRIVER=%s isn't supported by the Go backend yet (step G5 of rfcs/0002-go-and-java-backends.md); use log or memory", m.driver)
}
