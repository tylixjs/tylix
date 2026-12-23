// The TypeScript types the route descriptions use (contract/describe, and
// the ones routeTypes.js writes), as JSON Schema 2020-12. Only that part of
// the language: names, objects, arrays, tuples, unions, intersections,
// literals, Record, Partial and generics with a declaration here. Anything
// else is {}: any JSON.

const SPACE = /(?:\s|\/\*[^]*?\*\/|\/\/[^\n]*)*/y
const TOKEN = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(-?\d+(?:\.\d+)?)|([A-Za-z_$][\w$]*)|(=>|[{}[\]()<>|&?:;,=])/y

class NotSupported extends Error {}

function textOf(literal) {
  if (literal[0] === '"') return JSON.parse(literal)
  return JSON.parse(`"${literal.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"')}"`)
}

function tokens(source) {
  const out = []
  let at = 0
  for (;;) {
    SPACE.lastIndex = at
    const space = SPACE.exec(source)[0]
    at += space.length
    if (at >= source.length) return out
    TOKEN.lastIndex = at
    const m = TOKEN.exec(source)
    if (!m) throw new NotSupported(source.slice(at, at + 20))
    at += m[0].length
    const newline = space.includes('\n')
    if (m[1]) out.push({ string: textOf(m[1]), newline })
    else if (m[2]) out.push({ number: Number(m[2]), newline })
    else if (m[3]) out.push({ name: m[3], newline })
    else out.push({ mark: m[4], newline })
  }
}

// A small recursive-descent parser: text -> tree.
function parser(source) {
  const list = tokens(source)
  let at = 0
  const peek = (mark) => list[at]?.mark === mark
  const take = (mark) => (peek(mark) ? (at++, true) : false)
  const need = (mark) => {
    if (!take(mark)) throw new NotSupported(mark)
  }
  const word = () => {
    const token = list[at++]
    if (token?.name === undefined) throw new NotSupported('name')
    return token.name
  }

  function type() {
    take('|')
    const any = [all()]
    while (take('|')) any.push(all())
    return any.length === 1 ? any[0] : { kind: 'union', of: any }
  }
  function all() {
    const every = [postfix()]
    while (take('&')) every.push(postfix())
    return every.length === 1 ? every[0] : { kind: 'all', of: every }
  }
  function postfix() {
    let node = primary()
    // "a: string\n[key: string]: unknown" is a new field, not an array.
    while (peek('[') && !list[at].newline && list[at + 1]?.mark === ']') {
      at += 2
      node = { kind: 'array', of: node }
    }
    return node
  }
  function primary() {
    const token = list[at]
    if (!token) throw new NotSupported('end')
    if (token.string !== undefined || token.number !== undefined) {
      at++
      return { kind: 'literal', value: token.string ?? token.number }
    }
    if (take('(')) {
      const node = type()
      need(')')
      if (peek('=>')) throw new NotSupported('function')
      return node
    }
    if (take('[')) {
      const items = []
      while (!take(']')) {
        items.push(type())
        if (!peek(']')) need(',')
      }
      return { kind: 'tuple', items }
    }
    if (peek('{')) return object()
    const name = word()
    if (name === 'readonly') return postfix()
    const args = []
    if (take('<')) {
      do args.push(type())
      while (take(','))
      need('>')
    }
    return { kind: 'name', name, args }
  }
  function object() {
    need('{')
    const node = { kind: 'object', fields: [], rest: null }
    while (!take('}')) {
      if (list[at]?.name === 'readonly' && ![':', '?'].includes(list[at + 1]?.mark)) at++
      if (take('[')) {
        word()
        need(':')
        type()
        need(']')
        need(':')
        node.rest = type()
      } else {
        const token = list[at++]
        const name = token?.name ?? token?.string ?? token?.number
        if (name === undefined) throw new NotSupported('field')
        const optional = take('?')
        need(':')
        node.fields.push({ name: String(name), optional, type: type() })
      }
      while (take(';') || take(','));
    }
    return node
  }
  return { type, object, word, take, need, done: () => at === list.length }
}

function attempt(read, otherwise) {
  try {
    return read()
  } catch (err) {
    if (err instanceof NotSupported || err instanceof SyntaxError) return otherwise()
    throw err
  }
}

export function parseType(source) {
  return attempt(
    () => {
      const p = parser(source)
      const node = p.type()
      if (!p.done()) throw new NotSupported('more')
      return node
    },
    () => ({ kind: 'any' }),
  )
}

// "export interface Post { ... }" or "export type Id = ..." -> { name,
// params, type }, or null.
export function parseDeclaration(source) {
  return attempt(
    () => {
      const p = parser(source)
      let word = p.word()
      while (word === 'export' || word === 'declare') word = p.word()
      if (word !== 'interface' && word !== 'type') return null
      const name = p.word()
      const params = []
      if (p.take('<')) {
        do {
          params.push(p.word())
          if (p.take('=')) p.type()
        } while (p.take(','))
        p.need('>')
      }
      if (word === 'type') p.need('=')
      return { name, params, type: word === 'type' ? p.type() : p.object() }
    },
    () => {
      const name = /\b(?:interface|type)\s+([A-Za-z_$][\w$]*)/.exec(source)?.[1]
      return name ? { name, params: [], type: { kind: 'any' } } : null
    },
  )
}

