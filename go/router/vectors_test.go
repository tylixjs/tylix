package router_test

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"

	"go.tylix.dev/internal/routerconformance"
)

// Every answer in contract/router/vectors.json.
func TestVectors(t *testing.T) {
	data, err := os.ReadFile("../../contract/router/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	got, err := routerconformance.Answers(data)
	if err != nil {
		t.Fatal(err)
	}
	v, _ := routerconformance.Read(data)
	want := routerconformance.Expected(v)
	// Through JSON, so numbers and nils compare the same way on both sides.
	norm := func(x any) any {
		b, _ := json.Marshal(x)
		var out any
		_ = json.Unmarshal(b, &out)
		return out
	}
	for module, cases := range want {
		g := norm(got[module]).([]any)
		for i, w := range norm(cases).([]any) {
			if i >= len(g) || !reflect.DeepEqual(g[i], w) {
				gi := any(nil)
				if i < len(g) {
					gi = g[i]
				}
				t.Errorf("%s[%d]\n  got  %v\n  want %v", module, i, gi, w)
			}
		}
	}
}
