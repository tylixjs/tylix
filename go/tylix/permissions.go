package tylix

import (
	"context"
	"errors"

	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/permissions"
)

// Roles and permissions (@tylix/permissions), over the tables `tylix
// make:permissions` creates. The app has them when .tylix/config.json has
// a "permissions" key (tylix.config's permissions). Roles and grants are
// managed with the `tylix role:*` commands, the same on every backend.
//
//	tylix.Post(r, "/api/posts", create).Permission("posts.create")
//
//	func update(c *tylix.Ctx, in PostInput) (*Post, error) {
//		post, err := tylix.FindOrFail[Post](c, c.Param("id"))
//		if err != nil {
//			return nil, err
//		}
//		if err := c.Authorize("posts.update", post); err != nil {
//			return nil, err // 403 { error, required }
//		}
//		...
//	}

var errNoPermissions = errors.New("roles and permissions aren't set up: run `tylix make:permissions`")

// PermissionRule registers a resource rule: checks of permission with a
// resource ask it, told whether the user's stored permissions grant it.
//
//	app.PermissionRule("posts.update", func(in permissions.RuleInput) bool {
//		id, _ := permissions.SubjectID(in.User)
//		return in.Granted || strconv.FormatInt(in.Resource.(*Post).UserID, 10) == id
//	})
func (a *App) PermissionRule(permission string, rule permissions.Rule) *App {
	a.permissionRules = append(a.permissionRules, namedRule{permission, rule})
	return a
}

type namedRule struct {
	permission string
	rule       permissions.Rule
}

// Subject is the user as permission checks take it: { userId }.
func (u *AuthUser) Subject() *ordered.Object { return ordered.New("userId", u.UserID) }

// Permissions are the app's roles and permissions, for checks on any
// user or in a team: c.Permissions().For(user).Team("acme").Can(...).
// Nil when the app hasn't set them up.
func (c *Ctx) Permissions() *permissions.Permissions {
	if c.srv == nil || c.srv.services == nil {
		return nil
	}
	return c.srv.services.permissions
}

// subject is the signed-in user's checks; ok is false without a user.
func (c *Ctx) subject() (permissions.Subject, bool, error) {
	p := c.Permissions()
	if p == nil {
		return permissions.Subject{}, false, errNoPermissions
	}
	if c.user == nil {
		return permissions.Subject{}, false, nil
	}
	return p.For(c.user.Subject()), true, nil
}

func (c *Ctx) check(f func(s permissions.Subject, ctx context.Context) (bool, error)) (bool, error) {
	s, ok, err := c.subject()
	if !ok || err != nil {
		return false, err
	}
	return f(s, c.Context())
}

// Access is the signed-in user's roles and permissions (empty without
// one).
func (c *Ctx) Access() (permissions.Access, error) {
	s, ok, err := c.subject()
	if !ok || err != nil {
		return permissions.Access{}, err
	}
	return s.Access(c.Context())
}

// Can is whether the signed-in user may do permission; with a resource,
// the permission's rule decides (App.PermissionRule). False without a
// user.
func (c *Ctx) Can(permission string, resource ...any) (bool, error) {
	return c.check(func(s permissions.Subject, ctx context.Context) (bool, error) {
		return s.Can(ctx, permission, resource...)
	})
}

// CanAll is whether the signed-in user may do every one of permissions.
func (c *Ctx) CanAll(names []string, resource ...any) (bool, error) {
	return c.check(func(s permissions.Subject, ctx context.Context) (bool, error) {
		return s.CanAll(ctx, names, resource...)
	})
}

// CanAny is whether the signed-in user may do one of permissions.
func (c *Ctx) CanAny(names []string, resource ...any) (bool, error) {
	return c.check(func(s permissions.Subject, ctx context.Context) (bool, error) {
		return s.CanAny(ctx, names, resource...)
	})
}

// HasRole is whether the signed-in user has one of roles (a super admin
// has every role).
func (c *Ctx) HasRole(roles ...string) (bool, error) {
	return c.check(func(s permissions.Subject, ctx context.Context) (bool, error) {
		return s.HasRole(ctx, roles...)
	})
}

// Authorize is nil when the signed-in user may do permission; else the
// error to return: 403 { error, required }, or 401 without a user.
func (c *Ctx) Authorize(permission string, resource ...any) error {
	s, ok, err := c.subject()
	if err != nil {
		return err
	}
	if !ok {
		_, err := unauthorized("Not authenticated.")
		return err
	}
	return s.Authorize(c.Context(), permission, resource...)
}
