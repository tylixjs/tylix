import test from 'node:test'
import assert from 'node:assert/strict'
import { generateOpenApi } from './openapi.js'
import { generateRouteClient } from './routeTypes.js'
import { createSchemas, parseType } from './typeSchema.js'

const r = (method, pattern, more = {}) => ({ method, pattern, source: 'routes', auth: false, ...more })
const body = (doc, path, method) => doc.paths[path][method].requestBody.content['application/json'].schema
const answer = (doc, path, method) => doc.paths[path][method].responses['2XX'].content['application/json'].schema

// Every $ref in the document points at something in it.
function checkRefs(doc) {
  JSON.stringify(doc, (key, value) => {
    if (key === '$ref') {
      const found = value.slice(2).split('/').reduce((at, part) => at?.[part], doc)
      assert.ok(found, `${value} is missing`)
    }
    return value
  })
}

test('types become JSON Schema', () => {
  const { schemas, schemaOf } = createSchemas([
    'export interface Tree {\n  name: string\n  // its children\n  children: Tree[]\n}',
    'export interface Page<T> {\n  data: T[]\n  meta: { total: number }\n}',
    "export type Status = 'draft' | 'live' | null",
    'export interface Odd {\n  call: (a: string) => void\n}',
  ])
  const of = (text) => schemaOf(parseType(text))
  assert.deepEqual(of('string'), { type: 'string' })
  assert.deepEqual(of('number | null'), { type: ['number', 'null'] })
  assert.deepEqual(of('string | number'), { type: ['string', 'number'] })
  assert.deepEqual(of('string[] | null'), { type: ['array', 'null'], items: { type: 'string' } })
  assert.deepEqual(of('unknown | null'), {})
  assert.deepEqual(of('(string | null)[]'), { type: 'array', items: { type: ['string', 'null'] } })
  assert.deepEqual(of('[string, number]'), { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false, minItems: 2 })
  assert.deepEqual(of('Record<string, number>'), { type: 'object', additionalProperties: { type: 'number' } })
  assert.deepEqual(of('{ a: string; "b-c"?: boolean; [key: string]: unknown }'), {
    type: 'object',
    properties: { a: { type: 'string' }, 'b-c': { type: 'boolean' } },
    required: ['a'],
    additionalProperties: {},
  })
  assert.deepEqual(of('Status'), { $ref: '#/components/schemas/Status' })
  assert.deepEqual(schemas.Status, { enum: ['draft', 'live', null] })
  assert.deepEqual(of('Page<Tree> | null'), { anyOf: [{ $ref: '#/components/schemas/PageTree' }, { type: 'null' }] })
  assert.deepEqual(schemas.PageTree.properties.data, { type: 'array', items: { $ref: '#/components/schemas/Tree' } })
  assert.deepEqual(schemas.Tree.properties.children, { type: 'array', items: { $ref: '#/components/schemas/Tree' } })
  // What it can't read is any JSON, never an error.
  assert.deepEqual([of('Missing'), of('keyof X'), of('`a${string}`'), of('')], [{}, {}, {}, {}])
  assert.deepEqual(of('Odd'), { $ref: '#/components/schemas/Odd' })
  assert.deepEqual(schemas.Odd, {})
})

