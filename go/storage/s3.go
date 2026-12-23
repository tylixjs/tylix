package storage

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	emptyHash      = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	maxLinkSeconds = 604800
)

// S3Config is a bucket of S3 or of what speaks its protocol (R2, MinIO,
// Spaces, ...).
type S3Config struct {
	Bucket, Region, Endpoint                   string
	PathStyle                                  bool // the bucket in the path, not the host
	AccessKeyID, SecretAccessKey, SessionToken string
	PublicURL                                  string // where files are served, when not from the bucket
}

type s3 struct {
	c      S3Config
	base   *url.URL
	client *http.Client
	now    func() time.Time
}

func newS3(c S3Config) (*s3, error) {
	endpoint := c.Endpoint
	if endpoint == "" {
		endpoint = "https://s3." + c.Region + ".amazonaws.com"
	}
	base, err := url.Parse(endpoint)
	if err != nil || base.Host == "" {
		return nil, fmt.Errorf("S3_ENDPOINT %q isn't a URL", endpoint)
	}
	return &s3{c: c, base: base, client: &http.Client{Timeout: 10 * time.Minute}, now: time.Now}, nil
}

func hmacSHA256(key []byte, data string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(data))
	return m.Sum(nil)
}

// escape is RFC 3986: everything but letters, digits and -._~ is escaped.
func escape(text string) string {
	var b strings.Builder
	for i := 0; i < len(text); i++ {
		c := text[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-._~", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func escapePath(key string) string {
	parts := strings.Split(key, "/")
	for i, part := range parts {
		parts[i] = escape(part)
	}
	return strings.Join(parts, "/")
}

// target is the host and escaped path of a key.
func (s *s3) target(key string) (host, path string) {
	host, path = s.base.Host, strings.TrimSuffix(s.base.EscapedPath(), "/")
	if s.c.PathStyle {
		path += "/" + escape(s.c.Bucket)
	} else {
		host = s.c.Bucket + "." + host
	}
	return host, path + "/" + escapePath(key)
}

func (s *s3) sign(method, path, query string, headers [][2]string, payload, amzDate string) (signature, signed string) {
	slices.SortFunc(headers, func(a, b [2]string) int { return strings.Compare(a[0], b[0]) })
	names := make([]string, len(headers))
	var canonicalHeaders strings.Builder
	for i, h := range headers {
		names[i] = h[0]
		canonicalHeaders.WriteString(h[0] + ":" + h[1] + "\n")
	}
	signed = strings.Join(names, ";")
	canonical := sha256.Sum256([]byte(strings.Join([]string{method, path, query, canonicalHeaders.String(), signed, payload}, "\n")))
	date := amzDate[:8]
	key := hmacSHA256(hmacSHA256(hmacSHA256(hmacSHA256([]byte("AWS4"+s.c.SecretAccessKey), date), s.c.Region), "s3"), "aws4_request")
	toSign := strings.Join([]string{"AWS4-HMAC-SHA256", amzDate, s.scope(date), hex.EncodeToString(canonical[:])}, "\n")
	return hex.EncodeToString(hmacSHA256(key, toSign)), signed
}

func (s *s3) scope(date string) string { return date + "/" + s.c.Region + "/s3/aws4_request" }

func (s *s3) request(ctx context.Context, method, key string, source *Source, contentType, payload string) (*http.Request, error) {
	host, path := s.target(key)
	amzDate := s.now().UTC().Format("20060102T150405Z")
	headers := [][2]string{{"host", host}, {"x-amz-content-sha256", payload}, {"x-amz-date", amzDate}}
	if contentType != "" {
		headers = append(headers, [2]string{"content-type", contentType})
	}
	if s.c.SessionToken != "" {
		headers = append(headers, [2]string{"x-amz-security-token", s.c.SessionToken})
	}
	var body io.ReadCloser
	var size int64
	if source != nil {
		var err error
		if body, size, err = source.open(); err != nil {
			return nil, err
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, s.base.Scheme+"://"+host+path, body)
	if err != nil {
		if body != nil {
			_ = body.Close()
		}
		return nil, err
	}
	req.ContentLength = size
	if size == 0 && body != nil {
		_ = body.Close()
		req.Body = http.NoBody
	}
	signature, signed := s.sign(method, path, "", headers, payload, amzDate)
	for _, h := range headers {
		if h[0] != "host" {
			req.Header.Set(h[0], h[1])
		}
	}
	req.Header.Set("Authorization", fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s", s.c.AccessKeyID, s.scope(amzDate[:8]), signed, signature))
	return req, nil
}

var errorCode, errorMessage = regexp.MustCompile(`<Code>([^<]*)</Code>`), regexp.MustCompile(`<Message>([^<]*)</Message>`)

// send sends a request, once more after a 5xx or a broken connection.
func (s *s3) send(ctx context.Context, method, key string, source *Source, contentType, payload string) error {
	for attempt := 1; ; attempt++ {
		req, err := s.request(ctx, method, key, source, contentType, payload)
		if err != nil {
			return err
		}
		res, err := s.client.Do(req)
		if err != nil {
			if attempt == 1 && ctx.Err() == nil {
				continue
			}
			// Without the URL, which *url.Error repeats.
			if u := (*url.Error)(nil); errors.As(err, &u) {
				err = u.Err
			}
			return fmt.Errorf("storage: S3 can't be reached (%w)", err)
		}
		text, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
		_ = res.Body.Close()
		if res.StatusCode >= 200 && res.StatusCode < 300 || method == http.MethodDelete && res.StatusCode == http.StatusNotFound {
			return nil
		}
		if res.StatusCode >= 500 && attempt == 1 {
			continue
		}
		found := func(re *regexp.Regexp) string {
			if m := re.FindSubmatch(text); m != nil {
				return " " + string(m[1])
			}
			return ""
		}
		return fmt.Errorf("storage: S3 answered %d%s%s", res.StatusCode, found(errorCode), found(errorMessage))
	}
}

func (*s3) Driver() string { return "s3" }

func (s *s3) Put(ctx context.Context, key string, source Source, contentType string) (string, error) {
	if err := checkKey(key); err != nil {
		return "", err
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	payload, err := source.hash()
	if err != nil {
		return "", err
	}
	if err := s.send(ctx, http.MethodPut, key, &source, contentType, payload); err != nil {
		return "", err
	}
	return s.URL(key)
}

func (s *s3) Delete(ctx context.Context, key string) error {
	if err := checkKey(key); err != nil {
		return err
	}
	return s.send(ctx, http.MethodDelete, key, nil, "", emptyHash)
}

func (s *s3) URL(key string) (string, error) {
	if err := checkKey(key); err != nil {
		return "", err
	}
	if s.c.PublicURL != "" {
		return joinURL(s.c.PublicURL, key), nil
	}
	host, path := s.target(key)
	return s.base.Scheme + "://" + host + path, nil
}

func (s *s3) SignedURL(key string, seconds int) (string, error) {
	if err := checkKey(key); err != nil {
		return "", err
	}
	if seconds < 1 || seconds > maxLinkSeconds {
		return "", fmt.Errorf("a signed URL works for 1 to %d seconds, not %d", maxLinkSeconds, seconds)
	}
	host, path := s.target(key)
	amzDate := s.now().UTC().Format("20060102T150405Z")
	params := [][2]string{
		{"X-Amz-Algorithm", "AWS4-HMAC-SHA256"},
		{"X-Amz-Credential", s.c.AccessKeyID + "/" + s.scope(amzDate[:8])},
		{"X-Amz-Date", amzDate},
		{"X-Amz-Expires", strconv.Itoa(seconds)},
	}
	if s.c.SessionToken != "" {
		params = append(params, [2]string{"X-Amz-Security-Token", s.c.SessionToken})
	}
	params = append(params, [2]string{"X-Amz-SignedHeaders", "host"})
	pairs := make([]string, len(params))
	for i, p := range params {
		pairs[i] = escape(p[0]) + "=" + escape(p[1])
	}
	query := strings.Join(pairs, "&")
	signature, _ := s.sign(http.MethodGet, path, query, [][2]string{{"host", host}}, "UNSIGNED-PAYLOAD", amzDate)
	return s.base.Scheme + "://" + host + path + "?" + query + "&X-Amz-Signature=" + signature, nil
}
