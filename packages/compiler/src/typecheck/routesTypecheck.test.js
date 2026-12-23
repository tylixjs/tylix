import { test } from 'node:test'
import assert from 'node:assert/strict'
import { typecheckPage } from '../typecheckPage.js'

// What tylix writes into app/types/router.d.ts (routes/nativeRouterTypes.js).
const PAGES = `
interface TylixPages {
  "index": { path: "/"; params: {}; search: {} }
  "posts.index": { path: "/posts"; params: {}; search: { page: number; status?: "draft" | "published" } }
  "posts.$id": { path: "/posts/:id"; params: { id: string }; search: {} }
}
`

const page = (body, template = '<p></p>') => `page Demo\n\n${body}\n\ntemplate\n  ${template}\n`
const messages = (source, helpers = PAGES) => typecheckPage(source, helpers).map((d) => `${d.line}: ${d.message}`)

test('search values are typed from the search section', () => {
  const source = page(
    `search
  page: { type: 'integer', default: 1, min: 1 }
  status: ['draft', 'published']
  tags: 'string[]'

action
  ok() {
    const n: number = this.search.page + 1
    const s: 'draft' | 'published' | undefined = this.search.status
    const t: string[] = this.search.tags
    const e: string | undefined = this.searchErrors.page
    this.setSearch({ page: n, status: null })
    this.setSearch((current) => ({ page: current.page + 1 }))
  }
  bad() {
    const s: string = this.search.page
    this.setSearch({ page: 'two' })
    this.setSearch({ status: 'gone' })
  }`,
    '<p>{{ search.page.toFixed(0) }} {{ search.tags.join(",") }}</p>',
  )
  const found = messages(source)
  assert.equal(found.length, 3, found.join('\n'))
  assert.match(found[0], /^18: .*'number' is not assignable to type 'string'/)
  assert.match(found[1], /^19: /)
  assert.match(found[2], /^20: .*"gone"/)
})

test('href() and navigateTo() check route IDs, params and search against the app pages', () => {
  const source = page(
    `state
  next: '/elsewhere'

action
  ok() {
    navigateTo('posts.index')
    navigateTo('/posts/7')
    navigateTo(this.next)
    navigateTo({ to: 'posts.$id', params: { id: 7 }, hash: 'top' })
    navigateTo({ to: 'posts.index', search: { page: 2 } }, { replace: true })
    const a: string = href('posts.$id', { id: 7 })
    const b: string = href('posts.index', {}, { page: 2, status: 'draft' })
    const c: string = href('/about', null, { q: 'x' })
  }
  bad() {
    navigateTo('post.index')
    navigateTo('posts.$id')
    navigateTo({ to: 'posts.$id' })
    href('posts.$id')
    href('posts.index', {}, { page: 'two' })
  }`,
    `<a href="{{ href('posts.$id', { id: 7 }) }}">ok</a><a href="{{ href('nope') }}">bad</a>`,
  )
  const lines = messages(source).map((m) => Number(m.split(':')[0]))
  assert.deepEqual([...new Set(lines)].sort((x, y) => x - y), [18, 19, 20, 21, 22, 26], messages(source).join('\n'))
})

test('without the app pages, any route ID and params pass', () => {
  const source = page(`action
  go() {
    navigateTo('anything')
    navigateTo({ to: 'whatever', params: { id: 1 } })
    const a: string = href('posts.$id', { id: 7 }, { page: 2 })
  }`)
  assert.deepEqual(messages(source, ''), [])
})

test('a page with its own href keeps it', () => {
  const source = page(`state
  href: 42

action
  go() {
    const n: number = this.href
  }`)
  assert.deepEqual(messages(source), [])
})

test('`array` is a type: any[], or a typed list with an argument', () => {
  const props = (type, read) => messages(page(`props\n  items: ${type}\n\naction\n  first() {\n    return this.props.items[0]${read}\n  }`))
  for (const type of ['array', 'any[]', 'Array<any>']) assert.deepEqual(props(type, '.anything'), [], type)
  assert.deepEqual(props('array<{ title: string }>', '.title'), [])
  assert.match(props('array<{ title: string }>', '.titel').join(), /'titel' does not exist/)
  // TypeScript's own Array needs its argument, and other names are checked.
  assert.match(props('Array', '').join(), /requires 1 type argument/)
  assert.match(props('arry', '').join(), /Cannot find name 'arry'/)
})
