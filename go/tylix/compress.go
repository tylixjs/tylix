package tylix

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/andybalholm/brotli"
)

// accepts is /\bname\b/ on the Accept-Encoding header.
func accepts(acceptEncoding, name string) bool {
	word := func(c byte) bool {
		return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_'
	}
	for from := 0; ; {
		at := bytes.Index([]byte(acceptEncoding[from:]), []byte(name))
		if at < 0 {
			return false
		}
		at += from
		end := at + len(name)
		if (at == 0 || !word(acceptEncoding[at-1])) && (end == len(acceptEncoding) || !word(acceptEncoding[end])) {
			return true
		}
		from = at + 1
	}
}

const (
	brotliQuality = 4
	gzipLevel     = 5
)

func isHTML(contentType string) bool {
	return len(contentType) >= 9 && strings.EqualFold(contentType[:9], "text/html")
}

// pickEncoding is br when accepted, else gzip, else "".
func pickEncoding(r *http.Request) string {
	accepted := r.Header.Get("Accept-Encoding")
	switch {
	case accepts(accepted, "br"):
		return "br"
	case accepts(accepted, "gzip"):
		return "gzip"
	}
	return ""
}

// pieceWriter is a brotli or gzip writer: Flush sends what was written so
// far, Close ends the stream.
type pieceWriter interface {
	io.Writer
	Flush() error
	Close() error
}

func newEncoder(encoding string, out io.Writer) pieceWriter {
	if encoding == "br" {
		return newBrotli(out, brotliQuality)
	}
	return newGzip(out, gzipLevel)
}

func newBrotli(out io.Writer, quality int) pieceWriter { return brotli.NewWriterLevel(out, quality) }

func newGzip(out io.Writer, level int) pieceWriter {
	w, _ := gzip.NewWriterLevel(out, level)
	return w
}

// compressBody compresses a JSON or HTML response of at least minBytes, as
// @tylix/core does (res.json(), and an HTML body ended in one piece):
// brotli (quality 4) when accepted, else gzip (level 5).
func compressBody(res *response, r *http.Request, minBytes int) {
	// A static file (static.go) is compressed there, or not at all.
	if minBytes == 0 || res.stream != nil || res.header.Get("Content-Encoding") != "" || res.header.Get("Accept-Ranges") != "" ||
		res.header.Get("Content-Range") != "" || len(res.body) < minBytes {
		return
	}
	if contentType := res.header.Get("Content-Type"); contentType != "application/json" && !isHTML(contentType) {
		return
	}
	res.header.Set("Vary", "Accept-Encoding")
	encoding := pickEncoding(r)
	if encoding == "" {
		return
	}
	var out bytes.Buffer
	w := newEncoder(encoding, &out)
	if _, err := w.Write(res.body); err != nil || w.Close() != nil {
		return
	}
	res.header.Set("Content-Encoding", encoding)
	res.body = out.Bytes()
	res.header.Set("Content-Length", strconv.Itoa(len(res.body)))
}

// compressStream compresses a streamed HTML page (a server render sent in
// pieces) when the request accepts it, whatever its size, as streamPart()
// in @tylix/cli does. The page's Flush after each piece flushes the
// encoder first, so each piece arrives when it would uncompressed.
func compressStream(res *response, r *http.Request, minBytes int) {
	if minBytes == 0 || res.stream == nil || res.header.Get("Content-Encoding") != "" || !isHTML(res.header.Get("Content-Type")) {
		return
	}
	res.header.Set("Vary", "Accept-Encoding")
	encoding := pickEncoding(r)
	if encoding == "" {
		return
	}
	res.header.Set("Content-Encoding", encoding)
	res.header.Del("Content-Length")
	stream := res.stream
	res.stream = func(w http.ResponseWriter) {
		cw := &compressedWriter{ResponseWriter: w, controller: http.NewResponseController(w)}
		cw.encoder = newEncoder(encoding, w)
		stream(cw)
		_ = cw.encoder.Close()
	}
}

// compressedWriter is the ResponseWriter a compressed stream writes to.
type compressedWriter struct {
	http.ResponseWriter
	controller *http.ResponseController
	encoder    pieceWriter
}

func (c *compressedWriter) Write(p []byte) (int, error) { return c.encoder.Write(p) }

// FlushError is what http.NewResponseController(c).Flush() calls.
func (c *compressedWriter) FlushError() error {
	if err := c.encoder.Flush(); err != nil {
		return err
	}
	return c.controller.Flush()
}
