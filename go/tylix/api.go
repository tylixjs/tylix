package tylix

import (
	"context"
	"encoding"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"time"

	"go.tylix.dev/db"
	"go.tylix.dev/ordered"
	"go.tylix.dev/permissions"
	"go.tylix.dev/validate"
)

// End-to-end types: what each route takes and returns, in TypeScript, for
// the app's typed API client (app/types/api.d.ts). `tylix dev`, `tylix
// build` and `tylix routes:types` start the binary with TYLIX_DESCRIBE=1
// and read the description it prints (contract/describe).
//
// A route's response type is its handler's T (Handler[T]); its body type
// is B in PostJSON / PutJSON / PatchJSON. Go types become TypeScript the
// way encoding/json writes them:
//
//	string, []byte, time.Time, a TextMarshaler    string
//	ints, floats, json.Number                     number
//	bool                                          boolean
//	[]T, [N]T                                     T[]
//	map[string]T                                  Record<string, T>
//	*T                                            T | null (a handler's own *T: T)
//	db.Bool                                       boolean
//	any, json.RawMessage, other Marshalers        unknown
//	*ordered.Object (db.Row)                      Record<string, unknown>
//	a named struct                                export interface Name { ... }
//
// Struct fields use their json tags; `omitempty` (or `omitzero`) and
// pointer fields are `T | null`, `,string` fields are strings, and embedded
// structs are flattened, as encoding/json does.

// JSON-body routes ------------------------------------------------------------

// BodyHandler is a handler that gets the request's JSON body read into B.
type BodyHandler[B, T any] func(c *Ctx, body B) (T, error)

// PostJSON registers a POST route whose handler gets the JSON body read
// into B (its type goes in the typed client). A request without a body
// gets B's zero value; a field of the wrong type answers 422 { errors },
// as a failed validation does in Node.
//
//	tylix.PostJSON(r, "/api/posts", func(c *tylix.Ctx, in PostInput) (Post, error) { ... })
func PostJSON[B, T any](r *Router, pattern string, h BodyHandler[B, T]) *Route {
	return handleJSON(r, http.MethodPost, pattern, h)
}

// PutJSON is PostJSON for PUT.
func PutJSON[B, T any](r *Router, pattern string, h BodyHandler[B, T]) *Route {
	return handleJSON(r, http.MethodPut, pattern, h)
}

// PatchJSON is PostJSON for PATCH.
func PatchJSON[B, T any](r *Router, pattern string, h BodyHandler[B, T]) *Route {
	return handleJSON(r, http.MethodPatch, pattern, h)
}

func handleJSON[B, T any](r *Router, method, pattern string, h BodyHandler[B, T]) *Route {
	schema := validate.SchemaOf[B]() // a bad validate tag panics here, at registration
	route := handle(r, method, pattern, func(c *Ctx) (T, error) {
		var body B
		if err := bindValid(c, &body, schema); err != nil {
			var zero T
			return zero, err
		}
		return h(c, body)
	})
	route.bodyType = reflect.TypeFor[B]()
	route.validation = schema
	return route
}

// bindValid checks the body against B's schema (its validate tags) and
// decodes what passed: only the declared fields reach the handler.
func bindValid(c *Ctx, v any, schema validate.Schema) error {
	if schema == nil {
		return BindJSON(c, v)
	}
	data, err := c.Validate(schema)
	if err != nil {
		return err
	}
	clean, err := json.Marshal(data)
	if err != nil {
		return err
	}
	return decodeJSON(clean, v)
}

