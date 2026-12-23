// Command http-conformance is the HTTP conformance fixture
// (contract/http/fixture) served by Go. It registers the same routes as the
// fixture's app/routes/conformance.js and crates/tylix/examples/
// http_conformance.rs.
//
//	http-conformance --app <app dir>                  pages and public/ from disk
//	http-conformance --app <app dir> --pack <file>    pages and public/ from a pack
//
// Settings come from <app dir>/.env and the environment, as in Node.
package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
	"go.tylix.dev/storage"
	"go.tylix.dev/tylix"
)

func main() {
	var appDir, pack string
	args := os.Args[1:]
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--app", "--pack":
			if i+1 >= len(args) {
				usage()
			}
			if args[i] == "--app" {
				appDir = args[i+1]
			} else {
				pack = args[i+1]
			}
			i++
		default:
			fmt.Fprintln(os.Stderr, "unknown argument", args[i])
			os.Exit(2)
		}
	}
	if appDir == "" {
		usage()
	}
	e, err := env.Load(appDir, "production")
	if err != nil {
		fmt.Fprintln(os.Stderr, "reading .env:", err)
		os.Exit(1)
	}
	app := tylix.WithEnv(e)
	if pack != "" {
		app.PackFile(pack, filepath.Join(appDir, "public")).MaintenanceFile(filepath.Join(appDir, tylix.MaintenanceFile))
	} else {
		app.AppDir(appDir)
	}
	app.Routes(func(r *tylix.Router) {
		tylix.Get(r, "/conformance/forbidden", func(*tylix.Ctx) (any, error) {
			return nil, tylix.Abort(403, "CONFORMANCE_FORBIDDEN")
		})
		tylix.Get(r, "/conformance/maintenance", func(*tylix.Ctx) (any, error) {
			return nil, tylix.NewHTTPError(503).Header("Retry-After", "120")
		})
		tylix.Get(r, "/conformance/boom", func(*tylix.Ctx) (any, error) {
			return nil, errors.New("CONFORMANCE_BOOM")
		})
		tylix.Post(r, "/api/conformance/echo", func(c *tylix.Ctx) (*ordered.Object, error) {
			return ordered.New("body", c.Body(), "raw", string(c.RawBody())), nil
		})
		// router.rules gives it a bodyLimit above MAX_BODY_BYTES (http.rules.*).
		tylix.Post(r, "/api/conformance/upload", func(c *tylix.Ctx) (*ordered.Object, error) {
			return ordered.New("bytes", len(c.RawBody())), nil
		})
		// Files (contract/http/uploads.md).
		tylix.Post(r, "/api/conformance/files", listFiles).Upload(tylix.UploadRules{MaxBytes: 4096, MaxFiles: 2, Types: []string{"image/*", "text/csv", "application/vnd.oasis.opendocument.text"}})
		tylix.Post(r, "/api/conformance/files/any", listFiles).Upload(tylix.UploadRules{MaxFiles: 1})
		tylix.Post(r, "/api/conformance/files/store", func(c *tylix.Ctx) (*tylix.StoredFile, error) {
			c.Status(201)
			return c.File("file").Store("kept")
		}).Upload(tylix.UploadRules{})
		// A guard that lets nobody in: nothing may be read or written.
		tylix.Post(r, "/api/conformance/files/guarded", listFiles).Upload(tylix.UploadRules{}).Use(func(*tylix.Ctx, tylix.Next) (any, error) {
			return nil, tylix.JSON(401, ordered.New("error", "Not authenticated."))
		})
		tylix.Post(r, "/api/conformance/files/s3", func(c *tylix.Ctx) (*ordered.Object, error) { return storeInS3(c, e) }).Upload(tylix.UploadRules{})
		tylix.PostJSON(r, "/api/conformance/signup", func(_ *tylix.Ctx, in signup) (signup, error) {
			return in, nil
		})
		tylix.Get(r, "/api/conformance/big", func(*tylix.Ctx) (*ordered.Object, error) {
			items := make([]any, 200)
			for i := range items {
				items[i] = ordered.New("i", i, "text", "conformance")
			}
			return ordered.New("items", items), nil
		})
		tylix.Get(r, "/api/conformance/small", func(*tylix.Ctx) (*ordered.Object, error) {
			return ordered.New("ok", true), nil
		})
		// For streamed server renders: the page waits on it.
		tylix.Get(r, "/api/conformance/slow", func(*tylix.Ctx) (*ordered.Object, error) {
			time.Sleep(400 * time.Millisecond)
			return ordered.New("ok", true), nil
		})
		// Longer than the server render may take (TYLIX_RENDER_TIMEOUT_MS=1000).
		tylix.Get(r, "/api/conformance/stuck", func(*tylix.Ctx) (*ordered.Object, error) {
			time.Sleep(1500 * time.Millisecond)
			return ordered.New("ok", true), nil
		})
	})
	app.Run()
}

// The same rules as the Node fixture's signup schema.
type signup struct {
	Name     string  `json:"name" validate:"max_length=20,required_message='Tell us your name.'"`
	Email    string  `json:"email" validate:"email"`
	Age      *int64  `json:"age,omitempty" validate:"min=13,max=120"`
	Role     *string `json:"role,omitempty" validate:"one_of=admin|member"`
	Password string  `json:"password" validate:"min_length=8,confirmed"`
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: http-conformance --app <dir> [--pack <file>]")
	os.Exit(2)
}

func listFiles(c *tylix.Ctx) (*ordered.Object, error) {
	files := []any{}
	for _, f := range c.Files() {
		files = append(files, ordered.New("field", f.Field, "name", f.Name, "type", f.Type, "size", f.Size, "sha256", f.SHA256))
	}
	return ordered.New("body", c.Body(), "files", files), nil
}

func storeInS3(c *tylix.Ctx, e *env.Env) (*ordered.Object, error) {
	s3, err := storage.New(".", func(name string) string {
		if name == "STORAGE_DRIVER" {
			return "s3"
		}
		return e.Get(name)
	})
	if err != nil {
		return nil, err
	}
	key, _ := c.Body().(*ordered.Object).String("key")
	file := c.File("file")
	url, err := s3.Put(c.Context(), key, storage.File(file.Path), file.Type)
	if err != nil {
		return nil, err
	}
	signed, err := s3.SignedURL(key, 60)
	if err != nil {
		return nil, err
	}
	small, err := s3.Put(c.Context(), "b.txt", storage.Bytes([]byte("bytes")), "text/plain")
	if err != nil {
		return nil, err
	}
	for range 2 {
		if err := s3.Delete(c.Context(), "b.txt"); err != nil {
			return nil, err
		}
	}
	return ordered.New("url", url, "signed", signed, "small", small), nil
}
