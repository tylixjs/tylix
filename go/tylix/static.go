package tylix

// Static files (public/, the package folders, a hosted frontend's build) by
// the rules of staticFiles.js in @tylix/cli (the http.static.* cases in
// contract/http):
//
//   - A strong ETag from the contents: the first 16 hex digits of the
//     SHA-256. A ?v= equal to the first 10 (the version pages link
//     stylesheets with) makes a cacheable file immutable.
//   - If-None-Match (a list, W/ ignored, or *) answers 304.
//   - One bytes= range (If-Range with the ETag) answers 206, an
//     unsatisfiable one 416; several or a malformed one, the whole file.
//   - Text files from CompressMinBytes to 8 MiB are compressed when
//     accepted, once per version, with a weak ETag and Vary; never for a
//     range.
//   - Files up to 1 MiB are kept in memory (64 MiB in all); bigger files on
//     disk are streamed.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.tylix.dev/pages"
)

const (
	keepFileMax  = 1 << 20
	keepTotalMax = 64 << 20
	compressMax  = 8 << 20
	immutable    = "public, max-age=31536000, immutable"
	anHour       = "public, max-age=3600"
)

type staticEntry struct {
	size    int64
	modTime time.Time
	hash    string
	bytes   []byte

	mu      sync.Mutex
	encoded map[string][]byte
}

type staticFiles struct {
	mu    sync.Mutex
	files map[string]*staticEntry
	kept  int
}

func compressibleType(contentType string) bool {
	if strings.HasPrefix(contentType, "text/") {
		return true
	}
	for _, t := range []string{"application/javascript", "application/json", "application/xml", "application/manifest+json", "image/svg+xml"} {
		if strings.HasPrefix(contentType, t) {
			return true
		}
	}
	return false
}

func noneMatch(header, tag string) bool {
	if strings.TrimSpace(header) == "*" {
		return true
	}
	for _, t := range strings.Split(header, ",") {
		if strings.TrimPrefix(strings.TrimSpace(t), "W/") == tag {
			return true
		}
	}
	return false
}

// byteRange is the one range of a Range header: ok false to send the whole
// file, unsatisfiable for a 416.
func byteRange(header string, size int64) (start, end int64, unsatisfiable, ok bool) {
	spec, found := strings.CutPrefix(strings.TrimSpace(header), "bytes=")
	if !found {
		return 0, 0, false, false
	}
	first, last, found := strings.Cut(spec, "-")
	digits := func(s string) bool {
		for i := 0; i < len(s); i++ {
			if s[i] < '0' || s[i] > '9' {
				return false
			}
		}
		return true
	}
	if !found || !digits(first) || !digits(last) || first == "" && last == "" {
		return 0, 0, false, false
	}
	if first == "" {
		suffix, err := strconv.ParseInt(last, 10, 64)
		if err != nil {
			return 0, 0, false, false
		}
		if suffix == 0 || size == 0 {
			return 0, 0, true, true
		}
		return max(0, size-suffix), size - 1, false, true
	}
	start, err := strconv.ParseInt(first, 10, 64)
	if err != nil {
		return 0, 0, false, false
	}
	if start >= size {
		return 0, 0, true, true
	}
	end = size - 1
	if last != "" {
		n, err := strconv.ParseInt(last, 10, 64)
		if err != nil {
			return 0, 0, false, false
		}
		end = min(n, size-1)
	}
	if end < start {
		return 0, 0, false, false
	}
	return start, end, false, true
}

func (s *staticFiles) describe(key string, asset *pages.Asset) *staticEntry {
	s.mu.Lock()
	if s.files == nil {
		s.files = map[string]*staticEntry{}
	}
	known := s.files[key]
	s.mu.Unlock()
	// A pack's file never changes; one on disk is read again when its size
	// or modification time does.
	if known != nil && (asset.Path == "" || known.size == asset.Size && known.modTime.Equal(asset.ModTime)) {
		return known
	}
	entry := &staticEntry{size: asset.Size, modTime: asset.ModTime, encoded: map[string][]byte{}}
	switch {
	case asset.Path == "":
		entry.bytes, entry.size = asset.Bytes, int64(len(asset.Bytes))
		sum := sha256.Sum256(asset.Bytes)
		entry.hash = hex.EncodeToString(sum[:])
	case asset.Size <= keepFileMax:
		data, err := os.ReadFile(asset.Path)
		if err != nil {
			return nil
		}
		entry.bytes, entry.size = data, int64(len(data))
		sum := sha256.Sum256(data)
		entry.hash = hex.EncodeToString(sum[:])
	default:
		f, err := os.Open(asset.Path)
		if err != nil {
			return nil
		}
		h := sha256.New()
		_, err = io.Copy(h, f)
		f.Close()
		if err != nil {
			return nil
		}
		entry.hash = hex.EncodeToString(h.Sum(nil))
	}
	s.mu.Lock()
	// Over budget: start again (rare: 64 MiB of small files).
	if s.kept > keepTotalMax {
		s.files, s.kept = map[string]*staticEntry{}, 0
	}
	s.files[key] = entry
	s.kept += len(entry.bytes) * 2
	s.mu.Unlock()
	return entry
}