// Validate checks the request's JSON body against schema
// (validate.SchemaOf[T]() or a validate.Schema of your own): the declared
// fields that passed, or a *ValidationError (422 { errors }). A unique
// rule looks in the app's database. No body is {}; a body that isn't JSON
// is an error on "body".
func (c *Ctx) Validate(schema validate.Schema) (*ordered.Object, error) {
	var input any = ordered.New()
	if raw := c.RawBody(); len(strings.TrimSpace(string(raw))) > 0 {
		decoded, err := ordered.Decode(raw)
		if err != nil {
			return nil, Invalid("body", "The request body is not what this route takes.")
		}
		input = decoded
	}
	data, errs, err := validate.ValidateIn(validate.Env{
		Context: c.Context(),
		Taken:   c.taken,
		Param: func(name string) (string, bool) {
			v := c.Param(name)
			return v, v != ""
		},
	}, input, schema)
	if err != nil {
		return nil, err
	}
	if errs != nil {
		return nil, &ValidationError{Errors: errs}
	}
	return data, nil
}

// taken is the unique rule's question for the app's database.
func (c *Ctx) taken(ctx context.Context, table, column string, value, ignore any) (bool, error) {
	d := c.DB()
	if d == nil {
		return false, errNoDatabase
	}
	q := d.Table(table).Where(column, value)
	if ignore != nil {
		q = q.WhereOp("id", "!=", ignore)
	}
	return q.Exists(ctx)
}

// BindJSON reads the request's JSON body into v (a pointer). No body
// leaves v as it is. A value of the wrong type is a *ValidationError
// (422 { errors: { field: [message] } }, Node's messages). It doesn't
// run validate tags: typed routes and Ctx.Validate do.
func BindJSON(c *Ctx, v any) error {
	raw := c.RawBody()
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	return decodeJSON(raw, v)
}

func decodeJSON(raw []byte, v any) error {
	err := json.Unmarshal(raw, v)
	var typeErr *json.UnmarshalTypeError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &typeErr):
		field := typeErr.Field
		if field == "" {
			field = "body"
		}
		return Invalid(field, typeMessage(typeErr.Type))
	default:
		return Invalid("body", "The request body is not what this route takes.")
	}
}

// Node's messages for a value of the wrong type (@tylix/shared/validation).
func typeMessage(t reflect.Type) string {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.String:
		return "This field must be a string."
	case reflect.Bool:
		return "This field must be true or false."
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return "This field must be a whole number."
	case reflect.Float32, reflect.Float64:
		return "This field must be a number."
	case reflect.Slice, reflect.Array:
		return "This field must be a list."
	default:
		return "This field has the wrong type."
	}
}

// ValidationError answers 422 { errors: { field: [messages] } }, the body a
// failed validation gets in Node.
type ValidationError struct {
	Errors *ordered.Object
}

// Invalid is a ValidationError for one field.
func Invalid(field string, messages ...string) *ValidationError {
	return (&ValidationError{Errors: ordered.New()}).Add(field, messages...)
}

// Add adds messages for a field.
func (e *ValidationError) Add(field string, messages ...string) *ValidationError {
	list, _ := e.Errors.Get(field)
	items, _ := list.([]any)
	for _, m := range messages {
		items = append(items, m)
	}
	e.Errors.Set(field, items)
	return e
}

func (e *ValidationError) Error() string {
	s, _ := ordered.MarshalString(e.Errors)
	return "validation failed: " + s
}

// Route marks ------------------------------------------------------------------

// Auth makes the route need a signed-in user (RequireAuth): 401 without a
// valid session. The typed client marks it.
func (rt *Route) Auth() *Route {
	if !rt.auth {
		rt.middleware = append(rt.middleware, RequireAuth)
	}
	rt.auth = true
	return rt
}

// Permission makes the route need a signed-in user (Auth) who may do
// permission (wildcards and denies as in @tylix/permissions): 401 without
// a session, 403 { error, required } without the permission. Called again,
// the route needs each one. The typed client marks it.
//
//	tylix.Post(r, "/api/posts", create).Permission("posts.create")
func (rt *Route) Permission(permission string) *Route {
	rt.Auth()
	if len(rt.permissions) == 0 {
		rt.middleware = append(rt.middleware, func(c *Ctx, next Next) (any, error) {
			for _, p := range rt.permissions {
				if err := c.Authorize(p); err != nil {
					var forbidden *permissions.Forbidden
					var j *JSONError
					if errors.As(err, &forbidden) || errors.As(err, &j) {
						return nil, err
					}
					if c.srv != nil {
						c.srv.log.Error("[permissions] check failed: " + err.Error())
					}
					return nil, JSON(500, ordered.New("error", "Couldn't check your permissions."))
				}
			}
			return next()
		})
	}
	rt.permissions = append(rt.permissions, permission)
	return rt
}

