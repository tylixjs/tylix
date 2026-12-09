// Package permissions is roles and permissions (`tylix make:permissions`)
// for the Go backend: the same tables, wildcards, denies, inheritance,
// teams and expiring assignments as @tylix/permissions, so a role given in
// Node's admin page applies to Go routes at once.
//
// superAdmin and defaultRoles come from app/permissions (resolved by
// `tylix build` into .tylix/config.json). Resource rules written in
// JavaScript don't run in Go: register Go ones with Permissions.Rule.
package permissions

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/tylixjs/tylix/go/clock"
	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/ordered"
)

// Access is what a subject may do, as the browser receives it
// (user.access on /api/me).
type Access struct {
	Roles       []string
	Permissions []string
	Denied      []string
	SuperAdmin  bool
}

// Object is the access as JSON: { roles, permissions, denied, superAdmin }.
func (a Access) Object() *ordered.Object {
	list := func(s []string) []any {
		out := make([]any, len(s))
		for i, v := range s {
			out[i] = v
		}
		return out
	}
	return ordered.New("roles", list(a.Roles), "permissions", list(a.Permissions), "denied", list(a.Denied), "superAdmin", a.SuperAdmin)
}

// Allows is allows(): a super admin may do anything; a matching deny beats
// any allow.
func (a Access) Allows(permission string) bool {
	if a.SuperAdmin {
		return true
	}
	for _, d := range a.Denied {
		if Matches(d, permission) {
			return false
		}
	}
	for _, p := range a.Permissions {
		if Matches(p, permission) {
			return true
		}
	}
	return false
}

// HasRole is whether the subject has role.
func (a Access) HasRole(role string) bool {
	for _, r := range a.Roles {
		if r == role {
			return true
		}
	}
	return false
}

// Matches is matches(grant, requested): "*" is everything; a trailing "*"
// covers one or more segments, a "*" elsewhere exactly one; "a,b" is
// either.
func Matches(grant, requested string) bool {
	if grant == requested || grant == "*" {
		return true
	}
	g := strings.Split(grant, ".")
	r := strings.Split(requested, ".")
	for i, seg := range g {
		last := i == len(g)-1
		if seg == "*" {
			if i >= len(r) {
				return false
			}
			if last {
				return true
			}
			if r[i] == "" {
				return false
			}
			continue
		}
		if i >= len(r) {
			return false
		}
		if strings.Contains(seg, ",") {
			found := false
			for _, s := range strings.Split(seg, ",") {
				if strings.TrimSpace(s) == r[i] {
					found = true
				}
			}
			if !found {
				return false
			}
		} else if seg != r[i] {
			return false
		}
	}
	return len(g) == len(r)
}

// RuleInput is what a resource rule decides on.
type RuleInput struct {
	User     any
	Resource any
	// Granted is whether the subject's stored permissions allow it.
	Granted bool
	Access  Access
	// Team is the team checked in ("" for global).
	Team string
}

// Rule decides a check that has a resource.
type Rule func(RuleInput) bool

// Permissions are the app's roles and permissions.
type Permissions struct {
	db           *db.DB
	superAdmin   []string
	defaultRoles []string
	subjectType  string
	rules        map[string]Rule
}

func strs(v any) []string {
	switch x := v.(type) {
	case string:
		return []string{x}
	case []any:
		var out []string
		for _, item := range x {
			if s, ok := item.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

// New is roles and permissions over the app's tables. config is
// { superAdmin, defaultRoles } (the "permissions" key of
// .tylix/config.json), or nil.
func New(d *db.DB, config *ordered.Object) *Permissions {
	p := &Permissions{db: d, subjectType: "user", rules: map[string]Rule{}}
	if config != nil {
		v, _ := config.Get("superAdmin")
		p.superAdmin = strs(v)
		v, _ = config.Get("defaultRoles")
		p.defaultRoles = strs(v)
	}
	return p
}

// Rule registers a rule for checks with a resource.
func (p *Permissions) Rule(permission string, rule Rule) *Permissions {
	p.rules[permission] = rule
	return p
}

// text is a column as text (numbers too).
func text(row db.Row, key string) (string, bool) {
	v, _ := row.Get(key)
	switch x := v.(type) {
	case string:
		return x, true
	case nil:
		return "", false
	}
	if f, ok := ordered.Number(v); ok {
		return ordered.FormatNumber(f), true
	}
	return "", false
}

func msFromISO(s string) (int64, bool) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05.999999999", "2006-01-02T15:04:05.999999999", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UnixMilli(), true
		}
	}
	return 0, false
}

