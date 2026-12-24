import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkRuleCoverage, isSharedCache, matchRouteRules, normalizeRouteRules, parseRate, parseSize, parseWindow, routeRulesFile, rulePathMatches, trimSlashes } from './rules.js'

test('sizes, windows and rates', () => {
  assert.equal(parseSize('20mb'), 20 * 1024 * 1024)
  assert.equal(parseSize('512KB'), 512 * 1024)
  assert.equal(parseSize('1.5mb'), 1572864)
  assert.equal(parseSize(100), 100)
  for (const bad of ['', 'mb', '-1', 0, 1.5, '10 tb', null]) assert.equal(parseSize(bad), null, String(bad))
  assert.equal(parseWindow('m'), 60_000)
  assert.equal(parseWindow('10s'), 10_000)
  assert.equal(parseWindow('2h'), 7_200_000)
  assert.equal(parseWindow('1w'), null)
  assert.deepEqual(parseRate('20/m'), { max: 20, windowMs: 60_000 })
  assert.deepEqual(parseRate('5/10s'), { max: 5, windowMs: 10_000 })
  assert.deepEqual(parseRate({ max: 3, window: '1d' }), { max: 3, windowMs: 86_400_000 })
  for (const bad of ['20', '0/m', '1.5/m', '20/x', { max: 2 }, [], 5]) assert.equal(parseRate(bad), null, JSON.stringify(bad))
})

test('normalizing: one rule per path, HEAD with GET, problems by index', () => {
  const { rules, problems } = normalizeRouteRules([
    { path: ['/a', '/b/**'], methods: 'get', rateLimit: '5/10s' },
    { path: 'x', cache: 'no-store' },
    { path: '/c' },
    { path: '/d', foo: 1 },
    { path: '/e/*/f', cache: 'x' },
    { path: '/e', cache: 'a\nb' },
    { path: '/e', methods: ['FETCH'], cache: 'x' },
    { path: '/e', bodyLimit: '2gb' },
    'nope',
  ])
  assert.deepEqual(
    rules.map((r) => [r.path, r.methods, r.index]),
    [
      ['/a', ['GET', 'HEAD'], 0],
      ['/b/**', ['GET', 'HEAD'], 0],
    ],
  )
  assert.deepEqual(
    problems.map((p) => [p.index, p.code]),
    [
      [1, 'rule-path'],
      [2, 'rule-empty'],
      [3, 'rule-key'],
      [4, 'rule-path'],
      [5, 'rule-cache'],
      [6, 'rule-method'],
      [7, 'rule-body'],
      [8, 'rule-type'],
    ],
  )
  assert.deepEqual(normalizeRouteRules({}).problems.map((p) => p.code), ['rules-type'])
  assert.deepEqual(normalizeRouteRules(undefined), { rules: [], problems: [] })
})

test('coverage patterns', () => {
  assert.ok(rulePathMatches('/x', '/x/'))
  assert.ok(!rulePathMatches('/x/*', '/x'))
  assert.ok(rulePathMatches('/x/*', '/x/a'))
  assert.ok(!rulePathMatches('/x/*', '/x/a/b'))
  assert.ok(rulePathMatches('/x/**', '/x'))
  assert.ok(rulePathMatches('/x/**', '/x/a/b'))
  assert.ok(!rulePathMatches('/x/**', '/xy'))
  assert.ok(rulePathMatches('/**', '/anything/at/all'))
  assert.ok(rulePathMatches('/p/:id', '/p/7'))
  assert.ok(!rulePathMatches('/p/:id', '/p/'))
})

test('the first rule that sets a setting wins it', () => {
  const { rules } = normalizeRouteRules([
    { path: '/api/admin/**', rateLimit: '10/m' },
    { path: '/api/**', rateLimit: '100/m', cache: 'no-store', bodyLimit: '1kb' },
  ])
  assert.deepEqual(matchRouteRules(rules, 'POST', '/api/admin/x?y=1'), { rateLimit: { max: 10, windowMs: 60_000, index: 0 }, cache: 'no-store', bodyLimit: 1024 })
  assert.deepEqual(matchRouteRules(rules, 'GET', '/'), {})
  assert.deepEqual(matchRouteRules(null, 'GET', '/'), {})
})

