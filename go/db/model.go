package db

import (
	"context"
	"fmt"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"unicode"

	"go.tylix.dev/ordered"
)

// Model marks a struct as a table, the way @tylix/orm's Model is a table
// as a class. Embed it, with the table's settings as its tag; the other
// fields are the columns, named by their json tags:
//
//	type Post struct {
//		db.Model `table:"posts" softDeletes:"true" fillable:"title,body,user_id"`
//
//		ID        int64  `json:"id"`
//		Title     string `json:"title"`
//		Body      string `json:"body"`
//		UserID    int64  `json:"user_id"`
//		DeletedAt *string `json:"deleted_at"`
//		CreatedAt string `json:"created_at"`
//		UpdatedAt string `json:"updated_at"`
//	}
//
//	post, err := db.Find[Post](ctx, d, 7)                      // nil when missing
//	mine, err := db.Models[Post](d).Where("user_id", 3).Latest().Get(ctx)
//	post, err = db.Create[Post](ctx, d, db.Map{"title": "Hi", "body": "..."})
//	post, err = db.Update[Post](ctx, d, post.ID, db.Map{"title": "Hello"})
//	ok, err := db.Delete[Post](ctx, d, post.ID)                // sets deleted_at
//
// Tags: table (default: the snake_case plural of the type's name), key
// (default id), timestamps ("false": no created_at/updated_at),
// softDeletes ("true": Delete sets deleted_at and queries skip deleted
// rows), fillable (the columns Create and Update accept; none listed:
// every column but the key and the timestamps). As in the ORM, Create and
// Update keep only the fillable columns, set the timestamps, and return
// the stored row.
type Model struct{}

// Map is a row's values by column (Create, Update, Where...).
type Map = map[string]any

// ModelInfo is a model's settings, read from its Model tag.
type ModelInfo struct {
	Name        string
	Table       string
	Key         string
	Timestamps  bool
	SoftDeletes bool
	Fillable    []string
}

var modelInfos sync.Map // reflect.Type -> ModelInfo

var modelType = reflect.TypeFor[Model]()

// InfoOf reads T's Model tag. T must be a struct embedding Model.
func InfoOf[T any]() ModelInfo {
	t := reflect.TypeFor[T]()
	if v, ok := modelInfos.Load(t); ok {
		return v.(ModelInfo)
	}
	if t.Kind() != reflect.Struct {
		panic(fmt.Sprintf("db: %v is not a struct embedding db.Model", t))
	}
	var tag reflect.StructTag
	found := false
	for i := range t.NumField() {
		f := t.Field(i)
		if f.Anonymous && f.Type == modelType {
			tag, found = f.Tag, true
			break
		}
	}
	if !found {
		panic(fmt.Sprintf("db: %v doesn't embed db.Model (tylix.Model)", t))
	}
	info := ModelInfo{
		Name:        t.Name(),
		Table:       tag.Get("table"),
		Key:         tag.Get("key"),
		Timestamps:  tag.Get("timestamps") != "false",
		SoftDeletes: tag.Get("softDeletes") == "true",
	}
	if info.Table == "" {
		info.Table = snakeCase(t.Name()) + "s"
	}
	if info.Key == "" {
		info.Key = "id"
	}
	for _, f := range strings.Split(tag.Get("fillable"), ",") {
		if f = strings.TrimSpace(f); f != "" {
			info.Fillable = append(info.Fillable, f)
		}
	}
	modelInfos.Store(t, info)
	return info
}