// active: an assignment counts when it hasn't expired, and is either
// global or for the team asked about.
func active(row db.Row, team string, now int64) bool {
	expired := false
	switch v, _ := row.Get("expires_at"); x := v.(type) {
	case string:
		if t, ok := msFromISO(x); x != "" && ok {
			expired = t <= now
		}
	default:
		if n, ok := db.Int64(v); v != nil && ok {
			expired = n <= now
		}
	}
	scope, scoped := text(row, "team")
	return !expired && (!scoped || team != "" && scope == team)
}

// SubjectID is the id of a subject: a user row, req.user ({ userId }), or
// an id.
func SubjectID(subject any) (string, bool) {
	switch x := subject.(type) {
	case string:
		return x, true
	case *ordered.Object:
		for _, k := range []string{"id", "userId", "sub", "_id"} {
			if v, ok := x.Get(k); ok && v != nil {
				return SubjectID(v)
			}
		}
		return "", false
	case nil:
		return "", false
	}
	if f, ok := ordered.Number(subject); ok {
		return ordered.FormatNumber(f), true
	}
	if n, ok := db.Int64(subject); ok {
		return ordered.FormatNumber(float64(n)), true
	}
	return "", false
}

// Installed is whether the app has the permission tables.
func (p *Permissions) Installed(ctx context.Context) (bool, error) {
	return p.db.HasTable(ctx, "model_has_roles")
}

// Access is the access snapshot of a subject, for team ("" for global).
func (p *Permissions) Access(ctx context.Context, subject any, team string) (Access, error) {
	id, ok := SubjectID(subject)
	if !ok {
		return Access{}, nil
	}
	roles, err := p.db.Table("roles").OrderBy("name", db.Asc).Get(ctx)
	if err != nil {
		return Access{}, err
	}
	grants, err := p.db.Table("role_has_permissions").Get(ctx)
	if err != nil {
		return Access{}, err
	}
	inherits, err := p.db.Table("role_inherits").Get(ctx)
	if err != nil {
		return Access{}, err
	}
	assigned, err := p.db.Table("model_has_roles").Where("subject_type", p.subjectType).Where("subject_id", id).Get(ctx)
	if err != nil {
		return Access{}, err
	}
	direct, err := p.db.Table("model_has_permissions").Where("subject_type", p.subjectType).Where("subject_id", id).Get(ctx)
	if err != nil {
		return Access{}, err
	}
	known := map[string]bool{}
	for _, r := range roles {
		if n, ok := text(r, "name"); ok {
			known[n] = true
		}
	}
	parents := map[string][]string{}
	for _, r := range inherits {
		role, ok1 := text(r, "role")
		parent, ok2 := text(r, "parent")
		if ok1 && ok2 {
			parents[role] = append(parents[role], parent)
		}
	}
	now := clock.Now().UnixMilli()
	stack := append([]string(nil), p.defaultRoles...)
	for _, r := range assigned {
		if role, ok := text(r, "role"); ok && active(r, team, now) {
			stack = append(stack, role)
		}
	}
	seen := map[string]bool{}
	for len(stack) > 0 {
		name := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if seen[name] || !known[name] {
			continue
		}
		stack = append(stack, parents[name]...)
		seen[name] = true
	}
	allowed, denied := map[string]bool{}, map[string]bool{}
	for _, r := range grants {
		role, ok1 := text(r, "role")
		perm, ok2 := text(r, "permission")
		if !ok1 || !ok2 || !seen[role] {
			continue
		}
		if deny, ok := strings.CutPrefix(perm, "!"); ok {
			denied[deny] = true
		} else {
			allowed[perm] = true
		}
	}
	for _, r := range direct {
		name, ok := text(r, "permission")
		if !ok || !active(r, team, now) {
			continue
		}
		if effect, _ := text(r, "effect"); effect == "deny" {
			denied[name] = true
		} else {
			allowed[name] = true
		}
	}
	sorted := func(m map[string]bool) []string {
		out := make([]string, 0, len(m))
		for k := range m {
			out = append(out, k)
		}
		sort.Strings(out)
		return out
	}
	access := Access{Roles: sorted(seen), Permissions: sorted(allowed), Denied: sorted(denied)}
	for _, s := range p.superAdmin {
		if seen[s] {
			access.SuperAdmin = true
		}
	}
	return access, nil
}

