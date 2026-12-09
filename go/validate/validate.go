// Package validate checks request data as @tylix/shared/validation does:
// the same rules, the same messages, the same
// 422 { "errors": { field: [message] } }, so a form shows the same errors
// whichever backend checks it (contract/validation/vectors.json).
//
// Rules are values; those with a setting are functions:
//
//	data, errs := validate.Validate(body, validate.Schema{
//		{"title", []validate.Rule{validate.Required, validate.IsString, validate.MaxLength(200)}},
//		{"status", []validate.Rule{validate.OneOf([]any{"draft", "published"})}},
//		{"address.city", []validate.Rule{validate.IsString}}, // nested by dot path
//	})
//
// A typed body (tylix.PostJSON) gets its schema from struct tags; see
// SchemaOf.
package validate

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/tylixjs/tylix/go/ordered"
)

type kind int

const (
	kRequired kind = iota
	kNullable
	kString
	kBoolean
	kInteger
	kNumber
	kArray
	kEmail
	kURL
	kDate
	kMinLength
	kMaxLength
	kMin
	kMax
	kOneOf
	kMatches
	kConfirmed
	kCustom
	kUnique
)

// Rule is one rule, with its message (Message replaces it).
type Rule struct {
	kind    kind
	n       float64
	values  []any
	re      *regexp.Regexp
	other   string
	message string
	custom  func(value any, data any, field string) string
	table   string // unique
	column  string // unique: "" is the field's own name
	ignore  string // unique: the field or route parameter holding the id to skip
}

// The plain rules.
var (
	// Required fails for a missing value, null, "" and [].
	Required = Rule{kind: kRequired}
	// Nullable lets the value be null: its other rules are skipped and
	// null is kept.
	Nullable  = Rule{kind: kNullable}
	IsString  = Rule{kind: kString}
	IsBoolean = Rule{kind: kBoolean}
	// IsInteger is Number.isInteger.
	IsInteger = Rule{kind: kInteger}
	// IsNumber is a finite number.
	IsNumber = Rule{kind: kNumber}
	IsArray  = Rule{kind: kArray}
	IsEmail  = Rule{kind: kEmail}
	// IsURL is an http(s) URL as the browser's URL parser reads it.
	IsURL = Rule{kind: kURL}
	// IsDate is a date or date-time (2026-11-13, 2026-11-13T09:30:00Z)
	// that exists in the calendar.
	IsDate = Rule{kind: kDate}
)

func msg(r Rule, message []string) Rule {
	if len(message) > 0 {
		r.message = message[0]
	}
	return r
}

// MinLength: at least n characters (UTF-16 units, as JavaScript counts
// them) or n items.
func MinLength(n float64, message ...string) Rule { return msg(Rule{kind: kMinLength, n: n}, message) }

// MaxLength: at most n characters or items.
func MaxLength(n float64, message ...string) Rule { return msg(Rule{kind: kMaxLength, n: n}, message) }

// Min: a number of at least n.
func Min(n float64, message ...string) Rule { return msg(Rule{kind: kMin, n: n}, message) }

// Max: a number of at most n.
func Max(n float64, message ...string) Rule { return msg(Rule{kind: kMax, n: n}, message) }

// OneOf: one of these values (strings, numbers, booleans).
func OneOf(values []any, message ...string) Rule {
	return msg(Rule{kind: kOneOf, values: append([]any(nil), values...)}, message)
}

// Matches: a string the pattern matches.
func Matches(pattern *regexp.Regexp, message ...string) Rule {
	return msg(Rule{kind: kMatches, re: pattern}, message)
}

// Confirmed: equal to another field, by default <field>_confirmation.
func Confirmed(otherField string, message ...string) Rule {
	return msg(Rule{kind: kConfirmed, other: otherField}, message)
}

// Func is a rule of your own: check returns a message, or "" when the
// value passes. Like the built-in rules other than Required, it runs only
// when the value is there (optional fields skip it when blank).
func Func(check func(value any, data any, field string) string) Rule {
	return Rule{kind: kCustom, custom: check}
}

// Unique: no row of table has this value in column ("" is the field's
// name), as unique(Model, column) in Node. It needs a database: run it
// with ValidateIn (typed routes do).
func Unique(table, column string, message ...string) Rule {
	return msg(Rule{kind: kUnique, table: table, column: column}, message)
}

