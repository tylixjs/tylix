package tylix

import (
	"context"
	"errors"

	"github.com/tylixjs/tylix/go/db"
)

// Model marks a struct as a table (db.Model): embed it with the table's
// settings as its tag.
//
//	type Post struct {
//		tylix.Model `table:"posts" softDeletes:"true" fillable:"title,body,user_id"`
//		ID    int64  `json:"id"`
//		Title string `json:"title"`
//		...
//	}
type Model = db.Model

// Map is a row's values by column.
type Map = db.Map

// Page is one page of a paginated query: { data, meta }.
type Page[T any] = db.Page[T]

var errNoDatabase = errors.New("tylix: this Ctx has no database (it isn't serving a request of an App)")

func (c *Ctx) database() (*db.DB, error) {
	if d := c.DB(); d != nil {
		return d, nil
	}
	return nil, errNoDatabase
}

// Query starts a query on T's table that gives models back (soft-deleted
// rows left out):
//
//	posts, err := tylix.Query[Post](c).Where("user_id", c.User().ID).Latest().Get(c.Context())
func Query[T any](c *Ctx) *db.ModelQuery[T] {
	d, err := c.database()
	if err != nil {
		panic(err)
	}
	return db.Models[T](d)
}

// Find is the model with this key, or nil.
func Find[T any](c *Ctx, id any) (*T, error) {
	d, err := c.database()
	if err != nil {
		return nil, err
	}
	return db.Find[T](c.Context(), d, id)
}

// FindOrFail is the model with this key, or a 404 (abort(404)).
//
//	func show(c *tylix.Ctx) (*Post, error) {
//		id, err := c.ParamInt64("id")
//		if err != nil {
//			return nil, err
//		}
//		return tylix.FindOrFail[Post](c, id)
//	}
func FindOrFail[T any](c *Ctx, id any) (*T, error) {
	found, err := Find[T](c, id)
	if err != nil {
		return nil, err
	}
	if found == nil {
		return nil, Abort(404)
	}
	return found, nil
}

// Create inserts a row from the fillable values and returns it as stored.
func Create[T any](c *Ctx, values any) (*T, error) {
	d, err := c.database()
	if err != nil {
		return nil, err
	}
	return db.Create[T](c.Context(), d, values)
}

// Update sets the fillable values on the row with this key and returns it
// as stored (nil when there is no such row).
func Update[T any](c *Ctx, id any, values any) (*T, error) {
	d, err := c.database()
	if err != nil {
		return nil, err
	}
	return db.Update[T](c.Context(), d, id, values)
}

// Destroy deletes rows by key (sets deleted_at with soft deletes) and
// returns how many there were (Model.destroy). tylix.Delete is the
// DELETE route.
func Destroy[T any](c *Ctx, ids ...any) (int64, error) {
	d, err := c.database()
	if err != nil {
		return 0, err
	}
	return db.Destroy[T](c.Context(), d, ids...)
}

// Transaction runs fn inside a database transaction: committed when fn
// returns nil, rolled back on an error or a panic. Queries made with the
// Ctx fn receives (tylix.Find, tylix.Create, c.DB() with c.Context())
// run in it.
//
//	err := c.Transaction(func(c *tylix.Ctx) error {
//		order, err := tylix.Create[Order](c, tylix.Map{"user_id": id})
//		if err != nil {
//			return err
//		}
//		_, err = tylix.Create[Line](c, tylix.Map{"order_id": order.ID, ...})
//		return err
//	})
func (c *Ctx) Transaction(fn func(c *Ctx) error) error {
	d, err := c.database()
	if err != nil {
		return err
	}
	return d.Transaction(c.Context(), func(ctx context.Context) error {
		inner := *c
		inner.ctx = ctx
		if c.Request != nil {
			inner.Request = c.Request.WithContext(ctx)
		}
		err := fn(&inner)
		c.status = inner.status // c.Status inside fn sets the response's
		return err
	})
}
