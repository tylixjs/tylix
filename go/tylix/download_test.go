package tylix

import "testing"

// The expected header is what res.download() in Node sends for this name.
func TestDownloadHeadersLikeNode(t *testing.T) {
	r := Download([]byte("%PDF"), "Facture n°1 \"été\" 😀.pdf")
	if r.ContentType != "application/pdf" || r.Header.Get("Content-Length") != "4" || r.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("%+v", r)
	}
	want := `attachment; filename="Facture n_1 __t__ __.pdf"; filename*=UTF-8''Facture%20n%C2%B01%20_%C3%A9t%C3%A9_%20%F0%9F%98%80.pdf`
	if got := r.Header.Get("Content-Disposition"); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	if r := Download(nil, "orders.XLSX", DownloadOptions{Inline: true}); r.ContentType != "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" || r.Header.Get("Content-Disposition")[:6] != "inline" {
		t.Errorf("%+v", r)
	}
	if r := Download([]byte("x"), "notes"); r.ContentType != "application/octet-stream" {
		t.Error(r.ContentType)
	}
}
