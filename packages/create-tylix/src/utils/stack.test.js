import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyStackLogos, fillStack, stackLogos, stackMarkup } from './stack.js'

const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates')
const names = (config) => stackLogos(config).map((l) => l.name)

test('the row shows Tylix, then the frontend framework, then a compiled backend', () => {
  assert.deepEqual(names({ frontend: 'tylix', backend: 'node' }), ['Tylix'])
  assert.deepEqual(names({ frontend: 'tylix', backend: 'rust' }), ['Tylix', 'Rust'])
  assert.deepEqual(names({ frontend: 'react', backend: 'rust' }), ['Tylix', 'React', 'Rust'])
  assert.deepEqual(names({ frontend: 'vue', backend: 'node' }), ['Tylix', 'Vue'])
  assert.deepEqual(names({ frontend: 'svelte', backend: 'go' }), ['Tylix', 'Svelte', 'Go'])
  assert.deepEqual(names({ frontend: 'angular', backend: 'go' }), ['Tylix', 'Angular', 'Go'])
})

test('markup: class or className, black marks flagged for the dark theme', () => {
  const html = stackMarkup({ frontend: 'tylix', backend: 'rust' }, { indent: '  ' })
  assert.equal(
    html,
    [
      '  <div class="tx-stack">',
      '    <span class="tx-stack-label">Built with</span>',
      '    <span class="tx-stack-item"><img src="/logo-mark.svg" alt="" />Tylix</span>',
      '    <span class="tx-stack-item"><img src="/logos/rust.svg" alt="" class="tx-stack-mono" />Rust</span>',
      '  </div>',
    ].join('\n'),
  )
  const jsx = stackMarkup({ frontend: 'react', backend: 'go' }, { jsx: true })
  assert.match(jsx, /<div className="tx-stack">/)
  assert.match(jsx, /<img src="\/logos\/react\.svg" alt="" \/>React/)
  assert.doesNotMatch(jsx, /\sclass=/)
})

test('every home page template has the marker, and it is replaced at its indentation', async () => {
  const pages = [
    ['components/Hero.tyx.template', false],
    ['react/pages/Index.jsx.template', true],
    ['vue/pages/Index.vue.template', false],
    ['svelte/pages/Index.svelte.template', false],
    ['angular/pages/Index.ts.template', false],
  ]
  for (const [file, jsx] of pages) {
    const source = await fs.readFile(path.join(TEMPLATES, file), 'utf8')
    const marker = source.split('\n').find((line) => line.includes('tylix:stack'))
    assert.ok(marker, `${file} has no tylix:stack marker`)
    const indent = marker.match(/^\s*/)[0]
    const out = fillStack(source, { frontend: 'react', backend: 'rust' }, { jsx })
    assert.doesNotMatch(out, /tylix:stack/, file)
    assert.ok(out.includes(`\n${indent}<div ${jsx ? 'className' : 'class'}="tx-stack">\n`), file)
  }
  assert.equal(fillStack('no marker here', { frontend: 'vue' }), 'no marker here')
})

test('the logos the row uses are copied to public/logos', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-stack-'))
  try {
    for (const frontend of ['react', 'vue', 'svelte', 'angular']) {
      for (const backend of ['rust', 'go']) await copyStackLogos({ frontend, backend }, dir)
    }
    const files = (await fs.readdir(path.join(dir, 'public', 'logos'))).sort()
    assert.deepEqual(files, ['angular.svg', 'go.svg', 'react.svg', 'rust.svg', 'svelte.svg', 'vue.svg'])
    for (const file of files) assert.match(await fs.readFile(path.join(dir, 'public', 'logos', file), 'utf8'), /^<svg /)

    const native = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-stack-'))
    await copyStackLogos({ frontend: 'tylix', backend: 'node' }, native)
    await assert.rejects(fs.access(path.join(native, 'public', 'logos')))
    await fs.rm(native, { recursive: true, force: true })
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
