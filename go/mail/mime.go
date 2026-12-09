package mail

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"path"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tylixjs/tylix/go/clock"
	"github.com/tylixjs/tylix/go/internal/jsstr"
)

// Attachment is a file sent with a message.
type Attachment struct {
	Filename string
	Content  []byte
	// ContentType defaults to the type of the filename's extension.
	ContentType string
	// CID makes it an inline image: <img src="cid:CID"> in the HTML.
	CID string
}

// Attach is an attachment with the content type of its filename.
func Attach(filename string, content []byte) Attachment {
	return Attachment{Filename: filename, Content: content, ContentType: ContentTypeFor(filename)}
}

// Inline is an image shown in the HTML as <img src="cid:cid">.
func Inline(filename string, content []byte, cid string) Attachment {
	a := Attach(filename, content)
	a.CID = cid
	return a
}

var contentTypes = map[string]string{
	"pdf": "application/pdf", "zip": "application/zip", "json": "application/json",
	"csv": "text/csv", "txt": "text/plain", "html": "text/html", "ics": "text/calendar",
	"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif",
	"webp": "image/webp", "svg": "image/svg+xml",
	"doc": "application/msword", "xls": "application/vnd.ms-excel",
	"docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	"xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}

// ContentTypeFor is contentTypeFor: the type of a filename's extension,
// application/octet-stream when unknown.
func ContentTypeFor(filename string) string {
	ext := strings.ToLower(strings.TrimPrefix(path.Ext(filename), "."))
	if t, ok := contentTypes[ext]; ok {
		return t
	}
	return "application/octet-stream"
}

func printable(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

func plainName(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == ' ') {
			return false
		}
	}
	return true
}

