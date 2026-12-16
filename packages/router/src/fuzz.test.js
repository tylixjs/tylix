// Differential fuzzing: random route tables and random paths, the matcher
// against a naive reference (try each route in order, as the Rust and Go
// page matchers do). Seeded, so a failure is reproducible; the seed is in
// the message.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMatcher, validateRoutes } from './match.js'

function rng(seed) {
  // mulberry32
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const STATICS = ['a', 'b', 'posts', 'new', '', 'A', 'caf%C3%A9', 'café', '%41', 'x.y']
const VALUES = [...STATICS, '7', '%', '%zz', '%E0%A4%A', 'hello%20world', '%2F', '+', ':id', '\uD800']

function reference(routes, path) {
  const parts = path.split('/')
  for (const route of routes) {
    const segs = route.path.split('/')
    if (segs.length !== parts.length) continue
    if (!segs.every((s, i) => (s.startsWith(':') ? parts[i] !== '' : s === parts[i]))) continue
    const params = {}
    for (let i = 0; i < segs.length; i++) {
      if (!segs[i].startsWith(':')) continue
      try {
        params[segs[i].slice(1)] = decodeURIComponent(parts[i])
      } catch {
        return { route, params: null, error: 'bad-escape' }
      }
    }
    return { route, params }
  }
  return null
}

test('the matcher agrees with a naive in-order matcher on random tables and paths', () => {
  const seeds = 400
  let compared = 0
  for (let seed = 1; seed <= seeds; seed++) {
    const random = rng(seed)
    const pick = (list) => list[Math.floor(random() * list.length)]
    const routes = []
    const count = 1 + Math.floor(random() * 12)
    for (let r = 0; r < count; r++) {
      const depth = 1 + Math.floor(random() * 4)
      let params = 0
      const segs = ['']
      for (let d = 0; d < depth; d++) segs.push(random() < 0.35 ? `:p${params++}` : pick(STATICS))
      routes.push({ path: segs.join('/') })
    }
    const matcher = createMatcher(routes)
    for (let k = 0; k < 60; k++) {
      // Half the paths are made to fit a route, half are random.
      let path
      if (random() < 0.5) {
        path = pick(routes).path.split('/').map((s) => (s.startsWith(':') ? pick(VALUES) : s)).join('/')
      } else {
        const depth = Math.floor(random() * 5)
        path = '/' + Array.from({ length: depth }, () => pick(VALUES)).join('/')
      }
      const want = reference(routes, path)
      const got = matcher.match(path)
      assert.deepEqual(got, want, `seed ${seed}, routes ${JSON.stringify(routes.map((r) => r.path))}, path ${JSON.stringify(path)}`)
      compared++
    }
  }
  assert.equal(compared, seeds * 60)
})

// Route b can never match when an earlier route a matches every path b
// does: segment by segment, a's param takes b's segment (unless it is an
// empty static) or a's static equals b's static.
function naiveUnreachable(routes) {
  const covers = (a, b) =>
    a.length === b.length &&
    a.every((s, i) => (s.startsWith(':') ? b[i].startsWith(':') || b[i] !== '' : !b[i].startsWith(':') && s === b[i]))
  return routes
    .map((r, i) => (routes.slice(0, i).some((e) => covers(e.path.split('/'), r.path.split('/'))) ? i : -1))
    .filter((i) => i !== -1)
}

test('unreachable routes agree with a pairwise check on random tables', () => {
  for (let seed = 1; seed <= 2000; seed++) {
    const random = rng(seed)
    const pick = (list) => list[Math.floor(random() * list.length)]
    const routes = Array.from({ length: 1 + Math.floor(random() * 10) }, () => {
      const segs = ['']
      for (let d = 0, n = 1 + Math.floor(random() * 3); d < n; d++) segs.push(random() < 0.4 ? `:p${d}` : pick(['a', 'b', '']))
      return { path: segs.join('/') }
    })
    const got = validateRoutes(routes).filter((p) => p.code === 'unreachable').map((p) => p.index)
    assert.deepEqual(got, naiveUnreachable(routes), `seed ${seed}: ${JSON.stringify(routes.map((r) => r.path))}`)
  }
})
