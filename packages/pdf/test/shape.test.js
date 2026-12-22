// Right-to-left text and shaping. The shaping tests need Noto fonts
// installed (shape.js was checked against HarfBuzz with them).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createPdf } from '../src/index.js'
import { baseLevel, directRuns, levels, letters, visualRuns } from '../src/layout/bidi.js'
import { breakLines } from '../src/layout/text.js'
import { StandardFont } from '../src/fonts/StandardFont.js'
import { TrueTypeFont } from '../src/fonts/TrueTypeFont.js'
import { shape } from '../src/fonts/shape.js'

const noto = (name) => `/usr/share/fonts/google-noto-vf/${name}[wght].ttf`
const seen = (text, direction) => visualRuns(text, direction).map((run) => (run.rtl ? letters(run.text).reverse().join('') : run.text)).join('')

test('bidi: words, numbers and punctuation in both directions', () => {
  // As drawn, from left to right (Hebrew letters stand in reverse).
  assert.equal(seen('abc אבג def'), 'abc גבא def')
  assert.equal(seen('אבג abc דהו'), 'והד abc גבא')
  assert.equal(seen('אבג 12.50 דהו'), 'והד 12.50 גבא')
  assert.equal(seen('אבג 5% דהו'), 'והד 5% גבא')
  assert.equal(seen('אבג -5'), '5- גבא')
  assert.equal(seen('abc.', 'rtl'), '.abc')
  assert.equal(seen('אבג.', 'ltr'), 'גבא.')
  // Arabic letters make the digits after them Arabic numbers.
  assert.deepEqual(levels([...'ب 1-2'], 1), [1, 1, 2, 1, 2])
  assert.deepEqual(levels([...'א 1-2'], 1), [1, 1, 2, 2, 2])
  // Brackets go with what is around them.
  assert.deepEqual(levels([...'א (a) ב'], 1), [1, 1, 1, 2, 1, 1, 1])
  assert.deepEqual(levels([...'a (א) b'], 0), [0, 0, 0, 1, 0, 0, 0])
  // Marks go with their letter.
  assert.deepEqual(levels([...'אָ'], 0), [1, 1])
})

test('bidi: a paragraph runs as its first letter does', () => {
  assert.equal(baseLevel([...'12 — שלום']), 1)
  assert.equal(baseLevel([...'12 — hi']), 0)
  assert.equal(baseLevel([...'hi'], 'rtl'), 1)
  const font = new StandardFont('Helvetica')
  const lines = breakLines([{ text: 'שלום\nhello', font, size: 10 }], 200)
  assert.deepEqual(lines.map((l) => Boolean(l.rtl)), [true, false])
  // Text without right-to-left letters is left alone.
  const runs = [{ text: 'hello', font, size: 10 }]
  assert.equal(directRuns(runs), runs)
})

test('text that runs right to left starts at the right, and tables turn around', async () => {
  const at = async (content, more = {}) => {
    const bytes = await createPdf({ size: [300, 200], margins: 20, compress: false, content, ...more }).toBuffer()
    return [...Buffer.from(bytes).toString('latin1').matchAll(/1 0 0 -1 ([\d.]+) [\d.]+ Tm/g)].map((m) => Number(m[1]))
  }
  assert.ok((await at([{ text: 'abc', direction: 'rtl' }]))[0] > 250)
  assert.equal((await at([{ text: 'abc', direction: 'rtl', align: 'left' }]))[0], 20)
  assert.equal((await at(['abc']))[0], 20)
  const table = { table: { columns: [{ header: 'First', key: 'a' }, { header: 'Second', key: 'b' }], rows: [] , emptyText: null } }
  const [first, second] = await at([table])
  assert.ok(first < second)
  const [first2, second2] = await at([table], { direction: 'rtl' })
  assert.ok(first2 > second2)
})

test('shaping: Arabic letters join and Indic syllables are reordered', { skip: !['NotoSansArabic', 'NotoSansDevanagari'].every((f) => existsSync(noto(f))) && 'needs Noto fonts' }, () => {
  const open = (name) => new TrueTypeFont(new Uint8Array(readFileSync(noto(name))))
  const arabic = open('NotoSansArabic')
  const single = (font, ch) => font.gid(ch.codePointAt(0))
  // Lam and alef take the forms they have together.
  assert.notDeepEqual(shape(arabic, 'لا', { rtl: true }).map((g) => g.g), [single(arabic, 'ا'), single(arabic, 'ل')])
  // The three forms of beh differ from the letter alone.
  const beh = shape(arabic, 'ببب', { rtl: true }).filter((g) => !g.attached).map((g) => g.g)
  assert.equal(new Set(beh).size, beh.length)
  // A non-joiner keeps letters apart.
  assert.notDeepEqual(shape(arabic, 'ب\u200cب', { rtl: true }).map((g) => g.g), shape(arabic, 'بب', { rtl: true }).map((g) => g.g))
  // Marks take no room and sit on their letter.
  const [mark, letter] = shape(arabic, 'لَ', { rtl: true })
  assert.equal(mark.adv, 0)
  assert.equal(mark.attached, letter)

  const deva = open('NotoSansDevanagari')
  // "ki": the vowel sign is drawn before the consonant it follows.
  const ki = shape(deva, 'कि')
  assert.equal(ki.length, 2)
  assert.equal(ki[1].g, single(deva, 'क'))
  // "rka": r becomes a mark above, after the consonant.
  const rka = shape(deva, 'र्क')
  assert.equal(rka[0].g, single(deva, 'क'))
  assert.equal(rka[1].adv, 0)
  // "ksha": three characters, one glyph.
  assert.equal(shape(deva, 'क्ष').length, 1)
})

test('shaped text can be searched and copied', { skip: !existsSync(noto('NotoSansDevanagari')) && 'needs Noto fonts' }, async () => {
  const bytes = await createPdf({ compress: false, fonts: { D: noto('NotoSansDevanagari') }, content: [{ text: 'कि abc', font: 'D' }] }).toBuffer()
  const utf16 = [...'कि'].map((c) => c.codePointAt(0).toString(16).padStart(4, '0')).join('')
  assert.ok(Buffer.from(bytes).toString('latin1').includes(`/ActualText <feff${utf16}>`))
})
