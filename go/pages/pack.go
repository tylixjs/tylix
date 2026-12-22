package pages

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"

	"github.com/klauspost/compress/zstd"
)

// The pack format (shared with tylix-pages):
//
//	"TYLIXPK\x01"   8 bytes
//	index length    uint64, little endian
//	index           JSON (below)
//	data            every file's bytes, back to back
//
// The index lists each file by name (pages/<bundle file>, public/<path>,
// pkg/<package>/<path>) with its offset into the data, its stored length,
// its real size and its codec: stored, zstd, or dict (zstd against the
// dictionary, raw content with id 0). The dictionary is the largest page,
// itself stored as zstd. Mounts say which URL prefix serves which names,
// in lookup order.

var magic = []byte("TYLIXPK\x01")

const windowSize = 1 << 24

// PackageMounts are the package folders the browser may import from
// (PACKAGE_ASSET_ROUTES in packages/cli/src/server/createApp.js): URL
// prefix, package, folder.
var PackageMounts = [][3]string{
	{"/_tylix/charts/", "charts", "src"},
	{"/_tylix/pdf/", "pdf", "src"},
	{"/_tylix/excel/", "excel", "src"},
	{"/_tylix/auth/", "auth", "src/client"},
}

// Files that are already compressed: stored as they are.
var storedExtensions = map[string]bool{
	"png": true, "jpg": true, "jpeg": true, "gif": true, "webp": true, "avif": true, "ico": true,
	"woff": true, "woff2": true, "mp4": true, "webm": true, "mp3": true, "ogg": true, "zip": true,
	"gz": true, "br": true, "zst": true, "pdf": true,
}

type entry struct {
	Offset int    `json:"offset"`
	Length int    `json:"length"`
	Size   int    `json:"size"`
	Codec  string `json:"codec"`
}

// Mount is a URL prefix and the pack names under it.
type Mount struct {
	Prefix string `json:"prefix"`
	Root   string `json:"root"`
}

type index struct {
	Version    int              `json:"version"`
	Dictionary *entry           `json:"dictionary"`
	Files      map[string]entry `json:"files"`
	Mounts     []Mount          `json:"mounts"`
}

// Pack is a pack, opened for reading. It is safe for concurrent use.
type Pack struct {
	data      []byte
	dataStart int
	index     index
	plain     *zstd.Decoder
	dict      *zstd.Decoder
}

func invalid(format string, args ...any) error {
	return fmt.Errorf("pages: "+format, args...)
}

// OpenPack opens a pack held in memory (an embedded one, or one read from
// a file). data is used as it is, not copied.
func OpenPack(data []byte) (*Pack, error) {
	if len(data) < 16 || !bytes.Equal(data[:8], magic) {
		return nil, invalid("not a Tylix pack (bad header)")
	}
	length := binary.LittleEndian.Uint64(data[8:16])
	if length > uint64(len(data)-16) {
		return nil, invalid("pack index is cut off")
	}
	p := &Pack{data: data, dataStart: 16 + int(length)}
	if err := json.Unmarshal(data[16:p.dataStart], &p.index); err != nil {
		return nil, invalid("pack index: %v", err)
	}
	if p.index.Version != 1 {
		return nil, invalid("pack version %d (this reads 1)", p.index.Version)
	}
	for name, e := range p.index.Files {
		if e.Offset < 0 || e.Length < 0 || p.dataStart+e.Offset+e.Length > len(data) {
			return nil, invalid("pack entry %s is cut off", name)
		}
	}
	var err error
	if p.plain, err = zstd.NewReader(nil, zstd.WithDecoderConcurrency(0), zstd.WithDecoderMaxWindow(1<<27)); err != nil {
		return nil, err
	}
	if e := p.index.Dictionary; e != nil {
		raw, err := p.decode(*e, "the dictionary")
		if err != nil {
			return nil, err
		}
		if p.dict, err = zstd.NewReader(nil, zstd.WithDecoderConcurrency(0), zstd.WithDecoderMaxWindow(1<<27), zstd.WithDecoderDictRaw(0, raw)); err != nil {
			return nil, err
		}
	}
	return p, nil
}