// Ignoring skips the row whose id is in this body field or, when the
// body hasn't it, this route parameter: the row being updated
// (unique(Model, column, { ignore })).
func (r Rule) Ignoring(field string) Rule {
	r.ignore = field
	return r
}

// Env is what database rules need. Taken reports whether a row of table
// other than the one whose id is ignore (nil: none) has value in column.
// Param, which may be nil, reads a route parameter.
type Env struct {
	Context context.Context
	Taken   func(ctx context.Context, table, column string, value, ignore any) (bool, error)
	Param   func(name string) (string, bool)
}

// Message replaces the rule's message (withMessage).
func (r Rule) Message(message string) Rule {
	r.message = message
	return r
}

// Field is one field's rules.
type Field struct {
	Name  string
	Rules []Rule
}

// Schema is the fields to check, in order.
type Schema []Field

func missing(v any, present bool) bool { return !present || v == nil }

// number reads a JSON number (json.Number, float64, ints).
func number(v any) (float64, bool) {
	switch n := v.(type) {
	case json.Number:
		f, err := strconv.ParseFloat(string(n), 64)
		if err != nil {
			// Out of range: JSON.parse gives ±Infinity.
			if ne, ok := err.(*strconv.NumError); ok && ne.Err == strconv.ErrRange {
				return f, true
			}
			return 0, false
		}
		return f, true
	case float64:
		return n, true
	case float32:
		return float64(n), true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case int32:
		return float64(n), true
	}
	return 0, false
}

func lengthOf(v any) (int, bool) {
	switch t := v.(type) {
	case string:
		return len(utf16.Encode([]rune(t))), true
	case []any:
		return len(t), true
	}
	return 0, false
}

var email = regexp.MustCompile(`^[^\s@]+@[^\s@]+\.[^\s@]+$`)

// The shared rule's pattern, with each part captured: hour, minute,
// second, fraction, offset hour and minute.
var isoDate = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(?:Z|[+-](\d{2}):?(\d{2}))?)?$`)

// validDate is what the shared rule accepts: its pattern, a day that
// exists in the calendar, and a time and offset Date.parse takes (hours
// 0-23 or exactly 24:00, minutes and seconds 0-59, offsets up to 23:59).
func validDate(s string) bool {
	m := isoDate.FindStringSubmatchIndex(s)
	if m == nil {
		return false
	}
	y, _ := strconv.Atoi(s[0:4])
	mo, _ := strconv.Atoi(s[5:7])
	d, _ := strconv.Atoi(s[8:10])
	leap := y%4 == 0 && (y%100 != 0 || y%400 == 0)
	days := []int{31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
	if leap {
		days[1] = 29
	}
	if mo < 1 || mo > 12 || d < 1 || d > days[mo-1] {
		return false
	}
	part := func(i int) (int, bool) {
		if m[2*i] < 0 {
			return 0, false
		}
		n, err := strconv.Atoi(s[m[2*i]:m[2*i+1]])
		if err != nil {
			return math.MaxInt, true
		}
		return n, true
	}
	hour, _ := part(1)
	minute, _ := part(2)
	second, _ := part(3)
	zeroFraction := m[8] < 0 || strings.Trim(s[m[8]+1:m[9]], "0") == ""
	endOfDay := hour == 24 && minute == 0 && second == 0 && zeroFraction
	if (hour >= 24 && !endOfDay) || minute >= 60 || second >= 60 {
		return false
	}
	if h, ok := part(5); ok && h >= 24 {
		return false
	}
	if mm, ok := part(6); ok && mm >= 60 {
		return false
	}
	return true
}

// validURL is an http(s) URL the WHATWG URL parser accepts: the scheme,
// then a host that isn't empty (slashes before it may be missing or
// doubled, as the parser allows for special schemes), an optional port.
func validURL(s string) bool {
	s = strings.TrimFunc(s, func(r rune) bool { return r <= ' ' })
	scheme, rest, ok := strings.Cut(s, ":")
	if !ok {
		return false
	}
	scheme = strings.ToLower(scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	rest = strings.TrimLeft(rest, `/\`)
	end := strings.IndexAny(rest, `/?#\`)
	if end < 0 {
		end = len(rest)
	}
	authority := rest[:end]
	if at := strings.LastIndex(authority, "@"); at >= 0 {
		authority = authority[at+1:]
	}
	host, port := authority, ""
	if strings.HasPrefix(host, "[") {
		close := strings.Index(host, "]")
		if close < 0 {
			return false
		}
		host, port = host[:close+1], strings.TrimPrefix(host[close+1:], ":")
	} else if i := strings.LastIndex(host, ":"); i >= 0 {
		host, port = host[:i], host[i+1:]
	}
	if host == "" || strings.ContainsAny(host, " <>^|%\t\n\r") && !strings.HasPrefix(host, "[") {
		return false
	}
	for _, c := range port {
		if c < '0' || c > '9' {
			return false
		}
	}
	if port != "" {
		if n, err := strconv.Atoi(port); err != nil || n > 65535 {
			return false
		}
	}
	return true
}

