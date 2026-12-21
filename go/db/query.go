package db

import (
	"context"
	"fmt"
	"strings"

	"go.tylix.dev/ordered"
)

// Direction is an ORDER BY direction.
type Direction bool

const (
	Asc  Direction = false
	Desc Direction = true
)

type condition struct {
	column string
	op     string // "=", "<>", "<", "<=", ">", ">=", "LIKE", "NOT LIKE", "IN", "NOT IN"
	value  any
	values []any
}

type order struct {
	column string
	dir    Direction
}

// Query is a query on one table, like the ORM's Model.query():
//
//	d.Table("auth_sessions").Where("user_id", 7).OrderBy("id", db.Desc).Get(ctx)
//	d.Table("users").Where("id", 7).Update(ctx, ordered.New("name", "Ann"))
//
// Each method returns a new query, so a query can be kept and reused.
// Values are always bound, never put into the SQL. Column and table names
// are quoted, so they come from the code, not from requests.
type Query struct {
	db         *DB
	table      string
	conditions []condition
	order      []order
	columns    []string // Select; none: *
	limit      int64    // -1: none
	offset     int64    // -1: none
}

// Table starts a query on one table.
func (d *DB) Table(name string) *Query {
	return &Query{db: d, table: name, limit: -1, offset: -1}
}

func (q *Query) with(c condition) *Query {
	n := *q
	n.conditions = append(append([]condition(nil), q.conditions...), c)
	return &n
}

// Where is column = value (column IS NULL for nil).
func (q *Query) Where(column string, value any) *Query {
	return q.with(condition{column: column, op: "=", value: value})
}

// WhereNot is column <> value (column IS NOT NULL for nil).
func (q *Query) WhereNot(column string, value any) *Query {
	return q.with(condition{column: column, op: "<>", value: value})
}

var operators = map[string]string{
	"=": "=", "!=": "<>", "<>": "<>", "<": "<", "<=": "<=", ">": ">", ">=": ">=",
	"LIKE": "LIKE", "NOT LIKE": "NOT LIKE",
}

// WhereOp is column <op> value, with op one of =, !=, <>, <, <=, >, >=,
// like, not like (as the ORM's where(column, op, value)). LIKE matches
// regardless of case on every database, as in Node. An unknown operator
// panics: it comes from the code, not from a request.
func (q *Query) WhereOp(column, op string, value any) *Query {
	sqlOp, ok := operators[strings.ToUpper(strings.TrimSpace(op))]
	if !ok {
		panic(fmt.Sprintf("db: WhereOp: unknown operator %q", op))
	}
	return q.with(condition{column: column, op: sqlOp, value: value})
}

// WhereIn is column IN (...); an empty list matches nothing.
func (q *Query) WhereIn(column string, values []any) *Query {
	return q.with(condition{column: column, op: "IN", values: values})
}

// WhereNotIn is column NOT IN (...); an empty list matches everything.
func (q *Query) WhereNotIn(column string, values []any) *Query {
	return q.with(condition{column: column, op: "NOT IN", values: values})
}

// WhereNull is column IS NULL.
func (q *Query) WhereNull(column string) *Query { return q.Where(column, nil) }

// WhereNotNull is column IS NOT NULL.
func (q *Query) WhereNotNull(column string) *Query { return q.WhereNot(column, nil) }

// OrderBy adds an ORDER BY column.
func (q *Query) OrderBy(column string, dir Direction) *Query {
	n := *q
	n.order = append(append([]order(nil), q.order...), order{column, dir})
	return &n
}

// Latest is newest first: ORDER BY created_at (or the column given) DESC.
func (q *Query) Latest(column ...string) *Query {
	return q.OrderBy(firstOr(column, "created_at"), Desc)
}

// Oldest is oldest first: ORDER BY created_at (or the column given) ASC.
func (q *Query) Oldest(column ...string) *Query {
	return q.OrderBy(firstOr(column, "created_at"), Asc)
}

func firstOr(values []string, fallback string) string {
	if len(values) > 0 && values[0] != "" {
		return values[0]
	}
	return fallback
}

// Select reads only these columns (Get, First, Paginate).
func (q *Query) Select(columns ...string) *Query {
	c := *q
	c.columns = append([]string(nil), columns...)
	return &c
}

func (q *Query) selected() string {
	if len(q.columns) == 0 {
		return "*"
	}
	quoted := make([]string, len(q.columns))
	for i, c := range q.columns {
		quoted[i] = q.db.Quote(c)
	}
	return strings.Join(quoted, ", ")
}

// Limit sets LIMIT.
func (q *Query) Limit(n int64) *Query {
	c := *q
	c.limit = n
	return &c
}

// Offset sets OFFSET.
func (q *Query) Offset(n int64) *Query {
	c := *q
	c.offset = n
	return &c
}

