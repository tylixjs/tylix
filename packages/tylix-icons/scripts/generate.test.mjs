import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { compile } from 'svelte/compiler'
import * as react from '../react/index.js'
import * as vue from '../vue/index.js'
import { icons, solidIcons } from '../data/index.js'
import { searchIcons } from '../data/search.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = JSON.parse(fs.readFileSync(path.join(root, 'src/icons.json'), 'utf-8'))
const outline = Object.keys(source).map((name) => `Icon${name}`)
const names = [...outline, ...outline.map((name) => `${name}Solid`)]

test('every format has every icon, and the output is up to date', () => {
  assert.ok(names.length >= 500)
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'tylix-components.json'), 'utf-8'))
  const angular = fs.readFileSync(path.join(root, 'angular/fesm2022/index.mjs'), 'utf-8')
  const svelte = fs.readFileSync(path.join(root, 'svelte/index.js'), 'utf-8')
  for (const name of names) {
    assert.equal(typeof react[name], 'object', `react ${name}`)
    assert.equal(typeof vue[name], 'function', `vue ${name}`)
    assert.ok(manifest[name], `tyx ${name}`)
    assert.ok(svelte.includes(`as ${name} }`), `svelte ${name}`)
    assert.ok(angular.includes(`{ ${name} }`), `angular ${name}`)
  }
  assert.deepEqual(Object.keys(solidIcons), Object.keys(icons))
  assert.equal(Object.keys(icons).length, outline.length, 'data (run npm run generate after editing src/icons.json)')
})

// Pages put this markup in as it is: only shapes, with attributes that are
// numbers, path data or a keyword. No scripts, links, handlers or styles.
const SHAPES = /^(<(path|circle|rect|line|polyline|polygon|ellipse)( (d|cx|cy|r|rx|ry|x|y|x1|y1|x2|y2|width|height|points|fill|fill-rule|stroke|stroke-width|transform)='[\w\s.,()+-]*')+\/>)+$/

test('icon markup is only plain shapes', () => {
  for (const [name, markup] of Object.entries(source)) assert.match(markup, SHAPES, name)
  for (const [name, d] of Object.entries(JSON.parse(fs.readFileSync(path.join(root, 'src/solid.json'), 'utf-8')))) {
    assert.match(d, /^[Mm][\d\s.,MLHVCSQTAZmlhvcsqtaz-]+$/, `${name}Solid`)
  }
  for (const bad of [
    "<path d='M0 0'/><script>alert(1)</script>",
    "<foreignObject width='1'/>",
    "<path d='M0 0' onclick='alert(1)'/>",
    "<path d='M0 0' style='x'/>",
    "<path d='M0 0' fill='url(https://a.test/x)'/>",
    "<use href='#a'/>",
    '<path d="M0 0"/>',
  ]) {
    assert.doesNotMatch(bad, SHAPES)
  }
})

test('the generator takes every shape of the source', () => {
  for (const name of Object.keys(source)) {
    assert.equal(icons[name].match(/<[a-z]+ /g).length, source[name].match(/<[a-z]+ /g).length, name)
  }
})

test('solid icons are filled, without lines', async () => {
  const html = renderToStaticMarkup(createElement(react.IconBellSolid, { strokeWidth: 3 }))
  assert.match(html, /fill="currentColor"/)
  assert.match(html, /<path fill-rule="evenodd"/)
  assert.doesNotMatch(html, /stroke/)
  assert.doesNotMatch(await renderToString(createSSRApp({ render: () => h(vue.IconBellSolid) })), /stroke/)
  assert.match(fs.readFileSync(path.join(root, 'icons/IconBellSolid.tyx'), 'utf-8'), /fill="currentColor"/)
})

test('each icon has its own entry point', async () => {
  for (const format of ['react', 'vue']) {
    const one = await import(`tylix-icons/${format}/IconBell`)
    assert.deepEqual(Object.keys(one), ['IconBell'])
  }
  assert.ok(import.meta.resolve('tylix-icons/svelte/IconBellSolid').endsWith('/svelte/IconBellSolid.js'))
  assert.ok(import.meta.resolve('tylix-icons/angular/IconBell').endsWith('/angular/fesm2022/IconBell.mjs'))
})

test('searching: by name, by meaning, by several words', () => {
  assert.equal(searchIcons('bell')[0], 'Bell')
  assert.equal(searchIcons('IconBell')[0], 'Bell')
  assert.equal(searchIcons('delete')[0], 'Trash')
  assert.equal(searchIcons('sign out')[0], 'Logout')
  assert.deepEqual(searchIcons('user lock'), ['UserLock'])
  assert.deepEqual(searchIcons('nosuchthing'), [])
  assert.equal(searchIcons('arrow', { limit: 3 }).length, 3)
})

test('React: decorative by default, titled icons are images, props reach the svg', () => {
  const plain = renderToStaticMarkup(createElement(react.IconBell))
  assert.match(plain, /^<svg[^>]*width="20"[^>]*aria-hidden="true"[^>]*><path d="M6 10a6/)
  assert.match(plain, /stroke-linecap="round"/)
  const titled = renderToStaticMarkup(createElement(react.IconBell, { title: 'Alerts', size: 16, className: 'text-rose-500' }))
  assert.match(titled, /role="img"/)
  assert.match(titled, /class="text-rose-500"/)
  assert.match(titled, /width="16"/)
  assert.match(titled, /<title>Alerts<\/title>/)
  assert.doesNotMatch(titled, /aria-hidden/)
})

test('Vue: renders on the server with fallthrough attributes', async () => {
  const html = await renderToString(createSSRApp({ render: () => h(vue.IconBell, { class: 'w-4', size: 18, title: 'Alerts' }) }))
  assert.match(html, /^<svg[^>]*class="w-4"/)
  assert.match(html, /width="18"/)
  assert.match(html, /role="img"/)
  assert.match(html, /<title>Alerts<\/title><path d="M6 10a6/)
})

test('Svelte: every component compiles', () => {
  const dir = path.join(root, 'svelte')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.svelte'))) {
    const { js } = compile(fs.readFileSync(path.join(dir, file), 'utf-8'), { filename: file, generate: 'server' })
    assert.ok(js.code.includes('<svg'), file)
  }
})

test('one module per Angular and Svelte icon, pure calls for React and Vue (tree-shaking)', () => {
  assert.equal(fs.readdirSync(path.join(root, 'angular/fesm2022')).filter((f) => /^Icon.*\.mjs$/.test(f)).length, names.length)
  const reactSource = fs.readFileSync(path.join(root, 'react/index.js'), 'utf-8')
  assert.equal(reactSource.match(/\/\* @__PURE__ \*\//g).length, names.length)
})
