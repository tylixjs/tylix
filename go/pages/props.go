package pages

import (
	"strings"

	"github.com/tylixjs/tylix/go/ordered"
)

// PropsSlot is the text at each page's props slot (Manifest.Slot).
const PropsSlot = "/*__TYLIX_PROPS__*/{}"

// SerializeProps is the props as they go into the slot: JSON.stringify
// (props), then every "</script" (any case) becomes "<\/script" and every
// "<!--" becomes "<\!--", so a prop can't end the inline script. Checked
// against contract/pages/props.json. Props are an *ordered.Object (route
// params in route order; error pages' status, code, title, message,
// requestId, path), nil for {}.
func SerializeProps(props *ordered.Object) string {
	if props == nil {
		props = &ordered.Object{}
	}
	json, err := ordered.MarshalString(props)
	if err != nil {
		json = "{}"
	}
	return escapeInlineScript(json)
}

func escapeInlineScript(code string) string {
	if !strings.Contains(code, "<") {
		return code
	}
	var out strings.Builder
	last := 0
	for i := 0; i < len(code); {
		if code[i] == '<' {
			rest := code[i+1:]
			if len(rest) >= 7 && rest[0] == '/' && strings.EqualFold(rest[1:7], "script") {
				out.WriteString(code[last:i])
				out.WriteString(`<\/`)
				last = i + 2 // keep "script" in its own case
				i += 8
				continue
			}
			if strings.HasPrefix(rest, "!--") {
				out.WriteString(code[last:i])
				out.WriteString(`<\!--`)
				last = i + 4
				i += 4
				continue
			}
		}
		i++
	}
	out.WriteString(code[last:])
	return out.String()
}
