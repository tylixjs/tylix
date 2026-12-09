package tylix

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/tylixjs/tylix/go/documents"
	"github.com/tylixjs/tylix/go/internal/jsstr"
	"github.com/tylixjs/tylix/go/mail"
)

// The content types res.download() picks from the filename.
var downloadTypes = map[string]string{
	"pdf":  "application/pdf",
	"xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	"csv":  "text/csv; charset=utf-8",
	"json": "application/json",
	"txt":  "text/plain; charset=utf-8",
	"zip":  "application/zip",
	"png":  "image/png",
	"jpg":  "image/jpeg",
	"jpeg": "image/jpeg",
	"svg":  "image/svg+xml",
	"html": "text/html; charset=utf-8",
	"ics":  "text/calendar; charset=utf-8",
}

// DownloadOptions change a download.
type DownloadOptions struct {
	// Inline shows the file in the browser instead of saving it.
	Inline bool
	// ContentType replaces the type the filename gives.
	ContentType string
}

// Download is a file to download, with res.download()'s headers:
// Content-Type from the filename, Content-Disposition with an ASCII
// filename and the UTF-8 one, X-Content-Type-Options: nosniff.
func Download(data []byte, filename string, opts ...DownloadOptions) *Reply {
	var o DownloadOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	if filename == "" {
		filename = "download"
	}
	name := strings.Map(func(r rune) rune {
		if r == '"' || r == '\\' || r == '\r' || r == '\n' {
			return '_'
		}
		return r
	}, filename)
	// Every character outside printable ASCII becomes "_", one per UTF-16
	// unit, as the JS replace does.
	var ascii strings.Builder
	for _, r := range name {
		if r < 0x20 || r > 0x7e {
			ascii.WriteString(strings.Repeat("_", jsstr.Len(string(r))))
		} else {
			ascii.WriteRune(r)
		}
	}
	kind := o.ContentType
	if kind == "" {
		ext := name
		if i := strings.LastIndex(name, "."); i >= 0 {
			ext = name[i+1:]
		}
		kind = downloadTypes[strings.ToLower(ext)]
	}
	if kind == "" {
		kind = "application/octet-stream"
	}
	disposition := "attachment"
	if o.Inline {
		disposition = "inline"
	}
	h := http.Header{}
	h.Set("Content-Length", strconv.Itoa(len(data)))
	h.Set("Content-Disposition", fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, disposition, ascii.String(), jsstr.EncodeURIComponent(name)))
	h.Set("X-Content-Type-Options", "nosniff")
	if data == nil {
		data = []byte{}
	}
	return &Reply{Status: http.StatusOK, ContentType: kind, Body: data, Header: h}
}

// Download renders doc (a documents.NewPDF() or documents.NewWorkbook())
// and answers with it as a file to download, as res.download() does:
//
//	return c.Download(pdf, "invoice.pdf")
//	return c.Download(pdf, "invoice.pdf", tylix.DownloadOptions{Inline: true}) // view in the browser
func (c *Ctx) Download(doc documents.Document, filename string, opts ...DownloadOptions) (*Reply, error) {
	data, err := c.Documents().Render(c.Context(), doc)
	if err != nil {
		return nil, err
	}
	return Download(data, filename, opts...), nil
}

// Attachment renders doc as a mail attachment:
//
//	pdf, err := c.Attachment(invoice, "invoice.pdf")
//	c.Mail().Send(c.Context(), mail.Message{..., Attachments: []mail.Attachment{pdf}})
func (c *Ctx) Attachment(doc documents.Document, filename string) (mail.Attachment, error) {
	data, err := c.Documents().Render(c.Context(), doc)
	if err != nil {
		return mail.Attachment{}, err
	}
	return mail.Attach(filename, data), nil
}
