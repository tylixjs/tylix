package main

// Tests of the API: requests go to the app in-process (no server), on its
// database, inside a transaction that is rolled back when each test ends.
// `tylix test` runs them (go test ./... in server/).

import (
	"testing"

	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/tylix"
	"github.com/tylixjs/tylix/go/tylixtest"
)

func TestHello(t *testing.T) {
	c := tylixtest.New(t, newApp)
	res := c.Get("/api/hello").AssertStatus(200)
	if res.Get("backend") != "go" {
		t.Fatalf("hello: %s", res.Body)
	}
}

func TestPosts(t *testing.T) {
	c := tylixtest.New(t, newApp)
	c.Get("/api/posts").AssertStatus(401)

	// A user made for this test only: the rollback removes it.
	user, err := c.DB().Table("users").Create(c.Context(), ordered.New(
		"name", "Ada", "email", "ada@example.com", "password", "not a real hash",
	))
	if err != nil {
		t.Fatal(err)
	}
	id, _ := user.Get("id")

	created := c.Post("/api/posts", tylix.Map{"title": "Hello", "body": "First post."}, tylixtest.As(id)).AssertStatus(201)
	if created.Get("title") != "Hello" {
		t.Fatalf("created: %s", created.Body)
	}
	invalid := c.Post("/api/posts", tylix.Map{"title": ""}, tylixtest.As(id)).AssertStatus(422)
	if invalid.Get("errors.title.0") != "Give the post a title." {
		t.Fatalf("invalid: %s", invalid.Body)
	}
	list := c.Get("/api/posts", tylixtest.As(id)).AssertStatus(200)
	if list.Get("0.title") != "Hello" {
		t.Fatalf("list: %s", list.Body)
	}
}
