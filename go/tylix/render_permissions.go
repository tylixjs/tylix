package tylix

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// renderPermissions is what a render worker may touch. Node's permission
// model starts it without writes, child processes, worker threads and native
// addons, and with reads limited to the page code and the packages it runs:
// a hole in a page or in one of its packages can't read .env, storage/ or
// the database (contract/frontend/render.md, "Permissions").
type renderPermissions struct {
	off       bool     // TYLIX_RENDER_PERMISSIONS=off
	allowRead []string // TYLIX_RENDER_ALLOW_READ, relative to the app folder
}

func newRenderPermissions(get func(string) string) renderPermissions {
	var p renderPermissions
	switch strings.ToLower(strings.TrimSpace(get("TYLIX_RENDER_PERMISSIONS"))) {
	case "off", "false", "0":
		p.off = true
	}
	for _, path := range strings.Split(get("TYLIX_RENDER_ALLOW_READ"), ",") {
		if path = strings.TrimSpace(path); path != "" {
			p.allowRead = append(p.allowRead, path)
		}
	}
	return p
}

// args are Node's arguments before the script. entry is the page code's file
// ("" for .tyx pages: their worker reads nothing from the app).
func (p renderPermissions) args(node, app, script, entry string) []string {
	if p.off {
		return nil
	}
	major, minor := nodeVersion(node)
	if major < 22 || major == 22 && minor < 13 {
		return nil
	}
	args := []string{"--permission"}
	// Node 25 limits the network too; Node 22 doesn't know the flag.
	if major >= 25 {
		args = append(args, "--allow-net")
	}
	paths := readableByWorker(realPath(app), script, entry)
	for _, extra := range p.allowRead {
		if extra == "*" {
			paths = append(paths, extra)
			continue
		}
		path := extra
		if !filepath.IsAbs(path) {
			path = filepath.Join(app, path)
			if abs, err := filepath.Abs(path); err == nil {
				path = abs
			}
		}
		paths = append(paths, realPath(path), path)
	}
	for _, path := range paths {
		args = append(args, "--allow-fs-read="+path)
	}
	return args
}

// realPath is path with its links resolved, or as it is when it doesn't
// exist.
func realPath(path string) string {
	if abs, err := filepath.Abs(path); err == nil {
		path = abs
	}
	if found, err := filepath.EvalSymlinks(path); err == nil {
		return found
	}
	return path
}

var nodeVersions sync.Map // command -> [2]int

// nodeVersion is `node --version`, asked once per command. 0, 0 when it
// can't be started (starting the worker reports that) or isn't Node.
func nodeVersion(node string) (major, minor int) {
	if known, ok := nodeVersions.Load(node); ok {
		v := known.([2]int)
		return v[0], v[1]
	}
	out, err := exec.Command(node, "--version").Output()
	if err != nil {
		return 0, 0
	}
	major, minor = parseNodeVersion(string(out))
	nodeVersions.Store(node, [2]int{major, minor})
	return major, minor
}

func parseNodeVersion(text string) (major, minor int) {
	text, ok := strings.CutPrefix(strings.TrimSpace(text), "v")
	if !ok {
		return 0, 0
	}
	parts := strings.Split(text, ".")
	major, _ = strconv.Atoi(parts[0])
	if len(parts) > 1 {
		minor, _ = strconv.Atoi(parts[1])
	}
	return major, minor
}

// readable collects the files and folders a worker reads: the page code's
// folder, the package the worker script is in, every node_modules Node looks
// in from those, and the real folders of linked packages (npm workspaces,
// `npm link`, pnpm's global store) the app or the worker depends on. A link
// to a package that isn't a dependency (another app of the workspace) isn't
// followed.
type readable struct {
	app   string
	paths []string
	seen  map[string]bool
	queue []packageUse
}

type packageUse struct {
	from  string
	names []string
}

