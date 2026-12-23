package tylix

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"go.tylix.dev/ordered"
	"go.tylix.dev/storage"
)

// UploadRules is what a route with [Route.Upload] accepts
// (contract/http/uploads.md).
type UploadRules struct {
	MaxBytes int64    // per file (default 10 MB)
	MaxFiles int      // in one request (default 10)
	Types    []string // such as "image/png" or "image/*" (default any)
}

// Upload makes the route take files (multipart/form-data): [Ctx.File] and
// [Ctx.Files] have them, [Ctx.Body] the text fields. They are read once the
// route's guards and middleware let the request through, go to storage/tmp/
// as they arrive, and are deleted when the request is done.
//
//	tylix.Post(r, "/api/covers", storeCover).Auth().Upload(tylix.UploadRules{MaxBytes: 2 << 20, Types: []string{"image/*"}})
//
//	func storeCover(c *tylix.Ctx) (*tylix.StoredFile, error) {
//		cover := c.File("cover")
//		if cover == nil {
//			return nil, tylix.Invalid("cover", "Choose a picture.")
//		}
//		return cover.Store("covers")
//	}
func (rt *Route) Upload(rules UploadRules) *Route {
	if rules.MaxBytes <= 0 {
		rules.MaxBytes = 10 << 20
	}
	if rules.MaxFiles <= 0 {
		rules.MaxFiles = 10
	}
	types := make([]string, len(rules.Types))
	for i, t := range rules.Types {
		types[i] = strings.ToLower(strings.TrimSpace(t))
		if kind, sub, ok := strings.Cut(types[i], "/"); !ok || kind == "" || sub == "" || strings.ContainsAny(types[i], " \t") {
			panic(fmt.Sprintf("tylix: route %s %s: Types: %q isn't a type like \"image/png\" or \"image/*\"", rt.Method, rt.Pattern, t))
		}
	}
	rules.Types = types
	rt.upload = &rules
	return rt
}

// UploadedFile is a file of the request, until the request is done.
type UploadedFile struct {
	Field  string // the form field it came in
	Name   string // what the client called it: to show, never to use as a path
	Type   string // what it is, by its bytes
	Size   int64
	SHA256 string
	Path   string // where it is until the request is done
	c      *Ctx
}

// StoredFile is a file in the app's storage.
type StoredFile struct {
	Key  string `json:"key"`
	URL  string `json:"url"`
	Size int64  `json:"size"`
	Type string `json:"type"`
}

// Store moves the file to the app's storage (STORAGE_DRIVER), under a random
// name in folder ("" for none).
func (f *UploadedFile) Store(folder string) (*StoredFile, error) {
	store, err := f.c.Storage()
	if err != nil {
		return nil, err
	}
	key := randomHex16() + extensionOf(f.Type)
	if folder != "" {
		key = folder + "/" + key
	}
	link, err := store.Put(f.c.Context(), key, storage.Uploaded(f.Path, f.SHA256), f.Type)
	if err != nil {
		return nil, err
	}
	return &StoredFile{Key: key, URL: link, Size: f.Size, Type: f.Type}, nil
}

// Files are the request's files (a route with [Route.Upload]).
func (c *Ctx) Files() []*UploadedFile { return c.files }

// File is the first file of a form field, or nil.
func (c *Ctx) File(field string) *UploadedFile {
	for _, f := range c.files {
		if f.Field == field {
			return f
		}
	}
	return nil
}

// Storage is where the app keeps files: public/uploads, or a bucket
// (STORAGE_DRIVER, contract/http/uploads.md).
func (c *Ctx) Storage() (storage.Storage, error) {
	if c.srv == nil || c.srv.storage == nil {
		return storage.New(".", os.Getenv)
	}
	return c.srv.storage()
}

func randomHex16() string {
	var id [16]byte
	_, _ = rand.Read(id[:]) // never fails (crypto/rand)
	return hex.EncodeToString(id[:])
}

// sizeText writes 2097152 as "2 MB": at most one decimal, rounded down.
func sizeText(n int64) string {
	unit, name := int64(1<<20), "MB"
	switch {
	case n < 1<<10:
		return fmt.Sprintf("%d bytes", n)
	case n < 1<<20:
		unit, name = 1<<10, "KB"
	}
	tenths := n * 10 / unit
	if tenths%10 == 0 {
		return fmt.Sprintf("%d %s", tenths/10, name)
	}
	return fmt.Sprintf("%d.%d %s", tenths/10, tenths%10, name)
}