func snakeCase(name string) string {
	var b strings.Builder
	runes := []rune(name)
	for i, r := range runes {
		if unicode.IsUpper(r) {
			if i > 0 && (unicode.IsLower(runes[i-1]) || i+1 < len(runes) && unicode.IsLower(runes[i+1])) {
				b.WriteByte('_')
			}
			b.WriteRune(unicode.ToLower(r))
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// object turns values (*ordered.Object, a map, or a struct with json
// tags) into a row's values. A map's keys are sorted, so the SQL is the
// same every time.
func object(values any) (*ordered.Object, error) {
	switch v := values.(type) {
	case nil:
		return &ordered.Object{}, nil
	case *ordered.Object:
		return v.Clone(), nil
	case map[string]any:
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		o := &ordered.Object{}
		for _, k := range keys {
			o.Set(k, v[k])
		}
		return o, nil
	}
	data, err := ordered.Marshal(values)
	if err != nil {
		return nil, newError("values: %v", err)
	}
	o, err := ordered.DecodeObject(data)
	if err != nil {
		return nil, newError("values need named fields, got %T", values)
	}
	return o, nil
}

// fillable keeps the columns Create and Update may set.
func (m ModelInfo) fillable(values *ordered.Object, what string) (*ordered.Object, error) {
	kept := &ordered.Object{}
	for _, f := range values.Fields() {
		ok := slices.Contains(m.Fillable, f.Key)
		if len(m.Fillable) == 0 {
			ok = f.Key != m.Key && f.Key != "created_at" && f.Key != "updated_at"
		}
		if ok {
			kept.Set(f.Key, f.Value)
		}
	}
	if kept.Len() == 0 {
		return nil, newError("No fillable fields provided for %s.%s()", m.Name, what)
	}
	return kept, nil
}

// ModelQuery is a query on a model's table that gives models back. With
// soft deletes, deleted rows are left out unless it came from WithTrashed.
type ModelQuery[T any] struct {
	q    *Query
	info ModelInfo
}

// Models starts a query on T's table.
func Models[T any](d *DB) *ModelQuery[T] {
	info := InfoOf[T]()
	q := d.Table(info.Table)
	if info.SoftDeletes {
		q = q.WhereNull("deleted_at")
	}
	return &ModelQuery[T]{q: q, info: info}
}

// WithTrashed is Models with soft-deleted rows included.
func WithTrashed[T any](d *DB) *ModelQuery[T] {
	info := InfoOf[T]()
	return &ModelQuery[T]{q: d.Table(info.Table), info: info}
}

// OnlyTrashed is the soft-deleted rows only.
func OnlyTrashed[T any](d *DB) *ModelQuery[T] {
	info := InfoOf[T]()
	return &ModelQuery[T]{q: d.Table(info.Table).WhereNotNull("deleted_at"), info: info}
}

func (m *ModelQuery[T]) with(q *Query) *ModelQuery[T] { return &ModelQuery[T]{q: q, info: m.info} }

// Where is column = value (IS NULL for nil).
func (m *ModelQuery[T]) Where(column string, value any) *ModelQuery[T] {
	return m.with(m.q.Where(column, value))
}

// WhereNot is column <> value (IS NOT NULL for nil).
func (m *ModelQuery[T]) WhereNot(column string, value any) *ModelQuery[T] {
	return m.with(m.q.WhereNot(column, value))
}

// WhereOp is column <op> value (see Query.WhereOp).
func (m *ModelQuery[T]) WhereOp(column, op string, value any) *ModelQuery[T] {
	return m.with(m.q.WhereOp(column, op, value))
}

// WhereIn is column IN (...).
func (m *ModelQuery[T]) WhereIn(column string, values []any) *ModelQuery[T] {
	return m.with(m.q.WhereIn(column, values))
}

// WhereNotIn is column NOT IN (...).
func (m *ModelQuery[T]) WhereNotIn(column string, values []any) *ModelQuery[T] {
	return m.with(m.q.WhereNotIn(column, values))
}

// WhereNull is column IS NULL.
func (m *ModelQuery[T]) WhereNull(column string) *ModelQuery[T] {
	return m.with(m.q.WhereNull(column))
}

// WhereNotNull is column IS NOT NULL.
func (m *ModelQuery[T]) WhereNotNull(column string) *ModelQuery[T] {
	return m.with(m.q.WhereNotNull(column))
}

// OrderBy adds an ORDER BY column.
func (m *ModelQuery[T]) OrderBy(column string, dir Direction) *ModelQuery[T] {
	return m.with(m.q.OrderBy(column, dir))
}

// Latest is newest first (created_at, or the column given).
func (m *ModelQuery[T]) Latest(column ...string) *ModelQuery[T] {
	return m.with(m.q.Latest(column...))
}

// Oldest is oldest first (created_at, or the column given).
func (m *ModelQuery[T]) Oldest(column ...string) *ModelQuery[T] {
	return m.with(m.q.Oldest(column...))
}

// Select reads only these columns (the other fields stay zero).
func (m *ModelQuery[T]) Select(columns ...string) *ModelQuery[T] {
	return m.with(m.q.Select(columns...))
}

// Limit sets LIMIT.
func (m *ModelQuery[T]) Limit(n int64) *ModelQuery[T] { return m.with(m.q.Limit(n)) }

// Offset sets OFFSET.
func (m *ModelQuery[T]) Offset(n int64) *ModelQuery[T] { return m.with(m.q.Offset(n)) }

// Get is every matching model.
func (m *ModelQuery[T]) Get(ctx context.Context) ([]T, error) {
	rows, err := m.q.Get(ctx)
	if err != nil {
		return nil, err
	}
	return DecodeAll[T](rows)
}

// First is the first matching model, or nil.
func (m *ModelQuery[T]) First(ctx context.Context) (*T, error) {
	row, err := m.q.First(ctx)
	if err != nil || row == nil {
		return nil, err
	}
	v, err := Decode[T](row)
	if err != nil {
		return nil, err
	}
	return &v, nil
}

// Find is the model with this key, or nil.
func (m *ModelQuery[T]) Find(ctx context.Context, id any) (*T, error) {
	return m.Where(m.info.Key, id).First(ctx)
}

// Count is how many rows match.
func (m *ModelQuery[T]) Count(ctx context.Context) (int64, error) { return m.q.Count(ctx) }

// Exists is whether any row matches.
func (m *ModelQuery[T]) Exists(ctx context.Context) (bool, error) { return m.q.Exists(ctx) }

// Pluck is one column of every matching row.
func (m *ModelQuery[T]) Pluck(ctx context.Context, column string) ([]any, error) {
	return m.q.Pluck(ctx, column)
}

// Paginate is Model.paginate(): one page of models and
// { page, limit, total, totalPages }, with page from 1 and limit from 1
// to 100.
func (m *ModelQuery[T]) Paginate(ctx context.Context, page, limit int64) (Page[T], error) {
	rows, err := m.q.Paginate(ctx, page, limit)
	if err != nil {
		return Page[T]{}, err
	}
	data, err := DecodeAll[T](rows.Data)
	if err != nil {
		return Page[T]{}, err
	}
	return Page[T]{Data: data, Meta: rows.Meta}, nil
}

// Update updates every matching row with updated_at set (no fillable
// filter: for check-and-set, as Model.updateWhere) and returns how many
// changed.
func (m *ModelQuery[T]) Update(ctx context.Context, values any) (int64, error) {
	v, err := object(values)
	if err != nil {
		return 0, err
	}
	if m.info.Timestamps {
		v.Set("updated_at", NowISO())
	}
	return m.q.Update(ctx, v)
}

// Delete deletes every matching row (sets deleted_at with soft deletes)
// and returns how many there were.
func (m *ModelQuery[T]) Delete(ctx context.Context) (int64, error) {
	if !m.info.SoftDeletes {
		return m.q.Delete(ctx)
	}
	v := ordered.New("deleted_at", NowISO())
	if m.info.Timestamps {
		v.Set("updated_at", NowISO())
	}
	return m.q.WhereNull("deleted_at").Update(ctx, v)
}

// Rows is the plain query (rows as *ordered.Object).
func (m *ModelQuery[T]) Rows() *Query { return m.q }

// Page is one page of Paginate.
type Page[T any] struct {
	Data []T      `json:"data"`
	Meta PageMeta `json:"meta"`
}

// PageMeta is Model.paginate()'s meta.
type PageMeta struct {
	Page       int64 `json:"page"`
	Limit      int64 `json:"limit"`
	Total      int64 `json:"total"`
	TotalPages int64 `json:"totalPages"`
}

// Find is the model with this key, or nil (Model.find).
func Find[T any](ctx context.Context, d *DB, id any) (*T, error) {
	return Models[T](d).Find(ctx, id)
}

// All is every model (Model.all, without soft-deleted rows).
func All[T any](ctx context.Context, d *DB) ([]T, error) { return Models[T](d).Get(ctx) }

// Create inserts a row from the fillable values (Model.create), with
// created_at and updated_at set, and returns it as stored.
func Create[T any](ctx context.Context, d *DB, values any) (*T, error) {
	info := InfoOf[T]()
	v, err := object(values)
	if err != nil {
		return nil, err
	}
	if v, err = info.fillable(v, "create"); err != nil {
		return nil, err
	}
	if info.Timestamps {
		now := NowISO()
		v.Set("created_at", now)
		v.Set("updated_at", now)
	}
	row, err := d.Table(info.Table).InsertReturning(ctx, v, info.Key)
	if err != nil {
		return nil, err
	}
	created, err := Decode[T](row)
	if err != nil {
		return nil, err
	}
	return &created, nil
}

// Update sets the fillable values on the row with this key
// (Model.update), with updated_at, and returns it as stored: nil when
// there is no such row.
func Update[T any](ctx context.Context, d *DB, id any, values any) (*T, error) {
	info := InfoOf[T]()
	v, err := object(values)
	if err != nil {
		return nil, err
	}
	if v, err = info.fillable(v, "update"); err != nil {
		return nil, err
	}
	if info.Timestamps {
		v.Set("updated_at", NowISO())
	}
	rows, returned, err := d.Table(info.Table).Where(info.Key, id).UpdateReturning(ctx, v)
	if err != nil {
		return nil, err
	}
	if !returned {
		return Find[T](ctx, d, id)
	}
	// As Find would: a soft-deleted row is not there.
	if len(rows) == 0 || (info.SoftDeletes && deleted(rows[0])) {
		return nil, nil
	}
	updated, err := Decode[T](rows[0])
	if err != nil {
		return nil, err
	}
	return &updated, nil
}

// deleted is a row with deleted_at set.
func deleted(row Row) bool {
	v, ok := row.Get("deleted_at")
	return ok && v != nil
}

// UpdateWhere updates every row matching where (Model.updateWhere: no
// fillable filter, updated_at set) and returns how many changed:
//
//	claimed, err := db.UpdateWhere[Job](ctx, d, db.Map{"id": id, "status": "pending"}, db.Map{"status": "processing"})
func UpdateWhere[T any](ctx context.Context, d *DB, where, values any) (int64, error) {
	conditions, err := object(where)
	if err != nil {
		return 0, err
	}
	if conditions.Len() == 0 {
		return 0, newError("%s.updateWhere() needs at least one condition.", InfoOf[T]().Name)
	}
	q := WithTrashed[T](d)
	for _, f := range conditions.Fields() {
		q = q.Where(f.Key, f.Value)
	}
	return q.Update(ctx, values)
}

// Delete deletes the row with this key (sets deleted_at with soft
// deletes) and reports whether there was one.
func Delete[T any](ctx context.Context, d *DB, id any) (bool, error) {
	n, err := Models[T](d).Where(InfoOf[T]().Key, id).Delete(ctx)
	return n > 0, err
}

// Destroy deletes rows by key and returns how many there were
// (Model.destroy).
func Destroy[T any](ctx context.Context, d *DB, ids ...any) (int64, error) {
	if len(ids) == 0 {
		return 0, newError("%s.destroy() needs at least one id.", InfoOf[T]().Name)
	}
	return Models[T](d).WhereIn(InfoOf[T]().Key, ids).Delete(ctx)
}

// ForceDelete removes the row even with soft deletes.
func ForceDelete[T any](ctx context.Context, d *DB, id any) (bool, error) {
	n, err := WithTrashed[T](d).Where(InfoOf[T]().Key, id).Rows().Delete(ctx)
	return n > 0, err
}

// Restore brings a soft-deleted row back.
func Restore[T any](ctx context.Context, d *DB, id any) (bool, error) {
	n, err := OnlyTrashed[T](d).Where(InfoOf[T]().Key, id).Rows().Update(ctx, ordered.New("deleted_at", nil))
	return n > 0, err
}

func matching[T any](d *DB, attributes any, what string) (*ModelQuery[T], *ordered.Object, error) {
	attrs, err := object(attributes)
	if err != nil {
		return nil, nil, err
	}
	if attrs.Len() == 0 {
		return nil, nil, newError("%s.%s() needs at least one attribute to match on.", InfoOf[T]().Name, what)
	}
	q := Models[T](d)
	for _, f := range attrs.Fields() {
		q = q.Where(f.Key, f.Value)
	}
	return q, attrs, nil
}

func merged(a *ordered.Object, values any) (*ordered.Object, error) {
	v, err := object(values)
	if err != nil {
		return nil, err
	}
	out := a.Clone()
	for _, f := range v.Fields() {
		out.Set(f.Key, f.Value)
	}
	return out, nil
}

// FirstOrCreate is the first row matching attributes, or a new one made
// from attributes and values (Model.firstOrCreate):
//
//	user, err := db.FirstOrCreate[User](ctx, d, db.Map{"email": "a@b.com"}, db.Map{"name": "Ann"})
func FirstOrCreate[T any](ctx context.Context, d *DB, attributes, values any) (*T, error) {
	q, attrs, err := matching[T](d, attributes, "firstOrCreate")
	if err != nil {
		return nil, err
	}
	if existing, err := q.First(ctx); err != nil || existing != nil {
		return existing, err
	}
	all, err := merged(attrs, values)
	if err != nil {
		return nil, err
	}
	return Create[T](ctx, d, all)
}

// UpdateOrCreate updates the first row matching attributes with values,
// or creates one from both (Model.updateOrCreate):
//
//	setting, err := db.UpdateOrCreate[Setting](ctx, d, db.Map{"key": "theme"}, db.Map{"value": "dark"})
func UpdateOrCreate[T any](ctx context.Context, d *DB, attributes, values any) (*T, error) {
	q, attrs, err := matching[T](d, attributes, "updateOrCreate")
	if err != nil {
		return nil, err
	}
	row, err := q.Rows().First(ctx)
	if err != nil {
		return nil, err
	}
	if row == nil {
		all, err := merged(attrs, values)
		if err != nil {
			return nil, err
		}
		return Create[T](ctx, d, all)
	}
	info := InfoOf[T]()
	v, err := object(values)
	if err != nil {
		return nil, err
	}
	if _, err := info.fillable(v, "update"); err != nil {
		// Nothing fillable to change: the row as it is (as in Node).
		out, err := Decode[T](row)
		return &out, err
	}
	key, _ := row.Get(info.Key)
	return Update[T](ctx, d, key, v)
}

// BelongsTo is the parent a foreign key points at (Model.belongsTo): nil
// for a nil key or a missing row.
//
//	author, err := db.BelongsTo[User](ctx, d, post.UserID)
func BelongsTo[P any](ctx context.Context, d *DB, foreignKey any) (*P, error) {
	if foreignKey == nil {
		return nil, nil
	}
	if rv := reflect.ValueOf(foreignKey); rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return nil, nil
		}
		foreignKey = rv.Elem().Interface()
	}
	return Find[P](ctx, d, foreignKey)
}

// HasMany is the children whose foreignKey column holds key
// (Model.hasMany), as a query to narrow or order:
//
//	posts, err := db.HasMany[Post](d, "user_id", user.ID).Latest().Get(ctx)
func HasMany[C any](d *DB, foreignKey string, key any) *ModelQuery[C] {
	return Models[C](d).Where(foreignKey, key)
}

// Eager loading: the relations of many rows, one query per relation
// (WHERE key IN (...)) instead of one per row. Results are keyed by
// KeyOf(key), so a BIGINT read as a string or a number matches either way.
//
//	ids := make([]any, len(posts))
//	for i, p := range posts { ids[i] = p.ID }
//	comments, err := db.HasManyIn[Comment](ctx, d, "post_id", ids)
//	for _, p := range posts { p.Comments = comments[db.KeyOf(p.ID)] }
//
//	authors, err := db.BelongsToIn[User](ctx, d, userIDs)  // map key -> *User

// eagerChunk keys go in one query: far below every database's limit.
const eagerChunk = 1000

// KeyOf is the text a key compares by in HasManyIn and BelongsToIn: "7"
// for 7, int64(7), 7.0 or "7"; "" for nil.
func KeyOf(key any) string {
	if key == nil {
		return ""
	}
	rv := reflect.ValueOf(key)
	if rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return ""
		}
		key = rv.Elem().Interface()
	}
	switch v := key.(type) {
	case float64:
		if v == float64(int64(v)) {
			return fmt.Sprint(int64(v))
		}
	case float32:
		if v == float32(int64(v)) {
			return fmt.Sprint(int64(v))
		}
	}
	return fmt.Sprint(key)
}