func permissionOf(rt *Route) any {
	if len(rt.permissions) == 0 {
		return nil
	}
	return strings.Join(rt.permissions, " + ")
}

// Untyped leaves the route's body and response out of the typed client
// (both null in the description).
func (rt *Route) Untyped() *Route {
	rt.untyped = true
	return rt
}

func isRequireAuth(mw Middleware) bool {
	return reflect.ValueOf(mw).Pointer() == reflect.ValueOf(Middleware(RequireAuth)).Pointer()
}

// The description ---------------------------------------------------------------

// DescribeVersion is the format of the description (contract/describe).
const DescribeVersion = 1

var describedMethods = []string{http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete}

// Describe is what the binary prints with TYLIX_DESCRIBE=1: the routes
// with their types, and the jobs, channels, seeders and scheduled tasks it
// registers (none before step G5). It opens nothing.
func (a *App) Describe() *ordered.Object {
	defs := newTSDefs()
	routerAuth := slices.ContainsFunc(a.router.middlewares, isRequireAuth)
	routes := []any{}
	for _, route := range a.router.routes {
		if !slices.Contains(describedMethods, route.Method) {
			continue
		}
		auth := route.auth || routerAuth || slices.ContainsFunc(route.middleware, isRequireAuth)
		var body, response any
		if !route.untyped && route.raw == nil {
			if route.bodyType != nil {
				body = defs.ts(route.bodyType)
			}
			if t := responseType(route.responseType); t != nil {
				response = defs.ts(t)
			}
		}
		entry := ordered.New(
			"method", route.Method, "pattern", route.Pattern, "auth", auth,
			"permission", permissionOf(route), "body", body, "response", response,
		)
		// The body's rules, for `form … from` in .tyx pages.
		if route.validation != nil && !route.untyped && route.raw == nil {
			entry.Set("validation", validate.Describe(route.validation))
		}
		if route.upload != nil {
			types := []any{}
			for _, t := range route.upload.Types {
				types = append(types, t)
			}
			entry.Set("upload", ordered.New("maxBytes", route.upload.MaxBytes, "maxFiles", route.upload.MaxFiles, "types", types))
		}
		routes = append(routes, entry)
	}
	jobs, chans, seeders, schedule := a.describeLists()
	description := ordered.New(
		"version", DescribeVersion,
		"backend", "go",
		"routes", routes,
		"definitions", defs.list(),
		"jobs", jobs,
		"channels", chans,
		"seeders", seeders,
		"schedule", schedule,
	)
	// A server-rendered hosted frontend: the build its render workers must
	// report, for `tylix doctor`.
	if f := a.frontend; f != nil && f.Manifest.SSR && f.Manifest.ServerBuild != nil {
		description.Set("serverBuild", *f.Manifest.ServerBuild)
	}
	return description
}

var replyType = reflect.TypeFor[*Reply]()

// The type a handler's T documents: nil for a *Reply (not JSON); a handler
// returning *Post documents Post.
func responseType(t reflect.Type) reflect.Type {
	if t == nil || t == replyType {
		return nil
	}
	if t.Kind() == reflect.Pointer && !isSpecial(t) {
		return t.Elem()
	}
	return t
}

// TypeScript ------------------------------------------------------------------

type tsDefs struct {
	decls map[string]string       // name -> declaration ("" while being written)
	names map[reflect.Type]string // type -> its name
	types map[string]reflect.Type // name -> type
}