// equal is SameValueZero for JSON values: numbers by value.
func equal(a, b any) bool {
	if x, ok := number(a); ok {
		y, ok := number(b)
		return ok && x == y
	}
	switch av := a.(type) {
	case string:
		bv, ok := b.(string)
		return ok && av == bv
	case bool:
		bv, ok := b.(bool)
		return ok && av == bv
	case nil:
		return b == nil
	}
	return false // objects and arrays: only the same object, never here
}

// jsString is String(value) as Array#join writes each value.
func jsString(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case nil:
		return ""
	case bool:
		return strconv.FormatBool(t)
	case []any:
		parts := make([]string, len(t))
		for i, e := range t {
			parts[i] = jsString(e)
		}
		return strings.Join(parts, ",")
	case *ordered.Object:
		return "[object Object]"
	}
	if f, ok := number(v); ok {
		return ordered.FormatNumber(f)
	}
	return ""
}

func get(data any, key string) (any, bool) {
	switch t := data.(type) {
	case *ordered.Object:
		if t == nil {
			return nil, false
		}
		return t.Get(key)
	case map[string]any:
		v, ok := t[key]
		return v, ok
	}
	return nil, false
}

// readPath reads a field, by dot path for nested ones.
func readPath(data any, field string) (any, bool) {
	current, ok := data, true
	for key := range strings.SplitSeq(field, ".") {
		if current, ok = get(current, key); !ok {
			return nil, false
		}
	}
	return current, true
}

func writePath(target *ordered.Object, field string, value any) {
	keys := strings.Split(field, ".")
	current := target
	for _, key := range keys[:len(keys)-1] {
		next, _ := current.Get(key)
		obj, ok := next.(*ordered.Object)
		if !ok {
			obj = &ordered.Object{}
			current.Set(key, obj)
		}
		current = obj
	}
	current.Set(keys[len(keys)-1], value)
}

