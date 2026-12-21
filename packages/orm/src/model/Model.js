import { ConnectionManager } from './ConnectionManager.js'
import { QueryBuilder } from '../query/QueryBuilder.js'
import { addObservers, fire, hasHook, observersOf } from './observers.js'
import { loadRelations } from './relations.js'

export class Model {
  static table = null
  static fillable = []
  static timestamps = true

  static getTable() {
    if (!this.table) {
      throw new Error(`${this.name} must define a static "table" property.`)
    }
    return this.table
  }

  static getAdapter() {
    return ConnectionManager.getAdapter()
  }

  /**
   * Adds observers at runtime (see observers.js for the hooks):
   *   User.observe(UserObserver)
   * Usually they're declared on the model instead: static observers = [...]
   */
  static observe(...observers) {
    addObservers(this, observers)
    return this
  }

  static async all() {
    const adapter = ConnectionManager.getAdapter()
    return adapter.all(`SELECT * FROM ${this.getTable()}`)
  }

  /**
   * Returns a QueryBuilder for fluent filtering:
   *   await Post.query().where("status", "published").orderBy("created_at", "DESC").get()
   */
  static query() {
    return new QueryBuilder(this)
  }

  /**
   * Shortcut for query().where(...):
   *   await Post.where("status", "published").get()
   *   await Post.where("views", ">", 100).first()
   *   await Post.where("deleted_at", null).get()      // IS NULL
   */
  static where(...args) {
    return this.query().where(...args)
  }

  /** Only these columns. Returns a QueryBuilder: await Post.select("id", "title").get() */
  static select(...columns) {
    return this.query().select(...columns)
  }

  /** deleted_at IS NULL. Returns a QueryBuilder: await Post.whereNull("deleted_at").get() */
  static whereNull(field) {
    return this.query().whereNull(field)
  }

  /** verified_at IS NOT NULL. Returns a QueryBuilder. */
  static whereNotNull(field) {
    return this.query().whereNotNull(field)
  }

  /** id IN (1, 2, 3). Returns a QueryBuilder: await Post.whereIn("id", [1, 2]).get() */
  static whereIn(field, values) {
    return this.query().whereIn(field, values)
  }

  /** status NOT IN ("banned", "spam"). Returns a QueryBuilder. */
  static whereNotIn(field, values) {
    return this.query().whereNotIn(field, values)
  }

  /** Newest first. Returns a QueryBuilder: await Post.latest().get() */
  static latest(column = 'created_at') {
    return this.query().latest(column)
  }

  /** Oldest first. Returns a QueryBuilder: await Post.oldest().first() */
  static oldest(column = 'created_at') {
    return this.query().oldest(column)
  }

