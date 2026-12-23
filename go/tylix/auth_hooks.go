package tylix

import (
	"errors"

	"go.tylix.dev/db"
	"go.tylix.dev/ordered"
	"go.tylix.dev/validate"
)

// Customizing the auth routes, what editing the generated AuthController
// does in Node:
//
//	type Signup struct {
//		Company string `json:"company" validate:"max_length=100"`
//	}
//
//	app.Auth().
//		RegisterFields(validate.SchemaOf[Signup]()).   // users.company, from the sign-up form
//		OnRegister(func(c *tylix.Ctx, user tylix.Row) error {
//			id, _ := user.Get("id")
//			_, err := c.DB().Table("teams").Insert(c.Context(), ordered.New("owner_id", id))
//			return err
//		}).
//		OnLogin(func(c *tylix.Ctx, user tylix.Row) error {
//			if banned, _ := user.Get("banned_at"); banned != nil {
//				return tylix.JSON(403, tylix.Map{"error": "This account is closed."})
//			}
//			return nil
//		}).
//		MeFields(func(c *tylix.Ctx, user tylix.Row, me *ordered.Object) error {
//			me.Set("plan", "pro")
//			return nil
//		})

// Row is a database row: column names and values, in order.
type Row = db.Row

// AuthHook runs with the user a sign-up or sign-in is about.
type AuthHook func(c *Ctx, user Row) error

type authHooks struct {
	registerFields validate.Schema
	onRegister     []AuthHook
	onLogin        []AuthHook
	meFields       []func(c *Ctx, user Row, me *ordered.Object) error
	onEvent        []func(c *Ctx, event AuthEvent)
}

// RegisterFields adds fields to the sign-up form: checked with the
// built-in ones (their errors in the same 422), then stored in the users
// row's columns of the same names (add them with a migration).
func (a *App) RegisterFields(schema validate.Schema) *App {
	a.hooks.registerFields = append(a.hooks.registerFields, schema...)
	return a
}

// OnRegister runs after a sign-up creates the user, in the same
// transaction: an error undoes the sign-up and is the answer (a
// *ValidationError answers 422, JSON(...) its own status). The reply and
// the verification mail use the user as the hooks left it.
func (a *App) OnRegister(hook AuthHook) *App {
	a.hooks.onRegister = append(a.hooks.onRegister, hook)
	return a
}

// OnLogin runs once a sign-in has checked out (password, passkey, sign-in
// link or a provider, and the code when the account has two-factor
// sign-in), before the session starts: an error refuses it and
// is the answer. A provider's sign-in goes back to the login page instead,
// with error=signin_refused.
func (a *App) OnLogin(hook AuthHook) *App {
	a.hooks.onLogin = append(a.hooks.onLogin, hook)
	return a
}

// MeFields adds fields to GET /api/me (and so to the user the browser
// has): me is the user without its password, with access when the app
// has roles and permissions.
func (a *App) MeFields(add func(c *Ctx, user Row, me *ordered.Object) error) *App {
	a.hooks.meFields = append(a.hooks.meFields, add)
	return a
}

// registerExtras checks the app's register fields: the values to store,
// and errs with their messages added (the built-in ones first).
func registerExtras(c *Ctx, schema validate.Schema, errs *ordered.Object) (*ordered.Object, *ordered.Object, error) {
	if len(schema) == 0 {
		return nil, errs, nil
	}
	data, err := c.Validate(schema)
	var invalid *ValidationError
	switch {
	case errors.As(err, &invalid):
		if errs == nil {
			errs = ordered.New()
		}
		for _, k := range invalid.Errors.Keys() {
			if _, taken := errs.Get(k); !taken {
				v, _ := invalid.Errors.Get(k)
				errs.Set(k, v)
			}
		}
		return nil, errs, nil
	case err != nil:
		return nil, nil, err
	}
	return data, errs, nil
}