// ReadPackFile opens a pack file.
func ReadPackFile(name string) (*Pack, error) {
	data, err := os.ReadFile(name)
	if err != nil {
		return nil, err
	}
	return OpenPack(data)
}

func (p *Pack) decode(e entry, name string) ([]byte, error) {
	start := p.dataStart + e.Offset
	stored := p.data[start : start+e.Length]
	var out []byte
	var err error
	switch e.Codec {
	case "stored":
		out = bytes.Clone(stored)
	case "zstd":
		out, err = p.plain.DecodeAll(stored, make([]byte, 0, e.Size))
	case "dict":
		if p.dict == nil {
			return nil, invalid("%s needs the pack dictionary", name)
		}
		out, err = p.dict.DecodeAll(stored, make([]byte, 0, e.Size))
	default:
		return nil, invalid("%s: unknown codec %q", name, e.Codec)
	}
	if err != nil {
		return nil, invalid("%s: %v", name, err)
	}
	if len(out) != e.Size {
		return nil, invalid("%s: expected %d bytes, got %d", name, e.Size, len(out))
	}
	return out, nil
}

// Read is a file's bytes; nil, nil when the pack has no such file.
func (p *Pack) Read(name string) ([]byte, error) {
	e, ok := p.index.Files[name]
	if !ok {
		return nil, nil
	}
	return p.decode(e, name)
}

// Contains reports whether the pack has a file.
func (p *Pack) Contains(name string) bool {
	_, ok := p.index.Files[name]
	return ok
}

// Mounts are the URL prefixes this pack serves files under, in lookup
// order.
func (p *Pack) Mounts() []Mount {
	return p.index.Mounts
}

