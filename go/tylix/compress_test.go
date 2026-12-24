package tylix

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/andybalholm/brotli"
)

var testPage = "<!DOCTYPE html>" + strings.Repeat("<p>Tylix</p>", 200)

func decoder(encoding string, r io.Reader) io.Reader {
	if encoding == "br" {
		return brotli.NewReader(r)
	}
	gz, err := gzip.NewReader(r)
	if err != nil {
		panic(err)
	}
	return gz
}

func acceptingRequest(encoding string) *http.Request {
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Accept-Encoding", encoding)
	return r
}

func testHTMLResponse(body string) *response {
	res := &response{status: 200, header: http.Header{}, body: []byte(body)}
	res.header.Set("Content-Type", "text/html")
	return res
}

func TestHTMLBodiesAreCompressedLikeJSON(t *testing.T) {
	for _, encoding := range []string{"br", "gzip"} {
		res := testHTMLResponse(testPage)
		compressBody(res, acceptingRequest("gzip, "+encoding), 1024)
		if encoding == "gzip" {
			res = testHTMLResponse(testPage)
			compressBody(res, acceptingRequest("gzip"), 1024)
		}
		if got := res.header.Get("Content-Encoding"); got != encoding {
			t.Fatalf("Content-Encoding %q, want %q", got, encoding)
		}
		if res.header.Get("Vary") != "Accept-Encoding" {
			t.Fatal("no Vary")
		}
		out, _ := io.ReadAll(decoder(encoding, bytes.NewReader(res.body)))
		if string(out) != testPage {
			t.Fatalf("%s: decoded body differs", encoding)
		}
	}

	// What the app has in Vary stays there.
	for set, want := range map[string]string{"Cookie": "Cookie, Accept-Encoding", "accept-encoding, Origin": "accept-encoding, Origin", "*": "*"} {
		res := testHTMLResponse(testPage)
		res.header.Set("Vary", set)
		compressBody(res, acceptingRequest("br"), 1024)
		if got := res.header.Values("Vary"); len(got) != 1 || got[0] != want {
			t.Fatalf("Vary %q, want %q", got, want)
		}
	}

	small := testHTMLResponse("<p>hi</p>")
	compressBody(small, acceptingRequest("br"), 1024)
	if small.header.Get("Content-Encoding") != "" || small.header.Get("Vary") != "" {
		t.Fatal("a small page was compressed")
	}
	text := testHTMLResponse(testPage)
	text.header.Set("Content-Type", "text/plain")
	compressBody(text, acceptingRequest("br"), 1024)
	if text.header.Get("Content-Encoding") != "" {
		t.Fatal("plain text was compressed")
	}
	off := testHTMLResponse(testPage)
	compressBody(off, acceptingRequest("br"), 0)
	if off.header.Get("Content-Encoding") != "" {
		t.Fatal("compressed with compression off")
	}
}

func TestStreamedPagesArriveCompressedPieceByPiece(t *testing.T) {
	for _, encoding := range []string{"br", "gzip"} {
		headRead := make(chan struct{})
		res := testHTMLResponse("")
		res.body = nil
		res.stream = func(w http.ResponseWriter) {
			flusher := http.NewResponseController(w)
			_, _ = w.Write([]byte("<!DOCTYPE html><head>"))
			if err := flusher.Flush(); err != nil {
				t.Errorf("flush: %v", err)
			}
			// The client decodes the head before the rest is written.
			<-headRead
			_, _ = w.Write([]byte("<body>done</body>"))
		}
		compressStream(res, acceptingRequest(encoding), 1024)
		if res.header.Get("Content-Encoding") != encoding {
			t.Fatalf("Content-Encoding %q, want %q", res.header.Get("Content-Encoding"), encoding)
		}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			for k, v := range res.header {
				w.Header()[k] = v
			}
			w.WriteHeader(200)
			res.stream(w)
		}))
		req, _ := http.NewRequest("GET", srv.URL, nil)
		req.Header.Set("Accept-Encoding", encoding) // set by hand: Go then leaves the body encoded
		got, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		dec := decoder(encoding, got.Body)
		head := make([]byte, len("<!DOCTYPE html><head>"))
		if _, err := io.ReadFull(dec, head); err != nil || string(head) != "<!DOCTYPE html><head>" {
			t.Fatalf("%s: head %q, %v", encoding, head, err)
		}
		close(headRead)
		rest, _ := io.ReadAll(dec)
		if string(rest) != "<body>done</body>" {
			t.Fatalf("%s: rest %q", encoding, rest)
		}
		got.Body.Close()
		srv.Close()
	}

	plain := testHTMLResponse("")
	plain.stream = func(w http.ResponseWriter) {}
	compressStream(plain, acceptingRequest("identity"), 1024)
	if plain.header.Get("Content-Encoding") != "" || plain.header.Get("Vary") != "Accept-Encoding" {
		t.Fatal("not accepted: no encoding, but Vary")
	}
}
