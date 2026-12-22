// Reading a table's structure back from the database, on every driver:
//
//   await tableColumns(adapter, 'posts')
//     [{ name: 'id', type: 'integer', nullable: false, default: null, key: 'primary' }, ...]
//   await tableIndexes(adapter, 'posts')
//     [{ name: 'posts_slug_unique', columns: ['slug'], unique: true, primary: false }, ...]
//   await tableForeignKeys(adapter, 'posts')
//     [{ name, columns: ['user_id'], table: 'users', references: ['id'], onDelete: 'cascade' }]
//
// A table that doesn't exist is an error. MongoDB has no columns or foreign
// keys: its "columns" are the fields of up to 100 documents.
import { quote } from './grammar.js'

const isPg = (driver) => driver === 'postgres' || driver === 'cockroach'

const driverOf = (adapter) => adapter.dialect ?? 'sqlite'

async function requireTable(adapter, table) {
  const tables = await adapter.listTables()
  if (!tables.includes(table)) {
    throw new Error(`There is no table "${table}".${tables.length ? ` Tables: ${[...tables].sort().join(', ')}.` : ''}`)
  }
}

// Rows of { name, column, ... }, one per column, in order, as one entry
// per name with its columns together.
function grouped(rows, entry) {
  const byName = new Map()
  for (const row of rows) {
    if (!byName.has(row.name)) byName.set(row.name, entry(row))
    const found = byName.get(row.name)
    found.columns.push(row.column_name)
    if (found.references) found.references.push(row.ref_column)
  }
  return [...byName.values()]
}

const yes = (value) => value === true || value === 1 || value === 1n || value === '1' || /^(yes|t|true)$/i.test(String(value))

// ---- Indexes ----

export async function tableIndexes(adapter, table) {
  await requireTable(adapter, table)
  const driver = driverOf(adapter)
  const entry = (row) => ({ name: row.name, columns: [], unique: yes(row.is_unique), primary: yes(row.is_primary) })

  if (driver === 'mongodb') {
    return (await adapter.db.collection(table).indexes()).map((i) => ({
      name: i.name,
      columns: Object.keys(i.key),
      unique: Boolean(i.unique) || i.name === '_id_',
      primary: i.name === '_id_',
    }))
  }
  if (driver === 'sqlite') {
    const q = (name) => quote(driver, name)
    const indexes = []
    for (const index of await adapter.all(`PRAGMA index_list(${q(table)})`)) {
      const columns = (await adapter.all(`PRAGMA index_info(${q(index.name)})`)).map((c) => c.name ?? '(expression)')
      indexes.push({ name: index.name, columns, unique: yes(index.unique), primary: index.origin === 'pk' })
    }
    // INTEGER PRIMARY KEY is the table's own order, not an index in the list.
    if (!indexes.some((i) => i.primary)) {
      const key = (await adapter.all(`PRAGMA table_info(${q(table)})`)).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk)
      if (key.length) indexes.push({ name: 'primary key', columns: key.map((c) => c.name), unique: true, primary: true })
    }
    return indexes.reverse()
  }
  if (driver === 'postgres') {
    const rows = await adapter.all(
      `SELECT i.relname AS name, x.indisunique AS is_unique, x.indisprimary AS is_primary,
              pg_get_indexdef(x.indexrelid, k.n, true) AS column_name
         FROM pg_index x
         JOIN pg_class i ON i.oid = x.indexrelid
         JOIN pg_class t ON t.oid = x.indrelid
         JOIN pg_namespace s ON s.oid = t.relnamespace
        CROSS JOIN LATERAL generate_series(1, x.indnkeyatts) AS k(n)
        WHERE s.nspname = current_schema() AND t.relname = ?
        ORDER BY x.indisprimary DESC, i.relname, k.n`,
      [table],
    )
    return grouped(rows, entry)
  }
  if (driver === 'cockroach') {
    const rows = await adapter.all(
      `SELECT s.index_name AS name, s.non_unique = 'NO' AS is_unique, c.constraint_name IS NOT NULL AS is_primary, s.column_name AS column_name
         FROM information_schema.statistics s
         LEFT JOIN information_schema.table_constraints c
           ON c.table_schema = s.table_schema AND c.table_name = s.table_name AND c.constraint_name = s.index_name AND c.constraint_type = 'PRIMARY KEY'
        WHERE s.table_schema = current_schema() AND s.table_name = ? AND s.storing = 'NO' AND s.implicit = 'NO'
        ORDER BY is_primary DESC, s.index_name, s.seq_in_index`,
      [table],
    )
    return grouped(rows, entry)
  }
  const rows = await adapter.all(
    `SELECT index_name AS name, non_unique = 0 AS is_unique, index_name = 'PRIMARY' AS is_primary, column_name AS column_name
       FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = ?
      ORDER BY index_name = 'PRIMARY' DESC, index_name, seq_in_index`,
    [table],
  )
  return grouped(rows, entry)
}

// ---- Foreign keys ----

const PG_ACTIONS = { a: 'no action', r: 'restrict', c: 'cascade', n: 'set null', d: 'set default' }