test('a Node app: features, auth, rules and files', () => {
  const doc = generateOpenApi({
    name: 'Shop',
    version: '1.2.0',
    url: 'https://shop.example',
    features: [{ name: 'product', model: 'Product', table: 'products', fields: [{ name: 'title', type: 'string' }, { name: 'price', type: 'float' }] }],
    routes: [
      r('GET', '/api/products', { source: 'feature' }),
      r('GET', '/api/products/:id', { source: 'feature' }),
      r('DELETE', '/api/products/:id', { source: 'feature', auth: true, permissions: ['products.delete'] }),
      r('POST', '/api/login'),
      r('GET', '/api/me', { auth: true }),
      r('POST', '/api/signup', {
        validation: [
          { field: 'email', rules: [{ rule: 'required' }, { rule: 'isEmail' }] },
          { field: 'age', rules: [{ rule: 'nullable' }, { rule: 'isInteger' }, { rule: 'min', value: 18 }] },
          { field: 'plan', rules: [{ rule: 'oneOf', value: ['free', 'pro'] }] },
          { field: 'address.city', rules: [{ rule: 'required' }, { rule: 'isString' }, { rule: 'maxLength', value: 80 }] },
          { field: 'tags', rules: [{ rule: 'isArray' }, { rule: 'maxLength', value: 3 }] },
        ],
      }),
      r('POST', '/api/covers', { auth: true, upload: { maxBytes: 2 << 20, maxFiles: 1, types: ['image/*'] }, validation: [{ field: 'alt', rules: [{ rule: 'required' }, { rule: 'isString' }] }] }),
      r('GET', '/api/_tylix/mail-logs'),
      r('GET', '/health'),
    ],
  })
  checkRefs(doc)
  assert.equal(doc.openapi, '3.1.0')
  assert.deepEqual(doc.info, { title: 'Shop', version: '1.2.0' })
  assert.deepEqual(doc.servers, [{ url: 'https://shop.example' }])
  assert.deepEqual(Object.keys(doc.paths), ['/api/covers', '/api/login', '/api/me', '/api/products', '/api/products/{id}', '/api/signup'])
  assert.deepEqual(answer(doc, '/api/products', 'get'), { $ref: '#/components/schemas/PaginatedProduct' })
  assert.deepEqual(doc.paths['/api/products'].get.parameters.map((p) => p.name), ['page', 'limit'])
  const remove = doc.paths['/api/products/{id}'].delete
  assert.deepEqual(remove.parameters, [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }])
  assert.equal(remove.description, 'Needs the permission `products.delete`.')
  assert.deepEqual(Object.keys(remove.responses).sort(), ['2XX', '401', '403', 'default'])
  assert.deepEqual(remove.security, [{ session: [] }, { bearer: [] }])
  assert.deepEqual(doc.paths['/api/login'].post.security, [])
  assert.deepEqual(body(doc, '/api/signup', 'post'), {
    type: 'object',
    properties: {
      email: { type: 'string', format: 'email', minLength: 1 },
      age: { type: ['integer', 'null'], minimum: 18 },
      plan: { enum: ['free', 'pro'] },
      address: { type: 'object', properties: { city: { type: 'string', maxLength: 80, minLength: 1 } }, required: ['city'] },
      tags: { type: 'array', maxItems: 3 },
    },
    additionalProperties: {},
    required: ['email'],
  })
  const covers = doc.paths['/api/covers'].post
  assert.match(covers.requestBody.description, /^One file of at most 2 MB \(image\/\*\)/)
  const form = covers.requestBody.content['multipart/form-data'].schema
  assert.deepEqual([form.properties, form.required, form.additionalProperties.format], [{ alt: { type: 'string', minLength: 1 } }, ['alt'], 'binary'])
  assert.ok(covers.responses[422])
})

test('a Rust or Go backend: its own types, and a body may leave out what can be null', () => {
  const routes = [
    r('POST', '/api/posts', { source: 'go', body: 'PostInput', response: 'PostInput', validation: [{ field: 'title', rules: [{ rule: 'required' }, { rule: 'isString' }] }] }),
    r('POST', '/api/covers', { source: 'go', upload: { maxBytes: 1000, maxFiles: 3, types: [] }, body: 'PostInput', response: 'unknown' }),
  ]
  const definitions = ['export interface PostInput {\n  title: string\n  cover: string | null\n}']
  const doc = generateOpenApi({ routes, definitions })
  checkRefs(doc)
  assert.deepEqual(body(doc, '/api/posts', 'post').required, ['title'])
  assert.deepEqual(answer(doc, '/api/posts', 'post'), { $ref: '#/components/schemas/PostInput' })
  assert.deepEqual(doc.components.schemas.PostInput.required, ['title', 'cover'])
  const form = doc.paths['/api/covers'].post.requestBody
  assert.match(form.description, /^Up to 3 files of at most 1000 bytes each\./)
  assert.deepEqual(form.content['multipart/form-data'].schema.properties.cover, { type: ['string', 'null'] })
  // The typed client sends FormData.
  assert.match(generateRouteClient({ routes, definitions }).dts, /"POST \/api\/covers": \{[^}]*body: FormData\n/)
})

test('params with different names in the same place are one path', () => {
  const doc = generateOpenApi({ routes: [r('GET', '/api/posts/:id'), r('PUT', '/api/posts/:postId')] })
  assert.deepEqual(Object.keys(doc.paths), ['/api/posts/{id}'])
  assert.deepEqual(doc.paths['/api/posts/{id}'].put.parameters.map((p) => p.name), ['id'])
})
