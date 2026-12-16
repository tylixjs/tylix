package validate

import (
	"encoding/json"
	"regexp"
	"testing"
)

func TestDescribeAsEveryBackendDoes(t *testing.T) {
	schema := Schema{
		{"password", []Rule{Required, MinLength(8), Confirmed("", "Type it twice.")}},
		{"code", []Rule{Matches(regexp.MustCompile(`(?i)^[a-z]+$`))}},
		{"role", []Rule{OneOf([]any{"admin", 2}), Max(1.5)}},
		{"email", []Rule{Unique("users", ""), Func(func(any, any, string) string { return "" }), IsEmail.Message("Not an email.")}},
	}
	got, err := json.Marshal(Describe(schema))
	if err != nil {
		t.Fatal(err)
	}
	want := `[{"field":"password","rules":[{"rule":"required"},{"rule":"minLength","value":8},{"rule":"confirmed","message":"Type it twice."}]},` +
		`{"field":"code","rules":[{"rule":"matches","value":"^[a-z]+$","flags":"i"}]},` +
		`{"field":"role","rules":[{"rule":"oneOf","value":["admin",2]},{"rule":"max","value":1.5}]},` +
		`{"field":"email","rules":[{"rule":"isEmail","message":"Not an email."}]}]`
	if string(got) != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}
