package tylix

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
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

// pageETag gives a 200 HTML page sent in one piece a weak ETag from its
// contents (the first 16 hex digits of the SHA-256, before compression),
// the same on every server, and answers a request whose If-None-Match has
// it with a 304. Pages that must not be stored (Cache-Control: no-store)
// get none. contract/pages/README.md, "Page ETags".
func pageETag(res *response, r *http.Request, minBytes int) {
	if res.status != http.StatusOK || res.stream != nil || (r.Method != http.MethodGet && r.Method != http.MethodHead) ||
		!isHTML(res.header.Get("Content-Type")) || strings.Contains(strings.ToLower(res.header.Get("Cache-Control")), "no-store") {
		return
	}
	for _, name := range []string{"ETag", "Content-Encoding", "Accept-Ranges", "Content-Range"} {
		if res.header.Get(name) != "" {
			return
		}
	}
	sum := sha256.Sum256(res.body)
	if res.keepEncoded {
		res.digest = hex.EncodeToString(sum[:])
	}
	tag := `"` + hex.EncodeToString(sum[:8]) + `"`
	res.header.Set("ETag", "W/"+tag)
	match := r.Header.Get("If-None-Match")
	if match == "" || !noneMatch(match, tag) {
		return
	}
	if minBytes > 0 && len(res.body) >= minBytes {
		addVary(res.header)
	}
	res.status, res.body = http.StatusNotModified, nil
	res.header.Del("Content-Type")
	res.header.Del("Content-Length")
}

// addVary adds Accept-Encoding to Vary, next to the names the app has set: a
// cache that only hears about the encoding would give one visitor another's
// answer.
func addVary(h http.Header) {
	set := strings.Join(h.Values("Vary"), ", ")
	for _, name := range strings.Split(set, ",") {
		if name = strings.TrimSpace(name); name == "*" || strings.EqualFold(name, "Accept-Encoding") {
			return
		}
	}
	if strings.TrimSpace(set) != "" {
		set += ", "
	}
	h.Set("Vary", set+"Accept-Encoding")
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
	addVary(res.header)
	encoding := pickEncoding(r)
	if encoding == "" {
		return
	}
	key := res.digest + ":" + encoding
	if res.digest != "" {
		if kept := pageCopies.get(key); kept != nil {
			res.header.Set("Content-Encoding", encoding)
			res.body = kept
			res.header.Set("Content-Length", strconv.Itoa(len(kept)))
			return
		}
	}
	var out bytes.Buffer
	w := newEncoder(encoding, &out)
	if _, err := w.Write(res.body); err != nil || w.Close() != nil {
		return
	}
	res.header.Set("Content-Encoding", encoding)
	res.body = out.Bytes()
	if res.digest != "" {
		pageCopies.keep(key, res.body)
	}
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
	addVary(res.header)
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