// rowsIn is the model T's rows (its scopes applied) whose column is one
// of keys, nil and repeated keys left out.
func rowsIn[T any](ctx context.Context, d *DB, column string, keys []any) ([]Row, error) {
	seen := map[string]bool{}
	unique := make([]any, 0, len(keys))
	for _, k := range keys {
		s := KeyOf(k)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		if rv := reflect.ValueOf(k); rv.Kind() == reflect.Pointer {
			k = rv.Elem().Interface()
		}
		unique = append(unique, k)
	}
	var out []Row
	for i := 0; i < len(unique); i += eagerChunk {
		rows, err := Models[T](d).q.WhereIn(column, unique[i:min(i+eagerChunk, len(unique))]).Get(ctx)
		if err != nil {
			return nil, err
		}
		out = append(out, rows...)
	}
	return out, nil
}

// HasManyIn is the children of many parents in one query: the rows of C
// whose foreignKey is one of keys, grouped by KeyOf(foreign key). A
// parent without children has no entry (a nil slice).
func HasManyIn[C any](ctx context.Context, d *DB, foreignKey string, keys []any) (map[string][]C, error) {
	rows, err := rowsIn[C](ctx, d, foreignKey, keys)
	if err != nil {
		return nil, err
	}
	out := make(map[string][]C, len(keys))
	for _, row := range rows {
		fk, _ := row.Get(foreignKey)
		child, err := Decode[C](row)
		if err != nil {
			return nil, err
		}
		k := KeyOf(fk)
		out[k] = append(out[k], child)
	}
	return out, nil
}

// BelongsToIn is the parents many rows point at, in one query: the rows
// of P whose key is one of keys, by KeyOf(key). A missing parent has no
// entry.
func BelongsToIn[P any](ctx context.Context, d *DB, keys []any) (map[string]*P, error) {
	info := InfoOf[P]()
	rows, err := rowsIn[P](ctx, d, info.Key, keys)
	if err != nil {
		return nil, err
	}
	out := make(map[string]*P, len(rows))
	for _, row := range rows {
		k, _ := row.Get(info.Key)
		parent, err := Decode[P](row)
		if err != nil {
			return nil, err
		}
		out[KeyOf(k)] = &parent
	}
	return out, nil
}
