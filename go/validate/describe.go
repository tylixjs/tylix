package validate

import (
	"strings"

	"go.tylix.dev/ordered"
)

// Describe is the schema's rules as JSON, the form every backend prints
// for a route's body (contract/describe, a route's "validation"), so a
// .tyx form can take its fields from the route
// (form signup from POST /api/signup):
//
//	[{"field": "email", "rules": [{"rule": "required"}, {"rule": "isEmail"}]}]
//
// "message" is there only when the rule has its own. Rules that only run
// on the server (Func, Unique) are left out: the server still checks
// them, and its 422 shows on the field. A pattern's leading (?i) (or s,
// m) becomes its "flags".
func Describe(schema Schema) []any {
	fields := []any{}
	for _, field := range schema {
		rules := []any{}
		for _, r := range field.Rules {
			entry := describeRule(r)
			if entry == nil {
				continue
			}
			if r.message != "" {
				entry.Set("message", r.message)
			}
			rules = append(rules, entry)
		}
		fields = append(fields, ordered.New("field", field.Name, "rules", rules))
	}
	return fields
}

var ruleNames = map[kind]string{
	kRequired: "required", kNullable: "nullable", kString: "isString", kBoolean: "isBoolean",
	kInteger: "isInteger", kNumber: "isNumber", kArray: "isArray", kEmail: "isEmail",
	kURL: "isUrl", kDate: "isDate", kMinLength: "minLength", kMaxLength: "maxLength",
	kMin: "min", kMax: "max", kOneOf: "oneOf", kMatches: "matches", kConfirmed: "confirmed",
}

func describeRule(r Rule) *ordered.Object {
	name, ok := ruleNames[r.kind]
	if !ok {
		return nil
	}
	entry := ordered.New("rule", name)
	switch r.kind {
	case kMinLength, kMaxLength, kMin, kMax:
		entry.Set("value", r.n)
	case kOneOf:
		values := r.values
		if values == nil {
			values = []any{}
		}
		entry.Set("value", values)
	case kMatches:
		if r.re == nil {
			return nil
		}
		source, flags := splitFlags(r.re.String())
		entry.Set("value", source)
		if flags != "" {
			entry.Set("flags", flags)
		}
	case kConfirmed:
		if r.other != "" {
			entry.Set("value", r.other)
		}
	}
	return entry
}

// "(?i)^[a-z]+$" -> "^[a-z]+$", "i": JavaScript takes the flags apart
// from the pattern.
func splitFlags(source string) (string, string) {
	rest, ok := strings.CutPrefix(source, "(?")
	if !ok {
		return source, ""
	}
	end := strings.IndexByte(rest, ')')
	if end <= 0 {
		return source, ""
	}
	flags := rest[:end]
	if strings.Trim(flags, "ism") != "" {
		return source, ""
	}
	return rest[end+1:], flags
}
