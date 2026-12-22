package tylix

import (
	"strings"
	"testing"

	"go.tylix.dev/env"
)

func TestStrictCSPIsEnforcedByDefaultUnlessThePagesPredateIt(t *testing.T) {
	c := ServerConfig{CSPMode: CSPEnforce, CSP: DefaultCSP}
	if c.CSPStrict != CSPStrictEnforce {
		t.Fatal("enforce should be the default CSP_STRICT")
	}
	ready := cspHeaders(c, nil, true)
	if len(ready) != 1 || ready[0][0] != "Content-Security-Policy" || strings.Contains(ready[0][1], "'unsafe-inline' https://challenges") {
		t.Fatalf("ready pages: %v", ready)
	}
	old := cspHeaders(c, nil, false)
	if len(old) != 2 || old[0] != [2]string{"Content-Security-Policy", DefaultCSP} || old[1][0] != "Content-Security-Policy-Report-Only" {
		t.Fatalf("pages built by 3.1 or earlier: %v", old)
	}
	if effectiveCSPStrict(CSPStrictOff, false) != CSPStrictOff {
		t.Fatal("off stays off")
	}
}

func TestTrustedTypesResourcePolicyAndHSTS(t *testing.T) {
	from := func(vars map[string]string) ServerConfig { return ConfigFromEnv(env.FromMap(vars)) }
	c := from(nil)
	if c.CSPTrustedTypes || c.HSTS != "max-age=31536000" || c.ResourcePolicy != "same-origin" {
		t.Fatalf("defaults: %v %q %q", c.CSPTrustedTypes, c.HSTS, c.ResourcePolicy)
	}
	c = from(map[string]string{"CSP_MODE": "enforce", "CSP_TRUSTED_TYPES": "true", "HSTS_PRELOAD": "true", "CROSS_ORIGIN_RESOURCE_POLICY": "off"})
	if c.HSTS != "max-age=31536000; includeSubDomains; preload" || c.ResourcePolicy != "" {
		t.Fatalf("set: %q %q", c.HSTS, c.ResourcePolicy)
	}
	if h := cspHeaders(c, nil, true); len(h) != 1 || !strings.HasSuffix(h[0][1], "; "+trustedTypes) {
		t.Fatalf("Trusted Types: %v", h)
	}
}
