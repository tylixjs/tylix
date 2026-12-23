// The app's API as an OpenAPI 3.1 document, from the same routes the typed
// client is made from (routeTypes.js): what a Node app registers, or what a
// Rust or Go backend describes (contract/describe). So one generator serves
// every backend (docs/roadmap/BACKENDS.md §5.3).
import { generateRouteClient } from './routeTypes.js'
import { createSchemas, isNullable, parseType } from './typeSchema.js'

const ACCESS_TOKEN_COOKIE = 'tylix_access_token'
const MB = 1 << 20

const titled = (word) => word.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase())
const ref = (kind, name) => ({ $ref: `#/components/${kind}/${name}` })
const jsonContent = (schema) => ({ 'application/json': { schema } })
const typesOf = (schema) => [schema.type].flat().filter(Boolean)

const ERROR = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] }
const RESPONSES = {
  Unauthenticated: { description: 'Not signed in.', content: jsonContent(ref('schemas', 'Error')) },
  Forbidden: {
    description: 'Signed in, without the permission.',
    content: jsonContent({ type: 'object', properties: { error: { type: 'string' }, required: { type: 'string', description: 'The permission it needs.' } }, required: ['error', 'required'] }),
  },
  Invalid: {
    description: 'The body breaks a rule: the messages by field.',
    content: jsonContent({ type: 'object', properties: { errors: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } } }, required: ['errors'] }),
  },
  TooLarge: { description: 'The body is larger than the server takes.', content: jsonContent(ref('schemas', 'Error')) },
  Error: { description: 'Any other error.', content: jsonContent(ref('schemas', 'Error')) },
}

const RULE_TYPES = { isString: 'string', isBoolean: 'boolean', isInteger: 'integer', isNumber: 'number', isArray: 'array', isEmail: 'string', isUrl: 'string', isDate: 'string' }

// Adds one field's rules (describeRules) to its schema.
function applyRules(schema, rules) {
  const out = { ...schema }
  const has = (type) => typesOf(out).includes(type)
  const setType = (type) => {
    out.type = has('null') ? [type, 'null'] : type
  }
  for (const { rule, value, flags } of rules) {
    const type = RULE_TYPES[rule]
    const open = !out.$ref && !out.anyOf && !out.enum && typesOf(out).every((t) => t === 'null')
    if (type && (open || (type === 'integer' && has('number')))) setType(type)
    if (rule === 'isEmail') out.format = 'email'
    if (rule === 'isUrl') out.format = 'uri'
    if (rule === 'minLength') out[has('array') ? 'minItems' : 'minLength'] = value
    if (rule === 'maxLength') out[has('array') ? 'maxItems' : 'maxLength'] = value
    if (rule === 'min') out.minimum = value
    if (rule === 'max') out.maximum = value
    if (rule === 'oneOf' && Array.isArray(value)) out.enum = value
    // JSON Schema patterns have no flags.
    if (rule === 'matches' && !flags) out.pattern = value
    if (rule === 'confirmed') out.description = `The same as ${value}.`
  }
  const names = rules.map((r) => r.rule)
  if (names.includes('required') && has('string') && !out.enum && out.minLength === undefined) out.minLength = 1
  if (names.includes('nullable') && typeof out.type === 'string') out.type = [out.type, 'null']
  if (out.enum && has('null') && !out.enum.includes(null)) out.enum = [...out.enum, null]
  return out
}

// The field "address.city" is a path into the body.
function applyValidation(schema, validation) {
  for (const { field, rules } of validation) {
    const parts = field.split('.')
    const name = parts.pop()
    let at = schema
    for (const part of parts) {
      const inner = at.properties?.[part]
      const copy = inner?.type === 'object' ? { ...inner, properties: { ...inner.properties } } : { type: 'object', properties: {} }
      at.properties = { ...at.properties, [part]: copy }
      at = copy
    }
    at.properties = { ...at.properties, [name]: applyRules(at.properties?.[name] ?? {}, rules) }
    if (rules.some((r) => r.rule === 'required') && !at.required?.includes(name)) at.required = [...(at.required ?? []), name]
  }
  return schema
}