const PRIMITIVE = {
  string: { type: 'string' },
  number: { type: 'number' },
  boolean: { type: 'boolean' },
  null: { type: 'null' },
  true: { const: true },
  false: { const: false },
  object: { type: 'object' },
  Date: { type: 'string', format: 'date-time' },
}
const isNull = (node) => node.kind === 'name' && node.name === 'null'
const isNothing = (node) => node.kind === 'name' && (node.name === 'undefined' || node.name === 'void')
export const isNullable = (node) => node.kind === 'union' && node.of.some(isNull)

// Turns types into schemas. `declarations` are the texts they may name;
// the ones used are collected in `schemas` (components.schemas).
export function createSchemas(declarations) {
  const known = new Map()
  for (const text of declarations) {
    const d = parseDeclaration(text)
    if (d && !known.has(d.name)) known.set(d.name, d)
  }
  const schemas = {}

  // Generics are written out for each use: Paginated<Post> -> PaginatedPost.
  function titleOf(node) {
    if (node.kind === 'name') {
      const args = node.args.map(titleOf)
      return args.includes(null) ? null : node.name.replace(/^./, (c) => c.toUpperCase()) + args.join('')
    }
    if (node.kind !== 'array') return null
    const inner = titleOf(node.of)
    return inner && `${inner}List`
  }

  function named(node, bound) {
    const { name, args } = node
    if (bound.has(name)) return schemaOf(bound.get(name).node, bound.get(name).bound)
    const declared = known.get(name)
    if (declared) {
      const actual = args.map((a) => (a.kind === 'name' && bound.has(a.name) ? bound.get(a.name) : { node: a, bound }))
      const inner = new Map(declared.params.map((p, i) => [p, actual[i] ?? { node: { kind: 'any' }, bound }]))
      const titles = actual.map((a) => titleOf(a.node))
      if (titles.includes(null)) return schemaOf(declared.type, inner)
      const title = declared.name + titles.join('')
      if (!Object.hasOwn(schemas, title)) {
        schemas[title] = {} // for a type that names itself
        schemas[title] = schemaOf(declared.type, inner)
      }
      return { $ref: `#/components/schemas/${title}` }
    }
    if (Object.hasOwn(PRIMITIVE, name)) return { ...PRIMITIVE[name] }
    if ((name === 'Array' || name === 'ReadonlyArray') && args[0]) return { type: 'array', items: schemaOf(args[0], bound) }
    if (name === 'Record' && args[1]) return { type: 'object', additionalProperties: schemaOf(args[1], bound) }
    if (name === 'Partial' && args[0]) {
      const whole = resolve(args[0])
      if (whole.kind === 'object') return schemaOf({ ...whole, fields: whole.fields.map((f) => ({ ...f, optional: true })) }, bound)
    }
    return {}
  }

  function union(node, bound) {
    const of = node.of.filter((n) => !isNothing(n))
    if (of.length === 1) return schemaOf(of[0], bound)
    if (of.every((n) => n.kind === 'literal' || isNull(n))) return { enum: of.map((n) => (isNull(n) ? null : n.value)) }
    const parts = of.map((n) => schemaOf(n, bound))
    // unknown | null is still any JSON.
    if (parts.some((p) => Object.keys(p).length === 0)) return {}
    if (parts.every((p) => typeof p.type === 'string' && Object.keys(p).length === 1)) return { type: [...new Set(parts.map((p) => p.type))] }
    const main = parts.filter((p) => p.type !== 'null')
    if (main.length === 1 && typeof main[0].type === 'string') return { ...main[0], type: [main[0].type, 'null'] }
    return { anyOf: parts }
  }

  function objectSchema(node, bound) {
    const schema = { type: 'object' }
    if (node.fields.length) schema.properties = Object.fromEntries(node.fields.map((f) => [f.name, schemaOf(f.type, bound)]))
    const required = node.fields.filter((f) => !f.optional && !(f.type.kind === 'union' && f.type.of.some(isNothing))).map((f) => f.name)
    if (required.length) schema.required = required
    if (node.rest) schema.additionalProperties = schemaOf(node.rest, bound)
    return schema
  }

  function schemaOf(node, bound = new Map()) {
    switch (node.kind) {
      case 'literal':
        return { const: node.value }
      case 'array':
        return { type: 'array', items: schemaOf(node.of, bound) }
      case 'tuple':
        return { type: 'array', prefixItems: node.items.map((n) => schemaOf(n, bound)), items: false, minItems: node.items.length }
      case 'all':
        return { allOf: node.of.map((n) => schemaOf(n, bound)) }
      case 'union':
        return union(node, bound)
      case 'object':
        return objectSchema(node, bound)
      case 'name':
        return named(node, bound)
      default:
        return {}
    }
  }

  // The declaration behind a plain name, for a body that is written inline.
  function resolve(node, seen = new Set()) {
    if (node.kind !== 'name' || node.args.length || seen.has(node.name)) return node
    const declared = known.get(node.name)
    if (!declared || declared.params.length) return node
    return resolve(declared.type, seen.add(node.name))
  }

  return { schemas, schemaOf, resolve }
}
