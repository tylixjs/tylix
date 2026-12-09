package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// posts.go is the Go starter's routes/posts.go with "package main": the
// fixture serves what a scaffolded app serves.
func TestPostsIsTheStartersFile(t *testing.T) {
	template, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "packages", "create-tylix", "src", "templates", "go", "routes", "posts.go"))
	if err != nil {
		t.Skip("not in the tylix checkout:", err)
	}
	copy, err := os.ReadFile("posts.go")
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Replace(string(template), "package routes\n", "package main\n", 1)
	if string(copy) != want {
		t.Fatal("posts.go differs from packages/create-tylix/src/templates/go/routes/posts.go: copy it again (sed 's/^package routes$/package main/')")
	}
}
