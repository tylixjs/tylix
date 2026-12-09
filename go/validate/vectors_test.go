package validate

import (
	"os"
	"regexp"
	"testing"

	"github.com/tylixjs/tylix/go/ordered"
)

// contract/validation/vectors.json: every schema and input there must give
// what @tylix/shared/validation gave (the data, or the same message per
// field). Written by node scripts/validation-vectors.mjs.
func TestVectors(t *testing.T) {
	raw, err := os.ReadFile("../../contract/validation/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	file, err := ordered.DecodeObject(raw)
	if err != nil {
		t.Fatal(err)
	}
	casesValue, _ := file.Get("cases")
	cases := casesValue.([]any)
	failures := 0
	for i, c := range cases {
		tc := c.(*ordered.Object)
		schemaValue, _ := tc.Get("schema")
		var schema Schema
		for _, f := range schemaValue.(*ordered.Object).Fields() {
			var rules []Rule
			for _, spec := range f.Value.([]any) {
				rules = append(rules, ruleOf(t, spec.(*ordered.Object)))
			}
			schema = append(schema, Field{f.Key, rules})
		}
		input, _ := tc.Get("input")
		data, errs := Validate(input, schema)
		var got *ordered.Object
		if errs != nil {
			got = ordered.New("errors", errs)
		} else {
			got = ordered.New("data", data)
		}
		want := &ordered.Object{}
		for _, key := range []string{"data", "errors"} {
			if v, ok := tc.Get(key); ok {
				want.Set(key, v)
			}
		}
		g, _ := ordered.MarshalString(got)
		w, _ := ordered.MarshalString(want)
		if g != w {
			failures++
			if failures <= 20 {
				s, _ := ordered.MarshalString(tc)
				t.Errorf("case %d: %s\n got  %s", i, s, g)
			}
		}
	}
	if failures > 0 {
		t.Errorf("%d of %d cases differ", failures, len(cases))
	}
	t.Logf("%d cases", len(cases))
}

func ruleOf(t *testing.T, spec *ordered.Object) Rule {
	name, _ := spec.String("rule")
	arg, _ := spec.Get("arg")
	n, _ := number(arg)
	var r Rule
	switch name {
	case "required":
		r = Required
	case "nullable":
		r = Nullable
	case "isString":
		r = IsString
	case "isBoolean":
		r = IsBoolean
	case "isInteger":
		r = IsInteger
	case "isNumber":
		r = IsNumber
	case "isArray":
		r = IsArray
	case "isEmail":
		r = IsEmail
	case "isUrl":
		r = IsURL
	case "isDate":
		r = IsDate
	case "minLength":
		r = MinLength(n)
	case "maxLength":
		r = MaxLength(n)
	case "min":
		r = Min(n)
	case "max":
		r = Max(n)
	case "oneOf":
		r = OneOf(arg.([]any))
	case "matches":
		r = Matches(regexp.MustCompile(arg.(string)))
	case "confirmed":
		other, _ := arg.(string)
		r = Confirmed(other)
	default:
		t.Fatalf("unknown rule %s", name)
	}
	if m, ok := spec.String("message"); ok {
		r = r.Message(m)
	}
	return r
}
