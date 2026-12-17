import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeRouteTable, tableFromPages } from './table.js'

const files = ['Index.tyx', '_layout.tyx', 'dashboard/_layout.tyx', 'dashboard/Index.tyx', 'dashboard/products/Index.tyx', 'dashboard/products/Show.tyx', 'posts/[id].tyx']

test('a table: pages in order, groups and parents passing on what they set', () => {
  const { routes, problems } = normalizeRouteTable(
    [
      { id: 'home', path: '/', page: 'Index' },
      {
        group: 'dashboard',
        layout: ['_layout', 'dashboard/_layout'],
        permissions: ['dashboard.view'],
        meta: { section: 'dash' },
        children: [
          { id: 'dashboard.index', path: '/dashboard', page: 'dashboard/Index', meta: { title: 'Home' } },
          {
            path: '/dashboard/products',
            permissions: ['products.view'],
            children: [
              { id: 'products.index', path: '', page: 'dashboard/products/Index' },
              { id: 'products.show', path: ':id', page: 'dashboard/products/Show.tyx', layout: null },
            ],
          },
        ],
      },
      { path: '/p/:id', page: 'posts/[id]' },
    ],
    { files },
  )
  assert.deepEqual(problems, [])
  assert.deepEqual(
    routes.map((r) => [r.id, r.path, r.page, r.layouts, r.permissions, r.idFrom]),
    [
      ['home', '/', 'Index.tyx', null, [], 'table'],
      ['dashboard.index', '/dashboard', 'dashboard/Index.tyx', ['_layout.tyx', 'dashboard/_layout.tyx'], ['dashboard.view'], 'table'],
      ['products.index', '/dashboard/products', 'dashboard/products/Index.tyx', ['_layout.tyx', 'dashboard/_layout.tyx'], ['dashboard.view', 'products.view'], 'table'],
      ['products.show', '/dashboard/products/:id', 'dashboard/products/Show.tyx', [], ['dashboard.view', 'products.view'], 'table'],
      ['posts.$id', '/p/:id', 'posts/[id].tyx', null, [], 'file'],
    ],
  )
  assert.deepEqual(routes[1].meta, { section: 'dash', title: 'Home' })
})

test('a table: mistakes are problems naming the route', () => {
  const { routes, problems } = normalizeRouteTable(
    [
      { id: 'a', path: '/a', page: 'Missing' },
      { id: 'b', page: 'Index' },
      { group: 'g' },
      { id: 'c', path: '/c', page: 'Index', layout: 'nope/_layout', colour: 'red' },
      { id: 'd', path: '/d', page: 'Index', children: [] },
      'x',
    ],
    { files },
  )
  // A route with a bad layout stays (the error fails the build anyway).
  assert.deepEqual(routes.map((r) => r.id), ['c'])
  assert.deepEqual(
    problems.map((p) => [p.code, p.severity]),
    [
      ['unknown-page', 'error'],
      ['path-type', 'error'],
      ['group-children', 'error'],
      ['unknown-key', 'warning'],
      ['unknown-layout', 'error'],
      ['page-and-children', 'error'],
      ['entry-type', 'error'],
    ],
  )
  assert.match(problems[0].message, /route a: no page file "Missing"/)
  assert.deepEqual(normalizeRouteTable({}).problems.map((p) => p.code), ['table-type'])
})

test('tableFromPages: a folder app as the table that gives the same routes', () => {
  assert.deepEqual(
    tableFromPages([
      { id: 'posts.new', path: '/posts/new', page: 'posts/new.tyx' },
      { id: 'home', path: '/home', page: 'Home.tyx' },
      { id: 'home', path: '/', page: 'Home.tyx', alias: 'home' },
    ]),
    [
      { id: 'posts.new', path: '/posts/new', page: 'posts/new.tyx' },
      { id: 'home', path: '/home', page: 'Home.tyx' },
      { id: 'index', path: '/', page: 'Home.tyx' },
    ],
  )
})
