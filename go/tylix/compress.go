package tylix

import (
	"bytes"
	"compress/gzip"
	"net/http"
	"strconv"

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

// compressJSON compresses a JSON response of at least minBytes, as
// res.json() in @tylix/core does: brotli (quality 4) when accepted, else
// gzip (level 5).
func compressJSON(res *response, r *http.Request, minBytes int) {
	if minBytes == 0 || res.header.Get("Content-Encoding") != "" || res.header.Get("Content-Type") != "application/json" || len(res.body) < minBytes {
		return
	}
	res.header.Set("Vary", "Accept-Encoding")
	accepted := r.Header.Get("Accept-Encoding")
	var out bytes.Buffer
	var encoding string
	switch {
	case accepts(accepted, "br"):
		w := brotli.NewWriterLevel(&out, 4)
		if _, err := w.Write(res.body); err != nil || w.Close() != nil {
			return
		}
		encoding = "br"
	case accepts(accepted, "gzip"):
		w, _ := gzip.NewWriterLevel(&out, 5)
		if _, err := w.Write(res.body); err != nil || w.Close() != nil {
			return
		}
		encoding = "gzip"
	default:
		return
	}
	res.header.Set("Content-Encoding", encoding)
	res.body = out.Bytes()
	res.header.Set("Content-Length", strconv.Itoa(len(res.body)))
}