func (q *Query) whereSQL(params *[]any) string {
	if len(q.conditions) == 0 {
		return ""
	}
	parts := make([]string, 0, len(q.conditions))
	for _, c := range q.conditions {
		col := q.db.Quote(c.column)
		switch {
		case c.op == "=" && c.value == nil:
			parts = append(parts, col+" IS NULL")
		case c.op == "<>" && c.value == nil:
			parts = append(parts, col+" IS NOT NULL")
		case c.op == "IN" && len(c.values) == 0:
			parts = append(parts, "1 = 0")
		case c.op == "NOT IN" && len(c.values) == 0:
			parts = append(parts, "1 = 1")
		case c.op == "IN" || c.op == "NOT IN":
			*params = append(*params, c.values...)
			parts = append(parts, col+" "+c.op+" ("+strings.TrimSuffix(strings.Repeat("?, ", len(c.values)), ", ")+")")
		default:
			op := c.op
			if q.db.dialect.IsPostgres() && (op == "LIKE" || op == "NOT LIKE") {
				op = strings.Replace(op, "LIKE", "ILIKE", 1)
			}
			*params = append(*params, c.value)
			parts = append(parts, col+" "+op+" ?")
		}
	}
	return " WHERE " + strings.Join(parts, " AND ")
}

func (q *Query) selectSQL(columns string) (string, []any) {
	var params []any
	var b strings.Builder
	b.WriteString("SELECT " + columns + " FROM " + q.db.Quote(q.table))
	b.WriteString(q.whereSQL(&params))
	if len(q.order) > 0 {
		parts := make([]string, len(q.order))
		for i, o := range q.order {
			dir := "ASC"
			if o.dir == Desc {
				dir = "DESC"
			}
			parts[i] = q.db.Quote(o.column) + " " + dir
		}
		b.WriteString(" ORDER BY " + strings.Join(parts, ", "))
	}
	if q.limit >= 0 {
		fmt.Fprintf(&b, " LIMIT %d", q.limit)
	}
	if q.offset >= 0 {
		if q.limit < 0 { // SQLite and MySQL need a LIMIT before OFFSET
			switch {
			case q.db.dialect == SQLite:
				b.WriteString(" LIMIT -1")
			case q.db.dialect.IsMySQL():
				b.WriteString(" LIMIT 18446744073709551615")
			}
		}
		fmt.Fprintf(&b, " OFFSET %d", q.offset)
	}
	return b.String(), params
}

// Get is every matching row.
func (q *Query) Get(ctx context.Context) ([]Row, error) {
	query, params := q.selectSQL(q.selected())
	return q.db.All(ctx, query, params...)
}

// First is the first matching row, or nil.
func (q *Query) First(ctx context.Context) (Row, error) {
	query, params := q.Limit(1).selectSQL(q.selected())
	return q.db.Get(ctx, query, params...)
}

// Find is the row whose id is id, or nil.
func (q *Query) Find(ctx context.Context, id any) (Row, error) {
	return q.Where("id", id).First(ctx)
}

// Paginate is one page of rows and { page, limit, total, totalPages }
// (Model.paginate): page from 1, limit from 1 to 100.
func (q *Query) Paginate(ctx context.Context, page, limit int64) (Page[Row], error) {
	page = max(page, 1)
	limit = min(max(limit, 1), 100)
	total, err := q.Count(ctx)
	if err != nil {
		return Page[Row]{}, err
	}
	rows, err := q.Limit(limit).Offset((page - 1) * limit).Get(ctx)
	if err != nil {
		return Page[Row]{}, err
	}
	if rows == nil {
		rows = []Row{}
	}
	return Page[Row]{Data: rows, Meta: PageMeta{Page: page, Limit: limit, Total: total, TotalPages: (total + limit - 1) / limit}}, nil
}

// Count is how many rows match (order, limit and offset don't change it).
func (q *Query) Count(ctx context.Context) (int64, error) {
	c := *q
	c.order, c.limit, c.offset = nil, -1, -1
	query, params := c.selectSQL("COUNT(*) AS count")
	row, err := q.db.Get(ctx, query, params...)
	if err != nil || row == nil {
		return 0, err
	}
	v, _ := row.Get("count")
	n, _ := Int64(v)
	return max(n, 0), nil
}

// Exists is whether any row matches.
func (q *Query) Exists(ctx context.Context) (bool, error) {
	query, params := q.Limit(1).selectSQL("1 AS one")
	row, err := q.db.Get(ctx, query, params...)
	return row != nil, err
}

// Pluck is one column of every matching row.
func (q *Query) Pluck(ctx context.Context, column string) ([]any, error) {
	query, params := q.selectSQL(q.db.Quote(column))
	rows, err := q.db.All(ctx, query, params...)
	if err != nil {
		return nil, err
	}
	out := make([]any, 0, len(rows))
	for _, r := range rows {
		v, _ := r.Get(column)
		out = append(out, v)
	}
	return out, nil
}

