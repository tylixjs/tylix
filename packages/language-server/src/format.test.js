import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatTyx, sameMeaning } from './format.js'

const applied = (text, edits) => [...edits].reverse().reduce((t, e) => t.slice(0, e.start) + e.newText + t.slice(e.end), text)

// Formats, and checks what holds for every file: the edits give the text,
// it means the same, and formatting it again changes nothing.
function fmt(text, options) {
  const r = formatTyx(text, options)
  assert.ok(r.edits, `formats: ${r.problem}`)
  assert.equal(applied(text, r.edits), r.text)
  assert.ok(sameMeaning(text, r.text))
  assert.deepEqual(formatTyx(r.text, options).edits, [], 'a second time changes nothing')
  return r.text
}

test('script: sections at the margin, entries a step in, brackets, chains and switch', () => {
  const messy = `page Index
import Card from "./Card"
type Row = {
id: number
}


state
rows(Row[]): []
   open: false
// the visitor's own
draft: "" persist
meta
  title "x"
action
async load(id) {
const r = await useApi("/api/x", {
method: "POST",
body: { id },
})
if r.ok and
r.data {
this.rows = r.data
.filter((x) => x.id)
.map((x) => {
return x
})
} else {
switch id {
// one
case 1:
this.open = true
break
default:
this.open = false
}
}
}
  // for later
onMount async {
await this.load(1)
}
template
<p>{{ open }}</p>



`
  assert.equal(fmt(messy, { markup: 'nested' }), `page Index

import Card from "./Card"
type Row = {
  id: number
}

state
  rows(Row[]): []
  open: false
  // the visitor's own
  draft: "" persist

meta
  title "x"

action
  async load(id) {
    const r = await useApi("/api/x", {
      method: "POST",
      body: { id },
    })
    if r.ok and
      r.data {
      this.rows = r.data
        .filter((x) => x.id)
        .map((x) => {
          return x
        })
    } else {
      switch id {
        // one
        case 1:
          this.open = true
          break
        default:
          this.open = false
      }
    }
  }
  // for later
onMount async {
  await this.load(1)
}

template
  <p>{{ open }}</p>
`)
})

test('template: elements, attributes and handlers over several lines, comments', () => {
  const messy = `component A

template
<ul>
<li
class="a
b"
onclick="{{ () => {
go(1)
} }}"
>
one <b>two</b>
three
</li>
<!-- a
     b -->
<img src="x">
<input value="{{ v }}" />
</ul>
`
  assert.equal(fmt(messy, { markup: 'nested' }), `component A

template
  <ul>
    <li
      class="a
      b"
      onclick="{{ () => {
        go(1)
      } }}"
    >
      one <b>two</b>
      three
    </li>
    <!-- a
         b -->
    <img src="x">
    <input value="{{ v }}" />
  </ul>
`)
})

const BLOCKS = `page A

template
  <div>
{{#if a}}
{{#each x in xs}}
<i>{{ x }}</i>
{{/each}}
{{#else if b}}
<b>b</b>
{{#else}}
<u>c</u>
{{/if}}
<p>{{#if a}}yes{{/if}}</p>
  </div>
`

test('blocks: nested, flush, and auto takes the way the file has them', () => {
  const nested = fmt(BLOCKS, { markup: 'nested' })
  assert.equal(nested, `page A

template
  <div>
    {{#if a}}
      {{#each x in xs}}
        <i>{{ x }}</i>
      {{/each}}
    {{#else if b}}
      <b>b</b>
    {{#else}}
      <u>c</u>
    {{/if}}
    <p>{{#if a}}yes{{/if}}</p>
  </div>
`)
  const flush = fmt(BLOCKS, { markup: 'flush' })
  assert.match(flush, /\n\{\{#if a\}\}\n\{\{#each x in xs\}\}\n {4}<i>\{\{ x \}\}<\/i>\n\{\{\/each\}\}\n\{\{#else if b\}\}\n {4}<b>/)
  // Each is left alone by auto.
  assert.equal(fmt(nested), nested)
  assert.equal(fmt(flush), flush)
  // A template that starts at the margin stays there.
  const margin = 'page A\n\ntemplate\n{{#if a}}\n<div>\n  <p>x</p>\n</div>\n{{/if}}\n'
  assert.equal(fmt(margin), margin)
})

test('what is kept to the letter: pre, template literals, attribute values', () => {
  const text = `page A

state
  t: \`one
 two  

three\`

template
      <pre class="x">  
a
   {{#if}} </div>


  b </pre>
      <input placeholder="one
two" title="{{ \`x
 y\` }}">
`
  const out = fmt(text, { markup: 'nested' })
  assert.ok(out.includes('`one\n two  \n\nthree`'))
  assert.ok(out.includes('\n  <pre class="x">  \na\n   {{#if}} </div>\n\n\n  b </pre>\n'))
  assert.ok(out.includes('\n  <input placeholder="one\ntwo" title="{{ `x\n y` }}">\n'))
})

test('style: nested rules, selectors and values over several lines', () => {
  const messy = `page A

template
  <p></p>
style scoped
a,
b:hover {
color: red;
transition: color 1s,
opacity 1s;
background: url(
"x.png"
);
}
/* wide
   screens */
@media (min-width: 1px) {
.x { margin: 0 }
.y {
content: "}"
}
}
`
  assert.equal(fmt(messy), `page A

template
  <p></p>

style scoped
  a,
  b:hover {
    color: red;
    transition: color 1s,
      opacity 1s;
    background: url(
      "x.png"
    );
  }
  /* wide
     screens */
  @media (min-width: 1px) {
    .x { margin: 0 }
    .y {
      content: "}"
    }
  }
`)
})

test('tabs, four spaces, and Windows line ends', () => {
  const text = 'page A\r\n\r\nstate\r\n  a: 1\r\n\r\ntemplate\r\n  <div>\r\n  <p>x</p>\r\n  </div>'
  assert.equal(fmt(text, { insertSpaces: false, tabSize: 4 }), 'page A\r\n\r\nstate\r\n\ta: 1\r\n\r\ntemplate\r\n\t<div>\r\n\t\t<p>x</p>\r\n\t</div>\r\n')
  assert.match(fmt(text, { tabSize: 4 }), /\r\n {4}a: 1\r\n/)
})

test('leaves alone what it can’t read, and says why when it knows', () => {
  assert.deepEqual(formatTyx('import { {{X}} } from "y"\n'), { problem: null })
  assert.deepEqual(formatTyx('page A\n\nstate\n  a: "x\n\ntemplate\n  <p></p>\n'), { problem: null })
  // The compiler takes this one: </div> ends the block.
  assert.deepEqual(formatTyx('page A\n\ntemplate\n  <div>\n    {{#if a}}\n    x\n  </div>\n'), { problem: 'line 5: {{#if}} is still open at </div> on line 7' })
  assert.match(formatTyx('page A\n\ntemplate\n  <div>\n').problem, /line 4: <div> is never closed/)
  assert.equal(sameMeaning('page A\n\ntemplate\n  <pre>a</pre>\n', 'page A\n\ntemplate\n  <pre> a</pre>\n'), false)
  assert.equal(sameMeaning('page A\n\nstate\n  a: 1\n  b: 2\n\ntemplate\n  <p></p>\n', 'page A\n\nstate\n  a: 1 b: 2\n\ntemplate\n  <p></p>\n'), false)
})