// Can is permissions.can(user, permission, resource): resource may be nil.
func (p *Permissions) Can(ctx context.Context, user any, permission string, resource any) (bool, error) {
	if resource == nil {
		return p.For(user).Can(ctx, permission)
	}
	return p.For(user).Can(ctx, permission, resource)
}

// HasRole is whether user has role (a super admin has every role).
func (p *Permissions) HasRole(ctx context.Context, user any, role string) (bool, error) {
	return p.For(user).HasRole(ctx, role)
}

// Subject is one user's checks, globally or in one team:
// permissions.for(user, { team }).
//
//	ok, err := perms.For(user).Team("acme").Can(ctx, "invoices.view")
type Subject struct {
	p    *Permissions
	user any
	team string
}

// For is the checks of user: a user row, req.user ({ userId }) or an id.
func (p *Permissions) For(user any) Subject { return Subject{p: p, user: user} }

// Team is the same checks in team: its grants and the global ones.
func (s Subject) Team(team string) Subject {
	s.team = team
	return s
}

// Access is the subject's roles and permissions (inheritance followed,
// expired grants left out).
func (s Subject) Access(ctx context.Context) (Access, error) {
	return s.p.Access(ctx, s.user, s.team)
}

// Can is whether the subject may do permission. With a resource, the
// permission's rule (Permissions.Rule) decides, told whether the stored
// permissions grant it. A super admin may do anything.
func (s Subject) Can(ctx context.Context, permission string, resource ...any) (bool, error) {
	return s.CanAll(ctx, []string{permission}, resource...)
}

// CanAll is whether the subject may do every one of permissions (false
// for none).
func (s Subject) CanAll(ctx context.Context, permissions []string, resource ...any) (bool, error) {
	if len(permissions) == 0 {
		return false, nil
	}
	access, err := s.Access(ctx)
	if err != nil || access.SuperAdmin {
		return access.SuperAdmin, err
	}
	for _, name := range permissions {
		granted := access.Allows(name)
		if rule, ok := s.p.rules[name]; ok && len(resource) > 0 {
			if !rule(RuleInput{User: s.user, Resource: resource[0], Granted: granted, Access: access, Team: s.team}) {
				return false, nil
			}
		} else if !granted {
			return false, nil
		}
	}
	return true, nil
}

// CanAny is whether the subject may do at least one of permissions.
func (s Subject) CanAny(ctx context.Context, permissions []string, resource ...any) (bool, error) {
	for _, name := range permissions {
		ok, err := s.Can(ctx, name, resource...)
		if ok || err != nil {
			return ok, err
		}
	}
	return false, nil
}

// HasRole is whether the subject has any of roles (a super admin has
// every role).
func (s Subject) HasRole(ctx context.Context, roles ...string) (bool, error) {
	access, err := s.Access(ctx)
	if err != nil {
		return false, err
	}
	for _, role := range roles {
		if access.SuperAdmin || access.HasRole(role) {
			return true, nil
		}
	}
	return false, nil
}

// HasAllRoles is whether the subject has every one of roles (false for
// none).
func (s Subject) HasAllRoles(ctx context.Context, roles ...string) (bool, error) {
	access, err := s.Access(ctx)
	if err != nil || len(roles) == 0 {
		return false, err
	}
	for _, role := range roles {
		if !access.SuperAdmin && !access.HasRole(role) {
			return false, nil
		}
	}
	return true, nil
}

// Authorize is nil when the subject may do permission, else a
// *Forbidden (403 { error, required } from a handler).
func (s Subject) Authorize(ctx context.Context, permission string, resource ...any) error {
	ok, err := s.Can(ctx, permission, resource...)
	if err != nil {
		return err
	}
	if !ok {
		return &Forbidden{Permission: permission}
	}
	return nil
}

// Forbidden is a failed Authorize: ForbiddenError in Node.
type Forbidden struct {
	Permission string
}

// ForbiddenMessage is what a refused check answers.
const ForbiddenMessage = "You do not have permission to do that."

func (f *Forbidden) Error() string { return ForbiddenMessage }
