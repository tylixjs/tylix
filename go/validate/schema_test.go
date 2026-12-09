package validate

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/ordered"
)

type address struct {
	City string `json:"city"`
	Zip  string `json:"zip" validate:"optional,matches='^[0-9]{5}$',message='Five digits, please.'"`
}

type Base struct {
	ID *int `json:"id"`
}

type signup struct {
	Base
	Name     string    `json:"name" validate:"max_length=10"`
	Email    string    `json:"email" validate:"email,required_message='We need your email.'"`
	Age      *int      `json:"age" validate:"min=13,max=120"`
	Role     *string   `json:"role" validate:"one_of=admin|member"`
	Level    *int      `json:"level" validate:"one_of=1|2|3"`
	Tags     []string  `json:"tags"`
	Password string    `json:"password" validate:"min_length=8,confirmed"`
	Note     *string   `json:"note" validate:"nullable,max_length=5"`
	Agree    bool      `json:"agree"`
	Score    float64   `json:"score" validate:"optional"`
	Born     string    `json:"born" validate:"date"`
	At       time.Time `json:"at" validate:"optional"`
	Address  address   `json:"address"`
	Ignored  string    `json:"-"`
	secret   string
}

var _ = signup{secret: ""}

func run(t *testing.T, schema Schema, body string) (string, string) {
	t.Helper()
	input, err := ordered.Decode([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	data, errs := Validate(input, schema)
	d, _ := json.Marshal(data)
	if errs == nil {
		return string(d), ""
	}
	e, _ := json.Marshal(errs)
	return string(d), string(e)
}

func TestSchemaOf(t *testing.T) {
	schema := SchemaOf[signup]()
	var names []string
	for _, f := range schema {
		names = append(names, f.Name)
	}
	if got := strings.Join(names, " "); got != "id name email age role level tags password note agree score born at address.city address.zip" {
		t.Fatalf("fields: %s", got)
	}
	if &SchemaOf[signup]()[0] != &schema[0] {
		t.Error("the schema is built once")
	}
	if SchemaOf[int]() != nil || SchemaOf[*signup]() == nil {
		t.Error("only structs have fields")
	}

	good := `{"id":1,"name":"Ada","email":"ada@example.com","age":36,"role":"admin","level":2,"tags":["a"],"at":"2026-12-09T10:00:00Z",
		"password":"hunter2hunter2","password_confirmation":"hunter2hunter2","note":null,"agree":false,
		"born":"1815-12-10","address":{"city":"London"},"extra":"dropped"}`
	data, errs := run(t, schema, good)
	if errs != "" {
		t.Fatalf("errors: %s", errs)
	}
	if strings.Contains(data, "extra") || strings.Contains(data, "password_confirmation") {
		t.Errorf("undeclared fields got through: %s", data)
	}
	var s signup
	if err := json.Unmarshal([]byte(data), &s); err != nil || s.Address.City != "London" || s.Level == nil || *s.Level != 2 || s.At.Hour() != 10 {
		t.Errorf("decode %+v: %v", s, err)
	}

	cases := []struct{ body, errs string }{
		{`{}`, `{"name":["This field is required."],"email":["We need your email."],"password":["This field is required."],"agree":["This field is required."],"born":["This field is required."],"address.city":["This field is required."]}`},
		{`{"id":"x","name":"Ada Lovelace!","email":"no","age":12,"role":"root","level":4,"tags":"a","password":"short","note":"toolong","agree":"yes","score":"x","born":"tomorrow","at":"2026-12-09","address":{"city":5,"zip":"1"}}`,
			`{"id":["This field must be a whole number."],"name":["This field must be at most 10 characters."],"email":["This field must be a valid email address."],"age":["This field must be at least 13."],"role":["This field must be one of: admin, member."],"level":["This field must be one of: 1, 2, 3."],"tags":["This field must be a list."],"password":["This field must be at least 8 characters."],"note":["This field must be at most 5 characters."],"agree":["This field must be true or false."],"score":["This field must be a number."],"born":["This field must be a valid date (YYYY-MM-DD)."],"at":["This field must be a date and time (RFC 3339)."],"address.city":["This field must be a string."],"address.zip":["Five digits, please."]}`},
		{`{"name":"Ada","email":"a@b.co","password":"hunter2hunter2","password_confirmation":"other","tags":[],"agree":true,"born":"2000-01-01","address":{"city":"X"}}`,
			`{"password":["The confirmation does not match."]}`},
	}
	for _, c := range cases {
		if _, errs := run(t, schema, c.body); errs != c.errs {
			t.Errorf("%s\n got %s\nwant %s", c.body, errs, c.errs)
		}
	}
}

func TestSchemaMessages(t *testing.T) {
	type form struct {
		Code  string `json:"code" validate:"min_length=3,message='Bad code, ''friend''.'"`
		Count int    `json:"count" validate:"integer,min=1,message=Too few"`
		Kind  string `json:"kind" validate:"optional,string"`
	}
	_, errs := run(t, SchemaOf[form](), `{"code":"ab","count":0,"kind":7}`)
	if want := `{"code":["Bad code, 'friend'."],"count":["Too few"],"kind":["This field must be a string."]}`; errs != want {
		t.Errorf("got %s\nwant %s", errs, want)
	}
	_, errs = run(t, SchemaOf[form](), `{}`)
	if want := `{"code":["Bad code, 'friend'."],"count":["Too few"]}`; errs != want {
		t.Errorf("got %s\nwant %s", errs, want)
	}
}

func TestBadTagsPanic(t *testing.T) {
	type unknown struct {
		A string `validate:"maxlen=3"`
	}
	type badNumber struct {
		A string `validate:"min_length=x"`
	}
	type badRegex struct {
		A string `validate:"matches=("`
	}
	type unclosed struct {
		A string `validate:"message='oops"`
	}
	type badChoice struct {
		A int `validate:"one_of=1|two"`
	}
	type strayIgnore struct {
		A string `validate:"ignore=id"`
	}
	type noTable struct {
		A string `validate:"unique"`
	}
	for name, f := range map[string]func(){
		"strayIgnore": func() { SchemaOf[strayIgnore]() },
		"noTable":     func() { SchemaOf[noTable]() },
		"unknown":     func() { SchemaOf[unknown]() },
		"badNumber":   func() { SchemaOf[badNumber]() },
		"badRegex":    func() { SchemaOf[badRegex]() },
		"unclosed":    func() { SchemaOf[unclosed]() },
		"badChoice":   func() { SchemaOf[badChoice]() },
	} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s: no panic", name)
				}
			}()
			f()
		}()
	}
}

