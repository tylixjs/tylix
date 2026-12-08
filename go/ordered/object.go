// Package ordered is JSON as JavaScript sees it: objects keep their keys in
// insertion order, and Marshal writes the same bytes JSON.stringify does.
//
// Tylix's other backends are checked byte for byte against the Node one, so
// Go's encoding/json defaults don't fit: maps lose key order, and HTML
// characters, U+2028 and U+2029 are escaped where JSON.stringify leaves
// them alone. Decode keeps order and reads numbers as json.Number, so
// nothing is rounded before the caller decides how to read it.
package ordered

// Field is one key and its value.
type Field struct {
	Key   string
	Value any
}

// Object is a JSON object that keeps its keys in order. The zero value is
// an empty object ready to use. Setting a key that exists replaces its
// value in place, as assigning to a JavaScript property does.
type Object struct {
	fields []Field
	index  map[string]int
}

// New makes an object from key/value pairs in order:
// New("sub", "42", "admin", true).
func New(pairs ...any) *Object {
	if len(pairs)%2 != 0 {
		panic("ordered.New needs key/value pairs")
	}
	o := &Object{}
	for i := 0; i < len(pairs); i += 2 {
		key, ok := pairs[i].(string)
		if !ok {
			panic("ordered.New: keys must be strings")
		}
		o.Set(key, pairs[i+1])
	}
	return o
}

// Len is the number of keys.
func (o *Object) Len() int {
	if o == nil {
		return 0
	}
	return len(o.fields)
}

// Get returns the value of key and whether it is set.
func (o *Object) Get(key string) (any, bool) {
	if o == nil || o.index == nil {
		return nil, false
	}
	i, ok := o.index[key]
	if !ok {
		return nil, false
	}
	return o.fields[i].Value, true
}

// Has reports whether key is set (to anything, null included).
func (o *Object) Has(key string) bool {
	_, ok := o.Get(key)
	return ok
}

// String returns the value of key when it is a string.
func (o *Object) String(key string) (string, bool) {
	v, _ := o.Get(key)
	s, ok := v.(string)
	return s, ok
}

// Set sets key to value: in place when key exists, at the end otherwise.
func (o *Object) Set(key string, value any) {
	if o.index == nil {
		o.index = map[string]int{}
	}
	if i, ok := o.index[key]; ok {
		o.fields[i].Value = value
		return
	}
	o.index[key] = len(o.fields)
	o.fields = append(o.fields, Field{key, value})
}

// Delete removes key, keeping the order of the rest.
func (o *Object) Delete(key string) {
	if o == nil || o.index == nil {
		return
	}
	i, ok := o.index[key]
	if !ok {
		return
	}
	o.fields = append(o.fields[:i], o.fields[i+1:]...)
	delete(o.index, key)
	for j := i; j < len(o.fields); j++ {
		o.index[o.fields[j].Key] = j
	}
}

// Keys returns the keys in order.
func (o *Object) Keys() []string {
	if o == nil {
		return nil
	}
	keys := make([]string, len(o.fields))
	for i, f := range o.fields {
		keys[i] = f.Key
	}
	return keys
}

// Fields returns the fields in order. The slice is a copy; the values are
// shared.
func (o *Object) Fields() []Field {
	if o == nil {
		return nil
	}
	return append([]Field(nil), o.fields...)
}

// Clone copies the object. Nested objects and arrays are shared.
func (o *Object) Clone() *Object {
	c := &Object{}
	if o == nil {
		return c
	}
	for _, f := range o.fields {
		c.Set(f.Key, f.Value)
	}
	return c
}

// MarshalJSON writes the object as JSON.stringify would. Note that
// encoding/json escapes HTML characters in a Marshaler's output; call
// Marshal directly for JSON.stringify's exact bytes.
func (o *Object) MarshalJSON() ([]byte, error) {
	return Marshal(o)
}

// UnmarshalJSON reads a JSON object, keeping key order.
func (o *Object) UnmarshalJSON(data []byte) error {
	v, err := Decode(data)
	if err != nil {
		return err
	}
	obj, ok := v.(*Object)
	if !ok {
		return &NotObjectError{}
	}
	*o = *obj
	return nil
}

// NotObjectError is returned when JSON that must be an object is not one.
type NotObjectError struct{}

func (*NotObjectError) Error() string { return "ordered: JSON value is not an object" }
