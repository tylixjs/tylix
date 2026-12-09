package mail

import (
	"bufio"
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/tylixjs/tylix/go/internal/jsstr"
	"github.com/tylixjs/tylix/go/ordered"
)

// Getter reads a setting (env.Env does).
type Getter interface{ Get(key string) string }

// Config is the mail settings .env describes.
type Config struct {
	Driver, From           string
	Host                   string
	Port                   int
	User, Password         string
	Secure                 bool
	APIKey, Domain, Region string
	MessageStream          string
	ConfigurationSet       string
	AWSAccessKeyID         string
	AWSSecretAccessKey     string
	AWSSessionToken        string
	// Endpoint replaces the provider's API address (tests, proxies).
	Endpoint string
}

// ConfigFromEnv is MAIL_* (and the standard AWS_* variables for SES),
// with loadConfig's defaults: MAIL_DRIVER log, MAIL_FROM
// noreply@example.com, MAIL_PORT 587.
func ConfigFromEnv(e Getter) Config {
	get := func(k string) string { return strings.TrimSpace(e.Get(k)) }
	first := func(keys ...string) string {
		for _, k := range keys {
			if v := get(k); v != "" {
				return v
			}
		}
		return ""
	}
	c := Config{
		Driver: cmpOr(get("MAIL_DRIVER"), "log"), From: cmpOr(get("MAIL_FROM"), "noreply@example.com"),
		Host: get("MAIL_HOST"), Port: 587, User: get("MAIL_USER"), Password: e.Get("MAIL_PASSWORD"),
		Secure: get("MAIL_SECURE") == "true" || get("MAIL_SECURE") == "1",
		APIKey: get("MAIL_API_KEY"), Domain: get("MAIL_DOMAIN"),
		Region:        first("MAIL_REGION", "AWS_REGION", "AWS_DEFAULT_REGION"),
		MessageStream: get("MAIL_MESSAGE_STREAM"), ConfigurationSet: get("MAIL_CONFIGURATION_SET"),
		AWSAccessKeyID: get("AWS_ACCESS_KEY_ID"), AWSSecretAccessKey: get("AWS_SECRET_ACCESS_KEY"), AWSSessionToken: get("AWS_SESSION_TOKEN"),
	}
	if p, err := strconv.Atoi(get("MAIL_PORT")); err == nil {
		c.Port = p
	}
	return c
}

func cmpOr(v, fallback string) string {
	if v == "" {
		return fallback
	}
	return v
}

type transport interface {
	name() string
	send(ctx context.Context, m *Mailer, p *Prepared) (status, id string, err error)
}

// unusable is a transport missing a setting: every send fails.
type unusable struct{ driver, message string }

func (u unusable) name() string { return u.driver }
func (u unusable) send(context.Context, *Mailer, *Prepared) (string, string, error) {
	return "", "", errors.New(u.message)
}

func need(value, provider, setting string) string {
	if value == "" {
		return fmt.Sprintf("The %s mail transport needs `%s`", provider, setting)
	}
	return ""
}

func endpoint(c Config, fallback string) string {
	if c.Endpoint != "" {
		return strings.TrimRight(c.Endpoint, "/")
	}
	return fallback
}

// transportFor is transportFromConfig.
func transportFor(c Config) transport {
	missing := func(driver string, checks ...string) transport {
		for _, m := range checks {
			if m != "" {
				return unusable{driver, m}
			}
		}
		return nil
	}
	switch c.Driver {
	case "log":
		return logTransport{}
	case "memory":
		return memoryTransport{}
	case "smtp":
		if t := missing("smtp", need(c.Host, "smtp", "host (MAIL_HOST)")); t != nil {
			return t
		}
		return smtpTransport{c}
	case "resend":
		if t := missing("resend", need(c.APIKey, "resend", "apiKey (MAIL_API_KEY)")); t != nil {
			return t
		}
		return resendTransport{c.APIKey, endpoint(c, "https://api.resend.com")}
	case "sendgrid":
		if t := missing("sendgrid", need(c.APIKey, "sendgrid", "apiKey (MAIL_API_KEY)")); t != nil {
			return t
		}
		return sendgridTransport{c.APIKey, endpoint(c, "https://api.sendgrid.com")}
	case "postmark":
		if t := missing("postmark", need(c.APIKey, "postmark", "serverToken (MAIL_API_KEY)")); t != nil {
			return t
		}
		return postmarkTransport{c.APIKey, c.MessageStream, endpoint(c, "https://api.postmarkapp.com")}
	case "mailgun":
		if t := missing("mailgun", need(c.APIKey, "mailgun", "apiKey (MAIL_API_KEY)"), need(c.Domain, "mailgun", "domain (MAIL_DOMAIN)")); t != nil {
			return t
		}
		base := "https://api.mailgun.net"
		if c.Region == "eu" {
			base = "https://api.eu.mailgun.net"
		}
		return mailgunTransport{c.APIKey, c.Domain, endpoint(c, base)}
	case "ses":
		if t := missing("ses", need(c.Region, "ses", "region (or AWS_REGION)"), need(c.AWSAccessKeyID, "ses", "accessKeyId (or AWS_ACCESS_KEY_ID)"),
			need(c.AWSSecretAccessKey, "ses", "secretAccessKey (or AWS_SECRET_ACCESS_KEY)")); t != nil {
			return t
		}
		return sesTransport{c, endpoint(c, "https://email."+c.Region+".amazonaws.com")}
	}
	return unusable{"unknown", fmt.Sprintf("Unknown mail driver %q. Use log, smtp, resend, sendgrid, postmark, mailgun, ses or memory.", c.Driver)}
}

