// Package storage is where uploaded files stay (contract/http/uploads.md,
// "Storing"): a folder the server serves (STORAGE_DRIVER=local) or a bucket
// (s3), with the settings of the Node and Rust backends.
//
//	saved, err := c.Storage().Put(ctx, "reports/2026.pdf", storage.Bytes(pdf), "application/pdf")
package storage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// Storage keeps files under keys such as "covers/a.png".
type Storage interface {
	// Driver is "local" or "s3".
	Driver() string
	// Put stores source under key and gives the URL it is served at.
	Put(ctx context.Context, key string, source Source, contentType string) (string, error)
	// Delete removes a file. A missing one is fine.
	Delete(ctx context.Context, key string) error
	// URL is where a file is served.
	URL(key string) (string, error)
	// SignedURL is a link that works for that many seconds, from 1 to 604800
	// (S3; URL(key) on local storage).
	SignedURL(key string, seconds int) (string, error)
}

// Source is what Put stores: Bytes or File.
type Source struct {
	bytes  []byte
	path   string
	sha256 string // of the file, when it is known
	move   bool
}

// Bytes stores b.
func Bytes(b []byte) Source { return Source{bytes: b} }

// File stores a copy of the file at path.
func File(path string) Source { return Source{path: path} }

// Uploaded stores a temporary file whose hash is known: local storage moves
// it.
func Uploaded(path, sha256 string) Source { return Source{path: path, sha256: sha256, move: true} }

func (s Source) open() (io.ReadCloser, int64, error) {
	if s.path == "" {
		return io.NopCloser(strings.NewReader(string(s.bytes))), int64(len(s.bytes)), nil
	}
	file, err := os.Open(s.path)
	if err != nil {
		return nil, 0, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, 0, err
	}
	return file, info.Size(), nil
}

func (s Source) hash() (string, error) {
	if s.sha256 != "" {
		return s.sha256, nil
	}
	body, _, err := s.open()
	if err != nil {
		return "", err
	}
	defer func() { _ = body.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, body); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// New is the storage the settings name (STORAGE_*, S3_*, AWS_*). dir is the
// app folder, for STORAGE_PATH.
func New(dir string, get func(string) string) (Storage, error) {
	first := func(names ...string) string {
		for _, name := range names {
			if v := strings.TrimSpace(get(name)); v != "" {
				return v
			}
		}
		return ""
	}
	base := first("STORAGE_URL")
	switch driver := first("STORAGE_DRIVER"); driver {
	case "", "local":
		folder := first("STORAGE_PATH")
		if folder == "" {
			folder = filepath.Join("public", "uploads")
		}
		if !filepath.IsAbs(folder) {
			folder = filepath.Join(dir, folder)
		}
		if base == "" {
			base = "/uploads"
		}
		return local{folder: folder, base: base}, nil
	case "s3":
		c := S3Config{
			Bucket: first("S3_BUCKET"), Region: first("S3_REGION", "AWS_REGION"), Endpoint: first("S3_ENDPOINT"),
			AccessKeyID:     first("S3_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"),
			SecretAccessKey: first("S3_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY"),
			SessionToken:    first("S3_SESSION_TOKEN", "AWS_SESSION_TOKEN"),
			PublicURL:       base,
		}
		if c.Region == "" {
			c.Region = "us-east-1"
		}
		c.PathStyle = c.Endpoint != ""
		if style := first("S3_PATH_STYLE"); style != "" {
			c.PathStyle = style == "true"
		}
		var missing []string
		for _, need := range [][2]string{{"S3_BUCKET", c.Bucket}, {"S3_ACCESS_KEY_ID", c.AccessKeyID}, {"S3_SECRET_ACCESS_KEY", c.SecretAccessKey}} {
			if need[1] == "" {
				missing = append(missing, need[0])
			}
		}
		if len(missing) > 0 {
			return nil, fmt.Errorf("STORAGE_DRIVER=s3 needs %s", strings.Join(missing, ", "))
		}
		return newS3(c)
	default:
		return nil, fmt.Errorf("unknown STORAGE_DRIVER %q: use local or s3", driver)
	}
}

func checkKey(key string) error {
	bad := strings.ContainsFunc(key, func(r rune) bool { return r < 0x20 || r == 0x7f || r == '\\' }) ||
		slices.ContainsFunc(strings.Split(key, "/"), func(part string) bool { return part == "" || part == "." || part == ".." })
	if bad {
		return fmt.Errorf("%q can't be a storage key: use names separated by \"/\", such as \"covers/a.png\"", key)
	}
	return nil
}

func joinURL(base, key string) string {
	return strings.TrimSuffix(base, "/") + "/" + escapePath(key)
}

type local struct{ folder, base string }

func (local) Driver() string { return "local" }

func (l local) Put(_ context.Context, key string, source Source, _ string) (string, error) {
	if err := checkKey(key); err != nil {
		return "", err
	}
	file := filepath.Join(l.folder, filepath.FromSlash(key))
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		return "", err
	}
	// Another disk can't be renamed to: copied.
	if !source.move || os.Rename(source.path, file) != nil {
		if err := writeFile(file, source); err != nil {
			return "", err
		}
	}
	// Uploads arrive readable by this user only.
	if err := os.Chmod(file, 0o644); err != nil {
		return "", err
	}
	return joinURL(l.base, key), nil
}

func writeFile(file string, source Source) error {
	from, _, err := source.open()
	if err != nil {
		return err
	}
	defer func() { _ = from.Close() }()
	to, err := os.Create(file)
	if err != nil {
		return err
	}
	if _, err := io.Copy(to, from); err != nil {
		_ = to.Close()
		return err
	}
	return to.Close()
}

func (l local) Delete(_ context.Context, key string) error {
	if err := checkKey(key); err != nil {
		return err
	}
	if err := os.Remove(filepath.Join(l.folder, filepath.FromSlash(key))); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func (l local) URL(key string) (string, error) {
	if err := checkKey(key); err != nil {
		return "", err
	}
	return joinURL(l.base, key), nil
}

func (l local) SignedURL(key string, _ int) (string, error) { return l.URL(key) }
