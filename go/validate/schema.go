package validate

import (
	"encoding"
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// SchemaOf is the schema for a struct's JSON form, from its fields and
// their tags, as Rust's #[derive(Validate)] makes it:
//
//	type NewPost struct {
//		Title   string  `json:"title" validate:"max_length=255,message='Keep the title under 255 characters.'"`
//		Status  *string `json:"status" validate:"one_of=draft|published"`
//		Contact *string `json:"contact" validate:"email"`
//		Password string `json:"password" validate:"min_length=8,confirmed"`
//	}
//
// A field that isn't a pointer, slice or map is required
// (validate:"optional" says it isn't; validate:"required" on a slice
// means a non-empty list), and its type adds a type rule (string: a string, integers: a
// whole number, floats: a number, bool: true or false, slices: a list,
// time.Time: RFC 3339 text), so a body that passes decodes. A nested struct's fields are
// checked by dot path (address.city).
//
// Rules, separated by commas: required, optional, nullable, string,
// integer, number, boolean, array, email, url, date, min_length=n,
// max_length=n, min=n, max=n, one_of=a|b|c (values of the field's type),
// matches=regex, confirmed (or confirmed=other_field), unique=table (or
// unique=table.column; ignore=id skips the row whose id is in that body
// field or route parameter: the one being updated). message=... replaces
// every rule's message for the field, required_message=... only the
// required one. A value with a comma goes in single quotes
// (matches='^[a-z,]+$'; ” is a quote inside them).
//
// A malformed tag panics: it is a mistake in the code, found when the
// route is registered.
func SchemaOf[T any]() Schema { return SchemaFor(reflect.TypeFor[T]()) }

var schemas sync.Map // reflect.Type -> Schema

// SchemaFor is SchemaOf for a reflect.Type. Anything but a struct (or a
// pointer to one) has no fields to check: an empty schema. So has a struct
// that decodes itself (json.Unmarshaler, such as *ordered.Object): its
// fields aren't its JSON.
func SchemaFor(t reflect.Type) Schema {
	if s, ok := schemas.Load(t); ok {
		return s.(Schema)
	}
	base := t
	for base.Kind() == reflect.Pointer {
		base = base.Elem()
	}
	var s Schema
	if base.Kind() == reflect.Struct && !reflect.PointerTo(base).Implements(jsonType) {
		s = Schema{}
		fieldsOf(base, "", &s, map[reflect.Type]bool{})
	}
	schemas.Store(t, s)
	return s
}

var (
	textType   = reflect.TypeFor[encoding.TextUnmarshaler]()
	jsonType   = reflect.TypeFor[json.Unmarshaler]()
	timeType   = reflect.TypeFor[time.Time]()
	numberType = reflect.TypeFor[json.Number]()
	rawType    = reflect.TypeFor[json.RawMessage]()
)

func jsonName(f reflect.StructField) (string, bool) {
	tag := f.Tag.Get("json")
	if tag == "-" {
		return "", false
	}
	name, _, _ := strings.Cut(tag, ",")
	if name == "" {
		name = f.Name
	}
	return name, true
}

func fieldsOf(t reflect.Type, prefix string, out *Schema, seen map[reflect.Type]bool) {
	if seen[t] {
		return // a recursive type: its own fields once
	}
	seen[t] = true
	defer delete(seen, t)
	for i := range t.NumField() {
		f := t.Field(i)
		ft := f.Type
		if f.Anonymous && f.Tag.Get("json") == "" {
			for ft.Kind() == reflect.Pointer {
				ft = ft.Elem()
			}
			if ft.Kind() == reflect.Struct {
				fieldsOf(ft, prefix, out, seen) // promoted fields
			}
			continue
		}
		if !f.IsExported() {
			continue
		}
		name, ok := jsonName(f)
		if !ok {
			continue
		}
		path := prefix + name
		if ft.Kind() == reflect.Struct && !decodesItself(ft) && f.Tag.Get("validate") == "" {
			fieldsOf(ft, path+".", out, seen)
			continue
		}
		rules, err := rulesOf(f)
		if err != nil {
			panic(fmt.Sprintf("validate: %s.%s: %v", t.Name(), f.Name, err))
		}
		*out = append(*out, Field{Name: path, Rules: rules})
	}
}

// isTime is what a time.Time field takes: RFC 3339 text, the only form
// it decodes from. A date alone is a string field with the date rule.
var isTime = Func(func(value any, _ any, _ string) string {
	if s, ok := value.(string); ok {
		if _, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return ""
		}
	}
	return "This field must be a date and time (RFC 3339)."
})

// decodesItself: the type reads its own JSON (UnmarshalJSON or
// UnmarshalText), so its kind says nothing about the JSON it takes.
func decodesItself(t reflect.Type) bool {
	p := reflect.PointerTo(t)
	return p.Implements(jsonType) || p.Implements(textType)
}

// typeRule is the rule a Go type implies for its JSON value.
func typeRule(t reflect.Type) (Rule, bool) {
	switch {
	case t == timeType:
		return isTime, true
	case t == numberType:
		return IsNumber, true
	case t == rawType, reflect.PointerTo(t).Implements(jsonType):
		return Rule{}, false
	case reflect.PointerTo(t).Implements(textType):
		return IsString, true
	}
	switch t.Kind() {
	case reflect.String:
		return IsString, true
	case reflect.Bool:
		return IsBoolean, true
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return IsInteger, true
	case reflect.Float32, reflect.Float64:
		return IsNumber, true
	case reflect.Slice:
		if t.Elem().Kind() == reflect.Uint8 {
			return IsString, true // []byte is base64 text in JSON
		}
		return IsArray, true
	case reflect.Array:
		return IsArray, true
	}
	return Rule{}, false
}