// A body may leave out what can be null: a Rust Option, a Go pointer. In a
// response the same field is always there, so a body's own object is
// written out instead of named.
function bodySchema(types, source, validation) {
  let node = types.resolve(parseType(source))
  if (node.kind === 'object') node = { ...node, fields: node.fields.map((f) => ({ ...f, optional: f.optional || isNullable(f.type) })) }
  const schema = types.schemaOf(node)
  if (!validation?.length) return schema
  return applyValidation(schema.type === 'object' ? { ...schema } : { type: 'object' }, validation)
}

function uploadBody({ maxBytes, maxFiles, types }, schema) {
  const size = maxBytes % MB === 0 ? `${maxBytes / MB} MB` : `${maxBytes} bytes`
  const files = maxFiles === 1 ? `One file of at most ${size}` : `Up to ${maxFiles} files of at most ${size} each`
  const file = { description: 'A file, in the form field the route reads.', type: 'string', format: 'binary' }
  return {
    required: true,
    description: `${files}${types.length ? ` (${types.join(', ')})` : ''}. A file's type is read from its bytes.`,
    content: { 'multipart/form-data': { schema: { ...schema, type: 'object', additionalProperties: file } } },
  }
}

function parametersOf(types, route) {
  const query = route.query ? types.schemaOf(parseType(route.query)) : {}
  return [
    ...route.params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
    ...Object.entries(query.properties ?? {}).map(([name, schema]) => ({ name, in: 'query', ...(query.required?.includes(name) ? { required: true } : {}), schema })),
  ]
}

function operation(types, route) {
  const permissions = route.permissions ?? []
  const out = { operationId: route.name, tags: [titled(route.name.split('.')[0])] }
  if (permissions.length) out.description = `Needs the permission ${permissions.map((p) => `\`${p}\``).join(' and ')}.`
  const parameters = parametersOf(types, route)
  if (parameters.length) out.parameters = parameters
  if (route.upload) {
    out.requestBody = uploadBody(route.upload, bodySchema(types, route.fields ?? 'Record<string, unknown>', route.validation))
  } else if (route.body !== undefined) {
    const schema = bodySchema(types, route.body, route.validation)
    out.requestBody = { required: Boolean(schema.required?.length), content: jsonContent(schema) }
  }
  const answer = types.schemaOf(parseType(route.response))
  out.responses = {
    '2XX': answer.type === 'null' ? { description: 'Done.' } : { description: 'Done.', content: jsonContent(answer) },
    ...(route.auth || permissions.length ? { 401: ref('responses', 'Unauthenticated') } : {}),
    ...(permissions.length ? { 403: ref('responses', 'Forbidden') } : {}),
    ...(out.requestBody ? { 413: ref('responses', 'TooLarge') } : {}),
    ...(route.validation?.length || route.upload ? { 422: ref('responses', 'Invalid') } : {}),
    default: ref('responses', 'Error'),
  }
  out.security = route.auth || permissions.length ? [{ session: [] }, { bearer: [] }] : []
  return out
}

// { routes, features, definitions } as generateRouteClient takes them.
export function generateOpenApi({ routes, features = [], definitions = [], name = 'API', version = '0.0.0', url }) {
  const client = generateRouteClient({ routes, features, definitions })
  const types = createSchemas(client.models)
  const paths = {}
  // One path per URL: PUT /posts/:postId goes under GET /posts/:id, with its
  // param's name.
  const byShape = new Map()
  for (const route of client.routes) {
    const shape = route.pattern.replace(/:[A-Za-z_]\w*/g, ':')
    if (!byShape.has(shape)) byShape.set(shape, route)
    const { pattern, params } = byShape.get(shape)
    const path = pattern.replace(/:([A-Za-z_]\w*)/g, '{$1}')
    paths[path] ??= {}
    paths[path][route.method.toLowerCase()] ??= operation(types, { ...route, params })
  }
  return {
    openapi: '3.1.0',
    info: { title: name, version },
    ...(url ? { servers: [{ url }] } : {}),
    paths,
    components: {
      schemas: { Error: ERROR, ...Object.fromEntries(Object.entries(types.schemas).sort(([a], [b]) => (a < b ? -1 : 1))) },
      responses: RESPONSES,
      securitySchemes: {
        session: { type: 'apiKey', in: 'cookie', name: ACCESS_TOKEN_COOKIE, description: 'The cookie POST /api/login sets.' },
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'The same access token, for clients without cookies.' },
      },
    },
  }
}