// check runs one rule: its message, or "" when the value passes.
func (r Rule) check(value any, present bool, data any, field string) string {
	gone := missing(value, present)
	fail := func(def string) string {
		if r.message != "" {
			return r.message
		}
		return def
	}
	switch r.kind {
	case kRequired:
		empty := gone
		if s, ok := value.(string); ok && s == "" {
			empty = true
		}
		if a, ok := value.([]any); ok && len(a) == 0 {
			empty = true
		}
		if empty {
			return fail("This field is required.")
		}
	case kString:
		if _, ok := value.(string); !gone && !ok {
			return fail("This field must be a string.")
		}
	case kBoolean:
		if _, ok := value.(bool); !gone && !ok {
			return fail("This field must be true or false.")
		}
	case kInteger:
		f, ok := number(value)
		if !gone && !(ok && !math.IsInf(f, 0) && f == math.Trunc(f)) {
			return fail("This field must be a whole number.")
		}
	case kNumber:
		f, ok := number(value)
		if !gone && !(ok && !math.IsInf(f, 0) && !math.IsNaN(f)) {
			return fail("This field must be a number.")
		}
	case kArray:
		if _, ok := value.([]any); !gone && !ok {
			return fail("This field must be a list.")
		}
	case kEmail:
		if s, ok := value.(string); !gone && !(ok && email.MatchString(s)) {
			return fail("This field must be a valid email address.")
		}
	case kURL:
		if s, ok := value.(string); !gone && !(ok && validURL(s)) {
			return fail("This field must be a valid http(s) URL.")
		}
	case kDate:
		if s, ok := value.(string); !gone && !(ok && validDate(s)) {
			return fail("This field must be a valid date (YYYY-MM-DD).")
		}
	case kMinLength, kMaxLength:
		n, ok := lengthOf(value)
		if !ok {
			return ""
		}
		_, list := value.([]any)
		count := ordered.FormatNumber(r.n)
		if r.kind == kMinLength && float64(n) < r.n {
			if list {
				return fail("Choose at least " + count + ".")
			}
			return fail("This field must be at least " + count + " characters.")
		}
		if r.kind == kMaxLength && float64(n) > r.n {
			if list {
				return fail("Choose at most " + count + ".")
			}
			return fail("This field must be at most " + count + " characters.")
		}
	case kMin:
		if f, ok := number(value); ok && f < r.n {
			return fail("This field must be at least " + ordered.FormatNumber(r.n) + ".")
		}
	case kMax:
		if f, ok := number(value); ok && f > r.n {
			return fail("This field must be at most " + ordered.FormatNumber(r.n) + ".")
		}
	case kOneOf:
		if gone {
			return ""
		}
		for _, allowed := range r.values {
			if equal(value, allowed) {
				return ""
			}
		}
		names := make([]string, len(r.values))
		for i, v := range r.values {
			names[i] = jsString(v)
		}
		return fail("This field must be one of: " + strings.Join(names, ", ") + ".")
	case kMatches:
		if s, ok := value.(string); !gone && !(ok && r.re.MatchString(s)) {
			return fail("This field has an invalid format.")
		}
	case kConfirmed:
		if gone {
			return ""
		}
		other := r.other
		if other == "" {
			other = field + "_confirmation"
		}
		if o, ok := get(data, other); !ok || !equal(o, value) {
			return fail("The confirmation does not match.")
		}
	case kCustom:
		if gone {
			return ""
		}
		if m := r.custom(value, data, field); m != "" {
			return fail(m)
		}
	}
	return ""
}

// Validate checks input against schema. data holds only the declared
// fields (nothing else a client sends gets through); errs is nil when
// every field passes, else the first failing rule's message per field:
// { field: [message] }, in schema order.
func Validate(input any, schema Schema) (data *ordered.Object, errs *ordered.Object) {
	data, errs, err := ValidateIn(Env{}, input, schema)
	if err != nil {
		panic(err)
	}
	return data, errs
}

func (r Rule) unique(env Env, value, data any, field string) (string, error) {
	if s, ok := value.(string); value == nil || ok && s == "" {
		return "", nil
	}
	if env.Taken == nil {
		return "", fmt.Errorf("validate: the unique rule on %q needs a database: use ValidateIn", field)
	}
	column := r.column
	if column == "" {
		column = field
	}
	var ignore any
	if r.ignore != "" {
		if v, ok := readPath(data, r.ignore); ok && v != nil {
			ignore = v
		} else if env.Param != nil {
			if p, ok := env.Param(r.ignore); ok {
				ignore = p
			}
		}
	}
	ctx := env.Context
	if ctx == nil {
		ctx = context.Background()
	}
	taken, err := env.Taken(ctx, r.table, column, value, ignore)
	if err != nil || !taken {
		return "", err
	}
	if r.message != "" {
		return r.message, nil
	}
	return "This value is already taken.", nil
}

// ValidateIn is Validate with what database rules (Unique) need
// (validateAsync). err is the database's error.
func ValidateIn(env Env, input any, schema Schema) (data *ordered.Object, errs *ordered.Object, err error) {
	data = &ordered.Object{}
	for _, f := range schema {
		value, present := readPath(input, f.Name)
		nullable, required := false, false
		for _, r := range f.Rules {
			nullable = nullable || r.kind == kNullable
			required = required || r.kind == kRequired
		}
		blank := missing(value, present)
		if s, ok := value.(string); ok && s == "" {
			blank = true
		}
		skip := (nullable && present && value == nil) || (!required && blank)
		message := ""
		if !skip {
			for _, r := range f.Rules {
				if r.kind == kUnique {
					message, err = r.unique(env, value, input, f.Name)
					if err != nil {
						return nil, nil, err
					}
				} else {
					message = r.check(value, present, input, f.Name)
				}
				if message != "" {
					break
				}
			}
		}
		if message != "" {
			if errs == nil {
				errs = &ordered.Object{}
			}
			errs.Set(f.Name, []any{message})
		} else if present {
			writePath(data, f.Name, value)
		}
	}
	return data, errs, nil
}