func (e *staticEntry) encodedCopy(asset *pages.Asset, encoding string) []byte {
	e.mu.Lock()
	defer e.mu.Unlock()
	if out, ok := e.encoded[encoding]; ok {
		return out
	}
	data := e.bytes
	if data == nil {
		var err error
		if data, err = os.ReadFile(asset.Path); err != nil {
			return nil
		}
	}
	var out bytes.Buffer
	var w pieceWriter
	if encoding == "br" {
		w = newBrotli(&out, 9)
	} else {
		w = newGzip(&out, 9)
	}
	if _, err := w.Write(data); err != nil || w.Close() != nil {
		return nil
	}
	e.encoded[encoding] = out.Bytes()
	return e.encoded[encoding]
}

// respond is the response for a static file at info.Path, or nil.
func (s *staticFiles) respond(assets *pages.Assets, info *RequestInfo, r *http.Request, minBytes int, production bool) *response {
	asset, ok := assets.Locate(info.Path)
	if !ok {
		return nil
	}
	key := asset.Path
	if key == "" {
		key = "\x00pack" + info.Path
	}
	entry := s.describe(key, asset)
	if entry == nil {
		return nil
	}
	size := entry.size
	tag := `"` + entry.hash[:16] + `"`
	cache := ""
	switch {
	case asset.Immutable:
		cache = immutable
	case production || asset.Client:
		cache = anHour
	}
	if cache != "" {
		if at := strings.IndexByte(info.URL, '?'); at >= 0 {
			if q, err := url.ParseQuery(info.URL[at+1:]); err == nil && q.Get("v") == entry.hash[:10] {
				cache = immutable
			}
		}
	}
	compress := minBytes > 0 && compressibleType(asset.ContentType) && size >= int64(minBytes) && size <= compressMax

	hasRange, unsatisfiable := false, false
	var start, end int64
	if rangeHeader := r.Header.Get("Range"); r.Method == http.MethodGet && rangeHeader != "" {
		if ifRange := r.Header.Values("If-Range"); len(ifRange) == 0 || ifRange[0] == tag {
			start, end, unsatisfiable, hasRange = byteRange(rangeHeader, size)
		}
	}
	encoding := ""
	if compress && !hasRange {
		encoding = pickEncoding(r)
	}

	res := &response{status: 200, header: http.Header{}}
	if unsatisfiable {
		res.status = 416
		res.header.Set("Content-Range", "bytes */"+strconv.FormatInt(size, 10))
		res.header.Set("Content-Length", "0")
		return res
	}
	if compress {
		res.header.Set("Vary", "Accept-Encoding")
	}
	if cache != "" {
		res.header.Set("Cache-Control", cache)
	}
	if encoding != "" {
		res.header.Set("ETag", "W/"+tag)
	} else {
		res.header.Set("ETag", tag)
	}
	if v := r.Header.Values("If-None-Match"); len(v) > 0 && noneMatch(strings.Join(v, ","), tag) {
		res.status = 304
		return res
	}
	res.header.Set("Content-Type", asset.ContentType)
	res.header.Set("Accept-Ranges", "bytes")

	if encoding != "" {
		if body := entry.encodedCopy(asset, encoding); body != nil {
			res.header.Set("Content-Encoding", encoding)
			res.header.Set("Content-Length", strconv.Itoa(len(body)))
			res.body = body
			return res
		}
		res.header.Set("ETag", tag)
	}
	if !hasRange {
		start, end = 0, size-1
	} else {
		res.status = 206
		res.header.Set("Content-Range", "bytes "+strconv.FormatInt(start, 10)+"-"+strconv.FormatInt(end, 10)+"/"+strconv.FormatInt(size, 10))
	}
	length := int64(0)
	if size > 0 {
		length = end - start + 1
	}
	res.header.Set("Content-Length", strconv.FormatInt(length, 10))
	if size == 0 {
		res.body = []byte{}
		return res
	}
	if entry.bytes != nil {
		res.body = entry.bytes[start : end+1]
		return res
	}
	path := asset.Path
	res.stream = func(w http.ResponseWriter) {
		f, err := os.Open(path)
		if err != nil {
			return
		}
		defer f.Close()
		if _, err := f.Seek(start, io.SeekStart); err != nil {
			return
		}
		// An *os.File behind an io.LimitedReader: net/http hands it to the
		// kernel (sendfile), so the bytes never pass through the program.
		_, _ = io.Copy(w, io.LimitReader(f, length))
	}
	return res
}