func TestUnique(t *testing.T) {
	type form struct {
		ID    *int   `json:"id"`
		Email string `json:"email" validate:"email,unique=users,ignore=id"`
		Slug  string `json:"slug" validate:"unique=posts.handle,message='Taken, sorry.'"`
	}
	type call struct {
		table, column string
		value, ignore any
	}
	var calls []call
	env := Env{
		Taken: func(_ context.Context, table, column string, value, ignore any) (bool, error) {
			calls = append(calls, call{table, column, value, ignore})
			return value == "ada@example.com" && ignore == nil || value == "hi", nil
		},
		Param: func(name string) (string, bool) { return "7", name == "id" },
	}
	check := func(body, want string) {
		t.Helper()
		input, _ := ordered.Decode([]byte(body))
		_, errs, err := ValidateIn(env, input, SchemaOf[form]())
		if err != nil {
			t.Fatal(err)
		}
		got := ""
		if errs != nil {
			b, _ := json.Marshal(errs)
			got = string(b)
		}
		if got != want {
			t.Errorf("%s: got %s, want %s", body, got, want)
		}
	}
	env.Param = nil
	check(`{"email":"ada@example.com","slug":"hi"}`, `{"email":["This value is already taken."],"slug":["Taken, sorry."]}`)
	if calls[0] != (call{"users", "email", "ada@example.com", nil}) || calls[1] != (call{"posts", "handle", "hi", nil}) {
		t.Errorf("calls: %v", calls)
	}
	calls = nil
	check(`{"id":3,"email":"ada@example.com","slug":"ok"}`, ``)
	if calls[0].ignore != json.Number("3") {
		t.Errorf("ignore from the body: %#v", calls[0].ignore)
	}
	env.Param = func(name string) (string, bool) { return "7", name == "id" }
	calls = nil
	check(`{"email":"ada@example.com","slug":"ok"}`, ``)
	if calls[0].ignore != "7" {
		t.Errorf("ignore from the route: %#v", calls[0].ignore)
	}

	env.Taken = func(context.Context, string, string, any, any) (bool, error) { return false, errors.New("down") }
	input, _ := ordered.Decode([]byte(`{"email":"a@b.co","slug":"x"}`))
	if _, _, err := ValidateIn(env, input, SchemaOf[form]()); err == nil || err.Error() != "down" {
		t.Errorf("database error: %v", err)
	}
	func() {
		defer func() {
			if recover() == nil {
				t.Error("Validate with a unique rule and no database: no panic")
			}
		}()
		Validate(input, SchemaOf[form]())
	}()
}

type code [2]byte

func (c *code) UnmarshalText(b []byte) error { copy(c[:], b); return nil }

type blob struct{ n int }

func (b *blob) UnmarshalJSON([]byte) error { b.n = 1; return nil }

func TestTypesThatDecodeThemselves(t *testing.T) {
	type form struct {
		Code code `json:"code"`
		Blob blob `json:"blob"`
	}
	schema := SchemaOf[form]()
	if len(schema) != 2 || len(schema[0].Rules) != 2 || schema[0].Rules[1].kind != kString || len(schema[1].Rules) != 1 {
		t.Fatalf("schema: %+v", schema)
	}
	if _, errs := run(t, schema, `{"code":"ab","blob":[1,{}]}`); errs != "" {
		t.Error(errs)
	}
}
