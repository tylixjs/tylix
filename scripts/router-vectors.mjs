// Writes contract/router/vectors.json: how a path matches a route table,
// how paths are built, how request targets are read, how page files become
// routes and route IDs, how folder pages are ranked and which tables are
// wrong (contract/router/README.md). Every Tylix router (the JS matcher in
// @tylix/router, core's server Router, the Rust and Go page matchers) must
// give these answers.
//
// The expected answers are written here by hand, not taken from the code:
// the script fails if the JS matcher disagrees with any of them.
//
//   node scripts/router-vectors.mjs          check the matcher, rewrite the file
//   node scripts/router-vectors.mjs --check  also fail if the file is stale

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import {
  buildPath,
  createMatcher,
  pageRoute,
  pageRouteId,
  parseLocation,
  rankPages,
  validateRoutes,
  createRedirects,
} from '../packages/router/src/match.js'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const out = path.join(root, 'contract', 'router', 'vectors.json')

// [name, routes (earliest first), [[path, expected]]]. expected: null (no
// route), [index, params], or [index, "bad-escape"].
const MATCHING = [
  ['the root', ['/'], [['/', [0, {}]], ['', null], ['//', null], ['/x', null]]],
  [
    'static paths',
    ['/posts', '/posts/new'],
    [
      ['/posts', [0, {}]],
      ['/posts/new', [1, {}]],
      ['/posts/old', null],
      ['/post', null],
      ['/postsx', null],
    ],
  ],
  [
    'nothing is normalized: trailing and doubled slashes, case',
    ['/posts', '/posts/:id'],
    [
      ['/posts/', null],
      ['//posts', null],
      ['/posts//', null],
      ['/Posts', null],
      ['/POSTS/7', null],
      ['/posts/7/', null],
    ],
  ],
  [
    'a param takes any non-empty segment, decoded after matching',
    ['/posts/:id'],
    [
      ['/posts/7', [0, { id: '7' }]],
      ['/posts/hello%20world', [0, { id: 'hello world' }]],
      ['/posts/a%2Fb', [0, { id: 'a/b' }]],
      ['/posts/caf%C3%A9', [0, { id: 'café' }]],
      ['/posts/café', [0, { id: 'café' }]],
      ['/posts/a+b', [0, { id: 'a+b' }]],
      ['/posts/%3Fq%3D1', [0, { id: '?q=1' }]],
      ['/posts/:id', [0, { id: ':id' }]],
      ['/posts/', null],
      ['/posts', null],
      ['/posts/7/8', null],
    ],
  ],
  [
    'a bad escape in a matched param: the route, no params, never a later route',
    ['/files/:name', '/files/:other'],
    [
      ['/files/%', [0, 'bad-escape']],
      ['/files/%zz', [0, 'bad-escape']],
      ['/files/%E0%A4%A', [0, 'bad-escape']],
      ['/files/%C3', [0, 'bad-escape']],
      ['/files/ok%41', [0, { name: 'okA' }]],
    ],
  ],
  [
    'static segments are compared still encoded',
    ['/caf%C3%A9', '/café'],
    [
      ['/caf%C3%A9', [0, {}]],
      ['/café', [1, {}]],
      ['/caf%c3%a9', null],
    ],
  ],
  [
    'several params keep their names',
    ['/teams/:team/members/:id'],
    [
      ['/teams/core/members/7', [0, { team: 'core', id: '7' }]],
      ['/teams/core/members', null],
      ['/teams//members/7', null],
    ],
  ],
  [
    'the earliest route that fits wins, static or not',
    ['/users/:id', '/users/me', '/:section/settings', '/users/settings'],
    [
      ['/users/me', [0, { id: 'me' }]],
      ['/users/7', [0, { id: '7' }]],
      ['/users/settings', [0, { id: 'settings' }]],
      ['/team/settings', [2, { section: 'team' }]],
    ],
  ],
  [
    'ranked folder pages: static before param',
    ['/users/me', '/users/:id', '/users/:id/edit'],
    [
      ['/users/me', [0, {}]],
      ['/users/7', [1, { id: '7' }]],
      ['/users/me/edit', [2, { id: 'me' }]],
    ],
  ],
  [
    'backtracking: a dead static branch falls back to the param',
    ['/a/b/c', '/a/:x/d'],
    [
      ['/a/b/c', [0, {}]],
      ['/a/b/d', [1, { x: 'b' }]],
      ['/a/z/d', [1, { x: 'z' }]],
      ['/a/b/e', null],
    ],
  ],
  [
    'a later route of the same shape never wins',
    ['/posts/:id', '/posts/:slug'],
    [['/posts/hello', [0, { id: 'hello' }]]],
  ],
  [
    'a pattern with a trailing slash matches only that',
    ['/docs/'],
    [
      ['/docs/', [0, {}]],
      ['/docs', null],
    ],
  ],
  [
    'unusual characters in static segments',
    ['/a.b', '/~user', '/v1:2', '/@scope'],
    [
      ['/a.b', [0, {}]],
      ['/axb', null],
      ['/~user', [1, {}]],
      ['/v1:2', [2, {}]],
      ['/@scope', [3, {}]],
    ],
  ],
  ['an empty table', [], [['/', null], ['/x', null]]],
]

