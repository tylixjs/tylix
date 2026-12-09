package tylix

import "net/http"

// Reply is a response a handler builds itself, for what isn't JSON: no
// content (204), a redirect, a page. Return it as the handler's value;
// headers set with Ctx.Header (cookies) are added to it.
type Reply struct {
	Status int
	// ContentType is sent when there is a Body.
	ContentType string
	Body        []byte
	Header      http.Header
}

// NoContent is an empty 204 (res.status(204).send()).
func NoContent() *Reply { return &Reply{Status: http.StatusNoContent} }

// Redirect is a redirect to location that is never cached (status 302 or
// 303, 307, 308), with an empty body.
func Redirect(status int, location string) *Reply {
	h := http.Header{}
	h.Set("Location", location)
	h.Set("Cache-Control", "no-store")
	return &Reply{Status: status, Header: h}
}

// HTML is a page.
func HTML(status int, page string) *Reply {
	return &Reply{Status: status, ContentType: "text/html", Body: []byte(page)}
}

func (r *Reply) response() *response {
	res := &response{status: r.Status, header: http.Header{}, body: r.Body}
	if res.status == 0 {
		res.status = 200
	}
	for k, v := range r.Header {
		res.header[k] = append([]string(nil), v...)
	}
	if r.Body != nil && r.ContentType != "" {
		res.header.Set("Content-Type", r.ContentType)
	}
	return res
}
