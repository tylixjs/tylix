package db

import (
	"encoding/json"
	"testing"

	"github.com/tylixjs/tylix/go/ordered"
)

func TestBoolReadsEveryDriversForm(t *testing.T) {
	for input, want := range map[string]bool{
		"true": true, "1": true, `"1"`: true, `"t"`: true,
		"false": false, "0": false, `"0"`: false, `"f"`: false,
	} {
		var b Bool
		if err := json.Unmarshal([]byte(input), &b); err != nil || bool(b) != want {
			t.Errorf("%s: got %v, %v; want %v", input, b, err, want)
		}
	}
	var b Bool
	if err := json.Unmarshal([]byte("2"), &b); err == nil {
		t.Error("2 should not be a boolean")
	}
	type Task struct {
		Done *Bool `json:"done"`
	}
	task, err := Decode[Task](ordered.New("done", int64(1)))
	if err != nil || task.Done == nil || !*task.Done {
		t.Fatalf("Decode: %+v, %v", task, err)
	}
	out, _ := json.Marshal(task)
	if string(out) != `{"done":true}` {
		t.Fatalf("Marshal: %s", out)
	}
	none, _ := Decode[Task](ordered.New("done", nil))
	if none.Done != nil {
		t.Fatalf("null: %+v", none)
	}
}