func (q *Query) insertSQL(values *ordered.Object) (string, []any, error) {
	if values == nil || values.Len() == 0 {
		return "", nil, newError("insert into %s needs values", q.table)
	}
	cols := make([]string, 0, values.Len())
	params := make([]any, 0, values.Len())
	for _, f := range values.Fields() {
		cols = append(cols, q.db.Quote(f.Key))
		params = append(params, f.Value)
	}
	query := "INSERT INTO " + q.db.Quote(q.table) + " (" + strings.Join(cols, ", ") + ") VALUES (" +
		strings.TrimSuffix(strings.Repeat("?, ", len(cols)), ", ") + ")"
	return query, params, nil
}

// Insert inserts a row and returns its id.
func (q *Query) Insert(ctx context.Context, values *ordered.Object) (int64, error) {
	query, params, err := q.insertSQL(values)
	if err != nil {
		return 0, err
	}
	res, err := q.db.Run(ctx, query, params...)
	if err != nil {
		return 0, err
	}
	if res.LastInsertID == 0 {
		return 0, newError("insert into %s returned no id", q.table)
	}
	return res.LastInsertID, nil
}

// Create is Model.create(): inserts with created_at and updated_at set to
// now and returns the stored row. values is not changed.
func (q *Query) Create(ctx context.Context, values *ordered.Object) (Row, error) {
	now := NowISO()
	v := values.Clone()
	v.Set("created_at", now)
	v.Set("updated_at", now)
	return q.InsertReturning(ctx, v, "id")
}

// InsertReturning inserts a row and returns it as stored (defaults and
// generated columns filled in): one statement with RETURNING * where the
// database has it, else the insert and a read by key.
func (q *Query) InsertReturning(ctx context.Context, values *ordered.Object, key string) (Row, error) {
	if q.db.Dialect().HasReturning() {
		query, params, err := q.insertSQL(values)
		if err != nil {
			return nil, err
		}
		row, err := q.db.Get(ctx, query+" RETURNING *", params...)
		if err == nil && row == nil {
			err = newError("insert into %s returned no row", q.table)
		}
		return row, err
	}
	id, err := q.Insert(ctx, values)
	if err != nil {
		return nil, err
	}
	row, err := q.db.Table(q.table).Where(key, id).First(ctx)
	if err == nil && row == nil {
		err = newError("the new row in %s is gone", q.table)
	}
	return row, err
}

func (q *Query) updateSQL(values *ordered.Object) (string, []any, error) {
	if values == nil || values.Len() == 0 || len(q.conditions) == 0 {
		return "", nil, newError("update() needs values and at least one condition.")
	}
	var params []any
	sets := make([]string, 0, values.Len())
	for _, f := range values.Fields() {
		params = append(params, f.Value)
		sets = append(sets, q.db.Quote(f.Key)+" = ?")
	}
	return "UPDATE " + q.db.Quote(q.table) + " SET " + strings.Join(sets, ", ") + q.whereSQL(&params), params, nil
}

// Update updates every matching row and returns how many changed. It
// needs at least one condition.
func (q *Query) Update(ctx context.Context, values *ordered.Object) (int64, error) {
	query, params, err := q.updateSQL(values)
	if err != nil {
		return 0, err
	}
	res, err := q.db.Run(ctx, query, params...)
	return res.Changes, err
}

// UpdateReturning updates the matching rows and returns them as stored,
// in one statement (RETURNING *). Where the database has no RETURNING
// (MySQL, MariaDB) the rows are updated and ok is false: the caller reads
// them back.
func (q *Query) UpdateReturning(ctx context.Context, values *ordered.Object) (rows []Row, ok bool, err error) {
	if !q.db.Dialect().HasReturning() {
		_, err = q.Update(ctx, values)
		return nil, false, err
	}
	query, params, err := q.updateSQL(values)
	if err != nil {
		return nil, true, err
	}
	rows, err = q.db.All(ctx, query+" RETURNING *", params...)
	return rows, true, err
}

// TouchUpdate is Update with updated_at set to now (Model.update()).
func (q *Query) TouchUpdate(ctx context.Context, values *ordered.Object) (int64, error) {
	v := values.Clone()
	v.Set("updated_at", NowISO())
	return q.Update(ctx, v)
}

// Delete deletes every matching row and returns how many there were. It
// needs at least one condition.
func (q *Query) Delete(ctx context.Context) (int64, error) {
	if len(q.conditions) == 0 {
		return 0, newError("delete() needs at least one condition.")
	}
	var params []any
	query := "DELETE FROM " + q.db.Quote(q.table) + q.whereSQL(&params)
	res, err := q.db.Run(ctx, query, params...)
	return res.Changes, err
}
