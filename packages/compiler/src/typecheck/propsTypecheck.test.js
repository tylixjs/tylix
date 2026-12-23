// Props, loops and conditions in the type checker: what a declared type
// rules out is reported where it is used.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { typecheckPage } from '../typecheckPage.js'

const page = (sections, template = '<p></p>') => `page Demo\n\n${sections}\n\ntemplate\n  ${template}\n`
const check = (sections, template) => typecheckPage(page(sections, template)).map((d) => `${d.line}: ${d.message}`)
const reports = (sections, template, expected) => {
  const found = check(sections, template)
  assert.equal(found.length, 1, found.join('\n') || 'nothing was reported')
  assert.match(found[0], expected)
}
const clean = (sections, template) => assert.deepEqual(check(sections, template), [])

const first = (type, read) => `props\n  items: ${type}\n\naction\n  first() {\n    return this.items[0]${read}\n  }`

test('`array` is a type: any[], or a typed list with an argument', () => {
  for (const type of ['array', 'any[]', 'Array<any>']) clean(first(type, '.anything'))
  clean(first('array<{ title: string }>', '.title'))
  reports(first('array<{ title: string }>', '.titel'), undefined, /'titel' does not exist/)
  // TypeScript's own Array needs its argument, and other names are checked.
  reports(first('Array', ''), undefined, /requires 1 type argument/)
  reports(first('arry', ''), undefined, /Cannot find name 'arry'/)
})

test('a misspelt field of a prop is reported on its line, in script and template', () => {
  const props = 'props\n  post: { title: string }'
  reports(`${props}\n\ncomputed\n  heading() {\n    return this.post.titel\n  }`, undefined, /^8: .*'titel' does not exist/)
  reports(props, '<h1>{{ post.titel }}</h1>', /^7: .*'titel' does not exist/)
  reports(props, '<h1 title="{{ post.titel }}"></h1>', /'titel' does not exist/)
  clean(props, '<h1>{{ post.title }}</h1>')
})

test('items of a loop have the type of the list, in nested loops too', () => {
  const props = 'props\n  posts: { title: string, comments: { text: string }[] }[]'
  reports(props, '{{#each post in posts key post.title}}<p>{{ post.titel }}</p>{{/each}}', /'titel' does not exist/)
  reports(props, '{{#each post in posts key post.id}}<p></p>{{/each}}', /'id' does not exist/)
  reports(props, '{{#each post in posts}}{{#each c in post.comments}}<p>{{ c.txt }}</p>{{/each}}{{/each}}', /'txt' does not exist/)
  reports(props, "{{#each post in posts.filter((p) => p.title)}}<p>{{ post.titel }}</p>{{/each}}", /'titel' does not exist/)
  reports('state\n  posts({ title: string }[]): []', '{{#each post in posts}}<p>{{ post.titel }}</p>{{/each}}', /'titel' does not exist/)
  clean(props, '{{#each post, i in posts}}{{#each c in post.comments}}<p>{{ i + 1 }} {{ post.title }} {{ c.text }}</p>{{/each}}{{/each}}')
  clean('props\n  posts?: { title: string }[]', '{{#each post in posts ?? []}}<p>{{ post.title }}</p>{{/each}}')
})

test('a list without a written type has untyped items', () => {
  clean('computed\n  links() {\n    return [{ label: "a" }, { label: "b", external: true }]\n  }', '{{#each link in links}}{{#if link.external}}<p>{{ link.label }}</p>{{/if}}{{/each}}')
  clean('state\n  posts: []', '{{#each post in posts}}<p>{{ post.title }}</p>{{/each}}')
  // Such an item hides a typed member of the same name.
  clean('props\n  post: { title: string }\n\nstate\n  posts: []', '{{#each post in posts}}{{#each c in post.comments}}<p>{{ c.text }}</p>{{/each}}{{/each}}')
})

test('inside {{#if}}, a prop that may be missing is there', () => {
  const props = 'props\n  user: { name: string } | null'
  clean(props, '{{#if user}}<p>{{ user.name }}</p><button onclick="{{ console.log(user.name) }}"></button>{{/if}}')
  clean(props, '{{#if not user}}<p>Nobody</p>{{#else}}<p>{{ user.name }}</p>{{/if}}')
  clean('props\n  user?: { name: string }', '<p>{{ user?.name }}</p>')
  reports(props, '<p>{{ user.name }}</p>', /possibly 'null'/)
  reports(props, '{{#if user}}<p>{{ user.nmae }}</p>{{/if}}', /'nmae' does not exist/)
})

test('an assignment in a handler does not narrow the checks after it', () => {
  clean("props\n  tab: 'a' | 'b'", `<button onclick="{{ tab = 'a' }}"></button>{{#if tab is 'b'}}<p>b</p>{{/if}}`)
})

test("prop types written as JavaScript's constructors stay loose", () => {
  clean('props\n  post: Object\n  list: Object[]\n  label: String\n  count: Number\n  open: Boolean\n  onPick: Function', '<p onclick="{{ onPick(post.id) }}">{{ post.anything }} {{ list[0].anything }} {{ encodeURIComponent(label) }} {{ count * 2 }} {{ open }}</p>')
  // A string, a member's name and a type of the page's own are not those.
  clean("props\n  kind: 'Object' | 'String'\n  map: { Object: number }", "<p>{{ kind is 'Object' }} {{ map.Object + 1 }}</p>")
})

test('there is no `props` object: a prop is read by its own name', () => {
  reports('props\n  title: string', '<p>{{ props.title }}</p>', /'title' does not exist on type 'PropsAreReadByTheirOwnName'/)
  clean('props\n  title: string', '<p>{{ title }}</p>')
})
