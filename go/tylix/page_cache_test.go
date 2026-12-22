package tylix

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPageCacheName(t *testing.T) {
	// The same values are in pageCache.test.js and page_cache.rs.
	got := pageCacheName("/posts/1?page=2", "http://a.test", "fr", []byte("<html></html>"), "")
	if got != "page:/posts/1?page=2:f81960f70b8d1edabd4613ab1b9bd915" {
		t.Fatal(got)
	}
	if n := len(pageCacheName("/"+strings.Repeat("a", 400), "", "", nil, "")); n >= 200 {
		t.Fatal(n)
	}
}

func TestMayCachePage(t *testing.T) {
	with := func(name, value string) bool {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set(name, value)
		return mayCachePage(r, "/")
	}
	if !with("Cookie", "theme=dark; tylix_access_token=") {
		t.Fatal("no login")
	}
	for _, h := range [][2]string{{"Cookie", "theme=dark; tylix_access_token=x"}, {"Cookie", "tylix_refresh_token=x"}, {"Authorization", "Bearer x"}} {
		if with(h[0], h[1]) {
			t.Fatal(h)
		}
	}
	if mayCachePage(httptest.NewRequest("POST", "/", nil), "/") || mayCachePage(httptest.NewRequest("GET", "/", nil), strings.Repeat("/", 513)) {
		t.Fatal("a POST and a long URL aren't cached")
	}
}

func TestVisitorLocale(t *testing.T) {
	doc := []byte("<!DOCTYPE html>\n<html lang=\"en\" data-tylix-locales=\"en fr pt-BR\">\n<head></head>")
	for _, c := range [][3]string{
		{"", "de;q=0.9, fr-CA;q=0.95, en;q=0.1", "fr"},
		{"en", "fr", "en"},
		{"", "pt", "pt-BR"},
		{"", "fr;q=0, *", "en"},
		{"<x>", "", "en"},
	} {
		if got := visitorLocale(doc, c[0], c[1]); got != c[2] {
			t.Errorf("%q: %s", c, got)
		}
	}
	prefixed := []byte(`<html data-tylix-locales="en fr" data-tylix-locale-prefix="all"><head></head>`)
	if visitorLocale(prefixed, "fr", "fr") != "" || visitorLocale([]byte("<html><head></head>"), "fr", "fr") != "" {
		t.Error("no locale to pick")
	}
}

func TestEncodedCopiesDropTheOldest(t *testing.T) {
	fresh := newEncodedCopies()
	big := make([]byte, encodedBytes/8)
	for i := 0; i < 8; i++ {
		fresh.keep(string(rune('a'+i)), big)
	}
	fresh.get("a")
	fresh.keep("z", big)
	if fresh.get("a") == nil || fresh.get("z") == nil || fresh.get("b") != nil || fresh.bytes != encodedBytes {
		t.Fatal(fresh.bytes)
	}
}