test('a shared cache on a guarded page or API route is an error', () => {
  assert.ok(isSharedCache('public, max-age=60'))
  assert.ok(isSharedCache('max-age=0, s-maxage=600'))
  assert.ok(!isSharedCache('private, max-age=60'))
  const { rules } = normalizeRouteRules([{ path: '/admin/**', cache: 'public, max-age=60' }, { path: '/docs/**', cache: 'public' }, { path: '/api/me', methods: ['POST'], cache: 'public' }])
  const problems = checkRuleCoverage(rules, {
    pages: [
      { path: '/admin/:id', guarded: true },
      { path: '/docs/intro', guarded: false },
    ],
    api: [
      { method: 'GET', path: '/admin/stats', auth: true },
      { method: 'GET', path: '/api/me', auth: true },
    ],
  })
  assert.deepEqual(
    problems.map((p) => [p.index, p.code]),
    [
      [0, 'cache-public-guarded'],
      [0, 'cache-public-guarded'],
    ],
  )
})

test('the file servers read', () => {
  const { rules } = normalizeRouteRules([{ path: ['/a', '/b'], rateLimit: '1/s' }, { path: '/c', methods: ['POST'], bodyLimit: '2kb' }])
  assert.deepEqual(routeRulesFile(rules), {
    version: 1,
    rules: [
      { path: '/a', rateLimit: { max: 1, windowMs: 1000 }, index: 0 },
      { path: '/b', rateLimit: { max: 1, windowMs: 1000 }, index: 0 },
      { path: '/c', methods: ['POST'], bodyLimit: 2048, index: 1 },
    ],
  })
})

test('pages kept on the server: whole seconds, apart from Cache-Control', () => {
  const { rules, problems } = normalizeRouteRules([
    { path: '/a', cache: { server: '30s', stale: '5m' } },
    { path: '/b', cache: { server: 1500, control: ' public, max-age=60 ' } },
    { path: '/c', cache: {} },
    { path: '/c', cache: { server: 500 } },
    { path: '/c', cache: { server: '30s', stale: 'soon' } },
    { path: '/c', cache: { server: '30s', control: 'a\nb' } },
    { path: '/c', cache: { server: '30s', max: 1 } },
    { path: '/**', cache: 'no-cache' },
  ])
  assert.deepEqual(problems.map((p) => [p.index, p.code]), [2, 3, 4, 5, 6].map((i) => [i, 'rule-cache']))
  assert.deepEqual(matchRouteRules(rules, 'GET', '/a'), { cache: 'no-cache', serverCache: { ttlMs: 30_000, staleMs: 300_000 } })
  assert.deepEqual(matchRouteRules(rules, 'GET', '/b'), { cache: 'public, max-age=60', serverCache: { ttlMs: 2000, staleMs: 0 } })
  assert.deepEqual(routeRulesFile(rules).rules[0], { path: '/a', serverCache: { ttlMs: 30_000, staleMs: 300_000 }, index: 0 })
})

test('a path of thousands of slashes takes little time', () => {
  assert.deepEqual(['/', '', '/a', '/a/', '/a//', '///', '/a/b/', 'a/'].map(trimSlashes), ['/', '', '/a', '/a', '/a', '/', '/a/b', 'a'])
  const { rules } = normalizeRouteRules(Array.from({ length: 20 }, (_, i) => ({ path: `/x${i}/**`, cache: 'no-store' })))
  const started = performance.now()
  for (let i = 0; i < 20; i++) matchRouteRules(rules, 'GET', `/${'/'.repeat(16_000)}x`)
  assert.ok(performance.now() - started < 1000)
})