  static async paginate({ page = 1, limit = 20, where = {}, with: relations = [] } = {}) {
    const safePage = Math.max(1, Math.floor(page))
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)))
    const offset = (safePage - 1) * safeLimit

    let query = this.query()
    for (const [field, value] of Object.entries(where)) {
      query = query.where(field, value)
    }

    const total = await query.count()
    const data = await query.limit(safeLimit).offset(offset).with(relations).get()

    return {
      data,
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    }
  }

  static async find(id) {
    const adapter = ConnectionManager.getAdapter()
    return adapter.get(`SELECT * FROM ${this.getTable()} WHERE id = ?`, [id])
  }

  /** Like find(), but throws (with err.status = 404) when the row is missing. */
  static async findOrFail(id) {
    const row = await this.find(id)
    if (!row) {
      const error = new Error(`${this.name} with id ${id} not found.`)
      error.status = 404
      throw error
    }
    return row
  }

  static async create(input) {
    const adapter = ConnectionManager.getAdapter()
    const observers = observersOf(this)
    const data = await fire(this, observers, 'creating', { ...input })
    const fields = this.fillable.filter((f) => f in data)

    if (fields.length === 0) {
      throw new Error(`No fillable fields provided for ${this.name}.create()`)
    }

    const values = { ...Object.fromEntries(fields.map((f) => [f, data[f]])) }

    if (this.timestamps) {
      const now = new Date().toISOString()
      values.created_at = now
      values.updated_at = now
    }

    const columns = Object.keys(values)
    const placeholders = columns.map(() => '?').join(', ')
    const columnValues = Object.values(values)

    const sql = `INSERT INTO ${this.getTable()} (${columns.join(', ')}) VALUES (${placeholders})`
    // One statement where the database returns the written row; else the
    // insert and a read by id (MySQL, MariaDB, MongoDB).
    const row = adapter.supportsReturning
      ? await adapter.get(`${sql} RETURNING *`, columnValues)
      : await this.find((await adapter.run(sql, columnValues)).lastInsertRowid)
    await fire(this, observers, 'created', row)
    return row
  }

  static async update(id, input) {
    const adapter = ConnectionManager.getAdapter()
    const observers = observersOf(this)
    // The row as it was, for updating/updated hooks; only read when needed.
    const before = hasHook(observers, ['updating', 'updated']) ? await this.find(id) : null
    const data = await fire(this, observers, 'updating', { ...input }, before)
    const fields = this.fillable.filter((f) => f in data)

    if (fields.length === 0) {
      throw new Error(`No fillable fields provided for ${this.name}.update()`)
    }

    const values = { ...Object.fromEntries(fields.map((f) => [f, data[f]])) }

    if (this.timestamps) {
      values.updated_at = new Date().toISOString()
    }

    const setClause = Object.keys(values)
      .map((f) => `${f} = ?`)
      .join(', ')
    const columnValues = Object.values(values)

    const sql = `UPDATE ${this.getTable()} SET ${setClause} WHERE id = ?`
    let row
    if (adapter.supportsReturning) {
      row = await adapter.get(`${sql} RETURNING *`, [...columnValues, id])
    } else {
      await adapter.run(sql, [...columnValues, id])
      row = await this.find(id)
    }
    await fire(this, observers, 'updated', row, before)
    return row
  }

  // Updates every row matching `where` in one statement and returns how
  // many changed. Bulk: observers don't run. Useful for check-and-set:
  //   const claimed = (await Job.updateWhere({ id, status: 'pending' }, { status: 'processing' })) === 1
  static async updateWhere(where, values) {
    const data = { ...values }
    if (this.timestamps) data.updated_at = new Date().toISOString()
    return ConnectionManager.getAdapter().updateWhere(this.getTable(), data, where)
  }

  static async delete(id) {
    const adapter = ConnectionManager.getAdapter()
    const observers = observersOf(this)
    // deleting/deleted hooks get the row; a missing row runs no hooks.
    const row = hasHook(observers, ['deleting', 'deleted']) ? await this.find(id) : null
    if (row) await fire(this, observers, 'deleting', row)
    await adapter.run(`DELETE FROM ${this.getTable()} WHERE id = ?`, [id])
    if (row) await fire(this, observers, 'deleted', row)
    return true
  }

  /**
   * Delete one or more rows by id and return how many actually existed:
   *   await Post.destroy(1)
   *   await Post.destroy(1, 2, 3)
   *   await Post.destroy([1, 2, 3])
   */
  static async destroy(...ids) {
    const flat = ids.flat().filter((id) => id !== undefined && id !== null)
    if (flat.length === 0) {
      throw new Error(`${this.name}.destroy() needs at least one id.`)
    }

    let deleted = 0
    for (const id of flat) {
      if (await this.find(id)) {
        await this.delete(id)
        deleted++
      }
    }
    return deleted
  }

  /**
   * Find the first row matching `attributes`, or create it with
   * `attributes` + `values`:
   *   await User.firstOrCreate({ email: "a@b.com" }, { name: "Ann" })
   */
  static async firstOrCreate(attributes, values = {}) {
    const keys = Object.keys(attributes ?? {})
    if (keys.length === 0) {
      throw new Error(
        `${this.name}.firstOrCreate() needs at least one attribute to match on.`,
      )
    }

    let query = this.query()
    for (const key of keys) {
      query = query.where(key, attributes[key])
    }

    const existing = await query.first()
    if (existing) return existing

    return this.create({ ...attributes, ...values })
  }

  /**
   * Find the first row matching `attributes` and update it with `values`,
   * or create it with `attributes` + `values`:
   *   await Setting.updateOrCreate({ key: "theme" }, { value: "dark" })
   */
  static async updateOrCreate(attributes, values = {}) {
    const keys = Object.keys(attributes ?? {})
    if (keys.length === 0) {
      throw new Error(
        `${this.name}.updateOrCreate() needs at least one attribute to match on.`,
      )
    }

    let query = this.query()
    for (const key of keys) {
      query = query.where(key, attributes[key])
    }

    const existing = await query.first()
    if (!existing) {
      return this.create({ ...attributes, ...values })
    }

    const hasFillableChange = this.fillable.some((f) => f in values)
    if (!hasFillableChange) return existing

    return this.update(existing.id, values)
  }

  /**
   * One column as a plain array (or an object when a key column is given):
   *   await User.pluck("email")           -> ["a@b.com", "c@d.com"]
   *   await User.pluck("email", "id")     -> { 1: "a@b.com", 2: "c@d.com" }
   */
  static async pluck(column, keyColumn) {
    return this.query().pluck(column, keyColumn)
  }

  /** True when the table has at least one row. */
  static async exists() {
    return this.query().exists()
  }

  /**
   * Loads declared relations (static relations) onto rows you already
   * have, each relation in one query:
   *   await Post.load(posts, 'author', 'comments.author')
   */
  static async load(rows, ...relations) {
    return loadRelations(this, rows, relations)
  }

  /** Query with relations loaded: Post.with('comments').where(...).get() */
  static with(...relations) {
    return this.query().with(...relations)
  }

  static async belongsTo(row, foreignKey, RelatedModel) {
    if (!row || row[foreignKey] === undefined || row[foreignKey] === null) {
      return null
    }
    return RelatedModel.find(row[foreignKey])
  }

  static async hasMany(row, RelatedModel, foreignKey) {
    const adapter = ConnectionManager.getAdapter()
    return adapter.all(
      `SELECT * FROM ${RelatedModel.getTable()} WHERE ${foreignKey} = ?`,
      [row.id],
    )
  }

  static async first() {
    return this.query().first()
  }

  static async count() {
    return this.query().count()
  }
}