// splitTag splits on commas outside single quotes.
func splitTag(tag string) ([]string, error) {
	var items []string
	var b strings.Builder
	quoted := false
	for i := 0; i < len(tag); i++ {
		c := tag[i]
		switch {
		case c == '\'' && quoted && i+1 < len(tag) && tag[i+1] == '\'':
			b.WriteByte('\'')
			i++
		case c == '\'':
			quoted = !quoted
		case c == ',' && !quoted:
			items = append(items, b.String())
			b.Reset()
		default:
			b.WriteByte(c)
		}
	}
	if quoted {
		return nil, fmt.Errorf("an unclosed quote in validate:%q", tag)
	}
	return append(items, b.String()), nil
}

func rulesOf(f reflect.StructField) ([]Rule, error) {
	t := f.Type
	nilable := t.Kind() == reflect.Pointer || t.Kind() == reflect.Slice || t.Kind() == reflect.Map
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	required, nullable := !nilable, false
	var explicit *Rule
	var constraints []Rule
	var message, requiredMessage string
	hasMessage, hasRequiredMessage := false, false
	ignore := ""
	items, err := splitTag(f.Tag.Get("validate"))
	if err != nil {
		return nil, err
	}
	number := func(name, v string) (float64, error) {
		n, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil {
			return 0, fmt.Errorf("%s needs a number, got %q", name, v)
		}
		return n, nil
	}
	for _, item := range items {
		name, value, hasValue := strings.Cut(strings.TrimSpace(item), "=")
		name = strings.TrimSpace(name)
		set := func(r Rule) { explicit = &r }
		switch name {
		case "":
		case "required":
			required = true
		case "optional":
			required = false
		case "nullable":
			nullable = true
		case "string":
			set(IsString)
		case "integer":
			set(IsInteger)
		case "number":
			set(IsNumber)
		case "boolean":
			set(IsBoolean)
		case "array":
			set(IsArray)
		case "email":
			constraints = append(constraints, IsEmail)
		case "url":
			constraints = append(constraints, IsURL)
		case "date":
			constraints = append(constraints, IsDate)
		case "min_length", "max_length", "min", "max":
			n, err := number(name, value)
			if err != nil {
				return nil, err
			}
			constraints = append(constraints, map[string]func(float64, ...string) Rule{
				"min_length": MinLength, "max_length": MaxLength, "min": Min, "max": Max,
			}[name](n))
		case "one_of":
			if !hasValue {
				return nil, fmt.Errorf("one_of needs values: one_of=a|b")
			}
			var values []any
			elem := t
			for elem.Kind() == reflect.Slice || elem.Kind() == reflect.Array {
				elem = elem.Elem()
			}
			for v := range strings.SplitSeq(value, "|") {
				switch elem.Kind() {
				case reflect.Bool:
					b, err := strconv.ParseBool(v)
					if err != nil {
						return nil, fmt.Errorf("one_of: %q isn't true or false", v)
					}
					values = append(values, b)
				case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
					reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64,
					reflect.Float32, reflect.Float64:
					n, err := number("one_of", v)
					if err != nil {
						return nil, err
					}
					values = append(values, n)
				default:
					values = append(values, v)
				}
			}
			constraints = append(constraints, OneOf(values))
		case "matches":
			re, err := regexp.Compile(value)
			if err != nil {
				return nil, fmt.Errorf("matches: %v", err)
			}
			constraints = append(constraints, Matches(re))
		case "unique":
			table, column, _ := strings.Cut(value, ".")
			if table == "" {
				return nil, fmt.Errorf("unique needs a table: unique=users or unique=users.email")
			}
			constraints = append(constraints, Unique(table, column))
		case "ignore":
			ignore = value
		case "confirmed":
			constraints = append(constraints, Confirmed(value))
		case "message":
			message, hasMessage = value, true
		case "required_message":
			requiredMessage, hasRequiredMessage = value, true
		default:
			return nil, fmt.Errorf("unknown validate rule %q", name)
		}
	}
	withMessage := func(r Rule, m string, ok bool) Rule {
		if ok {
			return r.Message(m)
		}
		return r
	}
	var rules []Rule
	if required {
		if hasRequiredMessage {
			rules = append(rules, Required.Message(requiredMessage))
		} else {
			rules = append(rules, withMessage(Required, message, hasMessage))
		}
	}
	if nullable {
		rules = append(rules, Nullable)
	}
	if explicit != nil {
		rules = append(rules, withMessage(*explicit, message, hasMessage))
	} else if r, ok := typeRule(t); ok {
		rules = append(rules, withMessage(r, message, hasMessage))
	}
	for _, c := range constraints {
		if c.kind == kUnique {
			c, ignore = c.Ignoring(ignore), ""
		}
		rules = append(rules, withMessage(c, message, hasMessage))
	}
	if ignore != "" {
		return nil, fmt.Errorf("ignore=%s goes with a unique rule", ignore)
	}
	return rules, nil
}
