package storage

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func settings(pairs ...string) func(string) string {
	return func(name string) string {
		for i := 0; i < len(pairs); i += 2 {
			if pairs[i] == name {
				return pairs[i+1]
			}
		}
		return ""
	}
}

// The example in the AWS documentation (sigv4-query-string-auth).
func TestSignedURL(t *testing.T) {
	s, err := newS3(S3Config{Bucket: "examplebucket", Region: "us-east-1", Endpoint: "https://s3.amazonaws.com", AccessKeyID: "AKIAIOSFODNN7EXAMPLE", SecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"})
	if err != nil {
		t.Fatal(err)
	}
	s.now = func() time.Time { return time.Date(2013, 5, 24, 0, 0, 0, 0, time.UTC) }
	link, err := s.SignedURL("test.txt", 86400)
	if err != nil || !strings.HasPrefix(link, "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&") ||
		!strings.HasSuffix(link, "&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404") {
		t.Fatal(link, err)
	}
	if _, err := s.SignedURL("test.txt", maxLinkSeconds+1); err == nil {
		t.Fatal("a link for longer than S3 allows")
	}
}

func TestLocal(t *testing.T) {
	dir, ctx := t.TempDir(), context.Background()
	s, err := New(dir, settings())
	if err != nil {
		t.Fatal(err)
	}
	link, err := s.Put(ctx, "a b/c.txt", Bytes([]byte("hi")), "text/plain")
	if err != nil || link != "/uploads/a%20b/c.txt" {
		t.Fatal(link, err)
	}
	file := filepath.Join(dir, "public", "uploads", "a b", "c.txt")
	if got, _ := os.ReadFile(file); string(got) != "hi" {
		t.Fatalf("%q", got)
	}
	for range 2 { // a missing file is fine
		if err := s.Delete(ctx, "a b/c.txt"); err != nil {
			t.Fatal(err)
		}
	}
	for _, key := range []string{"", "/a", "a//b", "../a", "a/..", `a\b`, "a\n"} {
		if _, err := s.URL(key); err == nil {
			t.Errorf("key %q was taken", key)
		}
	}
	if _, err := New(dir, settings("STORAGE_DRIVER", "s3")); err == nil || !strings.Contains(err.Error(), "S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY") {
		t.Fatal(err)
	}
}

func TestS3RetriesOnce(t *testing.T) {
	answers := []int{503, 200, 403, 404}
	var bodies []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		bodies = append(bodies, r.Method+" "+r.URL.EscapedPath()+" "+string(body))
		w.WriteHeader(answers[0])
		if answers[0] == 403 {
			_, _ = io.WriteString(w, "<Error><Code>AccessDenied</Code><Message>No.</Message></Error>")
		}
		answers = answers[1:]
	}))
	defer server.Close()
	s, err := New(".", settings("STORAGE_DRIVER", "s3", "S3_BUCKET", "b", "S3_ENDPOINT", server.URL, "S3_ACCESS_KEY_ID", "k", "S3_SECRET_ACCESS_KEY", "s"))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	link, err := s.Put(ctx, "a b/c.txt", Bytes([]byte("x")), "text/plain")
	if err != nil || link != server.URL+"/b/a%20b/c.txt" {
		t.Fatal(link, err)
	}
	if _, err := s.Put(ctx, "c", Bytes(nil), ""); err == nil || err.Error() != "storage: S3 answered 403 AccessDenied No." {
		t.Fatal(err)
	}
	if err := s.Delete(ctx, "gone"); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(bodies, "|"); got != "PUT /b/a%20b/c.txt x|PUT /b/a%20b/c.txt x|PUT /b/c |DELETE /b/gone " {
		t.Fatal(got)
	}
}
