package pages

import (
	"go.tylix.dev/ordered"
	"go.tylix.dev/permissions"
	"go.tylix.dev/router"
)

// The server's check of a page's `permissions` block on client navigation
// (contract/pages/guards.md). A navigation fetch (X-Tylix-Navigation) for
// a page with a `permissions` block, in an app with roles and permissions,
// is checked against the visitor's GET /api/me before the page is sent:
//   - not signed in (/api/me answers 401): 401
//     { error, guard: "login", redirect: "/login?next=…" }
//   - signed in without every permission: 403
//     { error, guard: "forbidden", required: [...] }
//   - the check itself failed: 500 { error }
// The `access` snapshot /api/me carries is checked by the rules the
// browser uses (can()), so both always agree.

// LoginPath is where a visitor who isn't signed in is sent.
const LoginPath = "/login"

// SessionState is what /api/me answered, as the guard reads it.
type SessionState int

const (
	// SessionUser: 200 with the user (and its access).
	SessionUser SessionState = iota
	// SessionSignedOut: 401, not signed in or the access token expired.
	SessionSignedOut
	// SessionUnknown: anything else; the check can't be made.
	SessionUnknown
)

// GuardCheck is the guard's verdict for a page's required permissions:
// ok is true to send the page, else status and body are the answer.
// user is the /api/me body for SessionUser.
func GuardCheck(state SessionState, user *ordered.Object, required []string, url string) (status int, body *ordered.Object, ok bool) {
	if len(required) == 0 {
		return 0, nil, true
	}
	switch state {
	case SessionSignedOut:
		return 401, ordered.New("error", "Not authenticated.", "guard", "login", "redirect", LoginPath+"?next="+router.EncodeURIComponent(url)), false
	case SessionUnknown:
		return 500, ordered.New("error", "Couldn't check your access."), false
	}
	var access *ordered.Object
	if user != nil {
		if a, found := user.Get("access"); found {
			access, _ = a.(*ordered.Object)
		}
	}
	for _, p := range required {
		if !AccessAllows(access, p) {
			list := make([]any, len(required))
			for i, r := range required {
				list[i] = r
			}
			return 403, ordered.New("error", "You don't have access to this page.", "guard", "forbidden", "required", list), false
		}
	}
	return 0, nil, true
}

// AccessAllows reports whether an access snapshot allows permission: a
// super admin always, a denied grant never, else any permission grant
// that covers it.
func AccessAllows(access *ordered.Object, permission string) bool {
	if access == nil {
		return false
	}
	if v, ok := access.Get("superAdmin"); ok && v == true {
		return true
	}
	grants := func(key string) []string {
		v, _ := access.Get(key)
		list, _ := v.([]any)
		out := make([]string, 0, len(list))
		for _, item := range list {
			if s, ok := item.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	for _, d := range grants("denied") {
		if permissions.Matches(d, permission) {
			return false
		}
	}
	for _, p := range grants("permissions") {
		if permissions.Matches(p, permission) {
			return true
		}
	}
	return false
}
