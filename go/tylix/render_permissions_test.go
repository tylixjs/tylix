package tylix

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"testing"
)

func TestRenderPermissionSettings(t *testing.T) {
	for text, want := range map[string][2]int{"v22.23.4\n": {22, 23}, "1.3.2\n": {0, 0}, "": {0, 0}} {
		if major, minor := parseNodeVersion(text); major != want[0] || minor != want[1] {
			t.Errorf("version of %q: %d.%d", text, major, minor)
		}
	}
	settings := func(off, read string) renderPermissions {
		return newRenderPermissions(func(k string) string {
			if k == "TYLIX_RENDER_PERMISSIONS" {
				return off
			}
			return read
		})
	}
	if !settings("Off", "").off || settings("on", "").off {
		t.Error("TYLIX_RENDER_PERMISSIONS")
	}
	if got := settings("", " content, ,/srv/x").allowRead; !reflect.DeepEqual(got, []string{"content", "/srv/x"}) {
		t.Errorf("TYLIX_RENDER_ALLOW_READ: %q", got)
	}
	if args := settings("off", "").args("node", "/", "/x.js", ""); args != nil {
		t.Errorf("off: %q", args)
	}
}

// What a worker of a workspace app reads: its page code, node_modules, the
// linked packages it uses, and no other app of the workspace.
func TestReadableByWorker(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("makes links")
	}
	root := realPath(t.TempDir())
	pack := func(dir, json string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, dir, "package.json"), []byte(json), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	pack("ws", `{"name":"ws"}`)
	pack("ws/apps/web", `{"name":"web","dependencies":{"ui":"*","left":"*"}}`)
	pack("ws/apps/api", `{"name":"api"}`)
	pack("ws/apps/web/dist/server", `{"type":"module"}`)
	pack("ws/node_modules/left", `{"name":"left"}`)
	pack("ws/ui", `{"name":"ui","dependencies":{"theme":"*"},"devDependencies":{"api":"*"}}`)
	pack("theme", `{"name":"theme","peerDependencies":{"web":"*"}}`)
	pack("cli", `{"name":"@tylix/cli"}`)
	pack("cli/node_modules/x", `{"name":"x"}`)
	for name, target := range map[string]string{"ui": "ws/ui", "theme": "theme", "web": "ws/apps/web", "api": "ws/apps/api"} {
		if err := os.Symlink(filepath.Join(root, target), filepath.Join(root, "ws/node_modules", name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct {
		script, entry string
		want          []string
	}{
		{"cli/src/worker.js", "ws/apps/web/dist/server/entry-server.js", []string{"cli", "cli/node_modules", "theme", "ws/apps/web/dist/server", "ws/node_modules", "ws/ui"}},
		{"cli/src/worker.js", "", []string{"cli", "cli/node_modules"}},
		// A script of the app's own: that file, not the app.
		{"ws/apps/web/worker.js", "", []string{"theme", "ws/apps/web/worker.js", "ws/node_modules", "ws/ui"}},
	} {
		entry := c.entry
		if entry != "" {
			entry = filepath.Join(root, entry)
		}
		var got []string
		for _, path := range readableByWorker(filepath.Join(root, "ws/apps/web"), filepath.Join(root, c.script), entry) {
			if rel, ok := strings.CutPrefix(path, root+"/"); ok {
				got = append(got, rel)
			}
		}
		sort.Strings(got)
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s %s:\n got %q\nwant %q", c.script, c.entry, got, c.want)
		}
	}
}
