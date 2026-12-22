package tylix

import "strings"

// Tone is the icon and colour of the built-in status page.
type Tone int

const (
	ToneError Tone = iota
	ToneSuccess
	ToneNotFound
)

func (t Tone) name() string {
	switch t {
	case ToneSuccess:
		return "success"
	case ToneNotFound:
		return "notfound"
	}
	return "error"
}

func (t Tone) icon() string {
	switch t {
	case ToneSuccess:
		return statusIconSuccess
	case ToneNotFound:
		return statusIconNotfound
	}
	return statusIconError
}

// StatusPage is the built-in page for a status a browser should see as a
// page: the document renderStatusPage in @tylix/core makes, byte for
// byte. It needs nothing from the app, so it works when the app is what
// broke.
type StatusPage struct {
	Title, Message string
	Tone           Tone
	Code           string
	RequestID      string
	// Actions are the buttons, label and href; the first is the primary
	// one.
	Actions [][2]string
	// Form is a button that posts, before the others (label and action):
	// for something opening the page must not do by itself.
	Form [2]string
}

// NewStatusPage is a page with one "Go home" button.
func NewStatusPage(title, message string) *StatusPage {
	return &StatusPage{Title: title, Message: message, Actions: [][2]string{{"Go home", "/"}}}
}

var escaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")

func esc(s string) string { return escaper.Replace(s) }

// Render is the page's HTML.
func (p *StatusPage) Render() string {
	var buttons strings.Builder
	if p.Form[0] != "" {
		buttons.WriteString(`<form method="post" action="` + esc(p.Form[1]) + `"><button class="btn btn-primary" style="font-family:inherit;cursor:pointer" type="submit">` + esc(p.Form[0]) + `</button></form>`)
	}
	for i, a := range p.Actions {
		primary := ""
		if i == 0 && p.Form[0] == "" {
			primary = " btn-primary"
		}
		buttons.WriteString(`<a class="btn` + primary + `" href="` + esc(a[1]) + `">` + esc(a[0]) + `</a>`)
	}
	code, reference := "", ""
	if p.Code != "" {
		code = `<p class="code">` + esc(p.Code) + `</p>`
	}
	if p.RequestID != "" {
		reference = `<p class="ref">Reference <code>` + esc(p.RequestID) + `</code></p>`
	}
	title := esc(p.Title)
	return statusHead + title + statusAfterTitle + p.Tone.name() + statusAfterTone + p.Tone.icon() + statusAfterIcon +
		code + statusAfterCode + title + statusAfterH1 + esc(p.Message) + statusAfterMessage + buttons.String() +
		statusAfterButtons + reference + statusEnd
}
