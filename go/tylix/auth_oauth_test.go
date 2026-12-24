package tylix

import "testing"

func TestRedirectPathsStayOnSite(t *testing.T) {
	for in, want := range map[string]string{
		"/dashboard?x=1#y": "/dashboard?x=1#y",
		"/a/../b c":        "/b%20c",
		"/a/../b//c":       "/b//c",
	} {
		if got := safeRedirectPath(in, "/home"); got != want {
			t.Errorf("safeRedirectPath(%q) = %q, want %q", in, got, want)
		}
	}
	for _, bad := range []string{
		"", "evil", "https://evil.example", "//evil.example", `/\evil.example`, "javascript:alert(1)", "/\nx",
		"/..//evil.example", "/.//evil.example", "/a/..//evil.example", "/%2e%2e//evil.example", `/.\/evil.example`, `/..\\evil.example`,
	} {
		if got := safeRedirectPath(bad, "/home"); got != "/home" {
			t.Errorf("safeRedirectPath(%q) = %q", bad, got)
		}
	}
}
