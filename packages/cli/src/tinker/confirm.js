// --safe (always on with --production --write): before a delete or a bulk
// update typed into Tinker runs, count the rows it touches and ask.
//
//   About to DELETE 37 rows
//     Model:       Post (posts)
//     Condition:   where status = "draft"
//     Environment: production (db.example.com/shop)
//   Continue? (yes/no)
//
// It covers what is typed: Model.delete(), destroy(), updateWhere(), a
// query's delete(), and DELETE, UPDATE, DROP, TRUNCATE and ALTER through
// db. Code of the app that Tinker calls (a service, a route) isn't asked
// about.

const show = (value) => (value === undefined ? 'undefined' : JSON.stringify(value))

// `where status = "draft" and id in [1,2]`
function describeWheres(wheres) {
  if (wheres.length === 0) return 'none: every row in the table'
  return `where ${wheres.map((w) => (w.value === null ? `${w.field} ${w.operator}` : `${w.field} ${String(w.operator).toLowerCase()} ${show(w.value)}`)).join(' and ')}`
}

const rows = (count) => (count === null ? 'an unknown number of rows' : `${count} row${count === 1 ? '' : 's'}`)

// ---- SQL ----

// The SQL with the insides of strings, quoted names and comments replaced,
// character for character, so words and ? in them don't count.
function blank(sql) {
  return sql.replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|--[^\n]*|\/\*[\s\S]*?\*\//g, (text) =>
    text.startsWith('--') || text.startsWith('/*') ? ' '.repeat(text.length) : text[0] + '_'.repeat(text.length - 2) + text.at(-1),
  )
}

const NAME = '((?:[\\w$]+|"_+"|`_+`)(?:\\.(?:[\\w$]+|"_+"|`_+`))*)'
const count = (text) => text.split('?').length - 1

// Where the outermost WHERE begins, or -1.
function topLevelWhere(text) {
  let depth = 0
  for (const m of text.matchAll(/[()]|\bWHERE\b/gi)) {
    if (m[0] === '(') depth++
    else if (m[0] === ')') depth--
    else if (depth === 0) return m.index
  }
  return -1
}

// The first statement in `sql` that deletes, changes or drops, or null:
//   { verb, table, count: { sql, params } | null }
// `count` is the query for how many rows it touches, when that can be told.
export function destructiveStatement(sql, params = []) {
  const blanked = blank(String(sql))
  let start = 0
  for (const part of blanked.split(';')) {
    const found = inspectStatement(part, String(sql).slice(start, start + part.length), params, blanked.slice(0, start))
    if (found) return found
    start += part.length + 1
  }
  return null
}

function inspectStatement(text, original, params, before) {
  const first = /^\s*(DELETE|UPDATE|DROP|TRUNCATE|ALTER|WITH)\b/i.exec(text)
  if (!first) return null
  let verb = first[1].toUpperCase()
  if (verb === 'WITH') {
    const inner = /\b(DELETE\s+FROM|UPDATE\s+\S+\s+SET)\b/i.exec(text)
    return inner ? { verb: inner[1].slice(0, 6).toUpperCase(), table: null, count: null } : null
  }
  // The name as written (blanked text has the same length).
  const nameAt = (match) => original.slice(match.index + match[0].length - match[1].length, match.index + match[0].length)

  if (verb === 'DROP' || verb === 'TRUNCATE' || verb === 'ALTER') {
    const table = new RegExp(`^\\s*(?:DROP\\s+TABLE(?:\\s+IF\\s+EXISTS)?|TRUNCATE(?:\\s+TABLE)?|ALTER\\s+TABLE(?:\\s+IF\\s+EXISTS)?)\\s+${NAME}`, 'i').exec(text)
    if (!table) return { verb, table: null, count: null }
    const name = nameAt(table)
    // "DROP TABLE a, b": the count would be only a's.
    const single = !text.slice(table.index + table[0].length).trimStart().startsWith(',')
    return { verb, table: name, count: verb !== 'ALTER' && single ? { sql: `SELECT COUNT(*) AS count FROM ${name}`, params: [] } : null }
  }

  const target = new RegExp(verb === 'DELETE' ? `^\\s*DELETE\\s+FROM\\s+${NAME}(?=\\s|$)` : `^\\s*UPDATE\\s+${NAME}(?=\\s+SET\\b)`, 'i').exec(text)
  if (!target) return { verb, table: null, count: null }
  const table = nameAt(target)
  const rest = text.slice(target[0].length)
  const at = topLevelWhere(rest)
  const where = at === -1 ? '' : rest.slice(at)
  let between = at === -1 ? rest : rest.slice(0, at)
  // What a subquery says is its own business.
  while (/\([^()]*\)/.test(between)) between = between.replace(/\([^()]*\)/g, ' ')
  // Only the plain forms: a join (USING, FROM), LIMIT or $1 parameters
  // would need the statement rewritten.
  const plain = verb === 'DELETE' ? /^\s*(RETURNING\b[\s\S]*)?$/i.test(between) : !/\bFROM\b|\bLIMIT\b/i.test(between)
  if (!plain || /\bLIMIT\b|\$\d/i.test(where)) return { verb, table, count: null }
  const returning = where.search(/\bRETURNING\b/i)
  const kept = returning === -1 ? where : where.slice(0, returning)
  const from = target[0].length + at
  const skipped = count(before) + count(text.slice(0, at === -1 ? 0 : from))
  return {
    verb,
    table,
    count: {
      sql: `SELECT COUNT(*) AS count FROM ${table}${kept ? ` ${original.slice(from, from + kept.length).trimEnd()}` : ''}`,
      params: params.slice(skipped, skipped + count(kept)),
    },
  }
}