func newTSDefs() *tsDefs {
	return &tsDefs{decls: map[string]string{}, names: map[reflect.Type]string{}, types: map[string]reflect.Type{}}
}

// list is the declarations, by name.
func (d *tsDefs) list() []any {
	names := make([]string, 0, len(d.decls))
	for name := range d.decls {
		names = append(names, name)
	}
	slices.Sort(names)
	out := make([]any, len(names))
	for i, name := range names {
		out[i] = d.decls[name]
	}
	return out
}

var (
	objectType       = reflect.TypeFor[ordered.Object]()
	timeType         = reflect.TypeFor[time.Time]()
	rawMessageType   = reflect.TypeFor[json.RawMessage]()
	numberType       = reflect.TypeFor[json.Number]()
	marshalerType    = reflect.TypeFor[json.Marshaler]()
	dbBoolType       = reflect.TypeFor[db.Bool]()
	textMarshalerTyp = reflect.TypeFor[encoding.TextMarshaler]()
)

// isSpecial: a pointer type written as a whole, not as T | null.
func isSpecial(t reflect.Type) bool {
	return t.Kind() == reflect.Pointer && t.Elem() == objectType
}

func list(item string) string {
	if strings.Contains(item, " ") {
		return "(" + item + ")[]"
	}
	return item + "[]"
}

// nullable is ts | null, as Rust writes Option<T> (Option<Value> is
// "unknown | null" too).
func nullable(ts string) string {
	if ts == "null" || strings.HasSuffix(ts, " | null") {
		return ts
	}
	return ts + " | null"
}

func (d *tsDefs) ts(t reflect.Type) string {
	switch {
	case t == objectType || isSpecial(t):
		return "Record<string, unknown>"
	case t == timeType:
		return "string"
	case t == rawMessageType:
		return "unknown"
	case t == numberType:
		return "number"
	case t == dbBoolType:
		return "boolean"
	}
	switch t.Kind() {
	case reflect.Pointer:
		return nullable(d.ts(t.Elem()))
	case reflect.Interface:
		return "unknown"
	}
	if t.Implements(marshalerType) || reflect.PointerTo(t).Implements(marshalerType) {
		return "unknown"
	}
	if t.Implements(textMarshalerTyp) || reflect.PointerTo(t).Implements(textMarshalerTyp) {
		return "string"
	}
	switch t.Kind() {
	case reflect.String:
		return "string"
	case reflect.Bool:
		return "boolean"
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr,
		reflect.Float32, reflect.Float64:
		return "number"
	case reflect.Slice:
		if t.Elem().Kind() == reflect.Uint8 {
			return "string" // base64
		}
		return list(d.ts(t.Elem()))
	case reflect.Array:
		return list(d.ts(t.Elem()))
	case reflect.Map:
		switch t.Key().Kind() {
		case reflect.String, reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
			reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
			return "Record<string, " + d.ts(t.Elem()) + ">"
		}
		return "unknown"
	case reflect.Struct:
		if t.Name() == "" {
			return "{ " + strings.Join(d.fields(t), "; ") + " }"
		}
		return d.define(t)
	}
	return "unknown"
}

// define declares a named struct once and returns its name. A type that
// refers to itself finds its name already taken.
func (d *tsDefs) define(t reflect.Type) string {
	if name, ok := d.names[t]; ok {
		return name
	}
	name := tsName(t)
	if other, taken := d.types[name]; taken && other != t {
		pkg := t.PkgPath()[strings.LastIndex(t.PkgPath(), "/")+1:]
		name = identifier(pkg) + "_" + name
		for i := 2; d.types[name] != nil; i++ {
			name = fmt.Sprintf("%s%d", strings.TrimRight(name, "0123456789"), i)
		}
	}
	d.names[t], d.types[name], d.decls[name] = name, t, ""
	fields := d.fields(t)
	var b strings.Builder
	b.WriteString("export interface " + name + " {")
	if len(fields) == 0 {
		b.WriteString("}")
	} else {
		for _, f := range fields {
			b.WriteString("\n  " + f)
		}
		b.WriteString("\n}")
	}
	d.decls[name] = b.String()
	return name
}

