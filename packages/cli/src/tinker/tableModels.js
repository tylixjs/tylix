// Models for an app whose own are in Rust or Go: one per table, read from
// the database's structure, so Post.find(1) and User.where(...) work in
// every app. An app's Node models (app/models) keep their name.
//
//   order_items                  OrderItem
//   created_at and updated_at    set on create and update
//   deleted_at                   deleted rows are hidden, delete(id) sets it
//   foreign keys                 relations: Post.with('user'), User.with('posts')
//   user_id without one          the same, when there is a users table
import { ConnectionManager, Model, belongsTo, hasMany, tableColumns, tableForeignKeys } from '@tylix/orm'

// Tables Tylix keeps for itself: reachable with db.all().
const INTERNAL = new Set(['migrations', 'jobs', 'cache', 'mail_logs', 'auth_sessions', 'auth_events', 'auth_two_factor', 'refresh_tokens', 'password_resets', 'passkeys', 'oauth_accounts', 'role_has_permissions', 'role_inherits', 'model_has_roles', 'model_has_permissions'])

const IRREGULAR = { people: 'person', children: 'child', men: 'man', women: 'woman', mice: 'mouse' }

function singular(word) {
  if (IRREGULAR[word]) return IRREGULAR[word]
  if (/(ss|us|is)$/.test(word)) return word
  if (/[^aeiou]ies$/.test(word)) return `${word.slice(0, -3)}y`
  if (/(ss|sh|ch|x|zz|tus|bus|rus)es$/.test(word)) return word.slice(0, -2)
  return word.replace(/s$/, '')
}

/** order_items -> OrderItem, or null for a name that can't be one. */
export function modelName(table) {
  const words = table.split(/[^A-Za-z0-9]+/).filter(Boolean)
  if (words.length === 0) return null
  words.push(singular(words.pop()))
  const name = words.map((word) => word[0].toUpperCase() + word.slice(1)).join('')
  return /^[A-Z]/.test(name) ? name : null
}

function tableModel(name, table, columns) {
  const has = (column) => columns.some((c) => c.name === column)
  const softDeletes = has('deleted_at')
  const TableModel = class extends Model {
    static table = table
    static fillable = columns.map((c) => c.name).filter((column) => !['id', 'created_at', 'updated_at'].includes(column))
    static timestamps = has('created_at') && has('updated_at')
    static relations = {}
  }
  Object.defineProperty(TableModel, 'name', { value: name })
  if (!softDeletes) return TableModel

  return Object.assign(TableModel, {
    withTrashed: () => Model.query.call(TableModel),
    query() {
      const query = TableModel.withTrashed().whereNull('deleted_at')
      query.delete = async () => {
        throw new Error(`${name} keeps deleted rows (deleted_at). Use ${name}.destroy(ids), or db.run("DELETE ...") to remove them for good.`)
      }
      return query
    },
    all: () => TableModel.query().get(),
    find: (id) => TableModel.query().where('id', id).first(),
    async delete(id) {
      await ConnectionManager.getAdapter().updateWhere(table, { deleted_at: new Date().toISOString() }, { id })
      return true
    },
  })
}

export async function tableModels(adapter) {
  const tables = (await adapter.listTables()).filter((table) => !INTERNAL.has(table) && !table.startsWith('tylix_')).sort()
  const models = {}
  const byTable = new Map()
  const columnsOf = new Map()
  await Promise.all(
    tables.map(async (table) => {
      const name = modelName(table)
      const columns = await tableColumns(adapter, table)
      if (name && columns.some((c) => c.name === 'id')) {
        byTable.set(table, tableModel(name, table, columns))
        columnsOf.set(table, columns)
      }
    }),
  )
  for (const table of tables) {
    const model = byTable.get(table)
    if (model && !models[model.name]) models[model.name] = model
  }
  for (const [table, model] of byTable) {
    const keys = (await tableForeignKeys(adapter, table)).filter((key) => key.columns.length === 1)
    for (const { name: column } of columnsOf.get(table)) {
      const base = /^(.+)_id$/.exec(column)?.[1]
      if (!base || keys.some((key) => key.columns[0] === column)) continue
      const target = models[modelName(base)]
      if (target) keys.push({ columns: [column], table: target.table, references: ['id'] })
    }
    for (const key of keys) {
      const target = byTable.get(key.table)
      if (!target) continue
      const [column] = key.columns
      const [owner] = key.references
      const name = column.replace(/_id$/, '')
      model.relations[name] = belongsTo(target, column, owner)
      // Two keys to one table (author_id, editor_id): the first gets the
      // plain name.
      target.relations[table in target.relations ? `${table}_by_${name}` : table] = hasMany(model, column, owner)
    }
  }
  return models
}