// [pattern, params, search, expected path or { error: true }]
const BUILDING = [
  ['/posts/:id', { id: 7 }, undefined, '/posts/7'],
  ['/posts/:id', { id: 'a b/c?d#e' }, undefined, '/posts/a%20b%2Fc%3Fd%23e'],
  ['/posts/:id', { id: 'café' }, undefined, '/posts/caf%C3%A9'],
  ['/teams/:team/members/:id', { team: 'core', id: 3 }, undefined, '/teams/core/members/3'],
  ['/posts', {}, { page: 2, q: 'a b' }, '/posts?page=2&q=a+b'],
  ['/posts', {}, { tag: ['x', 'y'], skip: null, none: undefined }, '/posts?tag=x&tag=y'],
  ['/posts', {}, {}, '/posts'],
  ['/posts', {}, 'page=2', '/posts?page=2'],
  ['/posts', {}, '?page=2', '/posts?page=2'],
  ['/posts/:id', {}, undefined, { error: true }],
  ['/posts/:id', { id: '' }, undefined, { error: true }],
  ['/posts/:id', { id: null }, undefined, { error: true }],
  ['/posts/:id', { id: 0 }, undefined, '/posts/0'],
]

// [target, { pathname, search, hash, query }]
const LOCATIONS = [
  ['/posts', { pathname: '/posts', search: '', hash: '', query: {} }],
  ['/posts?page=2', { pathname: '/posts', search: '?page=2', hash: '', query: { page: '2' } }],
  ['/posts?tag=a&tag=b&tag=c', { pathname: '/posts', search: '?tag=a&tag=b&tag=c', hash: '', query: { tag: ['a', 'b', 'c'] } }],
  ['/s?q=a+b%20c', { pathname: '/s', search: '?q=a+b%20c', hash: '', query: { q: 'a b c' } }],
  ['/s?q=%zz&r=%E0%A4%A', { pathname: '/s', search: '?q=%zz&r=%E0%A4%A', hash: '', query: { q: '%zz', r: '\ufffd%A' } }],
  ['/s?flag&empty=&=nokey', { pathname: '/s', search: '?flag&empty=&=nokey', hash: '', query: { flag: '', empty: '', '': 'nokey' } }],
  ['/s?a=1&&b=2', { pathname: '/s', search: '?a=1&&b=2', hash: '', query: { a: '1', b: '2' } }],
  ['/s?a=x=y', { pathname: '/s', search: '?a=x=y', hash: '', query: { a: 'x=y' } }],
  // A key named __proto__ is a key like any other (JSON.parse, so the
  // literal doesn't set a prototype instead).
  ['/s?__proto__=1', { pathname: '/s', search: '?__proto__=1', hash: '', query: JSON.parse('{"__proto__":"1"}') }],
  ['/docs#install', { pathname: '/docs', search: '', hash: '#install', query: {} }],
  ['/docs?v=2#a?b', { pathname: '/docs', search: '?v=2', hash: '#a?b', query: { v: '2' } }],
  ['/docs?', { pathname: '/docs', search: '', hash: '', query: {} }],
  ['/docs#', { pathname: '/docs', search: '', hash: '', query: {} }],
  ['', { pathname: '/', search: '', hash: '', query: {} }],
  ['?x=1', { pathname: '/', search: '?x=1', hash: '', query: { x: '1' } }],
  ['https://example.com/a/b?c=1#d', { pathname: '/a/b', search: '?c=1', hash: '#d', query: { c: '1' } }],
  ['https://example.com', { pathname: '/', search: '', hash: '', query: {} }],
  ['https://example.com?x=1', { pathname: '/', search: '?x=1', hash: '', query: { x: '1' } }],
  ['/a%2Fb/c', { pathname: '/a%2Fb/c', search: '', hash: '', query: {} }],
]

