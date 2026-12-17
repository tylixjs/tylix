import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeSearchRules } from '@tylix/router'
import { findRouteRefs, checkRouteRefs } from './routeRefs.js'

const pages = [
  { id: 'index', path: '/', search: null },
  { id: 'posts.index', path: '/posts', search: normalizeSearchRules({ page: { type: 'integer', min: 1, default: 1 }, status: ['active', 'draft'], tags: 'string[]' }).rules },
  { id: 'posts.$id', path: '/posts/:id', search: null },
  { id: 'teams.$team.members.$member', path: '/teams/:team/members/:member', search: null },
]

const check = (source) => checkRouteRefs(findRouteRefs(source), pages).map((p) => `${p.line}:${p.column} ${p.message}`)

test('calls: route IDs are checked, paths and run-time values are not', () => {
  const source = `
const navigate = useNavigate()
navigate('posts.index')
navigate('/anything?x=1')
navigate(next)
navigate(-1)
router.replace('post.index')
this.router.navigate('posts.$id')
router.href('posts.$id', { id: post.id })
router.href('posts.$id', params)
useHref('teams.$team.members.$member', { team: 1 })
"text".replace('a', 'b')
location.href = '/x'
`
  assert.deepEqual(check(source), [
    '7:16 No page has the route ID "post.index" (did you mean "posts.index"?)',
    '8:22 "posts.$id" (/posts/:id) needs params: id',
    '11:9 "teams.$team.members.$member" (/teams/:team/members/:member) needs params: member',
  ])
})

test('target objects: to, params and search', () => {
  const source = `
navigate({ to: 'posts.$id', params: { id } })
navigate({ to: 'posts.$id' })
navigate({ to: 'posts.$id', ...rest })
navigate({ to: 'posts.index', search: { page: 0, status: 'gone', tags: ['a'], other: 'x', q: value } })
router.href('posts.index', {}, { page: 'two' })
navigate({ to: 'nope', replace: true })
`
  assert.deepEqual(check(source), [
    '3:10 "posts.$id" (/posts/:id) needs params: id',
    '5:10 "posts.index" search.page: This field must be at least 1.',
    '5:10 "posts.index" search.status: This field must be one of: active, draft.',
    '6:13 "posts.index" search.page: This field must be a whole number.',
    '7:10 No page has the route ID "nope"',
  ])
})

test('links in React, Svelte and Vue templates', () => {
  const source = `
<Link to="posts.$id" params={{ id: post.id }} className="a">x</Link>
<NavLink to="posts.$id" end>x</NavLink>
<Link to="/about">x</Link>
<Link to={next}>x</Link>
<Link
  to="posts.index"
  search={{ status: 'archived' }}
>x</Link>
<Link to="posts.$id" :params="{ id: post.id }">x</Link>
<Link to="posts.$id" :params="params">x</Link>
<Navigate to="indx" replace />
<a href="/posts">plain</a>
`
  assert.deepEqual(check(source), [
    '3:10 "posts.$id" (/posts/:id) needs params: id',
    '7:3 "posts.index" search.status: This field must be one of: active, draft.',
    '12:11 No page has the route ID "indx" (did you mean "index"?)',
  ])
})

test('findRouteRefs: a name the file defines itself is not the router', () => {
  const ids = (source) => findRouteRefs(source).map((r) => r.id)
  // A .tyx action or state field named href (the starter's OAuthButtons).
  assert.deepEqual(ids("action\n  href(provider) {\n    return '/x/' + provider\n  }\n\ntemplate\n  <a href=\"{{ href('github') }}\">x</a>\n"), [])
  assert.deepEqual(ids("state\n  href: ''\n\ntemplate\n  <a href=\"{{ href('x') }}\">x</a>\n"), [])
  // A JavaScript function declaration.
  assert.deepEqual(ids("function href(p) { return p }\nhref('a.b')\n"), [])
  // Calls inside an action, and the router's own functions, still count.
  assert.deepEqual(ids("action\n  go() {\n    navigateTo('posts.index')\n    router.navigate('posts.$id')\n  }\n"), ['posts.index', 'posts.$id'])
  assert.deepEqual(ids("const navigate = useNavigate()\nnavigate('posts.index')\n"), ['posts.index'])
})
