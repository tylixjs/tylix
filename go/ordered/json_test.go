package ordered

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestKeysKeepTheirOrder(t *testing.T) {
	o := New("z", 1, "a", 2)
	o.Set("m", 3)
	o.Set("z", 4) // in place, as assigning a JS property
	if got, _ := MarshalString(o); got != `{"z":4,"a":2,"m":3}` {
		t.Fatal(got)
	}
	o.Delete("a")
	if got, _ := MarshalString(o); got != `{"z":4,"m":3}` {
		t.Fatal(got)
	}
	if v, ok := o.Get("m"); !ok || v != 3 || o.Len() != 2 || o.Has("a") {
		t.Fatal("after delete")
	}
	var zero Object
	if zero.Len() != 0 || zero.Has("x") {
		t.Fatal("zero value")
	}
	zero.Set("x", true)
	if got, _ := MarshalString(&zero); got != `{"x":true}` {
		t.Fatal(got)
	}
}

func TestDecodeKeepsOrderAndNumbers(t *testing.T) {
	v, err := Decode([]byte(` {"b":1.50,"a":[1,{"y":null,"x":"é"}],"b":12345678901234567890} `))
	if err != nil {
		t.Fatal(err)
	}
	obj := v.(*Object)
	if strings.Join(obj.Keys(), ",") != "b,a" {
		t.Fatalf("keys %v", obj.Keys())
	}
	if b, _ := obj.Get("b"); b != json.Number("12345678901234567890") {
		t.Fatalf("b %#v (the last duplicate wins, in the first position)", b)
	}
	// JSON.stringify(JSON.parse(...)) gives the same.
	if got, _ := MarshalString(v); got != `{"b":12345678901234567000,"a":[1,{"y":null,"x":"é"}]}` {
		t.Fatal(got)
	}
	for _, bad := range []string{``, `{`, `{} {}`, `{}x`, `{"a":1,}`, `[1,]`, `NaN`, `'a'`, "\ufeff{}"} {
		if _, err := Decode([]byte(bad)); err == nil {
			t.Errorf("%q: accepted", bad)
		}
	}
	if _, err := DecodeObject([]byte(`[1]`)); err == nil {
		t.Fatal("array as object")
	}
}

func TestStringsAreEscapedLikeJSONStringify(t *testing.T) {
	cases := map[string]string{
		"<a href='x'>&amp;</a>":  `"<a href='x'>&amp;</a>"`,
		"line\u2028sep\u2029":    "\"line\u2028sep\u2029\"",
		"q\"b\\s/":               `"q\"b\\s/"`,
		"\b\f\n\r\t\x00\x1f\x7f": `"\b\f\n\r\t\u0000\u001f` + "\x7f\"",
		"bad \xff utf8":          "\"bad \uFFFD utf8\"",
		"emoji 😀":                `"emoji 😀"`,
	}
	for in, want := range cases {
		if got, _ := MarshalString(in); got != want {
			t.Errorf("%q: got %s, want %s", in, got, want)
		}
	}
}

func TestNumbersAreFormattedLikeJavaScript(t *testing.T) {
	tenth, fifth := 0.1, 0.2 // variables: Go folds constant arithmetic exactly
	cases := map[float64]string{
		0: "0", math.Copysign(0, -1): "0", 1: "1", -1.5: "-1.5", tenth + fifth: "0.30000000000000004",
		1e20: "100000000000000000000", 1e21: "1e+21", 1.5e300: "1.5e+300", 1e-6: "0.000001", 1e-7: "1e-7",
		-2.5e-8: "-2.5e-8", 123456789012345680000: "123456789012345680000", math.NaN(): "null", math.Inf(1): "null",
	}
	for in, want := range cases {
		if got := FormatNumber(in); got != want {
			t.Errorf("%v: got %s, want %s", in, got, want)
		}
	}
	if got, _ := MarshalString([]any{int64(1) << 60, uint8(7), json.Number("1.0"), json.Number("1e400")}); got != "[1152921504606846976,7,1,null]" {
		t.Fatal(got)
	}
}

func TestOtherGoValuesGoThroughEncodingJSON(t *testing.T) {
	type inner struct {
		B string `json:"b"`
		A int    `json:"a,omitempty"`
	}
	got, err := MarshalString(map[string]any{"z": inner{B: "<x>"}, "a": []string{"q"}, "n": (*inner)(nil), "m": map[string]int(nil)})
	if err != nil {
		t.Fatal(err)
	}
	if got != `{"a":["q"],"m":null,"n":null,"z":{"b":"<x>"}}` {
		t.Fatal(got)
	}
	var o Object
	if err := json.Unmarshal([]byte(`{"k":2,"j":1}`), &o); err != nil || strings.Join(o.Keys(), ",") != "k,j" {
		t.Fatalf("UnmarshalJSON: %v %v", o.Keys(), err)
	}
}

func TestNumber(t *testing.T) {
	for _, v := range []any{json.Number("5"), 5.0, 5, int64(5)} {
		if n, ok := Number(v); !ok || n != 5 {
			t.Errorf("%#v", v)
		}
	}
	for _, v := range []any{"5", nil, true, json.Number("1e999"), math.NaN(), []any{}} {
		if _, ok := Number(v); ok {
			t.Errorf("%#v: a number", v)
		}
	}
}