// [file, route, id]
const PAGES = [
  ['Index.tyx', '/', 'index'],
  ['About.tyx', '/about', 'about'],
  ['Home.tyx', '/home', 'home'],
  ['posts/Index.tyx', '/posts', 'posts.index'],
  ['posts/[id].tyx', '/posts/:id', 'posts.$id'],
  ['posts/[id]/Edit.tyx', '/posts/:id/edit', 'posts.$id.edit'],
  ['users/[id]/Profile.tyx', '/users/:id/profile', 'users.$id.profile'],
  ['Admin/UserList.tyx', '/admin/userlist', 'admin.userlist'],
  ['docs/Index/Index.tyx', '/docs/index', 'docs.index.index'],
  ['teams\\[team]\\Index.tyx', '/teams/:team', 'teams.$team.index'],
  ['pages/Posts.tsx', '/pages/posts', 'pages.posts'],
  ['posts/[id].vue', '/posts/:id', 'posts.$id'],
  ['posts/[id].svelte', '/posts/:id', 'posts.$id'],
  // Route groups: a `_name` folder adds no segment.
  ['_marketing/Pricing.tyx', '/pricing', 'pricing'],
  ['_marketing/Index.tyx', '/', 'index'],
  ['_app/settings/[tab].tyx', '/settings/:tab', 'settings.$tab'],
  ['admin/_reports/_daily/Index.tsx', '/admin', 'admin.index'],
  ['_/About.tyx', '/_/about', '_.about'],
  ['_Help.tyx', '/_help', '_help'],
]

// [routes in discovery order, routes in match order]
const RANKING = [
  [
    ['/posts/:id', '/posts/:id/edit', '/posts/new', '/posts'],
    ['/posts/new', '/posts', '/posts/:id', '/posts/:id/edit'],
  ],
  [
    ['/:a/b', '/x/:c', '/x/y'],
    ['/x/y', '/:a/b', '/x/:c'],
  ],
  [['/a', '/b', '/c'], ['/a', '/b', '/c']],
  [[], []],
]

// [routes, [[index, code]]]
const VALIDATION = [
  [[{ path: '/a' }, { path: '/b/:id' }], []],
  [[{ path: 'posts' }], [[0, 'path-absolute']]],
  [[{}], [[0, 'path-type']]],
  [[{ path: '/a/:' }], [[0, 'empty-param']]],
  [[{ path: '/a/:id/b/:id' }], [[0, 'duplicate-param']]],
  [[{ id: 'a', path: '/a' }, { id: 'a', path: '/b' }], [[1, 'duplicate-id']]],
  [[{ path: '/posts/:id' }, { path: '/posts/new' }], [[1, 'unreachable']]],
  [[{ path: '/posts/:id' }, { path: '/posts/:slug' }], [[1, 'unreachable']]],
  [[{ path: '/posts/new' }, { path: '/posts/:id' }], []],
  [[{ path: '/:a/:b' }, { path: '/x/y' }, { path: '/x' }], [[1, 'unreachable']]],
  [[{ path: '/a/:x' }, { path: '/a/' }], []],
]

// [name, redirects, [[request target, { status, location } | null]]]. The
// target is what a server sees: a path and its query string (no hash).
const REDIRECTS = [
  ['a fixed path, the default status', [{ from: '/old', to: '/new' }], [
    ['/old', { status: 302, location: '/new' }],
    ['/old?x=1&y=a+b', { status: 302, location: '/new?x=1&y=a+b' }],
    ['/old?', { status: 302, location: '/new' }],
    ['/old/', null],
    ['/OLD', null],
    ['/older', null],
  ]],
  ['params carry over raw, by name, in any order', [{ from: '/u/:user/p/:post', to: '/posts/:post/by/:user', status: 301 }], [
    ['/u/ann/p/7', { status: 301, location: '/posts/7/by/ann' }],
    ['/u/a%20b/p/%E0%A4%A', { status: 301, location: '/posts/%E0%A4%A/by/a%20b' }],
    ['/u//p/7', null],
  ]],
  ['what could leave the site is percent-encoded', [{ from: '/go/:to', to: '/:to', status: 308 }], [
    ['/go/a\\b', { status: 308, location: '/a%5Cb' }],
    ['/go/%2F%2Fevil.com', { status: 308, location: '/%2F%2Fevil.com' }],
    ['/go/café', { status: 308, location: '/caf%C3%A9' }],
    ['/go/x?q=a b"<', { status: 308, location: '/x?q=a%20b%22%3C' }],
    ['/go/x?next=/a?b', { status: 308, location: '/x?next=/a?b' }],
  ]],
  ['the earliest that fits wins; params lose to nothing', [
    { from: '/docs/:page', to: '/guide/:page', status: 301 },
    { from: '/docs/old', to: '/archive', status: 302 },
    { from: '/blog', to: '/news', status: 307 },
  ], [
    ['/docs/old', { status: 301, location: '/guide/old' }],
    ['/docs/intro', { status: 301, location: '/guide/intro' }],
    ['/blog', { status: 307, location: '/news' }],
    ['/', null],
  ]],
]

// ---- check the matcher against the answers above ----