// Names is every file name in the pack, sorted.
func (p *Pack) Names() []string {
	names := make([]string, 0, len(p.index.Files))
	for name := range p.index.Files {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// PackOptions say how to write a pack.
type PackOptions struct {
	// Level is the zstd level (default zstd.SpeedBestCompression).
	Level zstd.EncoderLevel
	// Threads is the number of workers (default: GOMAXPROCS).
	Threads int
	// Empty writes a pack with nothing in it (what a development build
	// embeds: `tylix dev` serves the pages from Node).
	Empty bool
}

// PackSummary is what went into a pack.
type PackSummary struct {
	Pages, Files, RawBytes, PackedBytes int
}

// walk lists the files under dir, sorted, following symlinks as Node's
// stat does.
func walk(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range entries {
		path := filepath.Join(dir, e.Name())
		info, err := os.Stat(path)
		if err != nil {
			return nil, err
		}
		if info.IsDir() {
			sub, err := walk(path)
			if err != nil {
				return nil, err
			}
			out = append(out, sub...)
		} else if info.Mode().IsRegular() {
			out = append(out, path)
		}
	}
	return out, nil
}

func relative(root, file string) string {
	rel, err := filepath.Rel(root, file)
	if err != nil {
		rel = file
	}
	return filepath.ToSlash(rel)
}

func codecFor(name string) string {
	if at := strings.LastIndexByte(name, '.'); at >= 0 && storedExtensions[strings.ToLower(name[at+1:])] {
		return "stored"
	}
	return "zstd"
}

func isFile(name string) bool {
	info, err := os.Stat(name)
	return err == nil && info.Mode().IsRegular()
}

func isDir(name string) bool {
	info, err := os.Stat(name)
	return err == nil && info.IsDir()
}

type job struct {
	name  string
	raw   []byte
	codec string
}

// BuildPack packs <appDir>/.tylix/pages, <appDir>/public (except
// public/uploads, which the app writes at runtime), the package folders
// under /_tylix/, a hosted frontend's build, .tylix/config.json and
// resources/mail. It fails when the bundle is missing or broken.
func BuildPack(appDir string, options PackOptions) ([]byte, PackSummary, error) {
	var jobs []job
	var mounts []Mount
	var dictionary []byte
	var summary PackSummary
	add := func(name string, file string, codec string) error {
		raw, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		if codec == "" {
			codec = codecFor(name)
		}
		jobs = append(jobs, job{name, raw, codec})
		return nil
	}

	if !options.Empty {
		pagesDir := filepath.Join(appDir, ".tylix", "pages")
		// A hosted frontend (React, Vue, ...) has no .tyx page bundle.
		hosted := isFile(filepath.Join(appDir, ".tylix", "frontend", "manifest.json"))
		if !hosted || isFile(filepath.Join(pagesDir, "manifest.json")) {
			text, err := os.ReadFile(filepath.Join(pagesDir, "manifest.json"))
			if err != nil {
				return nil, summary, fmt.Errorf("%w. Run `tylix build` first", err)
			}
			manifest, err := parseManifest(text)
			if err != nil {
				return nil, summary, err
			}
			files, err := walk(pagesDir)
			if err != nil {
				return nil, summary, err
			}
			for _, file := range files {
				name := relative(pagesDir, file)
				raw, err := os.ReadFile(file)
				if err != nil {
					return nil, summary, err
				}
				if fe, ok := manifest.Files[name]; ok {
					if !hasSlot(raw, fe.Slot, manifest.Slot) {
						return nil, summary, &BundleError{Kind: SlotError, File: name, Offset: fe.Slot}
					}
					summary.Pages++
					if len(raw) > len(dictionary) {
						dictionary = raw
					}
					jobs = append(jobs, job{"pages/" + name, raw, "dict"})
				} else {
					// The compressed copies of the shared scripts are
					// stored as they are.
					jobs = append(jobs, job{"pages/" + name, raw, codecFor(name)})
				}
			}
			for name := range manifest.Files {
				found := false
				for _, j := range jobs {
					if j.name == "pages/"+name {
						found = true
						break
					}
				}
				if !found {
					return nil, summary, &BundleError{Kind: MissingError, File: name}
				}
			}
		}

		for _, m := range PackageMounts {
			dir, err := filepath.EvalSymlinks(filepath.Join(appDir, "node_modules", "@tylix", m[1]))
			if err != nil {
				continue
			}
			root := filepath.Join(dir, m[2])
			if !isDir(root) {
				continue
			}
			files, err := walk(root)
			if err != nil {
				return nil, summary, err
			}
			for _, file := range files {
				if err := add("pkg/"+m[1]+"/"+relative(root, file), file, ""); err != nil {
					return nil, summary, err
				}
			}
			mounts = append(mounts, Mount{m[0], "pkg/" + m[1] + "/"})
		}

		public := filepath.Join(appDir, "public")
		if isDir(public) {
			files, err := walk(public)
			if err != nil {
				return nil, summary, err
			}
			for _, file := range files {
				rel := relative(public, file)
				if strings.HasPrefix(rel, "uploads/") {
					continue
				}
				if err := add("public/"+rel, file, ""); err != nil {
					return nil, summary, err
				}
			}
		}
		mounts = append(mounts, Mount{"/", "public/"})

		// What tylix build generates (sitemap.xml, robots.txt), after the
		// app's own files.
		generated := filepath.Join(appDir, ".tylix", "public")
		if isDir(generated) {
			files, err := walk(generated)
			if err != nil {
				return nil, summary, err
			}
			for _, file := range files {
				if err := add("generated/"+relative(generated, file), file, ""); err != nil {
					return nil, summary, err
				}
			}
			mounts = append(mounts, Mount{"/", "generated/"})
		}

		// A hosted frontend's build: its files, served after public/ as
		// the Node server does, and its document.
		frontend := filepath.Join(appDir, ".tylix", "frontend")
		client := filepath.Join(appDir, "dist", "client")
		if isFile(filepath.Join(frontend, "manifest.json")) && isDir(client) {
			files, err := walk(frontend)
			if err != nil {
				return nil, summary, err
			}
			for _, file := range files {
				if err := add("frontend/"+relative(frontend, file), file, ""); err != nil {
					return nil, summary, err
				}
			}
			if files, err = walk(client); err != nil {
				return nil, summary, err
			}
			for _, file := range files {
				rel := relative(client, file)
				if rel == "index.html" { // the document, never served as a file
					continue
				}
				if err := add("client/"+rel, file, ""); err != nil {
					return nil, summary, err
				}
			}
			mounts = append(mounts, Mount{"/", "client/"})
		}

		// The resolved tylix.config and the mail views: read by the app,
		// never served (no mount points at them).
		if config := filepath.Join(appDir, ".tylix", "config.json"); isFile(config) {
			if err := add("config.json", config, "zstd"); err != nil {
				return nil, summary, err
			}
		}
		if mail := filepath.Join(appDir, "resources", "mail"); isDir(mail) {
			files, err := walk(mail)
			if err != nil {
				return nil, summary, err
			}
			for _, file := range files {
				if err := add("mail/"+relative(mail, file), file, "zstd"); err != nil {
					return nil, summary, err
				}
			}
		}
	}

	level := options.Level
	if level == 0 {
		level = zstd.SpeedBestCompression
	}
	newEncoder := func(dict []byte) (*zstd.Encoder, error) {
		opts := []zstd.EOption{zstd.WithEncoderLevel(level), zstd.WithWindowSize(windowSize), zstd.WithEncoderConcurrency(1), zstd.WithEncoderCRC(false)}
		if dict != nil {
			opts = append(opts, zstd.WithEncoderDictRaw(0, dict))
		}
		return zstd.NewWriter(nil, opts...)
	}

	// Compress in parallel; every page against the dictionary.
	threads := options.Threads
	if threads <= 0 {
		threads = runtime.GOMAXPROCS(0)
	}
	results := make([][]byte, len(jobs))
	errs := make([]error, len(jobs))
	next := make(chan int)
	var wg sync.WaitGroup
	for range threads {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var plain, withDict *zstd.Encoder
			for i := range next {
				j := jobs[i]
				switch j.codec {
				case "stored":
					results[i] = j.raw
				case "zstd", "dict":
					enc := &plain
					var dict []byte
					if j.codec == "dict" {
						enc, dict = &withDict, dictionary
					}
					if *enc == nil {
						if *enc, errs[i] = newEncoder(dict); errs[i] != nil {
							continue
						}
					}
					results[i] = (*enc).EncodeAll(j.raw, nil)
				}
			}
		}()
	}
	for i := range jobs {
		next <- i
	}
	close(next)
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		return nil, summary, err
	}

	idx := index{Version: 1, Files: map[string]entry{}, Mounts: mounts}
	if idx.Mounts == nil {
		idx.Mounts = []Mount{}
	}
	var data bytes.Buffer
	if dictionary != nil {
		enc, err := newEncoder(nil)
		if err != nil {
			return nil, summary, err
		}
		packed := enc.EncodeAll(dictionary, nil)
		idx.Dictionary = &entry{Offset: 0, Length: len(packed), Size: len(dictionary), Codec: "zstd"}
		data.Write(packed)
	}
	for i, j := range jobs {
		// Keep the compressed form only when it is smaller.
		codec, stored := j.codec, results[i]
		if codec == "stored" || len(stored) >= len(j.raw) {
			codec, stored = "stored", j.raw
		}
		idx.Files[j.name] = entry{Offset: data.Len(), Length: len(stored), Size: len(j.raw), Codec: codec}
		summary.RawBytes += len(j.raw)
		data.Write(stored)
	}
	summary.Files = len(jobs)

	indexJSON, err := json.Marshal(idx)
	if err != nil {
		return nil, summary, err
	}
	out := make([]byte, 0, 16+len(indexJSON)+data.Len())
	out = append(out, magic...)
	out = binary.LittleEndian.AppendUint64(out, uint64(len(indexJSON)))
	out = append(out, indexJSON...)
	out = append(out, data.Bytes()...)
	summary.PackedBytes = len(out)
	return out, summary, nil
}

// WritePack packs appDir into the file out.
func WritePack(appDir, out string, options PackOptions) (PackSummary, error) {
	data, summary, err := BuildPack(appDir, options)
	if err != nil {
		return summary, err
	}
	return summary, os.WriteFile(out, data, 0o644)
}

func hasSlot(html []byte, at int, slot string) bool {
	return at >= 0 && at+len(slot) <= len(html) && string(html[at:at+len(slot)]) == slot
}