// ---- log, memory ----

type logTransport struct{}

func (logTransport) name() string { return "log" }
func (logTransport) send(_ context.Context, _ *Mailer, p *Prepared) (string, string, error) {
	to := make([]string, 0, 3)
	for _, a := range p.Recipients() {
		to = append(to, FormatAddress(a))
	}
	files := ""
	if len(p.Attachments) > 0 {
		names := make([]string, len(p.Attachments))
		for i, a := range p.Attachments {
			names[i] = a.Filename
		}
		files = "\n   Attachments: " + strings.Join(names, ", ")
	}
	body := p.HTML
	if body == "" {
		body = p.Text
	}
	fmt.Printf("\n📧 [mail:log] To: %s\n   Subject: %s%s\n%s\n\n", strings.Join(to, ", "), p.Subject, files, body)
	return "captured", "", nil
}

type memoryTransport struct{}

func (memoryTransport) name() string { return "memory" }
func (memoryTransport) send(_ context.Context, m *Mailer, p *Prepared) (string, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.kept = append(m.kept, p)
	return "captured", fmt.Sprintf("memory-%d", len(m.kept)), nil
}

// ---- SMTP (SmtpClient) ----

type smtpTransport struct{ c Config }

func (smtpTransport) name() string { return "smtp" }

const smtpTimeout = 30 * time.Second

type smtpConn struct {
	conn net.Conn
	text *textproto.Reader
}

func (s *smtpConn) cmd(line string, codes ...int) (string, error) {
	_ = s.conn.SetDeadline(time.Now().Add(smtpTimeout))
	if line != "" {
		if _, err := io.WriteString(s.conn, line+"\r\n"); err != nil {
			return "", err
		}
	}
	code, msg, err := s.text.ReadResponse(0)
	if err != nil && code == 0 {
		return "", err
	}
	if !slices.Contains(codes, code) {
		return "", fmt.Errorf("SMTP error: %d %s", code, msg)
	}
	return fmt.Sprintf("%d %s", code, msg), nil
}

var (
	offersStartTLS  = regexp.MustCompile(`(?im)^250[ -]STARTTLS`)
	offersAuthPlain = regexp.MustCompile(`(?i)AUTH[ =][^\r\n]*\bPLAIN\b`)
)

// ehlo is EHLO's reply with each line as the server sent it ("250-...").
func ehlo(s *smtpConn) (string, error) {
	reply, err := s.cmd("EHLO localhost", 250)
	if err != nil {
		return "", err
	}
	lines := strings.Split(strings.TrimPrefix(reply, "250 "), "\n")
	for i, l := range lines {
		sep := "-"
		if i == len(lines)-1 {
			sep = " "
		}
		lines[i] = "250" + sep + l
	}
	return strings.Join(lines, "\r\n"), nil
}

