import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { flattenMessages, isPluralMessage, loadTranslations, messageKeysUsed, translationGaps } from './i18n.js'
import { localeCookie } from './pageSsr.js'

async function app(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-i18n-'))
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), typeof text === 'string' ? text : JSON.stringify(text))
  }
  return dir
}

test('message files: nested keys become dotted, plural objects stay whole', () => {
  assert.equal(isPluralMessage({ one: 'a', other: 'b' }), true)
  assert.equal(isPluralMessage({ '=0': 'none', other: 'b' }), true)
  assert.equal(isPluralMessage({ one: 'a' }), false, 'no "other"')
  assert.equal(isPluralMessage({ title: 'a', other: 'b' }), false)
  assert.deepEqual(flattenMessages({ posts: { title: 'Posts', count: { one: '1', other: 'n' }, deep: { x: 'y' } }, top: 'T' }, 'en.json'), {
    'posts.title': 'Posts',
    'posts.count': { one: '1', other: 'n' },
    'posts.deep.x': 'y',
    top: 'T',
  })
  assert.throws(() => flattenMessages({ a: [1] }, 'en.json'), /en\.json: "a" is a list/)
  assert.throws(() => flattenMessages({ a: { b: 2 } }, 'en.json'), /en\.json: "a\.b" is number/)
  assert.throws(() => flattenMessages([], 'en.json'), /a JSON object of messages/)
})

test('loadTranslations: the files, the default, the order from tylix.config', async () => {
  const dir = await app({
    'app/lang/fr.json': { title: 'Articles' },
    'app/lang/en.json': { title: 'Posts', only: 'x' },
    'app/lang/pt-BR.json': { title: 'Postagens' },
  })
  try {
    assert.equal(loadTranslations(path.join(dir, 'nowhere')), null)
    const found = loadTranslations(dir)
    assert.equal(found.default, 'en')
    assert.deepEqual(found.locales, ['en', 'fr', 'pt-BR'])
    assert.deepEqual(found.messages.fr, { title: 'Articles' })
    assert.deepEqual(translationGaps(found), [
      { locale: 'fr', missing: ['only'], extra: [] },
      { locale: 'pt-BR', missing: ['only'], extra: [] },
    ])

    const ordered = loadTranslations(dir, { default: 'fr', locales: ['pt-BR', 'fr'] })
    assert.deepEqual(ordered.locales, ['fr', 'pt-BR'])
    assert.deepEqual(Object.keys(ordered.messages), ['fr', 'pt-BR'])
    assert.throws(() => loadTranslations(dir, { locales: ['en', 'de'] }), /i18n\.locales: no app\/lang\/de\.json/)
    assert.throws(() => loadTranslations(dir, { default: 'de' }), /i18n\.default: "de" is not one of the locales/)

    // Read again when a file changes.
    await new Promise((r) => setTimeout(r, 20))
    await fs.writeFile(path.join(dir, 'app/lang/fr.json'), JSON.stringify({ title: 'Billets', only: 'y' }))
    assert.deepEqual(loadTranslations(dir).messages.fr, { title: 'Billets', only: 'y' })

    await fs.writeFile(path.join(dir, 'app/lang/fr.json'), '{ "title": ')
    assert.throws(() => loadTranslations(dir), /fr\.json: not valid JSON/)
    await fs.writeFile(path.join(dir, 'app/lang/fr.json'), '{}')
    await fs.writeFile(path.join(dir, 'app/lang/English.json'), '{}')
    assert.throws(() => loadTranslations(dir), /English\.json: the file name is the locale/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('messageKeysUsed finds literal keys and where they are', () => {
  const source = 'template\n  <h1>{{ t("posts.title") }}</h1>\n  {{ t(\'a.b\', { n: 1 }) }} {{ this.t("own") }} {{ format("x") }} {{ t(`c`) }} {{ t(key) }}\n'
  assert.deepEqual(
    messageKeysUsed(source).map(({ key, line, column }) => [key, line, column]),
    [
      ['posts.title', 2, 13],
      ['a.b', 3, 9],
      ['c', 3, 72],
    ],
  )
})

test('the tylix_locale cookie', () => {
  assert.equal(localeCookie('a=1; tylix_locale=pt-BR; b=2'), 'pt-BR')
  assert.equal(localeCookie('tylix_locale=fr'), 'fr')
  assert.equal(localeCookie('my_tylix_locale=fr'), '')
  assert.equal(localeCookie('tylix_locale=%E0%A4%A'), '')
  assert.equal(localeCookie(undefined), '')
})
