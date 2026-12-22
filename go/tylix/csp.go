package tylix

// The Content-Security-Policy headers (CSP_MODE, CSP_POLICY, CSP_STRICT),
// as @tylix/core's http/csp.js builds them: the same header values byte
// for byte (contract/pages/README.md, "Content-Security-Policy").

import (
	"crypto/sha256"
	"encoding/base64"
	"sort"
	"strings"
)

// CSPStrict is CSP_STRICT: how the policy without 'unsafe-inline' scripts
// is sent.
type CSPStrict int

const (
	// CSPStrictEnforce (the default) enforces it in place of the policy.
	CSPStrictEnforce CSPStrict = iota
	// CSPStrictReport sends it as Content-Security-Policy-Report-Only next
	// to the enforced policy.
	CSPStrictReport
	// CSPStrictOff sends only the policy.
	CSPStrictOff
)

// cspNotReadyWarning is logged once when the pages predate the strict
// policy.
const cspNotReadyWarning = "The pages were built by Tylix 3.1 or earlier, so the strict Content-Security-Policy (CSP_STRICT=enforce) is only reported, not enforced. Run `tylix build` again to enforce it."

// effectiveCSPStrict is the CSP_STRICT a server uses: enforce only when
// the pages it serves were built for the strict policy (ready); for older
// pages, whose inline page script it would block, report.
func effectiveCSPStrict(strict CSPStrict, ready bool) CSPStrict {
	if strict == CSPStrictEnforce && !ready {
		return CSPStrictReport
	}
	return strict
}

// trustedTypes is added to the strict policy with CSP_TRUSTED_TYPES=true.
// The browser then refuses plain strings as markup and script URLs; only
// values from these policies pass (tylix is the page runtime's).
const trustedTypes = "require-trusted-types-for 'script'; trusted-types tylix default dompurify vue svelte-trusted-html angular angular#bundler goog#html"

// ScriptHash is a script-src source for one inline script:
// 'sha256-<base64>'.
func ScriptHash(code string) string {
	sum := sha256.Sum256([]byte(code))
	return "'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
}

// builtInScriptHashes are the inline scripts of the server's own pages:
// the status page (its theme script) and the maintenance page. Sorted.
func builtInScriptHashes() []string {
	theme := ""
	if _, rest, ok := strings.Cut(statusAfterTitle, "<script>"); ok {
		theme, _, _ = strings.Cut(rest, "</script>")
	}
	hashes := []string{ScriptHash(theme), ScriptHash(maintenanceLiveScript)}
	sort.Strings(hashes)
	return hashes
}

// StrictCSP is policy without 'unsafe-inline' in script-src: the hashes
// (sorted, once each) go right after 'self'. A policy without script-src
// gets one, from default-src.
func StrictCSP(policy string, hashes []string) string {
	seen := map[string]bool{}
	sorted := []string{}
	for _, h := range hashes {
		if !seen[h] {
			seen[h] = true
			sorted = append(sorted, h)
		}
	}
	sort.Strings(sorted)
	directives := []string{}
	for _, d := range strings.Split(policy, ";") {
		if d = strings.TrimSpace(d); d != "" {
			directives = append(directives, d)
		}
	}
	nameIs := func(d, name string) bool {
		f := strings.Fields(d)
		return len(f) > 0 && strings.EqualFold(f[0], name)
	}
	at := -1
	for i, d := range directives {
		if nameIs(d, "script-src") {
			at = i
			break
		}
	}
	var sources []string
	if at >= 0 {
		for _, s := range strings.Fields(directives[at])[1:] {
			if !strings.EqualFold(s, "'unsafe-inline'") {
				sources = append(sources, s)
			}
		}
	} else {
		sources = []string{"'self'"}
		for _, d := range directives {
			if nameIs(d, "default-src") {
				sources = strings.Fields(d)[1:]
				break
			}
		}
	}
	value := []string{"script-src"}
	for _, s := range sources {
		if s == "'self'" {
			value = append(value, "'self'")
			break
		}
	}
	value = append(value, sorted...)
	for _, s := range sources {
		if s != "'self'" {
			value = append(value, s)
		}
	}
	joined := strings.Join(value, " ")
	if at >= 0 {
		directives[at] = joined
	} else {
		i := min(1, len(directives))
		directives = append(directives[:i], append([]string{joined}, directives[i:]...)...)
	}
	return strings.Join(directives, "; ")
}

// cspHeaders are the CSP headers for every response; hashes are the
// inline scripts of the app's pages (the page bundle's
// manifest.csp.scriptHashes, a hosted frontend's scriptHashes) and ready is
// false when the pages predate them (effectiveCSPStrict). A custom
// CSP_POLICY is sent as it is. With CSP_MODE=report-only the strict policy
// is the reported one.
func cspHeaders(c ServerConfig, hashes []string, ready bool) [][2]string {
	if c.CSPMode == CSPOff {
		return nil
	}
	strictSetting := effectiveCSPStrict(c.CSPStrict, ready)
	if c.CSP != DefaultCSP || strictSetting == CSPStrictOff {
		name := "Content-Security-Policy-Report-Only"
		if c.CSPMode == CSPEnforce {
			name = "Content-Security-Policy"
		}
		return [][2]string{{name, c.CSP}}
	}
	strict := StrictCSP(c.CSP, append(builtInScriptHashes(), hashes...))
	if c.CSPTrustedTypes {
		strict += "; " + trustedTypes
	}
	switch {
	case c.CSPMode == CSPReportOnly:
		return [][2]string{{"Content-Security-Policy-Report-Only", strict}}
	case strictSetting == CSPStrictEnforce:
		return [][2]string{{"Content-Security-Policy", strict}}
	}
	return [][2]string{{"Content-Security-Policy", c.CSP}, {"Content-Security-Policy-Report-Only", strict}}
}
