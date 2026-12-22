package auth_test

import (
	"os"
	"path/filepath"
	"testing"

	"go.tylix.dev/auth"
	"go.tylix.dev/ordered"
)

// Apple's .p8 files name the curve inside the key too (a test key).
func TestReadsAppleKey(t *testing.T) {
	pem, err := os.ReadFile(filepath.Join("..", "..", "crates", "tylix-auth", "tests", "apple-p8.pem"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := auth.SignES256JWT(ordered.New(), string(pem), "k"); err != nil {
		t.Fatal(err)
	}
}
