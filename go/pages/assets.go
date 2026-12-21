package pages

import (
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Asset is a static file to send.
type Asset struct {
	// Bytes is the file's contents: from Get always, from Locate only for
	// a file from a pack.
	Bytes []byte
	// Path, Size and ModTime are set for a file on disk.
	Path        string
	Size        int64
	ModTime     time.Time
	ContentType string
	// Client is a hosted frontend's build file (dist/client).
	Client bool
	// Immutable is a Vite-fingerprinted file under /assets/: it never
	// changes, so it may be cached for good.
	Immutable bool
}

// ContentTypeFor is the content type for a file name, by extension
// (MIME_TYPES in packages/cli/src/utils/mime.js), application/octet-stream
// otherwise. Extensions are case-sensitive, as in Node.
func ContentTypeFor(name string) string {
	base := name[strings.LastIndexByte(name, '/')+1:]
	ext := ""
	// path.extname: from the last dot, unless the name starts with it.
	if at := strings.LastIndexByte(base, '.'); at > 0 {
		ext = base[at:]
	}
	switch ext {
	case ".css":
		return "text/css"
	case ".js", ".mjs":
		return "application/javascript"
	case ".json", ".map":
		return "application/json"
	case ".webmanifest":
		return "application/manifest+json"
	case ".html":
		return "text/html; charset=utf-8"
	case ".txt":
		return "text/plain"
	case ".xml":
		return "application/xml"
	case ".pdf":
		return "application/pdf"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".svg":
		return "image/svg+xml"
	case ".ico":
		return "image/x-icon"
	case ".mp4":
		return "video/mp4"
	case ".webm":
		return "video/webm"
	case ".woff":
		return "font/woff"
	case ".woff2":
		return "font/woff2"
	}
	return "application/octet-stream"
}

type mount struct {
	prefix string
	dir    string // on disk, or
	pack   *Pack  // in a pack, under root
	root   string
	// A package folder: a URL under it that resolves is answered from it
	// alone. public/ is the last resort for everything else.
	pkg bool
}

// Assets are the app's static files: the package folders under /_tylix/
// and public/, served the way `tylix start` serves them.
type Assets struct {
	mounts []mount
}

// relativeFile is the decoded URL path as a relative file path inside a
// folder, the way path.join(root, decoded) + startsWith(root + sep)
// decides it; false for a path that leaves the folder, names a folder
// (trailing slash), or can't be a file name.
func relativeFile(decoded string) (string, bool) {
	if strings.Contains(decoded, "\x00") || strings.HasSuffix(decoded, "/") {
		return "", false
	}
	var parts []string
	for _, s := range strings.Split(decoded, "/") {
		switch s {
		case "", ".":
		case "..":
			if len(parts) == 0 {
				return "", false
			}
			parts = parts[:len(parts)-1]
		default:
			parts = append(parts, s)
		}
	}
	if len(parts) == 0 {
		return "", false
	}
	return strings.Join(parts, "/"), true
}

// AssetsFromDir serves an app folder on disk: node_modules/@tylix/<pkg>/src
// for the packages that are installed, then public/, then a hosted
// frontend's dist/client when `tylix build` prepared one.
func AssetsFromDir(appDir string) *Assets {
	a := &Assets{}
	for _, m := range PackageMounts {
		// realpath, so a workspace symlink resolves to the real folder.
		if dir, err := filepath.EvalSymlinks(filepath.Join(appDir, "node_modules", "@tylix", m[1])); err == nil {
			a.mounts = append(a.mounts, mount{prefix: m[0], dir: filepath.Join(dir, m[2]), pkg: true})
		}
	}
	a.mounts = append(a.mounts, mount{prefix: "/", dir: filepath.Join(appDir, "public")})
	// What tylix build generates (sitemap.xml, robots.txt), after the app's
	// own files.
	a.mounts = append(a.mounts, mount{prefix: "/", dir: filepath.Join(appDir, ".tylix", "public")})
	if isFile(filepath.Join(appDir, ".tylix", "frontend", "manifest.json")) {
		a.mounts = append(a.mounts, mount{prefix: "/", dir: filepath.Join(appDir, "dist", "client")})
	}
	return a
}

// AssetsFromPack serves a pack's files, then publicDir on disk ("" for
// none) for files the app writes at runtime (public/uploads/...) or that
// were added after the build.
func AssetsFromPack(p *Pack, publicDir string) *Assets {
	a := &Assets{}
	for _, m := range p.Mounts() {
		a.mounts = append(a.mounts, mount{prefix: m.Prefix, pack: p, root: m.Root, pkg: m.Prefix != "/"})
	}
	if publicDir != "" {
		a.mounts = append(a.mounts, mount{prefix: "/", dir: publicDir})
	}
	return a
}

// Get is the file for a request path (raw, no query string), if any, read
// into memory.
func (a *Assets) Get(urlPath string) (*Asset, bool) {
	asset, ok := a.Locate(urlPath)
	if !ok || asset.Bytes != nil {
		return asset, ok
	}
	data, err := os.ReadFile(asset.Path)
	if err != nil {
		return nil, false
	}
	asset.Bytes = data
	return asset, true
}

// Locate is the file for a request path (raw, no query string), if any: a
// file on disk is found, not read.
func (a *Assets) Locate(urlPath string) (*Asset, bool) {
	if a == nil {
		return nil, false
	}
	for _, m := range a.mounts {
		rest, ok := strings.CutPrefix(urlPath, m.prefix)
		if !ok {
			continue
		}
		var rel string
		if m.pkg {
			// A package URL with a bad escape, or one that leaves the
			// folder, falls through to public/ (as in Node).
			decoded, err := DecodeURIComponent(rest)
			if err != nil {
				continue
			}
			if rel, ok = relativeFile(decoded); !ok {
				continue
			}
		} else {
			decoded, err := DecodeURIComponent(urlPath)
			if err != nil {
				return nil, false
			}
			if rel, ok = relativeFile(decoded); !ok {
				return nil, false
			}
		}
		client := m.pack != nil && m.root == "client/" || m.pack == nil && strings.HasSuffix(filepath.ToSlash(m.dir), "dist/client")
		// index.html is the frontend's document, never a plain file.
		if client && rel == "index.html" {
			continue
		}
		var data []byte
		var file string
		var info os.FileInfo
		if m.pack != nil {
			data, _ = m.pack.Read(m.root + rel)
		} else {
			candidate := filepath.Join(m.dir, filepath.FromSlash(rel))
			if found, err := os.Stat(candidate); err == nil && found.Mode().IsRegular() {
				file, info = candidate, found
			}
		}
		if data == nil && file == "" {
			// A package folder answers for its own URLs; public/ from a
			// pack falls back to public/ on disk.
			if m.pkg {
				return nil, false
			}
			continue
		}
		asset := &Asset{
			Bytes:       data,
			ContentType: ContentTypeFor(rel),
			Client:      client,
			Immutable:   client && strings.HasPrefix(urlPath, "/assets/"),
		}
		if file != "" {
			asset.Path, asset.Size, asset.ModTime = file, info.Size(), info.ModTime()
		}
		return asset, true
	}
	return nil, false
}