func (t smtpTransport) send(ctx context.Context, _ *Mailer, p *Prepared) (string, string, error) {
	c := t.c
	built := Build(p)
	addr := net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
	failed := func(err error) (string, string, error) {
		return "", "", fmt.Errorf("SMTP %s: %w", addr, err)
	}
	for _, r := range append([]string{built.EnvelopeFrom}, built.EnvelopeTo...) {
		if strings.ContainsAny(r, "\r\n") {
			return "", "", &InvalidError{"Invalid envelope address: line breaks are not allowed"}
		}
	}
	dialer := &net.Dialer{Timeout: smtpTimeout}
	var conn net.Conn
	var err error
	tlsConfig := &tls.Config{ServerName: c.Host, MinVersion: tls.VersionTLS12}
	if c.Secure {
		conn, err = (&tls.Dialer{NetDialer: dialer, Config: tlsConfig}).DialContext(ctx, "tcp", addr)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return failed(err)
	}
	defer conn.Close()
	s := &smtpConn{conn: conn, text: textproto.NewReader(bufio.NewReader(conn))}
	if _, err := s.cmd("", 220); err != nil {
		return failed(err)
	}
	caps, err := ehlo(s)
	if err != nil {
		return failed(err)
	}
	// STARTTLS on port 587; other ports plain, as local test servers expect.
	if !c.Secure && c.Port == 587 {
		if !offersStartTLS.MatchString(caps) {
			return failed(errors.New("the server does not offer STARTTLS"))
		}
		if _, err := s.cmd("STARTTLS", 220); err != nil {
			return failed(err)
		}
		secured := tls.Client(conn, tlsConfig)
		if err := secured.HandshakeContext(ctx); err != nil {
			return failed(err)
		}
		conn = secured
		s = &smtpConn{conn: secured, text: textproto.NewReader(bufio.NewReader(secured))}
		if caps, err = ehlo(s); err != nil {
			return failed(err)
		}
	}
	if c.User != "" && c.Password != "" {
		b64 := base64.StdEncoding.EncodeToString
		if offersAuthPlain.MatchString(caps) {
			if _, err := s.cmd("AUTH PLAIN "+b64([]byte("\x00"+c.User+"\x00"+c.Password)), 235); err != nil {
				return failed(err)
			}
		} else {
			for i, step := range []string{"AUTH LOGIN", b64([]byte(c.User)), b64([]byte(c.Password))} {
				want := 334
				if i == 2 {
					want = 235
				}
				if _, err := s.cmd(step, want); err != nil {
					return failed(err)
				}
			}
		}
	}
	if _, err := s.cmd("MAIL FROM:<"+built.EnvelopeFrom+">", 250); err != nil {
		return failed(err)
	}
	for _, r := range built.EnvelopeTo {
		if _, err := s.cmd("RCPT TO:<"+r+">", 250, 251); err != nil {
			return failed(err)
		}
	}
	if _, err := s.cmd("DATA", 354); err != nil {
		return failed(err)
	}
	// Dot-stuffing per RFC 5321, then the terminator.
	data := strings.TrimSuffix(built.Raw, "\r\n")
	if strings.HasPrefix(data, ".") {
		data = "." + data
	}
	data = strings.ReplaceAll(data, "\r\n.", "\r\n..") + "\r\n."
	if _, err := s.cmd(data, 250); err != nil {
		return failed(err)
	}
	// The message is accepted, so a missing reply to QUIT is no error.
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	_, _ = io.WriteString(conn, "QUIT\r\n")
	return "sent", built.MessageID, nil
}

// ---- HTTP APIs ----

var httpClient = &http.Client{Timeout: 30 * time.Second}

func addr(a Address) string { return FormatAddress(a) }

