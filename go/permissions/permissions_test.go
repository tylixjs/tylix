package permissions

import (
	"context"
	"errors"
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

	user := p.For(ordered.New("userId", 7))
	team := user.Team("t1")
	type check struct {
		name string
		got  func() (bool, error)
		want bool
	}
	for _, c := range []check{
		{"can", func() (bool, error) { return user.Can(ctx, "posts.edit") }, true},
		{"deny beats a wildcard", func() (bool, error) { return user.Can(ctx, "posts.delete") }, false},
		{"global misses the team's grants", func() (bool, error) { return user.Can(ctx, "users.view") }, false},
		{"in the team", func() (bool, error) { return team.Can(ctx, "users.view") }, true},
		{"the team keeps global grants", func() (bool, error) { return team.Can(ctx, "posts.edit") }, true},
		{"other team", func() (bool, error) { return user.Team("t2").Can(ctx, "users.view") }, false},
		{"canAll", func() (bool, error) { return user.CanAll(ctx, []string{"posts.view", "posts.edit"}) }, true},
		{"canAll, one missing", func() (bool, error) { return user.CanAll(ctx, []string{"posts.view", "users.view"}) }, false},
		{"canAll of none", func() (bool, error) { return user.CanAll(ctx, nil) }, false},
		{"canAny", func() (bool, error) { return user.CanAny(ctx, []string{"users.view", "posts.view"}) }, true},
		{"canAny, none", func() (bool, error) { return user.CanAny(ctx, []string{"users.view", "posts.delete"}) }, false},
		{"hasRole, any of", func() (bool, error) { return user.HasRole(ctx, "admin", "editor") }, true},
		{"expired role", func() (bool, error) { return user.HasRole(ctx, "super-admin") }, false},
		{"team role", func() (bool, error) { return team.HasRole(ctx, "admin") }, true},
		{"hasAllRoles", func() (bool, error) { return team.HasAllRoles(ctx, "admin", "editor", "member") }, true},
		{"hasAllRoles, one missing", func() (bool, error) { return user.HasAllRoles(ctx, "admin", "editor") }, false},
		{"hasAllRoles of none", func() (bool, error) { return user.HasAllRoles(ctx) }, false},
	} {
		if got, err := c.got(); got != c.want || err != nil {
			t.Errorf("%s: %v %v, want %v", c.name, got, err, c.want)
		}
	}

	// Resource rules decide checks with a resource, told what's granted.
	var seen RuleInput
	p.Rule("posts.update", func(in RuleInput) bool {
		seen = in
		id, _ := SubjectID(in.User)
		owner, _ := SubjectID(in.Resource.(*ordered.Object))
		return in.Granted || owner == id
	})
	mine, theirs := ordered.New("id", 7), ordered.New("id", 8)
	guest := p.For(ordered.New("userId", 99))
	if ok, _ := guest.Can(ctx, "posts.update", mine); ok {
		t.Error("rule: a guest's post isn't someone else's")
	}
	if ok, _ := p.For(ordered.New("userId", 8)).Team("t9").Can(ctx, "posts.update", theirs); !ok || seen.Granted || seen.Team != "t9" {
		t.Errorf("rule: the owner may (granted %v, team %q)", seen.Granted, seen.Team)
	}
	if ok, _ := user.Can(ctx, "posts.update", theirs); !ok || !seen.Granted {
		t.Error("rule: granted by posts.*")
	}
	if ok, _ := guest.Can(ctx, "posts.update"); ok {
		t.Error("without a resource, only stored permissions count")
	}

	var forbidden *Forbidden
	if err := user.Authorize(ctx, "users.view"); !errors.As(err, &forbidden) || forbidden.Permission != "users.view" || err.Error() != ForbiddenMessage {
		t.Errorf("authorize: %v", err)
	}
	if err := team.Authorize(ctx, "users.view"); err != nil {
		t.Errorf("authorize in the team: %v", err)
	}

	// A super admin passes every check, rules included.
	assign("super-admin", "boss", nil)
	if ok, _ := user.Team("boss").CanAll(ctx, []string{"posts.delete", "anything"}, theirs); !ok {
		t.Error("super admin")
	}
}
