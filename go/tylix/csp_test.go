package tylix

import (
	"strings"
	"testing"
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