const failures = []
const fail = (what, got, want) => failures.push(`${what}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`)
const plain = (value) => JSON.parse(JSON.stringify(value))

for (const [name, paths, cases] of MATCHING) {
  const matcher = createMatcher(paths.map((p) => ({ path: p })))
  for (const [input, want] of cases) {
    const hit = matcher.match(input)
    const got = hit === null ? null : [paths.indexOf(hit.route.path), hit.error ?? hit.params]
    if (!isDeepStrictEqual(plain(got), want)) fail(`matching "${name}": ${JSON.stringify(input)}`, got, want)
  }
}
for (const [pattern, params, search, want] of BUILDING) {
  let got
  try {
    got = buildPath(pattern, params, search)
  } catch {
    got = { error: true }
  }
  if (!isDeepStrictEqual(got, want)) fail(`building ${pattern} ${JSON.stringify(params)}`, got, want)
}
for (const [target, want] of LOCATIONS) {
  const got = plain(parseLocation(target))
  if (!isDeepStrictEqual(got, plain(want))) fail(`location ${JSON.stringify(target)}`, got, want)
}
for (const [file, route, id] of PAGES) {
  const got = [pageRoute(file), pageRouteId(file)]
  if (!isDeepStrictEqual(got, [route, id])) fail(`page ${file}`, got, [route, id])
}
for (const [found, want] of RANKING) {
  const got = rankPages(found.map((p) => ({ path: p }))).map((r) => r.path)
  if (!isDeepStrictEqual(got, want)) fail(`ranking ${JSON.stringify(found)}`, got, want)
}
for (const [routes, want] of VALIDATION) {
  const got = validateRoutes(routes).map((p) => [p.index, p.code])
  if (!isDeepStrictEqual(got, want)) fail(`validation ${JSON.stringify(routes)}`, got, want)
}

for (const [name, table, cases] of REDIRECTS) {
  const redirects = createRedirects(table)
  for (const [target, want] of cases) {
    const at = target.indexOf('?')
    const hit = at === -1 ? redirects.match(target) : redirects.match(target.slice(0, at), target.slice(at))
    const got = hit === null ? null : { status: hit.status, location: hit.location }
    if (!isDeepStrictEqual(got, want)) fail(`redirects "${name}": ${JSON.stringify(target)}`, got, want)
  }
}

if (failures.length) {
  console.error(`The matcher disagrees with ${failures.length} contract answer(s):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}

// ---- the file ----

// `rules` and `locales` (RT10) are written by hand in vectors.json, not
// generated here: keep them as they are. contract/router/run.mjs checks
// them against Node, Rust and Go.
const HAND_WRITTEN = ['rules', 'locales']
const existing = JSON.parse(await fs.readFile(out, 'utf8').catch(() => '{}'))
const kept = Object.fromEntries(HAND_WRITTEN.filter((key) => existing[key] !== undefined).map((key) => [key, existing[key]]))

const vectors = {
  version: 1,
  description: 'Tylix router contract (contract/router/README.md). Generated by scripts/router-vectors.mjs.',
  matching: MATCHING.map(([name, routes, cases]) => ({
    name,
    routes,
    cases: cases.map(([path, want]) => ({
      path,
      expect: want === null ? null : want[1] === 'bad-escape' ? { route: want[0], error: 'bad-escape' } : { route: want[0], params: want[1] },
    })),
  })),
  building: BUILDING.map(([pattern, params, search, want]) => ({
    pattern,
    params,
    ...(search === undefined ? {} : { search }),
    expect: typeof want === 'string' ? { path: want } : { error: true },
  })),
  location: LOCATIONS.map(([target, want]) => ({ target, expect: plain(want) })),
  pages: PAGES.map(([file, route, id]) => ({ file, route, id })),
  ranking: RANKING.map(([found, ranked]) => ({ discovered: found, ranked })),
  validation: VALIDATION.map(([routes, want]) => ({ routes, expect: want.map(([index, code]) => ({ index, code })) })),
  redirects: REDIRECTS.map(([name, redirects, cases]) => ({ name, redirects, cases: cases.map(([target, expect]) => ({ target, expect })) })),
  ...kept,
}
const text = JSON.stringify(vectors, null, 2) + '\n'

if (process.argv.includes('--check')) {
  const current = await fs.readFile(out, 'utf8').catch(() => '')
  if (current !== text) {
    console.error(`${path.relative(root, out)} is stale: run node scripts/router-vectors.mjs`)
    process.exit(1)
  }
  console.log(`router vectors: ${path.relative(root, out)} is current, and the matcher gives every answer`)
} else {
  await fs.mkdir(path.dirname(out), { recursive: true })
  await fs.writeFile(out, text)
  console.log(`wrote ${path.relative(root, out)}`)
}