func addrs(list []Address) []any {
	out := make([]any, len(list))
	for i, a := range list {
		out[i] = addr(a)
	}
	return out
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func sortedTags(tags map[string]string) []string {
	keys := make([]string, 0, len(tags))
	for k := range tags {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// request sends req and returns the answer's headers and JSON body, or
// MailTransportError's message.
func request(provider string, req *http.Request) (http.Header, any, error) {
	req.Header.Set("User-Agent", "tylix-mail")
	res, err := httpClient.Do(req)
	if err != nil {
		return nil, nil, fmt.Errorf("%s could not be reached: %w", provider, err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	body, jsonErr := ordered.Decode(raw)
	if jsonErr != nil {
		body = string(raw)
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		detail := ""
		switch b := body.(type) {
		case *ordered.Object:
			for _, k := range []string{"message", "Message", "errors", "error"} {
				v, ok := b.Get(k)
				if !ok {
					continue
				}
				if k == "errors" {
					list, _ := v.([]any)
					if len(list) == 0 {
						continue
					}
					first, _ := list[0].(*ordered.Object)
					if v, ok = first.Get("message"); !ok {
						continue
					}
				}
				if s, ok := v.(string); ok {
					detail = s
				} else {
					detail, _ = ordered.MarshalString(v)
				}
				break
			}
		case string:
			r := []rune(b)
			detail = string(r[:min(len(r), 300)])
		}
		if detail != "" {
			detail = ": " + detail
		}
		return nil, nil, fmt.Errorf("%s rejected the message (HTTP %d)%s", provider, res.StatusCode, detail)
	}
	return res.Header, body, nil
}

func jsonRequest(ctx context.Context, url string, payload any) (*http.Request, error) {
	body, err := ordered.Marshal(payload)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err == nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return req, err
}

func stringField(body any, key string) string {
	if o, ok := body.(*ordered.Object); ok {
		s, _ := o.String(key)
		return s
	}
	return ""
}

func headersObject(p *Prepared) *ordered.Object {
	o := ordered.New()
	for _, h := range p.Headers {
		o.Set(h.Name, h.Value)
	}
	return o
}

type resendTransport struct{ key, endpoint string }

func (resendTransport) name() string { return "resend" }
func (t resendTransport) send(ctx context.Context, _ *Mailer, p *Prepared) (string, string, error) {
	payload := ordered.New("from", addr(p.From), "to", addrs(p.To), "subject", p.Subject)
	if p.HTML != "" {
		payload.Set("html", p.HTML)
	}
	if p.Text != "" {
		payload.Set("text", p.Text)
	}
	if len(p.Cc) > 0 {
		payload.Set("cc", addrs(p.Cc))
	}
	if len(p.Bcc) > 0 {
		payload.Set("bcc", addrs(p.Bcc))
	}
	if len(p.ReplyTo) > 0 {
		payload.Set("reply_to", addrs(p.ReplyTo))
	}
	if len(p.Headers) > 0 {
		payload.Set("headers", headersObject(p))
	}
	if len(p.Tags) > 0 {
		tags := []any{}
		for _, k := range sortedTags(p.Tags) {
			tags = append(tags, ordered.New("name", k, "value", p.Tags[k]))
		}
		payload.Set("tags", tags)
	}
	if len(p.Attachments) > 0 {
		list := []any{}
		for _, a := range p.Attachments {
			o := ordered.New("filename", a.Filename, "content", b64(a.Content), "content_type", a.ContentType)
			if a.CID != "" {
				o.Set("content_id", a.CID)
			}
			list = append(list, o)
		}
		payload.Set("attachments", list)
	}
	req, err := jsonRequest(ctx, t.endpoint+"/emails", payload)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Authorization", "Bearer "+t.key)
	_, body, err := request("Resend", req)
	if err != nil {
		return "", "", err
	}
	return "sent", stringField(body, "id"), nil
}

func person(a Address) *ordered.Object {
	if a.Name == "" {
		return ordered.New("email", a.Address)
	}
	return ordered.New("email", a.Address, "name", a.Name)
}

func people(list []Address) []any {
	out := make([]any, len(list))
	for i, a := range list {
		out[i] = person(a)
	}
	return out
}

type sendgridTransport struct{ key, endpoint string }

func (sendgridTransport) name() string { return "sendgrid" }
func (t sendgridTransport) send(ctx context.Context, _ *Mailer, p *Prepared) (string, string, error) {
	personalization := ordered.New()
	for _, l := range []struct {
		key  string
		list []Address
	}{{"to", p.To}, {"cc", p.Cc}, {"bcc", p.Bcc}} {
		if len(l.list) > 0 {
			personalization.Set(l.key, people(l.list))
		}
	}
	content := []any{}
	if p.Text != "" {
		content = append(content, ordered.New("type", "text/plain", "value", p.Text))
	}
	if p.HTML != "" {
		content = append(content, ordered.New("type", "text/html", "value", p.HTML))
	}
	payload := ordered.New("personalizations", []any{personalization}, "from", person(p.From), "subject", p.Subject, "content", content)
	if len(p.ReplyTo) > 0 {
		payload.Set("reply_to_list", people(p.ReplyTo))
	}
	if len(p.Headers) > 0 {
		payload.Set("headers", headersObject(p))
	}
	if len(p.Tags) > 0 {
		args := ordered.New()
		for _, k := range sortedTags(p.Tags) {
			args.Set(k, p.Tags[k])
		}
		payload.Set("custom_args", args)
	}
	if len(p.Attachments) > 0 {
		list := []any{}
		for _, a := range p.Attachments {
			disposition := "attachment"
			if a.CID != "" {
				disposition = "inline"
			}
			o := ordered.New("content", b64(a.Content), "filename", a.Filename, "type", a.ContentType, "disposition", disposition)
			if a.CID != "" {
				o.Set("content_id", a.CID)
			}
			list = append(list, o)
		}
		payload.Set("attachments", list)
	}
	req, err := jsonRequest(ctx, t.endpoint+"/v3/mail/send", payload)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Authorization", "Bearer "+t.key)
	headers, _, err := request("SendGrid", req)
	if err != nil {
		return "", "", err
	}
	return "sent", headers.Get("X-Message-Id"), nil
}

type postmarkTransport struct{ token, stream, endpoint string }

func (postmarkTransport) name() string { return "postmark" }
func (t postmarkTransport) send(ctx context.Context, _ *Mailer, p *Prepared) (string, string, error) {
	list := func(xs []Address) string {
		out := make([]string, len(xs))
		for i, a := range xs {
			out[i] = addr(a)
		}
		return strings.Join(out, ", ")
	}
	payload := ordered.New("From", addr(p.From))
	for _, l := range []struct {
		key  string
		list []Address
	}{{"To", p.To}, {"Cc", p.Cc}, {"Bcc", p.Bcc}, {"ReplyTo", p.ReplyTo}} {
		if len(l.list) > 0 {
			payload.Set(l.key, list(l.list))
		}
	}
	payload.Set("Subject", p.Subject)
	if p.HTML != "" {
		payload.Set("HtmlBody", p.HTML)
	}
	if p.Text != "" {
		payload.Set("TextBody", p.Text)
	}
	if t.stream != "" {
		payload.Set("MessageStream", t.stream)
	}
	if len(p.Headers) > 0 {
		hs := []any{}
		for _, h := range p.Headers {
			hs = append(hs, ordered.New("Name", h.Name, "Value", h.Value))
		}
		payload.Set("Headers", hs)
	}
	if tag, ok := p.Tags["tag"]; ok {
		payload.Set("Tag", tag)
	}
	metadata := ordered.New()
	for _, k := range sortedTags(p.Tags) {
		if k != "tag" {
			metadata.Set(k, p.Tags[k])
		}
	}
	if metadata.Len() > 0 {
		payload.Set("Metadata", metadata)
	}
	if len(p.Attachments) > 0 {
		files := []any{}
		for _, a := range p.Attachments {
			o := ordered.New("Name", a.Filename, "Content", b64(a.Content), "ContentType", a.ContentType)
			if a.CID != "" {
				o.Set("ContentID", "cid:"+a.CID)
			}
			files = append(files, o)
		}
		payload.Set("Attachments", files)
	}
	req, err := jsonRequest(ctx, t.endpoint+"/email", payload)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("X-Postmark-Server-Token", t.token)
	req.Header.Set("Accept", "application/json")
	_, body, err := request("Postmark", req)
	if err != nil {
		return "", "", err
	}
	return "sent", stringField(body, "MessageID"), nil
}

type mailgunTransport struct{ key, domain, endpoint string }

func (mailgunTransport) name() string { return "mailgun" }
func (t mailgunTransport) send(ctx context.Context, _ *Mailer, p *Prepared) (string, string, error) {
	var buf bytes.Buffer
	form := multipart.NewWriter(&buf)
	field := func(k, v string) { _ = form.WriteField(k, v) }
	field("from", addr(p.From))
	for _, a := range p.To {
		field("to", addr(a))
	}
	for _, a := range p.Cc {
		field("cc", addr(a))
	}
	for _, a := range p.Bcc {
		field("bcc", addr(a))
	}
	field("subject", p.Subject)
	if p.Text != "" {
		field("text", p.Text)
	}
	if p.HTML != "" {
		field("html", p.HTML)
	}
	if len(p.ReplyTo) > 0 {
		out := make([]string, len(p.ReplyTo))
		for i, a := range p.ReplyTo {
			out[i] = addr(a)
		}
		field("h:Reply-To", strings.Join(out, ", "))
	}
	for _, h := range p.Headers {
		field("h:"+h.Name, h.Value)
	}
	for _, k := range sortedTags(p.Tags) {
		if k == "tag" {
			field("o:tag", p.Tags[k])
		} else {
			field("v:"+k, p.Tags[k])
		}
	}
	for _, a := range p.Attachments {
		// Inline images are matched by filename: <img src="cid:NAME">.
		name, file := "attachment", a.Filename
		if a.CID != "" {
			name, file = "inline", a.CID
		}
		h := textproto.MIMEHeader{}
		h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"; filename="%s"`, name, strings.ReplaceAll(file, `"`, "%22")))
		h.Set("Content-Type", a.ContentType)
		w, err := form.CreatePart(h)
		if err != nil {
			return "", "", err
		}
		_, _ = w.Write(a.Content)
	}
	_ = form.Close()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.endpoint+"/v3/"+jsstr.EncodeURIComponent(t.domain)+"/messages", &buf)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Content-Type", form.FormDataContentType())
	req.SetBasicAuth("api", t.key)
	_, body, err := request("Mailgun", req)
	if err != nil {
		return "", "", err
	}
	return "sent", stringField(body, "id"), nil
}

// ---- Amazon SES (API v2, raw MIME, Signature Version 4) ----

type sesTransport struct {
	c        Config
	endpoint string
}

func (sesTransport) name() string { return "ses" }

func hmacSHA256(key []byte, data string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(data))
	return m.Sum(nil)
}

func sha256Hex(data string) string {
	sum := sha256.Sum256([]byte(data))
	return hex.EncodeToString(sum[:])
}

// SignAWS is signAwsRequest: the headers (Authorization included, Host
// left out) of a signed AWS JSON POST. amzDate is like 20261202T093000Z.
func SignAWS(u *url.URL, body, region, service, accessKeyID, secret, token, amzDate string) [][2]string {
	date := amzDate[:8]
	headers := [][2]string{{"content-type", "application/json"}, {"host", u.Host}, {"x-amz-date", amzDate}}
	if token != "" {
		headers = append(headers, [2]string{"x-amz-security-token", token})
	}
	slices.SortFunc(headers, func(a, b [2]string) int { return strings.Compare(a[0], b[0]) })
	names := make([]string, len(headers))
	var canonicalHeaders strings.Builder
	for i, h := range headers {
		names[i] = h[0]
		canonicalHeaders.WriteString(h[0] + ":" + h[1] + "\n")
	}
	canonical := strings.Join([]string{"POST", u.EscapedPath(), u.RawQuery, canonicalHeaders.String(), strings.Join(names, ";"), sha256Hex(body)}, "\n")
	scope := date + "/" + region + "/" + service + "/aws4_request"
	toSign := strings.Join([]string{"AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)}, "\n")
	key := hmacSHA256(hmacSHA256(hmacSHA256(hmacSHA256([]byte("AWS4"+secret), date), region), service), "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(key, toSign))
	out := [][2]string{}
	for _, h := range headers {
		if h[0] != "host" {
			out = append(out, h)
		}
	}
	return append(out, [2]string{"authorization", fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s", accessKeyID, scope, strings.Join(names, ";"), signature)})
}

func (t sesTransport) send(ctx context.Context, _ *Mailer, p *Prepared) (string, string, error) {
	built := Build(p)
	plain := func(list []Address) []any {
		out := []any{}
		for _, a := range list {
			out = append(out, a.Address)
		}
		return out
	}
	payload := ordered.New(
		"Content", ordered.New("Raw", ordered.New("Data", b64([]byte(built.Raw)))),
		// Explicit destinations, so Bcc (not in the headers) is delivered.
		"Destination", ordered.New("ToAddresses", plain(p.To), "CcAddresses", plain(p.Cc), "BccAddresses", plain(p.Bcc)),
	)
	if t.c.ConfigurationSet != "" {
		payload.Set("ConfigurationSetName", t.c.ConfigurationSet)
	}
	if len(p.Tags) > 0 {
		tags := []any{}
		for _, k := range sortedTags(p.Tags) {
			tags = append(tags, ordered.New("Name", k, "Value", p.Tags[k]))
		}
		payload.Set("EmailTags", tags)
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return "", "", err
	}
	u, err := url.Parse(t.endpoint + "/v2/email/outbound-emails")
	if err != nil {
		return "", "", err
	}
	amzDate := time.Now().UTC().Format("20060102T150405Z")
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(body))
	if err != nil {
		return "", "", err
	}
	for _, h := range SignAWS(u, string(body), t.c.Region, "ses", t.c.AWSAccessKeyID, t.c.AWSSecretAccessKey, t.c.AWSSessionToken, amzDate) {
		req.Header.Set(h[0], h[1])
	}
	_, res, err := request("Amazon SES", req)
	if err != nil {
		return "", "", err
	}
	return "sent", stringField(res, "MessageId"), nil
}
