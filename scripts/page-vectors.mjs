// Writes contract/pages/props.json: how a page's props are written into
// the props slot of a precompiled page (contract/pages/README.md). Every
// server that fills the slot (the Rust backend first) must produce these
// strings byte for byte, so a page is the same whichever backend sends it.
//
//   node scripts/page-vectors.mjs          rewrite the file
//   node scripts/page-vectors.mjs --check  fail if the JS code no longer
//                                          produces the committed vectors
//
// The output is deterministic: regenerate only when the contract changes,
// and say so in the commit.

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROPS_SLOT, serializeProps } from '../packages/compiler/src/renderPageDocument.js'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const out = path.join(root, 'contract', 'pages', 'props.json')

// Route params are strings (percent-decoded). Error pages get the six
// error props, in this order.
const CASES = [
  ['no props (a page without params, a _not-found page)', {}],
  ['one route param', { id: '42' }],
  ['several params keep their route order', { team: 'core', id: '7', tab: 'members' }],
  ['a param that would end the inline script', { slug: '</script><script>alert(1)</script>' }],
  ['the script end tag in any case', { slug: '</SCRIPT></Script>' }],
  ['a param that would open an HTML comment', { slug: '<!-- x -->' }],
  ['every < is escaped, not only tags', { q: 'a < b && c<d' }],
  ['quotes, backslashes and slashes', { q: 'say "hi" \\ a/b' }],
  ['control characters', { q: 'a\u0000b\u0008c\u0009d\n\re\u001ff\u007f' }],
  ['non-ASCII text stays as UTF-8', { name: 'Ünïcödé 中文 😀' }],
  ['line and paragraph separators are not escaped', { q: 'a b c' }],
  ['an empty param', { id: '' }],
  [
    'error page props',
    {
      status: 404,
      code: '404',
      title: 'Page not found',
      message: "The page you're looking for doesn't exist or has been moved.",
      requestId: 'b6c1f1de-6a51-4c8e-a2a4-3f4f0cbe2a7e',
      path: '/admin/</script>',
    },
  ],
  ['error page props for a 500 without a request id', { status: 500, code: '500', title: 'Something went wrong', message: '', requestId: '', path: '/' }],
]

function generate() {
  return {
    description:
      'Page props as servers write them into the props slot of a precompiled page: JSON.stringify(props) (keys in the order given, no whitespace), then every "<" becomes "\\u003c". See contract/pages/README.md.',
    slot: PROPS_SLOT,
    cases: CASES.map(([name, props]) => ({ name, props, serialized: serializeProps(props) })),
  }
}

const vectors = generate()

if (process.argv.includes('--check')) {
  const committed = JSON.parse(await fs.readFile(out, 'utf-8'))
  let failed = 0
  if (committed.slot !== vectors.slot) {
    console.error(`✘ slot: committed ${committed.slot}, code ${vectors.slot}`)
    failed++
  }
  for (const c of committed.cases) {
    const got = serializeProps(c.props)
    if (got !== c.serialized) {
      console.error(`✘ ${c.name}\n  expected ${c.serialized}\n  got      ${got}`)
      failed++
    }
  }
  if (failed > 0) {
    console.error(`\n${failed} page vector(s) failed. If the contract changed on purpose, regenerate with: node scripts/page-vectors.mjs`)
    process.exit(1)
  }
  console.log(`✔ ${committed.cases.length} page props vectors match`)
} else {
  await fs.mkdir(path.dirname(out), { recursive: true })
  await fs.writeFile(out, JSON.stringify(vectors, null, 2) + '\n')
  console.log(`Wrote ${path.relative(root, out)} (${vectors.cases.length} cases)`)
}
