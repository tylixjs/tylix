// Relations declared on a model, and eager loading: each relation of a
// list of rows is read in one query (WHERE key IN (...)), not one query
// per row.
//
//   class Post extends Model {
//     static relations = {
//       author: belongsTo(() => User, 'user_id'),
//       comments: hasMany(() => Comment, 'post_id'),
//       cover: hasOne(() => Image, 'post_id'),
//     }
//   }
//
//   const posts = await Post.query().with('author', 'comments').get()
//   posts[0].author      // { id, name, ... } or null
//   posts[0].comments    // [{ ... }, ...]
//
//   await Post.load(posts, 'comments.author')   // rows you already have; nested
//
// The target is a model class, or a function returning one (for models
// that refer to each other). Related rows come through the target's own
// query(), so its scopes (soft deletes) apply.

// Keys this many at a time: far below every database's parameter limit.
const CHUNK = 1000

/** Each parent row gets the rows of `target` whose `foreignKey` is its `localKey` (default id). */
export function hasMany(target, foreignKey, localKey = 'id') {
  return { kind: 'hasMany', target, foreignKey, localKey }
}

/** Like hasMany(), but one row (the first) or null. */
export function hasOne(target, foreignKey, localKey = 'id') {
  return { kind: 'hasOne', target, foreignKey, localKey }
}

/** Each row gets the `target` row whose `ownerKey` (default id) is its `foreignKey`, or null. */
export function belongsTo(target, foreignKey, ownerKey = 'id') {
  return { kind: 'belongsTo', target, foreignKey, ownerKey }
}

const resolve = (target) => (typeof target?.getTable === 'function' ? target : target())
// Ids compare as text: a BIGINT may come back as a string on one driver
// and a number on another.
const keyOf = (value) => (value === null || value === undefined ? null : String(value))

async function rowsWhereIn(Target, column, keys) {
  const out = []
  for (let i = 0; i < keys.length; i += CHUNK) {
    out.push(...(await Target.query().whereIn(column, keys.slice(i, i + CHUNK)).get()))
  }
  return out
}

function relationOf(ModelClass, name) {
  const relation = ModelClass.relations?.[name]
  if (!relation?.kind) {
    const known = Object.keys(ModelClass.relations ?? {})
    throw new Error(`${ModelClass.name} has no relation "${name}"${known.length ? ` (it has ${known.join(', ')})` : ' (declare it in static relations)'}`)
  }
  return relation
}

// Loads `paths` ('comments', 'comments.author', ...) onto `rows`, which
// are rows of ModelClass. Returns the rows.
export async function loadRelations(ModelClass, rows, paths) {
  const list = (Array.isArray(rows) ? rows : [rows]).filter(Boolean)
  if (list.length === 0) return rows
  // 'comments.author' and 'comments' load comments once.
  const tree = new Map()
  for (const path of paths.flat()) {
    const [head, ...rest] = String(path).split('.')
    if (!tree.has(head)) tree.set(head, [])
    if (rest.length) tree.get(head).push(rest.join('.'))
  }
  for (const [name, nested] of tree) {
    const relation = relationOf(ModelClass, name)
    const Target = resolve(relation.target)
    let related
    if (relation.kind === 'belongsTo') {
      const keys = [...new Set(list.map((row) => keyOf(row[relation.foreignKey])).filter((k) => k !== null))]
      related = keys.length ? await rowsWhereIn(Target, relation.ownerKey, keys) : []
      const byKey = new Map(related.map((r) => [keyOf(r[relation.ownerKey]), r]))
      for (const row of list) row[name] = byKey.get(keyOf(row[relation.foreignKey])) ?? null
    } else {
      const keys = [...new Set(list.map((row) => keyOf(row[relation.localKey])).filter((k) => k !== null))]
      related = keys.length ? await rowsWhereIn(Target, relation.foreignKey, keys) : []
      const groups = new Map()
      for (const r of related) {
        const k = keyOf(r[relation.foreignKey])
        if (!groups.has(k)) groups.set(k, [])
        groups.get(k).push(r)
      }
      for (const row of list) {
        const group = groups.get(keyOf(row[relation.localKey])) ?? []
        row[name] = relation.kind === 'hasOne' ? (group[0] ?? null) : group
      }
    }
    if (nested.length && related.length) await loadRelations(Target, related, nested)
  }
  return rows
}