// FormatAddress is formatAddress: plain names as they are, other ASCII
// names quoted, others as RFC 2047 encoded words.
func FormatAddress(a Address) string {
	switch {
	case a.Name == "":
		return a.Address
	case plainName(a.Name):
		return a.Name + " <" + a.Address + ">"
	case printable(a.Name):
		q := strings.ReplaceAll(strings.ReplaceAll(a.Name, `\`, `\\`), `"`, `\"`)
		return `"` + q + `" <` + a.Address + ">"
	}
	return EncodeHeaderValue(a.Name) + " <" + a.Address + ">"
}

// EncodeHeaderValue is RFC 2047 encoded words for non-ASCII header text,
// at most 45 bytes of text per word, never splitting a character.
func EncodeHeaderValue(value string) string {
	if printable(value) {
		return value
	}
	var words []string
	var chunk strings.Builder
	for _, c := range value {
		if chunk.Len()+utf8.RuneLen(c) > 45 {
			words = append(words, chunk.String())
			chunk.Reset()
		}
		chunk.WriteRune(c)
	}
	if chunk.Len() > 0 {
		words = append(words, chunk.String())
	}
	for i, w := range words {
		words[i] = "=?UTF-8?B?" + base64.StdEncoding.EncodeToString([]byte(w)) + "?="
	}
	return strings.Join(words, "\r\n ")
}

func base64Lines(b []byte) string {
	enc := base64.StdEncoding.EncodeToString(b)
	var lines []string
	for len(enc) > 76 {
		lines = append(lines, enc[:76])
		enc = enc[76:]
	}
	lines = append(lines, enc)
	return strings.Join(lines, "\r\n")
}

var (
	stripBlocks = regexp.MustCompile(`(?is)<style[\s\S]*?</style>|<script[\s\S]*?</script>|<head[\s\S]*?</head>`)
	htmlLinks   = regexp.MustCompile(`(?i)<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)</a>`)
	htmlTags    = regexp.MustCompile(`<[^>]+>`)
	htmlLI      = regexp.MustCompile(`(?i)<li[^>]*>`)
	htmlBreaks  = regexp.MustCompile(`(?i)<br\s*/?>|</p>|</div>|</h[1-6]>|</tr>`)
	trailing    = regexp.MustCompile(`[ \t]+\n`)
	gaps        = regexp.MustCompile(`\n{3,}`)
)

// HTMLToText is htmlToText: a readable plain-text part for an HTML body.
func HTMLToText(html string) string {
	s := stripBlocks.ReplaceAllString(html, "")
	s = htmlLinks.ReplaceAllStringFunc(s, func(m string) string {
		parts := htmlLinks.FindStringSubmatch(m)
		href := parts[1]
		label := jsstr.Trim(htmlTags.ReplaceAllString(parts[2], ""))
		if label != "" && label != href {
			return label + " (" + href + ")"
		}
		return href
	})
	s = htmlLI.ReplaceAllString(s, "\n- ")
	s = htmlBreaks.ReplaceAllString(s, "\n")
	s = htmlTags.ReplaceAllString(s, "")
	for _, r := range [][2]string{{"&nbsp;", " "}, {"&lt;", "<"}, {"&gt;", ">"}, {"&quot;", `"`}, {"&#39;", "'"}, {"&amp;", "&"}} {
		s = strings.ReplaceAll(s, r[0], r[1])
	}
	s = trailing.ReplaceAllString(s, "\n")
	s = gaps.ReplaceAllString(s, "\n\n")
	return jsstr.Trim(s)
}

// Built is a message as raw RFC 5322 text, with its id and the SMTP
// envelope.
type Built struct {
	Raw          string
	MessageID    string
	EnvelopeFrom string
	EnvelopeTo   []string
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func uuid4() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b)
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func textPart(kind, body string) string {
	return strings.Join([]string{"Content-Type: " + kind + "; charset=utf-8", "Content-Transfer-Encoding: base64", "", base64Lines([]byte(body))}, "\r\n")
}

func filenameParam(name string) string {
	if printable(name) {
		return `filename="` + strings.ReplaceAll(strings.ReplaceAll(name, `\`, `\\`), `"`, `\"`) + `"`
	}
	return "filename*=UTF-8''" + jsstr.EncodeURIComponent(name)
}

func attachmentPart(a Attachment, inline bool) string {
	var safe strings.Builder
	for _, c := range a.Filename {
		if c >= 0x20 && c <= 0x7e && c != '"' && c != '\\' {
			safe.WriteRune(c)
		} else {
			safe.WriteByte('_')
		}
	}
	disposition := "attachment"
	if inline {
		disposition = "inline"
	}
	lines := []string{
		"Content-Type: " + a.ContentType + `; name="` + safe.String() + `"`,
		"Content-Transfer-Encoding: base64",
		"Content-Disposition: " + disposition + "; " + filenameParam(a.Filename),
	}
	if inline {
		lines = append(lines, "Content-ID: <"+a.CID+">")
	}
	lines = append(lines, "", base64Lines(a.Content))
	return strings.Join(lines, "\r\n")
}

func multipartBody(kind string, parts []string) string {
	b := "tylix-" + randomHex(12)
	lines := []string{`Content-Type: multipart/` + kind + `; boundary="` + b + `"`, ""}
	for _, p := range parts {
		lines = append(lines, "--"+b, p)
	}
	lines = append(lines, "--"+b+"--")
	return strings.Join(lines, "\r\n")
}

// rfc5322Date is Date.prototype.toUTCString() with "+0000" for "GMT".
func rfc5322Date(t time.Time) string {
	return t.UTC().Format("Mon, 02 Jan 2006 15:04:05") + " +0000"
}

// Build is buildMime: the raw message a transport sends.
func Build(p *Prepared) Built {
	domain := "localhost"
	if _, d, ok := strings.Cut(p.From.Address, "@"); ok {
		domain = d
	}
	id := fmt.Sprintf("<%s@%s>", uuid4(), domain)
	join := func(list []Address) string {
		out := make([]string, len(list))
		for i, a := range list {
			out[i] = FormatAddress(a)
		}
		return strings.Join(out, ", ")
	}
	headers := []string{"From: " + FormatAddress(p.From)}
	if len(p.To) > 0 {
		headers = append(headers, "To: "+join(p.To))
	}
	if len(p.Cc) > 0 {
		headers = append(headers, "Cc: "+join(p.Cc))
	}
	// Bcc recipients are only in the envelope, never in the headers.
	if len(p.ReplyTo) > 0 {
		headers = append(headers, "Reply-To: "+join(p.ReplyTo))
	}
	headers = append(headers, "Subject: "+EncodeHeaderValue(p.Subject), "Date: "+rfc5322Date(clock.Now()), "Message-ID: "+id, "MIME-Version: 1.0")
	for _, h := range p.Headers {
		headers = append(headers, h.Name+": "+EncodeHeaderValue(h.Value))
	}
	var inline, regular []Attachment
	for _, a := range p.Attachments {
		if a.CID != "" {
			inline = append(inline, a)
		} else {
			regular = append(regular, a)
		}
	}
	var body string
	if p.HTML == "" {
		body = textPart("text/plain", p.Text)
	} else {
		body = multipartBody("alternative", []string{textPart("text/plain", p.Text), textPart("text/html", p.HTML)})
	}
	if len(inline) > 0 {
		parts := []string{body}
		for _, a := range inline {
			parts = append(parts, attachmentPart(a, true))
		}
		body = multipartBody("related", parts)
	}
	if len(regular) > 0 {
		parts := []string{body}
		for _, a := range regular {
			parts = append(parts, attachmentPart(a, false))
		}
		body = multipartBody("mixed", parts)
	}
	to := []string{}
	for _, a := range p.Recipients() {
		to = append(to, a.Address)
	}
	return Built{Raw: strings.Join(headers, "\r\n") + "\r\n" + body + "\r\n", MessageID: id, EnvelopeFrom: p.From.Address, EnvelopeTo: to}
}
