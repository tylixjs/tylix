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
  const ids = (source, file = 'a.tyx') => findRouteRefs(source, file).map((r) => r.id)
  // A .tyx action or state field named href (the starter's OAuthButtons).
  assert.deepEqual(ids("page A\n\naction\n  href(provider) {\n    return '/x/' + provider\n  }\n\ntemplate\n  <a href=\"{{ href('github') }}\">x</a>\n"), [])
  assert.deepEqual(ids("page A\n\nstate\n  href: ''\n\ntemplate\n  <a href=\"{{ href('x') }}\">x</a>\n"), [])
  // A JavaScript function declaration.
  assert.deepEqual(ids("function href(p) { return p }\nhref('a.b')\n", 'a.js'), [])
  // Calls inside an action, and the router's own functions, still count.
  assert.deepEqual(ids("page A\n\naction\n  go() {\n    navigateTo('posts.index')\n    router.navigate('posts.$id')\n  }\n\ntemplate\n  <p>x</p>\n"), ['posts.index', 'posts.$id'])
  assert.deepEqual(ids("const navigate = useNavigate()\nnavigate('posts.index')\n", 'a.js'), ['posts.index'])
})

const ids = (source, file) => findRouteRefs(source, file).map((r) => r.id)

test('findRouteRefs: code in strings and comments is not a call', () => {
  const source = String.raw`
const docs = "use href('no.1') and navigate('no.2')"
const more = 'say "navigate(\'no.3\')" ' + "it's href('no.4')"
const link = '<Link to="no.5">'
// navigate('no.6')
/* router.href('no.7')
   navigate('no.8') */
const code = ${'`'}navigate('no.9') ${'$'}{href('yes.1')} ${'$'}{fn({ a: "}" }, ${'`'}no ${'$'}{href('yes.2')}${'`'})} href('no.10')${'`'}
const quotes = /["'${'`'}]/g
navigate('yes.3')
const half = a / b; navigate('yes.4') // it's
some((m) => /it's/.test(m)); quote(${'`'}"${'$'}{v.replace(/"/g, '""')}"${'`'}); navigate('yes.6')
const url = 'https://x.dev'; navigate('yes.5')
`
  assert.deepEqual(ids(source, 'a.js'), ['yes.1', 'yes.2', 'yes.3', 'yes.4', 'yes.6', 'yes.5'])
})

test('findRouteRefs: calls around the text of JSX are still found', () => {
  const source = `
export default () => (
  <div className="a
    b" title="href('no.1')">
    <p>Don't go, it's here: https://x.dev <b>x</b><i onClick={() => navigate('yes.1')}>the users' own</i></p>
    {/* <Link to="no.2">x</Link> */}
    <br /><Link to="yes.2">a/b</Link>
  </div>
)
`
  assert.deepEqual(ids(source, 'a.jsx'), ['yes.1', 'yes.2'])
})

test('findRouteRefs: in .tyx, {{ }} and event handlers are code, text is not', () => {
  const source = `page A

state
  points: [
    "Route IDs everywhere: href('no.1', { id }) and navigateTo"
  ]

action
  go() {
    // navigateTo('no.2')
    navigateTo('yes.1')
  }

template
  <!-- {{ href('no.3') }} -->
  <a href="{{ href('yes.2') }}" title="href('no.4')">Don't use href('no.5')</a>
  <a href={{ href('yes.3') }} class="x {{ on ? 'a' : "b" }}">x</a>
  {{#if href('yes.4') is path}}<code>{{ "href('no.6')" }}</code>{{/if}}
  <button onclick="navigateTo('yes.5')">x</button>
  <button onclick="{{ () => navigateTo('yes.6') }}">x</button>
  <pre>{{ href('no.7') }}</pre>
  <p>{{ href('yes.7') }}</p>

style
  a { content: "href('no.8')" }
`
  assert.deepEqual(ids(source, 'a.tyx').sort(), ['yes.1', 'yes.2', 'yes.3', 'yes.4', 'yes.5', 'yes.6', 'yes.7'])
})

test('findRouteRefs: attributes of Vue and Svelte are code', () => {
  const vue = `<script setup>
const text = "navigate('no.1')"
navigate('yes.1')
</script>
<template>
  <!-- <Link to="no.2" /> -->
  <p @click="navigate('yes.2')">Don't</p><a :href="router.href('yes.3')">x</a>
  <Link to="yes.4">x</Link>
</template>
`
  assert.deepEqual(ids(vue, 'a.vue').sort(), ['yes.1', 'yes.2', 'yes.3', 'yes.4'])
  assert.deepEqual(ids(`<script>\n  const s = 'href("no.1")'\n</script>\n<a href="{href('yes.1')}">it's</a>\n`, 'a.svelte'), ['yes.1'])
})

test('findRouteRefs: sample code in the text of JSX is not a call', () => {
  const source = `
const First = <T,>(x: T) => x
export default function Docs<T extends object>({ items }: Props<T>) {
  if (items.length < 1) return <p>Call navigate('no.1')</p>
  return (
    <>
      <code>href('no.2')</code> and <Code sample="navigate('no.3')" /> it's
      <Select<Option> onChange={(o) => navigate('yes.1')}>router.href('no.4')</Select>
      {items.map((i) => <li key={i}>navigate('no.5') {href('yes.2')} {${'`'}${'$'}{<b>href('no.6')</b>}${'`'}}</li>)}
      {ok ? <Link to="yes.3">navigate('no.7')</Link> : <Menu.Item icon={<X />}>{'}'} {"href('no.8')"}</Menu.Item>}
    </>
  )
}
navigate('yes.4')
`
  assert.deepEqual(ids(source, 'a.tsx').sort(), ['yes.1', 'yes.2', 'yes.3', 'yes.4'])
  // A type assertion, not an element.
  assert.deepEqual(ids("const a = <Foo>b\nnavigate('yes.1')\n", 'a.ts'), ['yes.1'])
})

test('findRouteRefs: sample code in the text of Vue and Svelte is not a call', () => {
  const vue = `<template>
  <p title="href('no.1')">Don't call navigate('no.2'): {{ href('yes.1') }} {{ "href('no.3')" }}</p>
  <pre v-pre><pre>{{ href('no.4') }}</pre>{{ href('no.5') }}</pre>
  <Link to="yes.2" :params="{ id }" @click="() => a > b && navigate('yes.3')">href('no.6')</Link>
  <a v-bind:href="router.href('yes.4')" #x="{ y }">x</a>
</template>
<style>a { content: "href('no.7')" }</style>
<script setup lang="ts">
const x = <Foo>navigate('yes.5')
</script>
`
  assert.deepEqual(ids(vue, 'a.vue').sort(), ['yes.1', 'yes.2', 'yes.3', 'yes.4', 'yes.5'])
  assert.deepEqual(ids("<template lang=\"pug\">\na(@click=\"navigate('yes.1')\")\n</template>\n", 'a.vue'), ['yes.1'])
  const svelte = `<script>
  navigate('yes.1')
</script>
{#if a > 1 && href('yes.2')}
  <code title="href('no.1')">Don't call navigate('no.2')</code>
{:else if href('yes.3')}{@html href('yes.4')}{/if}
<button onclick={() => { if (a) { navigate('yes.5') } }} class="a {href('yes.6')}">{"href('no.3')"} href('no.4')</button>
<Link to="yes.7">it's</Link>
`
  assert.deepEqual(ids(svelte, 'a.svelte').sort(), ['yes.1', 'yes.2', 'yes.3', 'yes.4', 'yes.5', 'yes.6', 'yes.7'])
})
