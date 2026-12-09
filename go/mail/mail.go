// Package mail sends mail from a Tylix app as Mail.send() does in Node:
// MAIL_DRIVER picks the transport, views are resources/mail/<view>.html
// (rendered as @tylix/mail renders them), and an app records every send in
// the mail_logs table that /dev/mail and `tylix tinker` read (see
// Mailer.OnSend).
//
// Transports: log (the default: prints the message), smtp, resend,
// sendgrid, postmark, mailgun, ses (API v2, raw MIME, Signature V4) and
// memory (keeps it), with the requests and MIME of @tylix/mail, so a
// message sent by Node or Go is the same message. Mailer.Fake keeps
// messages instead of sending them, for tests.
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
	// Text is the plain-text part; without it, one is made from the HTML.
	Text string
	// View is a template in resources/mail ("welcome" is welcome.html,
	// with welcome.txt as the text part when it exists).
	View string
	Data any
	// Headers are extra headers (names of letters, digits and "-").
	Headers     []Header
	Attachments []Attachment
	// Tags go to the provider (Resend tags, SendGrid custom_args, Postmark
	// Tag ("tag") and Metadata, Mailgun o:tag/v:, SES EmailTags).
	Tags map[string]string
}

// Header is one extra header.
type Header struct{ Name, Value string }

// Address is one mail address.
type Address struct {
	Name, Address string
}

// String is formatAddress.
func (a Address) String() string { return FormatAddress(a) }

// Prepared is a message checked and with its view rendered: what a
// transport sends.
type Prepared struct {
	From                 Address
	To, Cc, Bcc, ReplyTo []Address
	Subject, HTML, Text  string
	Headers              []Header
	Attachments          []Attachment
	Tags                 map[string]string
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

// Sent is the outcome of a send.
type Sent struct {
	// Status is "sent", or "captured" for the log, memory and fake
	// transports.
	Status string
	// ID is the provider's message id ("" when it gives none).
	ID string
	// Transport is the transport's name ("smtp", "fake", ...).
	Transport string
	Message   *Prepared
}

// Mailer sends mail. Safe for concurrent use.
type Mailer struct {
	transport transport
	from      string
	views     Views
	onSend    SendHook
	mu        sync.Mutex
	kept      []*Prepared
	fake      []*Prepared
	faking    bool
}

// FromEnv is the mailer the settings describe (MAIL_DRIVER, ...). A
// transport missing a setting fails on send, with a message naming it.
func FromEnv(e Getter) *Mailer {
	return FromConfig(ConfigFromEnv(e))
}

// FromConfig is the mailer for c.
func FromConfig(c Config) *Mailer {
	return &Mailer{transport: transportFor(c), from: c.From}
}

// New is a mailer over a transport with no settings ("log" or "memory").
func New(driver, from string) *Mailer {
	return FromConfig(Config{Driver: driver, From: from, Port: 587})
}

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
func (m *Mailer) Transport() string { return m.transport.name() }

// Sent are the messages the memory transport kept.
func (m *Mailer) Sent() []*Prepared {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]*Prepared(nil), m.kept...)
}

// Fake is Mail.fake(): from now on messages are kept, not sent (nor
// logged in mail_logs). Read them with Faked.
func (m *Mailer) Fake() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.faking, m.fake = true, nil
}

// Faked are the messages kept since Fake.
func (m *Mailer) Faked() []*Prepared {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]*Prepared(nil), m.fake...)
}

func (m *Mailer) render(view string, data any) (string, string, bool, error) {
	if strings.HasPrefix(view, "..") || strings.Contains(view, "/..") || strings.Contains(view, `\..`) {
		return "", "", false, &InvalidError{fmt.Sprintf("Invalid mail view %q", view)}
	}
	if m.views == nil {
		return "", "", false, fmt.Errorf("message uses view %q but the mailer has no views", view)
	}
	htmlFile := view + ".html"
	src, ok, err := m.views(htmlFile)
	if err != nil {
		return "", "", false, &TemplateError{htmlFile + ": " + err.Error()}
	}
	if !ok {
		return "", "", false, &TemplateError{"Mail view resources/mail/" + htmlFile + " doesn't exist."}
	}
	html, err := Render(src, data, htmlFile)
	if err != nil {
		return "", "", false, err
	}
	textFile := view + ".txt"
	src, ok, err = m.views(textFile)
	if err != nil || !ok {
		return html, "", false, err
	}
	text, err := Render(src, data, textFile)
	return html, text, true, err
}

var headerName = regexp.MustCompile(`^[A-Za-z0-9-]+$`)

// Prepare checks a message and renders its view; nothing is sent.
func (m *Mailer) Prepare(msg Message) (*Prepared, error) {
	html, text := msg.HTML, msg.Text
	hasText := text != ""
	if msg.View != "" {
		h, t, ok, err := m.render(msg.View, msg.Data)
		if err != nil {
			return nil, err
		}
		if html == "" {
			html = h
		}
		if !hasText && ok {
			text, hasText = t, true
		}
	}
	if !hasText && html != "" {
		text = HTMLToText(html)
	}
	from := msg.From
	if from == "" {
		from = m.from
	}
	p := &Prepared{Subject: msg.Subject, HTML: html, Text: text, View: msg.View, Data: msg.Data, Tags: msg.Tags}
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
	for _, h := range msg.Headers {
		if !headerName.MatchString(h.Name) {
			return nil, &InvalidError{fmt.Sprintf("Invalid header name %q", h.Name)}
		}
		if err := noLineBreaks(h.Value, "header "+h.Name); err != nil {
			return nil, err
		}
		p.Headers = append(p.Headers, h)
	}
	for _, a := range msg.Attachments {
		if a.ContentType == "" {
			a.ContentType = ContentTypeFor(a.Filename)
		}
		p.Attachments = append(p.Attachments, a)
	}
	return p, nil
}

// Preview is the complete .eml text of a message; nothing is sent.
func (m *Mailer) Preview(msg Message) (string, error) {
	p, err := m.Prepare(msg)
	if err != nil {
		return "", err
	}
	return Build(p).Raw, nil
}

// Send sends a message.
func (m *Mailer) Send(ctx context.Context, msg Message) (*Sent, error) {
	p, err := m.Prepare(msg)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	if m.faking {
		m.fake = append(m.fake, p)
		n := len(m.fake)
		m.mu.Unlock()
		return &Sent{Status: "captured", ID: fmt.Sprintf("fake-%d", n), Transport: "fake", Message: p}, nil
	}
	m.mu.Unlock()
	name := m.transport.name()
	status, id, err := m.transport.send(ctx, m, p)
	if m.onSend != nil {
		m.onSend(ctx, p, name, status, err)
	}
	if err != nil {
		return nil, err
	}
	return &Sent{Status: status, ID: id, Transport: name, Message: p}, nil
}