export async function tableForeignKeys(adapter, table) {
  await requireTable(adapter, table)
  const driver = driverOf(adapter)
  if (driver === 'mongodb') return []
  const entry = (row) => ({
    name: row.name,
    columns: [],
    table: row.ref_table,
    references: [],
    onDelete: PG_ACTIONS[row.on_delete] ?? String(row.on_delete).toLowerCase(),
  })

  if (driver === 'sqlite') {
    const rows = await adapter.all(`PRAGMA foreign_key_list(${quote(driver, table)})`)
    const keys = grouped(
      rows
        .sort((a, b) => b.id - a.id || a.seq - b.seq)
        .map((r) => ({ name: r.id, column_name: r.from, ref_table: r.table, ref_column: r.to ?? 'id', on_delete: r.on_delete })),
      entry,
    )
    // SQLite doesn't keep their names.
    return keys.map((key) => ({ ...key, name: null }))
  }
  if (isPg(driver)) {
    const rows = await adapter.all(
      `SELECT c.conname AS name, a.attname AS column_name, r.relname AS ref_table, b.attname AS ref_column, c.confdeltype AS on_delete
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace s ON s.oid = t.relnamespace
         JOIN pg_class r ON r.oid = c.confrelid
        CROSS JOIN LATERAL generate_series(1, array_length(c.conkey, 1)) AS k(n)
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[k.n]
         JOIN pg_attribute b ON b.attrelid = c.confrelid AND b.attnum = c.confkey[k.n]
        WHERE c.contype = 'f' AND s.nspname = current_schema() AND t.relname = ?
        ORDER BY c.conname, k.n`,
      [table],
    )
    return grouped(rows, entry)
  }
  const rows = await adapter.all(
    `SELECT k.constraint_name AS name, k.column_name AS column_name, k.referenced_table_name AS ref_table,
            k.referenced_column_name AS ref_column, r.delete_rule AS on_delete
       FROM information_schema.key_column_usage k
       JOIN information_schema.referential_constraints r
         ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name AND r.table_name = k.table_name
      WHERE k.table_schema = DATABASE() AND k.table_name = ? AND k.referenced_table_name IS NOT NULL
      ORDER BY k.constraint_name, k.ordinal_position`,
    [table],
  )
  return grouped(rows, entry)
}

// ---- Columns ----

const SAMPLE = 100

function mongoType(value) {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return 'array'
  if (value instanceof Date) return 'date'
  if (typeof value === 'object') return value._bsontype ? String(value._bsontype).toLowerCase() : 'object'
  return typeof value
}

async function sampledFields(adapter, table) {
  const documents = await adapter.db.collection(table).find({}).limit(SAMPLE).toArray()
  const fields = new Map()
  for (const document of documents) {
    for (const [name, value] of Object.entries(document)) {
      const field = fields.get(name) ?? { types: new Set(), seen: 0, empty: false }
      field.seen++
      if (value === null || value === undefined) field.empty = true
      else field.types.add(mongoType(value))
      fields.set(name, field)
    }
  }
  return [...fields].map(([name, field]) => ({
    name,
    type: [...field.types].join(' | ') || 'null',
    nullable: field.empty || field.seen < documents.length,
    default: null,
  }))
}

async function plainColumns(adapter, table) {
  const driver = driverOf(adapter)
  if (driver === 'mongodb') return sampledFields(adapter, table)
  if (driver === 'sqlite') {
    return (await adapter.all(`PRAGMA table_info(${quote(driver, table)})`)).map((c) => ({
      name: c.name,
      type: c.type.toLowerCase(),
      nullable: !c.notnull && !c.pk,
      default: c.dflt_value ?? null,
    }))
  }
  const rows = isPg(driver)
    ? await adapter.all(
        `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS default_value
           FROM pg_attribute a
           JOIN pg_class t ON t.oid = a.attrelid
           JOIN pg_namespace s ON s.oid = t.relnamespace
           LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE s.nspname = current_schema() AND t.relname = ? AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
        [table],
      )
    : await adapter.all(
        `SELECT column_name AS name, column_type AS type, is_nullable AS nullable, column_default AS default_value
           FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = ?
          ORDER BY ordinal_position`,
        [table],
      )
  return rows.map((r) => ({ name: r.name, type: String(r.type), nullable: yes(r.nullable), default: r.default_value ?? null }))
}

/** key: 'primary', 'unique', 'index' (the first column of one), 'foreign' or ''. */
export async function tableColumns(adapter, table) {
  await requireTable(adapter, table)
  const [columns, indexes, foreign] = [await plainColumns(adapter, table), await tableIndexes(adapter, table), await tableForeignKeys(adapter, table)]
  const keyOf = (name) => {
    if (indexes.some((i) => i.primary && i.columns.includes(name))) return 'primary'
    if (indexes.some((i) => i.unique && i.columns.length === 1 && i.columns[0] === name)) return 'unique'
    if (foreign.some((f) => f.columns.includes(name))) return 'foreign'
    return indexes.some((i) => i.columns[0] === name) ? 'index' : ''
  }
  return columns.map((column) => ({ ...column, key: keyOf(column.name) }))
}