type packageJSON struct {
	Name     string                     `json:"name"`
	Deps     map[string]json.RawMessage `json:"dependencies"`
	Optional map[string]json.RawMessage `json:"optionalDependencies"`
	Peer     map[string]json.RawMessage `json:"peerDependencies"`
	Dev      map[string]json.RawMessage `json:"devDependencies"`
}

func (p *packageJSON) names(dev bool) []string {
	fields := []map[string]json.RawMessage{p.Deps, p.Optional, p.Peer}
	// A bundler leaves an app's devDependencies as imports too.
	if dev {
		fields = append(fields, p.Dev)
	}
	var names []string
	for _, field := range fields {
		for name := range field {
			names = append(names, name)
		}
	}
	return names
}

func readableByWorker(app, script, entry string) []string {
	r := &readable{app: app, seen: map[string]bool{}}
	if entry != "" {
		folder := filepath.Dir(entry)
		r.add(folder)
		r.modules(folder)
		if dir, pkg := packageOf(folder); pkg != nil {
			r.queue = append(r.queue, packageUse{dir, pkg.names(true)})
		}
	}
	folder := filepath.Dir(script)
	if dir, pkg := packageOf(folder); pkg != nil && !inFolder(app, dir) {
		r.pack(dir, pkg)
	} else {
		// Not the whole app when the script is its own, but its packages.
		if inFolder(app, folder) {
			r.add(script)
		} else {
			r.add(folder)
		}
		r.modules(folder)
		if pkg != nil {
			r.queue = append(r.queue, packageUse{dir, pkg.names(true)})
		}
	}
	for len(r.queue) > 0 {
		use := r.queue[len(r.queue)-1]
		r.queue = r.queue[:len(r.queue)-1]
		for _, name := range use.names {
			r.dependency(use.from, name)
		}
	}
	return r.paths
}

func (r *readable) add(path string) {
	if !r.seen[path] {
		r.seen[path] = true
		r.paths = append(r.paths, path)
	}
}

// modules adds the node_modules folders Node looks in from folder. One that
// is a link itself (shared between releases) counts under both names.
func (r *readable) modules(folder string) {
	for _, dir := range foldersUp(folder) {
		if found := filepath.Join(dir, "node_modules"); isFolder(found) {
			r.add(found)
			r.add(realPath(found))
		}
	}
}

func (r *readable) pack(dir string, pkg *packageJSON) {
	r.add(dir)
	r.modules(dir)
	r.queue = append(r.queue, packageUse{dir, pkg.names(false)})
}

func (r *readable) dependency(from, name string) {
	for _, dir := range foldersUp(from) {
		link := filepath.Join(dir, "node_modules", filepath.FromSlash(name))
		if !isFolder(link) {
			continue
		}
		found := realPath(link)
		// Around the app, or inside a folder that is readable already.
		if inFolder(r.app, found) {
			return
		}
		for _, path := range r.paths {
			if inFolder(found, path) {
				return
			}
		}
		pkg := readPackage(found)
		if pkg == nil {
			pkg = &packageJSON{}
		}
		r.pack(found, pkg)
		return
	}
}

// packageOf is the nearest folder up with a package.json that names a
// package (one without a name only sets the module type of a folder).
func packageOf(folder string) (string, *packageJSON) {
	for _, dir := range foldersUp(folder) {
		if pkg := readPackage(dir); pkg != nil && pkg.Name != "" {
			return dir, pkg
		}
	}
	return "", nil
}

func readPackage(folder string) *packageJSON {
	data, err := os.ReadFile(filepath.Join(folder, "package.json"))
	if err != nil {
		return nil
	}
	var pkg packageJSON
	if json.Unmarshal(data, &pkg) != nil {
		return nil
	}
	return &pkg
}

// foldersUp is folder and every folder above it.
func foldersUp(folder string) []string {
	folders := []string{folder}
	for {
		parent := filepath.Dir(folder)
		if parent == folder {
			return folders
		}
		folder = parent
		folders = append(folders, folder)
	}
}

// inFolder reports whether path is folder or inside it.
func inFolder(path, folder string) bool {
	rel, err := filepath.Rel(folder, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func isFolder(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}
