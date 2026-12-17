import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDevLocator, markerBefore, originalPosition } from './devLocate.js'

test('the nearest marker before a position, on its line or the lines above', () => {
  const text = ['class P {', '  save() {', '/*@Posts:12*/const a = 1;', '/*@Posts:13*/this.go(a);', '  }', '}'].join('\n')
  assert.deepEqual(markerBefore(text, 4, 20), { unit: 'Posts', line: 13 })
  assert.deepEqual(markerBefore(text, 4, 3), { unit: 'Posts', line: 12 }, 'before the marker on its own line')
  assert.deepEqual(markerBefore(text, 5, 1), { unit: 'Posts', line: 13 })
  assert.equal(markerBefore(text, 1, 1), null)
  const far = ['/*@Posts:1*/x;', ...Array(40).fill('y;'), 'z;'].join('\n')
  assert.equal(markerBefore(far, 42, 1), null, 'too far back to be its own')
})

test('a source map position', () => {
  // "AAAA;AACA,IAAI" : line 1 col 0 -> src 0:0; line 2 col 0 -> src 1:0, col 4 -> src 1:4
  const map = { version: 3, sources: ['App.tsx'], sourcesContent: ['a\nbcdefg'], mappings: 'AAAA;AACA,IAAI' }
  assert.deepEqual(originalPosition(map, 2, 7), { source: 'App.tsx', content: 'a\nbcdefg', line: 2, column: 5 })
  assert.deepEqual(originalPosition(map, 2, 2), { source: 'App.tsx', content: 'a\nbcdefg', line: 2, column: 1 })
  assert.equal(originalPosition(map, 5, 1), null)
})

test('frames of a .tyx document and the shared app file land in the .tyx files', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-locate-'))
  const pages = path.join(baseDir, 'app', 'pages')
  fs.mkdirSync(path.join(pages, 'components', 'admin'), { recursive: true })
  fs.writeFileSync(path.join(pages, 'Home.tyx'), 'page Home\n\naction\n  go() {\n    throw new Error("x")\n  }\n')
  fs.writeFileSync(path.join(pages, '_layout.tyx'), 'component Layout\n\ntemplate\n  <slot />\n')
  fs.writeFileSync(path.join(pages, 'components', 'admin', 'Card.tyx'), 'component Card\n\ntemplate\n  <p>{{ user.name }}</p>\n')
  const doc = ['<script>', 'go() {', '/*@Home:5*/throw new Error("x");', '}', 'x(/*@layout:4*/a)', 'y(/*@AdminCard:4*/b)', '</script>'].join('\n')
  const locator = createDevLocator({
    baseDir,
    generated: (pathname) => (pathname === '/' ? { text: doc, pageFile: path.join(pages, 'Home.tyx') } : null),
  })
  const [home, layout, card, other] = await locator.locate([
    { url: 'http://localhost:3000/?q=1', line: 3, column: 25 },
    { url: 'http://localhost:3000/', line: 5, column: 18 },
    { url: 'http://localhost:3000/', line: 6, column: 21 },
    { url: 'http://localhost:3000/_tylix/assets/runtime.js', line: 1, column: 1 },
  ])
  assert.equal(home.file, path.join('app', 'pages', 'Home.tyx'))
  assert.equal(home.line, 5)
  assert.equal(home.lines[home.line - home.start], '    throw new Error("x")')
  assert.equal(home.abs, path.join(pages, 'Home.tyx'))
  assert.equal(layout.file, path.join('app', 'pages', '_layout.tyx'))
  assert.equal(card.file, path.join('app', 'pages', 'components', 'admin', 'Card.tyx'))
  assert.equal(other, null)
})

test('nested layouts: "layout" is the nearest _layout.tyx, "layout.1" the one above it', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-locate-'))
  const pages = path.join(baseDir, 'app', 'pages')
  fs.mkdirSync(path.join(pages, 'dash'), { recursive: true })
  fs.writeFileSync(path.join(pages, '_layout.tyx'), 'component Root\n\ntemplate\n  <div data-tylix-slot></div>\n')
  fs.writeFileSync(path.join(pages, 'dash', '_layout.tyx'), 'component Dash\n\nmeta\n  nested true\n\ntemplate\n  <div data-tylix-slot></div>\n')
  fs.writeFileSync(path.join(pages, 'dash', 'Index.tyx'), 'page Dash\n\ntemplate\n  <p></p>\n')
  const doc = ['<script>', 'a(/*@layout.1:4*/x)', 'b(/*@layout:6*/y)', '</script>'].join('\n')
  const locator = createDevLocator({ baseDir, generated: () => ({ text: doc, pageFile: path.join(pages, 'dash', 'Index.tyx') }) })
  const [outer, inner] = await locator.locate([
    { url: 'http://localhost:3000/dash', line: 2, column: 20 },
    { url: 'http://localhost:3000/dash', line: 3, column: 18 },
  ])
  assert.equal(outer.file, path.join('app', 'pages', '_layout.tyx'))
  assert.equal(outer.line, 4)
  assert.equal(inner.file, path.join('app', 'pages', 'dash', '_layout.tyx'))
  assert.equal(inner.line, 6)
  fs.rmSync(baseDir, { recursive: true, force: true })
})
