package db

import (
	"bytes"
	"fmt"
)

// Bool is a boolean column read from any driver: SQLite and MySQL store
// booleans as 0 and 1, PostgreSQL as true and false. It reads all of them
// (and "0", "1", "true", "false") and is written as true or false, so a
// row decoded with it answers the same on every database:
//
//	type Task struct {
//		Done db.Bool `json:"done"`
//	}
type Bool bool

// UnmarshalJSON reads true, false, 0, 1 and their text forms.
func (b *Bool) UnmarshalJSON(data []byte) error {
	switch string(bytes.TrimSpace(data)) {
	case "true", "1", `"1"`, `"true"`, `"t"`:
		*b = true
	case "false", "0", `"0"`, `"false"`, `"f"`, `""`, "null":
		*b = false
	default:
		return fmt.Errorf("db: %s is not a boolean", data)
	}
	return nil
}

// MarshalJSON writes true or false.
func (b Bool) MarshalJSON() ([]byte, error) {
	if b {
		return []byte("true"), nil
	}
	return []byte("false"), nil
}
