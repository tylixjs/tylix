import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  RouteTree,
  RouterError,
  buildPath,
  createMatcher,
  pageRoute,
  pageRouteId,
  parseLocation,
  rankPages,
  validateRoutes,
} from './match.js'

const vectors = JSON.parse(fs.readFileSync(new URL('../../../contract/router/vectors.json', import.meta.url), 'utf8'))
const plain = (v) => JSON.parse(JSON.stringify(v))

test('contract: matching', () => {
  for (const group of vectors.matching) {
    const matcher = createMatcher(group.routes.map((path) => ({ path })))
    for (const { path, expect } of group.cases) {
      const hit = matcher.match(path)
      const got = hit === null ? null : hit.error ? { route: group.routes.indexOf(hit.route.path), error: hit.error } : { route: group.routes.indexOf(hit.route.path), params: plain(hit.params) }
      assert.deepEqual(got, expect, `${group.name}: ${JSON.stringify(path)}`)
    }
  }
})

test('contract: building, locations, pages, ranking, validation', () => {
  for (const { pattern, params, search, expect } of vectors.building) {
    if (expect.error) assert.throws(() => buildPath(pattern, params, search), /needs/)
    else assert.equal(buildPath(pattern, params, search), expect.path)
  }
  for (const { target, expect } of vectors.location) assert.deepEqual(plain(parseLocation(target)), expect, target)
  for (const { file, route, id } of vectors.pages) {
    assert.equal(pageRoute(file), route, file)
    assert.equal(pageRouteId(file), id, file)
  }
  for (const { discovered, ranked } of vectors.ranking) {
    assert.deepEqual(rankPages(discovered.map((path) => ({ path }))).map((r) => r.path), ranked)
  }
  for (const { routes, expect } of vectors.validation) {
    assert.deepEqual(validateRoutes(routes).map(({ index, code }) => ({ index, code })), expect)
  }
})

test('createMatcher: route ids, href, the route objects handed back, bad tables', () => {
  const routes = [
    { id: 'posts.index', path: '/posts', page: 'posts/Index' },
    { id: 'posts.$id', path: '/posts/:id', page: 'posts/[id]' },
  ]
  const matcher = createMatcher(routes)
  assert.equal(matcher.size, 2)
  assert.equal(matcher.match('/posts/7').route, routes[1])
  assert.equal(matcher.href('posts.$id', { id: 7 }), '/posts/7')
  assert.equal(matcher.href('posts.index', {}, { page: 2 }), '/posts?page=2')
  assert.equal(matcher.href('/posts/:id', { id: 'a b' }), '/posts/a%20b')
  assert.throws(() => matcher.href('nope'), /no route "nope"/)
  assert.throws(() => matcher.href('posts.$id'), /needs "id"/)
  // Matching never throws, whatever it is given.
  for (const odd of [undefined, null, 42, {}, '', '%', '/%%%', '\u0000', '/posts/\uD800']) assert.doesNotThrow(() => matcher.match(odd))
  assert.equal(matcher.match(undefined), null)

  assert.throws(() => createMatcher([{ path: 'x' }, { id: 'a', path: '/a/:' }]), RouterError)
  assert.throws(() => createMatcher([{ path: 'x' }]), (e) => e instanceof RouterError && e.problems[0].code === 'path-absolute' && /routes\[0\] path "x"/.test(e.message))
  // Unreachable routes are allowed (folder apps always had them).
  assert.doesNotThrow(() => createMatcher([{ path: '/a/:x' }, { path: '/a/b' }]))
  assert.throws(() => createMatcher('nope'), TypeError)
})

test('RouteTree: explicit orders, raw values', () => {
  const tree = new RouteTree()
  tree.add('/a/:x', 'late', 5)
  tree.add('/a/b', 'early', 1)
  tree.add('/a/b', 'later twin', 9)
  assert.deepEqual(tree.find('/a/b'), { value: 'early', values: [] })
  assert.deepEqual(tree.find('/a/%20'), { value: 'late', values: ['%20'] })
  assert.equal(tree.find('/a'), null)
  assert.equal(tree.size, 3)
})
