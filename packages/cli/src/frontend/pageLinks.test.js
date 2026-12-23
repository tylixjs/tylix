import test from 'node:test'
import assert from 'node:assert/strict'
import { pageLinks } from './pageLinks.js'

const chunk = (fileName, source, imports = [], css = [], more = {}) => ({ type: 'chunk', fileName, facadeModuleId: source, imports, viteMetadata: { importedCss: new Set(css) }, ...more })
const output = [
  chunk('assets/main.js', '/app/main.jsx', ['assets/react.js'], ['assets/main.css'], { isEntry: true }),
  chunk('assets/react.js', null),
  chunk('assets/layout.js', '/app/pages/_layout.jsx', ['assets/react.js']),
  chunk('assets/admin.js', '/app/pages/admin/_layout.jsx', ['assets/react.js'], ['assets/admin.css']),
  chunk('assets/users.js', '/app/pages/admin/Users.vue?x', ['assets/react.js', 'assets/table.js'], ['assets/main.css']),
  chunk('assets/table.js', null, ['assets/react.js'], ['assets/table.css']),
  { type: 'asset', fileName: 'assets/main.css' },
]
const files = (html) => [...html.matchAll(/<link rel="(\w+)" crossorigin href="([^"]+)">/g)].map(([, rel, href]) => `${rel} ${href}`)
const options = { pagesDir: '/app/pages', layouts: ['_layout.jsx', 'admin/_layout.jsx'] }

test('a page links its own chunks and styles, its layout, and nothing index.html has', () => {
  assert.deepEqual(files(pageLinks(output, options)('admin/Users.vue')), [
    'stylesheet /assets/admin.css',
    'stylesheet /assets/table.css',
    'modulepreload /assets/admin.js',
    'modulepreload /assets/users.js',
    'modulepreload /assets/table.js',
  ])
  const nested = pageLinks(output, { ...options, base: 'https://cdn.example/x', nested: new Set(['admin/_layout.jsx']) })
  assert.equal(files(nested('admin/Users.vue'))[2], 'modulepreload https://cdn.example/x/assets/layout.js')
  assert.deepEqual(files(pageLinks(output, options)('Missing.jsx')), ['modulepreload /assets/layout.js'])
  assert.equal(pageLinks(output, { ...options, base: './' })('admin/Users.vue'), '')
})
