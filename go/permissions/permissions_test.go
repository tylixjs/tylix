package permissions

import (
	"context"
	"strings"
	"testing"

	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/ordered"
)

func TestWildcardsLikeJS(t *testing.T) {
	for _, c := range []struct {
		grant, requested string
		want             bool
	}{
		{"posts.*", "posts.edit", true}, {"posts.*", "posts.edit.own", true}, {"posts.*", "posts", false},
		{"posts.*.own", "posts.edit.own", true}, {"posts.*.own", "posts.edit.all", false},
		{"posts.edit,delete", "posts.delete", true}, {"posts.edit,delete", "posts.view", false},
		{"*", "anything.at.all", true}, {"posts.edit", "posts.edit.own", false},
	} {
		if Matches(c.grant, c.requested) != c.want {
			t.Errorf("Matches(%q, %q) != %v", c.grant, c.requested, c.want)
		}
	}
}

func TestSnapshotsFromTheTables(t *testing.T) {
	ctx := context.Background()
	d, _ := db.OpenSQLite(":memory:")
	defer d.Close()
	_, err := d.Run(ctx, `
		CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, description TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE role_has_permissions (id INTEGER PRIMARY KEY, role TEXT, permission TEXT);
		CREATE TABLE role_inherits (id INTEGER PRIMARY KEY, role TEXT, parent TEXT);
		CREATE TABLE model_has_roles (id INTEGER PRIMARY KEY, subject_type TEXT, subject_id TEXT, role TEXT, team TEXT, expires_at TEXT);
		CREATE TABLE model_has_permissions (id INTEGER PRIMARY KEY, subject_type TEXT, subject_id TEXT, permission TEXT, effect TEXT, team TEXT, expires_at TEXT);`)
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"member", "editor", "admin", "super-admin"} {
		_, _ = d.Table("roles").Insert(ctx, ordered.New("name", n))
	}
	for _, g := range [][2]string{{"member", "posts.view"}, {"editor", "posts.*"}, {"editor", "!posts.delete"}, {"admin", "users.*"}} {
		_, _ = d.Table("role_has_permissions").Insert(ctx, ordered.New("role", g[0], "permission", g[1]))
	}
	_, _ = d.Table("role_inherits").Insert(ctx, ordered.New("role", "editor", "parent", "member"))
	assign := func(role string, team, expires any) {
		_, err := d.Table("model_has_roles").Insert(ctx, ordered.New("subject_type", "user", "subject_id", "7", "role", role, "team", team, "expires_at", expires))
		if err != nil {
			t.Fatal(err)
		}
	}
	assign("editor", nil, nil)
	assign("admin", "t1", nil)
	assign("super-admin", nil, "2000-01-01T00:00:00.000Z")
	p := New(d, ordered.New("superAdmin", "super-admin", "defaultRoles", []any{"member"}))
	access, err := p.Access(ctx, ordered.New("id", int64(7)), "")
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := ordered.MarshalString(access.Object()); got != `{"roles":["editor","member"],"permissions":["posts.*","posts.view"],"denied":["posts.delete"],"superAdmin":false}` {
		t.Errorf("access %s", got)
	}
	if !access.Allows("posts.edit") || access.Allows("posts.delete") || access.Allows("users.view") {
		t.Error("allows")
	}
	if team, _ := p.Access(ctx, int64(7), "t1"); !team.Allows("users.view") {
		t.Error("team access")
	}
	if guest, _ := p.Access(ctx, ordered.New("id", 99), ""); strings.Join(guest.Roles, ",") != "member" {
		t.Errorf("default roles %v", guest.Roles)
	}
	if ok, _ := p.Can(ctx, ordered.New("id", "7"), "posts.edit", nil); !ok {
		t.Error("can")
	}
}