// ---- Asking ----

// `ask(question)` resolves to the answer, or is null when nobody can be
// asked (a script without a terminal). `yes` skips the question.
export function createConfirm({ ask, yes = false, environment, database }) {
  let queue = Promise.resolve()

  async function confirm({ verb, rows: touched, details }) {
    const heading = `About to ${verb} ${touched}`
    if (yes) return
    const lines = [...details, ['Environment', `${environment} (${database})`]]
    const width = Math.max(...lines.map(([name]) => name.length)) + 1
    const summary = [heading, ...lines.map(([name, value]) => `  ${`${name}:`.padEnd(width)} ${value}`)].join('\n')
    if (!ask()) throw new Error(`${summary}\nNothing was changed. Pass --yes to run it without a question.`)
    const answer = await ask()(`\n${summary}\nContinue? (yes/no) `)
    if (!/^y(es)?$/i.test(answer.trim())) throw new Error('Cancelled. Nothing was changed.')
  }
  // One question at a time, also for Promise.all([...]).
  const serial = (request) => {
    const turn = queue.then(() => confirm(request))
    queue = turn.catch(() => {})
    return turn
  }

  const counted = (fn) => Promise.resolve().then(fn).then(Number, () => null)

  async function confirmRows(verb, model, query) {
    await serial({
      verb,
      rows: rows(await counted(() => query.count())),
      details: [
        ['Model', `${model.name} (${model.getTable()})`],
        ['Condition', describeWheres(query.wheres)],
      ],
    })
  }

  async function confirmSql(db, sql, params) {
    const found = destructiveStatement(sql, params)
    if (!found) return
    const { verb, table, count: query } = found
    const total = query ? await counted(async () => (await db.get(query.sql, query.params)).count) : null
    const touched =
      verb === 'ALTER' || (verb === 'DROP' && !table)
        ? (table ?? 'the schema')
        : verb === 'DROP' || verb === 'TRUNCATE'
          ? `${table ?? 'a table'} (${rows(total)})`
          : rows(total)
    await serial({
      verb,
      rows: touched,
      details: [...(table ? [['Table', table]] : []), ['Statement', String(sql).trim().replace(/\s+/g, ' ')], ...(params.length ? [['Values', show(params)]] : [])],
    })
  }

  // A query whose delete() asks first. Every other method returns the same
  // query, so it holds for the whole chain.
  function guardQuery(query, model) {
    const run = query.delete
    query.delete = async () => {
      // Without a condition the ORM refuses it; nothing to ask.
      if (query.wheres.length > 0) await confirmRows('DELETE', model, query)
      return run.call(query)
    }
    return query
  }

  const isQuery = (value) => value && typeof value === 'object' && Array.isArray(value.wheres) && typeof value.delete === 'function' && typeof value.toDescriptor === 'function'
  const isClass = (fn) => /^class\b/.test(Function.prototype.toString.call(fn))

  return {
    // The model Tinker puts in scope: the app's class, seen through a
    // guard. The class itself isn't touched, so the app's own code works
    // as always.
    model(model) {
      const guards = {
        async delete(id) {
          await confirmRows('DELETE', model, model.query().where('id', id))
          return model.delete(id)
        },
        async destroy(...ids) {
          const list = ids.flat().filter((id) => id !== undefined && id !== null)
          if (list.length > 0) await confirmRows('DELETE', model, model.query().whereIn('id', list))
          return model.destroy(...ids)
        },
        async updateWhere(where, values) {
          const query = model.query()
          for (const [field, value] of Object.entries(where ?? {})) query.where(field, value)
          if (query.wheres.length > 0) await confirmRows('UPDATE', model, query)
          return model.updateWhere(where, values)
        },
      }
      return new Proxy(model, {
        get(target, property) {
          const value = Reflect.get(target, property)
          if (typeof value !== 'function' || isClass(value)) return value
          if (Object.hasOwn(guards, property)) return guards[property]
          return (...args) => {
            const result = value.apply(target, args)
            return isQuery(result) ? guardQuery(result, model) : result
          }
        },
      })
    },

    // The `db` helper.
    database(db) {
      const sql = (method) => async (statement, params = []) => {
        await confirmSql(db, statement, params)
        return db[method](statement, params)
      }
      const guards = {
        run: sql('run'),
        get: sql('get'),
        all: sql('all'),
        async updateWhere(table, values, where) {
          const wheres = Object.entries(where ?? {}).map(([field, value]) => ({ field, operator: '=', value }))
          if (wheres.length > 0) await confirmTable('UPDATE', db, table, wheres)
          return db.updateWhere(table, values, where)
        },
        async deleteQuery(table, descriptor = {}) {
          if (descriptor.wheres?.length > 0) await confirmTable('DELETE', db, table, descriptor.wheres)
          return db.deleteQuery(table, descriptor)
        },
      }
      return new Proxy(db, {
        get(target, property) {
          if (Object.hasOwn(guards, property)) return guards[property]
          const value = Reflect.get(target, property)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }

  async function confirmTable(verb, db, table, wheres) {
    await serial({
      verb,
      rows: rows(await counted(() => db.countQuery(table, { wheres }))),
      details: [
        ['Table', table],
        ['Condition', describeWheres(wheres)],
      ],
    })
  }
}
