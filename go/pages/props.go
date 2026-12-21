package pages

import (
	"strings"

	"go.tylix.dev/ordered"
)

// PropsSlot is the text at each page's props slot (Manifest.Slot).
const PropsSlot = "/*__TYLIX_PROPS__*/{}"

// SerializeProps is the props as they go into the slot: JSON.stringify
// (props), then every "<" becomes "\u003c". The slot sits in a
// <script type="application/json"> element, so no prop can end it or open a
// comment there. Checked against contract/pages/props.json. Props are an
// *ordered.Object (route params in route order; error pages' status, code,
// title, message, requestId, path), nil for {}.
func SerializeProps(props *ordered.Object) string {
	if props == nil {
		props = &ordered.Object{}
	}
	json, err := ordered.MarshalString(props)
	if err != nil {
		json = "{}"
	}
	return strings.ReplaceAll(json, "<", `\u003c`)
}