var typeArgPath = regexp.MustCompile(`[\w./-]*\.`)

// tsName: "Page[example.com/app.Post]" -> "Page_Post".
func tsName(t reflect.Type) string {
	return identifier(typeArgPath.ReplaceAllString(t.Name(), ""))
}

var notIdent = regexp.MustCompile(`[^A-Za-z0-9_$]+`)

func identifier(s string) string {
	s = strings.Trim(notIdent.ReplaceAllString(s, "_"), "_")
	if s == "" {
		return "Type"
	}
	return s
}

var plainKey = regexp.MustCompile(`^[A-Za-z_$][A-Za-z0-9_$]*$`)

type jsonField struct {
	name   string
	typ    reflect.Type
	depth  int
	tagged bool
	opt    bool // omitempty / omitzero
	quoted bool // ,string
	index  int
}

// fields are a struct's JSON fields as "name: type", in encoding/json's
// order, embedded structs flattened (the shallowest field of a name wins;
// two at the same depth, neither tagged, cancel out).
func (d *tsDefs) fields(t reflect.Type) []string {
	var all []jsonField
	var walk func(t reflect.Type, depth int, seen map[reflect.Type]bool)
	walk = func(t reflect.Type, depth int, seen map[reflect.Type]bool) {
		if seen[t] {
			return
		}
		seen[t] = true
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			tag := f.Tag.Get("json")
			if tag == "-" {
				continue
			}
			name, opts, _ := strings.Cut(tag, ",")
			ft := f.Type
			if f.Anonymous && name == "" {
				inner := ft
				if inner.Kind() == reflect.Pointer {
					inner = inner.Elem()
				}
				if inner.Kind() == reflect.Struct {
					walk(inner, depth+1, seen)
					continue
				}
			}
			if !f.IsExported() {
				continue
			}
			tagged := name != ""
			if name == "" {
				name = f.Name
			}
			optional := false
			quoted := false
			for _, o := range strings.Split(opts, ",") {
				switch o {
				case "omitempty", "omitzero":
					optional = true
				case "string":
					quoted = true
				}
			}
			all = append(all, jsonField{name: name, typ: ft, depth: depth, tagged: tagged, opt: optional, quoted: quoted, index: len(all)})
		}
	}
	walk(t, 0, map[reflect.Type]bool{})

	byName := map[string][]jsonField{}
	for _, f := range all {
		byName[f.name] = append(byName[f.name], f)
	}
	var out []string
	done := map[string]bool{}
	for _, f := range all {
		if done[f.name] {
			continue
		}
		done[f.name] = true
		winner, ok := dominant(byName[f.name])
		if !ok {
			continue
		}
		ts := d.ts(winner.typ)
		if winner.quoted {
			switch winner.typ.Kind() {
			case reflect.Bool, reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
				reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Float32, reflect.Float64, reflect.String:
				ts = "string"
			}
		}
		if winner.opt {
			ts = nullable(ts)
		}
		key := winner.name
		if !plainKey.MatchString(key) {
			quoted, _ := json.Marshal(key)
			key = string(quoted)
		}
		out = append(out, key+": "+ts)
	}
	return out
}

// dominant is encoding/json's rule for fields of one name.
func dominant(fields []jsonField) (jsonField, bool) {
	min := fields[0].depth
	for _, f := range fields {
		if f.depth < min {
			min = f.depth
		}
	}
	var top []jsonField
	for _, f := range fields {
		if f.depth == min {
			top = append(top, f)
		}
	}
	if len(top) == 1 {
		return top[0], true
	}
	var tagged []jsonField
	for _, f := range top {
		if f.tagged {
			tagged = append(tagged, f)
		}
	}
	if len(tagged) == 1 {
		return tagged[0], true
	}
	return jsonField{}, false
}