// cleanName is the client's name for a file, to show: no folders, no
// control characters.
func cleanName(name string) string {
	name = name[strings.LastIndexAny(name, `/\`)+1:]
	out := []rune{}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			continue
		}
		if out = append(out, r); len(out) == 255 {
			break
		}
	}
	return string(out)
}

// multipartBoundary is the boundary of a multipart/form-data content type:
// ok is false for any other type, the boundary "" when it is missing.
func multipartBoundary(contentType string) (boundary string, ok bool) {
	kind, _, _ := strings.Cut(contentType, ";")
	if !strings.EqualFold(strings.TrimSpace(kind), "multipart/form-data") {
		return "", false
	}
	if m := boundaryParam.FindStringSubmatch(contentType); m != nil {
		boundary = m[1] + m[2]
	}
	if len(boundary) > 70 {
		boundary = ""
	}
	return boundary, true
}

var (
	boundaryParam    = regexp.MustCompile(`(?i);\s*boundary\s*=\s*(?:"([^"]*)"|([^;\s]*))`)
	dispositionParam = regexp.MustCompile(`;\s*([^\s=;]+)\s*=\s*(?:("(?:\\.|[^"\\])*")|([^;\s]*))`)
	escapedChar      = regexp.MustCompile(`\\([()<>@,;:\\"/\[\]?=])`)
)

// disposition is a part's name and filename. Not mime.ParseMediaType, which
// refuses headers browsers send and reads filename*, which forms don't have.
func disposition(value string) (name, filename *string) {
	kind, _, _ := strings.Cut(value, ";")
	if !strings.EqualFold(strings.TrimSpace(kind), "form-data") {
		return nil, nil
	}
	for _, m := range dispositionParam.FindAllStringSubmatch(value, -1) {
		text := m[3]
		if m[2] != "" {
			text = escapedChar.ReplaceAllString(m[2][1:len(m[2])-1], "$1")
		}
		text = string(toWellFormed([]byte(text)))
		switch strings.ToLower(m[1]) {
		case "name":
			if name == nil {
				name = &text
			}
		case "filename":
			if filename == nil {
				filename = &text
			}
		}
	}
	return name, filename
}

const (
	maxParts       = 1000
	maxPartHeaders = 16 << 10
	uploadWindow   = 1 << 20
	leftoverAge    = 24 * time.Hour
)

var errInvalidForm = errors.New("invalid form data")

// uploadBody counts what arrives, stops at the limit, and gives every
// megabyte the body timeout to arrive.
type uploadBody struct {
	from     io.Reader
	limit    int64
	read     int64
	next     int64
	deadline func()
	err      error // what ended it, when it wasn't the end
}

func (b *uploadBody) Read(p []byte) (int, error) {
	n, err := b.from.Read(p)
	b.read += int64(n)
	if b.read > b.limit {
		n, err = 0, errTooLarge
	} else if b.read >= b.next {
		b.next = b.read + uploadWindow
		b.deadline()
	}
	if err != nil && err != io.EOF {
		b.err = err
	}
	return n, err
}

// readUpload reads the files and fields into c. The response is nil when the
// handler can go on. Everything written is deleted by c.dropFiles.
func (s *server) readUpload(c *Ctx, rules *UploadRules) *response {
	r := c.Request
	boundary, _ := multipartBoundary(r.Header.Get("Content-Type"))
	limit := int64(rules.MaxFiles)*rules.MaxBytes + s.config.MaxBodyBytes
	if set := s.rules.Find(r.Method, c.Info.Path).BodyLimit; set != nil {
		limit = *set
	}
	if r.ContentLength > limit {
		return tooLarge()
	}
	invalid := func() *response { return unread(http.StatusBadRequest, "Invalid form data") }
	if boundary == "" {
		return invalid()
	}
	conn := http.NewResponseController(c.writer)
	timed := false
	body := &uploadBody{from: r.Body, limit: limit, next: uploadWindow, deadline: func() {
		if s.config.BodyTimeout > 0 {
			timed = conn.SetReadDeadline(time.Now().Add(s.config.BodyTimeout)) == nil
		}
	}}
	body.deadline()
	fields, refused, err := s.readParts(c, body, boundary, rules)
	if err == nil {
		// What follows the last boundary, so the connection can be used again.
		_, err = io.Copy(io.Discard, body)
	}
	if body.err != nil {
		err = body.err
	}
	if timed && !errors.Is(err, os.ErrDeadlineExceeded) {
		_ = conn.SetReadDeadline(time.Time{})
	}
	switch {
	case errors.Is(err, os.ErrDeadlineExceeded):
		return unread(http.StatusRequestTimeout, "Request body took too long")
	case errors.Is(err, errTooLarge):
		return tooLarge()
	case errors.Is(err, errInvalidForm), body.err != nil:
		return invalid()
	case err != nil:
		return failureResponse(failureOf(err))
	case len(refused.Keys()) > 0:
		return jsonResponse(http.StatusUnprocessableEntity, ordered.New("errors", refused))
	}
	c.body = fields
	return nil
}

func (s *server) readParts(c *Ctx, body io.Reader, boundary string, rules *UploadRules) (fields, refused *ordered.Object, err error) {
	fields, refused = &ordered.Object{}, &ordered.Object{}
	reader := multipart.NewReader(body, boundary)
	var fieldBytes int64
	files := 0
	for parts := 0; ; parts++ {
		part, err := reader.NextRawPart()
		if err == io.EOF {
			return fields, refused, nil
		}
		if err != nil {
			return nil, nil, formError(err)
		}
		size := 0
		for k, v := range part.Header {
			size += len(k) + len(strings.Join(v, ""))
		}
		name, filename := disposition(part.Header.Get("Content-Disposition"))
		if parts >= maxParts || size > maxPartHeaders || name == nil {
			return nil, nil, errInvalidForm
		}
		if filename == nil {
			value, err := io.ReadAll(io.LimitReader(part, s.config.MaxBodyBytes-fieldBytes+1))
			if err != nil {
				return nil, nil, formError(err)
			}
			if fieldBytes += int64(len(value)); fieldBytes > s.config.MaxBodyBytes {
				return nil, nil, errTooLarge
			}
			fields.Set(*name, string(toWellFormed(value)))
			continue
		}
		file := &UploadedFile{Field: *name, Name: cleanName(*filename), c: c}
		problem, err := s.receive(file, part, part.Header.Get("Content-Type"), rules, files+1 > rules.MaxFiles)
		if err != nil {
			return nil, nil, err
		}
		// An input nobody chose a file for.
		if file.Name == "" && file.Size == 0 {
			continue
		}
		files++
		if problem != "" {
			if _, there := refused.Get(*name); !there {
				refused.Set(*name, []any{problem})
			}
		}
	}
}

// formError keeps what ended the body, and calls anything else about its
// parts invalid form data.
func formError(err error) error {
	if errors.Is(err, errTooLarge) || errors.Is(err, os.ErrDeadlineExceeded) {
		return err
	}
	return errInvalidForm
}

// receive writes one file to storage/tmp/. problem is why the rules refuse
// it: the rest of it is then read and thrown away.
func (s *server) receive(f *UploadedFile, from io.Reader, claimed string, rules *UploadRules, tooMany bool) (problem string, err error) {
	head := make([]byte, sniffBytes)
	n, err := io.ReadFull(from, head)
	head = head[:n]
	f.Size = int64(n)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return "", formError(err)
	}
	if n == 0 && f.Name == "" {
		return "", nil
	}
	drain := func(problem string) (string, error) {
		_, err := io.Copy(io.Discard, from)
		if err != nil {
			err = formError(err)
		}
		return problem, err
	}
	tooBig := "The file must be " + sizeText(rules.MaxBytes) + " or smaller."
	f.Type = fileType(head, claimed)
	switch {
	case tooMany && rules.MaxFiles == 1:
		return drain("Only one file can be uploaded.")
	case tooMany:
		return drain(fmt.Sprintf("At most %d files can be uploaded.", rules.MaxFiles))
	case f.Size > rules.MaxBytes:
		return drain(tooBig)
	case !typeAllowed(f.Type, rules.Types):
		return drain("This type of file isn't allowed.")
	}
	dir, err := s.tempFolder()
	if err != nil {
		return "", err
	}
	f.Path = filepath.Join(dir, "upload-"+randomHex16())
	file, err := os.OpenFile(f.Path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	f.c.files = append(f.c.files, f)
	sum := sha256.New()
	to := diskWriter{file: file, hash: sum}
	if _, err := to.Write(head); err != nil {
		_ = file.Close()
		return "", err
	}
	written, err := io.Copy(&to, io.LimitReader(from, rules.MaxBytes-f.Size+1))
	f.Size += written
	closed := file.Close()
	switch {
	case to.err != nil:
		return "", to.err
	case err != nil:
		return "", formError(err)
	case closed != nil:
		return "", closed
	case f.Size > rules.MaxBytes:
		return drain(tooBig)
	}
	f.SHA256 = hex.EncodeToString(sum.Sum(nil))
	return "", nil
}

// diskWriter writes to the file and the hash, and keeps the disk's own error
// apart from the body's.
type diskWriter struct {
	file *os.File
	hash hash.Hash
	err  error
}

func (w *diskWriter) Write(p []byte) (int, error) {
	w.hash.Write(p)
	n, err := w.file.Write(p)
	if err != nil {
		w.err = err
	}
	return n, err
}

// tempFolder is storage/tmp/ in the app folder. The first call deletes what
// a crash left there.
func (s *server) tempFolder() (string, error) {
	dir := filepath.Join(s.baseDir, "storage", "tmp")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	s.sweepTemp.Do(func() {
		entries, _ := os.ReadDir(dir)
		for _, entry := range entries {
			info, err := entry.Info()
			if err == nil && strings.HasPrefix(entry.Name(), "upload-") && time.Since(info.ModTime()) > leftoverAge {
				_ = os.Remove(filepath.Join(dir, entry.Name()))
			}
		}
	})
	return dir, nil
}

// dropFiles deletes the request's files that weren't stored.
func (c *Ctx) dropFiles() {
	for _, f := range c.files {
		if err := os.Remove(f.Path); err != nil && !os.IsNotExist(err) {
			slog.Default().Warn("An uploaded file could not be deleted", "path", f.Path, "error", err.Error())
		}
	}
}
