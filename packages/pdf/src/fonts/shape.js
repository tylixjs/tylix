// Text shaping: which glyphs a font draws a word with, and where. Arabic
// letters join, Indic syllables are reordered and combined, and marks sit
// on their letters. Latin, Greek, Cyrillic and CJK text doesn't come here
// (TrueTypeFont draws it one glyph per character).

import { settlePositions } from './opentype.js'
import { shapeIndic, INDIC_SCRIPTS } from './indic.js'

// Scripts written with letters that change with their neighbours, or with
// marks to place. Khmer, Myanmar and Tibetan are drawn with their marks
// placed, but without the reordering they need.
export const COMPLEX =
  /[\u0300-\u036f\u0590-\u08ff\u0900-\u0dff\u0e00-\u0fff\u1000-\u109f\u1780-\u17ff\u1cd0-\u1cff\u200c\u200d\ua8e0-\ua8ff\ufb1d-\ufdff\ufe70-\ufeff]/

// OpenType script tags by block, the newer one first.
const RANGES = [
  [0x0590, 0x05ff, ['hebr'], 'hebrew'],
  [0x0600, 0x06ff, ['arab'], 'arabic'],
  [0x0700, 0x074f, ['syrc'], 'arabic'],
  [0x0750, 0x077f, ['arab'], 'arabic'],
  [0x0860, 0x086f, ['syrc'], 'arabic'],
  [0x0870, 0x08ff, ['arab'], 'arabic'],
  [0x0900, 0x097f, ['dev2', 'deva'], 'indic'],
  [0x0980, 0x09ff, ['bng2', 'beng'], 'indic'],
  [0x0a00, 0x0a7f, ['gur2', 'guru'], 'indic'],
  [0x0a80, 0x0aff, ['gjr2', 'gujr'], 'indic'],
  [0x0b00, 0x0b7f, ['ory2', 'orya'], 'indic'],
  [0x0b80, 0x0bff, ['tml2', 'taml'], 'indic'],
  [0x0c00, 0x0c7f, ['tel2', 'telu'], 'indic'],
  [0x0c80, 0x0cff, ['knd2', 'knda'], 'indic'],
  [0x0d00, 0x0d7f, ['mlm2', 'mlym'], 'indic'],
  [0x0d80, 0x0dff, ['sinh'], 'default'],
  [0x0e00, 0x0e7f, ['thai'], 'thai'],
  [0x0e80, 0x0eff, ['lao '], 'thai'],
  [0x0f00, 0x0fff, ['tibt'], 'default'],
  [0x1000, 0x109f, ['mym2', 'mymr'], 'default'],
  [0x1780, 0x17ff, ['khmr'], 'default'],
  [0xa8e0, 0xa8ff, ['dev2', 'deva'], 'indic'],
  [0xfb1d, 0xfb4f, ['hebr'], 'hebrew'],
  [0xfb50, 0xfdff, ['arab'], 'arabic'],
  [0xfe70, 0xfeff, ['arab'], 'arabic'],
]
const LATIN = { tags: ['latn'], kind: 'default' }

const INHERITED = /[\p{Script=Common}\p{Script=Inherited}]/u
const MARK = /\p{M}/u
const IGNORABLE = /[\u00ad\u034f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff]/

function scriptOf(cp) {
  for (const r of RANGES) if (cp >= r[0] && cp <= r[1]) return { tags: r[2], kind: r[3] }
  return LATIN
}

// Runs of one script. Digits, punctuation and joiners go with their
// neighbours.
function scriptRuns(text) {
  const runs = []
  let pending = ''
  for (const ch of text) {
    const cp = ch.codePointAt(0)
    if (INHERITED.test(ch) && !(cp >= 0x0966 && cp <= 0x096f)) {
      if (runs.length) runs.at(-1).text += ch
      else pending += ch
      continue
    }
    const script = scriptOf(cp)
    const last = runs.at(-1)
    if (last && last.script.tags[0] === script.tags[0]) last.text += ch
    else {
      runs.push({ script, text: pending + ch })
      pending = ''
    }
  }
  if (pending) runs.push({ script: LATIN, text: pending })
  return runs
}

const MIRROR = new Map(
  Object.entries({ '(': ')', '[': ']', '{': '}', '<': '>', '«': '»', '‹': '›', '≤': '≥', '⁅': '⁆', '〈': '〉', '⟨': '⟩', '⟦': '⟧', '（': '）', '［': '］', '｛': '｝' }).flatMap(([a, b]) => [
    [a, b],
    [b, a],
  ]),
)

/** Brackets as they look in right-to-left text: "(" opens on the right. */
export const mirrored = (ch) => MIRROR.get(ch) ?? ch

/**
 * Glyphs in the order they are drawn, from left to right: [{ g, adv, dx,
 * dy }] in font units. font: a TrueTypeFont.
 */
export function shape(font, text, { rtl = false } = {}) {
  const out = []
  for (const run of scriptRuns(text)) {
    const glyphs = shapeRun(font, run.text, run.script, rtl)
    if (rtl) out.unshift(...glyphs.reverse())
    else out.push(...glyphs)
  }
  return out
}

function shapeRun(font, text, script, rtl) {
  const layout = font.layout
  const glyphs = characters(font, text, script, rtl)
  for (const glyph of glyphs) glyph.g = font.gid(glyph.cp)
  layout.rtl = rtl
  const tags = [...script.tags, 'DFLT', 'dflt', 'latn']
  const gsub = (features) => layout.apply('gsub', glyphs, tags, features.map((f) => (typeof f === 'string' ? { tag: f } : f)))

  const markFeatures = ['abvm', 'blwm', 'mark', 'mkmk']
  if (script.kind === 'indic' && INDIC_SCRIPTS[script.tags[1]] && layout.gsub?.script(script.tags)) {
    shapeIndic(font, glyphs, script.tags, layout.gsub.script(script.tags).tag, gsub)
  } else if (script.kind === 'arabic') {
    joinArabic(glyphs)
    gsub(['ccmp', 'locl', ...(rtl ? ['rtla', 'rtlm'] : ['ltra', 'ltrm'])])
    for (const form of ['isol', 'fina', 'fin2', 'fin3', 'medi', 'med2', 'init']) gsub([{ tag: form, applies: (glyph) => glyph.form === form }])
    gsub(['rlig'])
    gsub(['calt'])
    gsub(['liga', 'clig', 'mset', 'rclt'])
  } else {
    gsub(['ccmp', 'locl', 'rlig', 'calt', 'clig', 'liga', 'rclt', ...(rtl ? ['rtla', 'rtlm'] : ['ltra', 'ltrm'])])
  }

  for (const glyph of glyphs) {
    glyph.hidden = glyph.ignorable && !glyph.substituted
    glyph.adv = glyph.hidden ? 0 : font.unitsAdvance(glyph.g)
    glyph.dx = 0
    glyph.dy = 0
  }
  const kern = layout.gpos ? ['curs', 'dist', 'kern', ...markFeatures] : []
  layout.apply('gpos', glyphs, tags, kern.map((tag) => ({ tag, ...(tag === 'mark' || tag === 'mkmk' ? { manualZwnj: true, manualZwj: true } : {}) })))
  // A mark takes no room of its own, whatever the font says (Indic fonts
  // have marks that do).
  if (script.kind !== 'indic') for (const glyph of glyphs) if (layout.glyphClass(glyph) === 3) glyph.adv = 0
  settlePositions(glyphs, rtl)
  return glyphs.filter((glyph) => !glyph.hidden)
}

// The run's characters as glyphs to be, in reading order.
function characters(font, text, script, rtl) {
  let list = [...text.normalize('NFC')]
  // A letter with its mark as one character only when the font has it.
  list = list.flatMap((ch) => (font.hasGlyph(ch) || IGNORABLE.test(ch) ? [ch] : decomposed(font, ch)))
  if (script.kind === 'thai') list = thaiAm(font, list)
  if (script.kind === 'arabic') list = orderMarks(list, ARABIC_CLASS, hamzaFirst)
  if (script.kind === 'hebrew') list = orderMarks(list, HEBREW_CLASS)
  return list.map((ch, cluster) => {
    const chars = ch
    if (rtl) {
      const other = mirrored(ch)
      if (other !== ch && font.hasGlyph(other)) ch = other
    }
    return { g: 0, cp: ch.codePointAt(0), chars, cluster, mark: MARK.test(ch), ignorable: IGNORABLE.test(ch) }
  })
}

function decomposed(font, ch) {
  const parts = [...ch.normalize('NFD')]
  if (parts.length > 1 && parts.every((p) => font.hasGlyph(p))) return parts
  if (ch === '\u2011' && font.hasGlyph('\u2010')) return ['\u2010']
  if (ch === '\u00a0' || ch === '\u202f' || ch === '\u2009') return [' ']
  return [ch]
}

// Marks on one letter in the order fonts expect them.
function orderMarks(list, classOf, then = (marks) => marks) {
  const out = [...list]
  for (let i = 0; i < out.length; i++) {
    if (classOf(out[i]) === 0) continue
    let end = i
    while (end < out.length && classOf(out[end]) !== 0) end++
    const marks = out.slice(i, end).sort((a, b) => classOf(a) - classOf(b))
    out.splice(i, end - i, ...then(marks))
    i = end
  }
  return out
}

// Shadda (U+0651) before the vowel it carries.
const ARABIC_ORDER = { 0x064b: 28, 0x064c: 29, 0x064d: 30, 0x064e: 31, 0x064f: 32, 0x0650: 33, 0x0651: 27, 0x0652: 34, 0x0670: 35, 0x08f0: 28, 0x08f1: 29, 0x08f2: 30 }
const BELOW = new Set([0x0655, 0x0656, 0x065c, 0x065f, 0x06e3, 0x06ea, 0x06ed])
function ARABIC_CLASS(ch) {
  const cp = ch.codePointAt(0)
  if (cp < 0x064b || !MARK.test(ch)) return 0
  return ARABIC_ORDER[cp] ?? (BELOW.has(cp) ? 220 : 230)
}

// Marks that are part of the letter (hamza above or below) go before the
// others when they lead the marks of their side.
const OF_THE_LETTER = /[\u0654\u0655\u0658\u06dc\u06e3\u06e7\u06e8\u08d3\u08f3]/
function hamzaFirst(marks) {
  const list = [...marks]
  let front = 0
  for (const side of [220, 230]) {
    const from = list.findIndex((ch, i) => i >= front && ARABIC_CLASS(ch) === side)
    let to = from
    while (from >= 0 && to < list.length && ARABIC_CLASS(list[to]) === side && OF_THE_LETTER.test(list[to])) to++
    if (to > from) {
      list.splice(front, 0, ...list.splice(from, to - from))
      front += to - from
    }
  }
  return list
}

// Hebrew points: dagesh and the shin dot before the vowels.
const HEBREW_ORDER = { 0x05b0: 22, 0x05b1: 15, 0x05b2: 16, 0x05b3: 17, 0x05b4: 23, 0x05b5: 18, 0x05b6: 19, 0x05b7: 20, 0x05b8: 21, 0x05c7: 21, 0x05b9: 14, 0x05ba: 14, 0x05bb: 24, 0x05bc: 12, 0x05bd: 25, 0x05bf: 13, 0x05c1: 10, 0x05c2: 11 }
function HEBREW_CLASS(ch) {
  const cp = ch.codePointAt(0)
  if (cp < 0x0591 || !MARK.test(ch)) return 0
  return HEBREW_ORDER[cp] ?? 230
}

// SARA AM is a ring above the consonant and a vowel after it. The ring
// goes before the tone mark.
function thaiAm(font, list) {
  const out = []
  for (const ch of list) {
    const lao = ch === '\u0eb3'
    if (ch !== '\u0e33' && !lao) {
      out.push(ch)
      continue
    }
    const ring = lao ? '\u0ecd' : '\u0e4d'
    if (!font.hasGlyph(ring)) {
      out.push(ch)
      continue
    }
    let at = out.length
    while (at > 0 && /[\u0e31\u0e34-\u0e37\u0e3b\u0e47-\u0e4e\u0eb1\u0eb4-\u0eb7\u0ebb\u0ec8-\u0ecd]/.test(out[at - 1])) at--
    out.splice(at, 0, ring)
    out.push(lao ? '\u0eb2' : '\u0e32')
  }
  return out
}

// Arabic joining: how each letter connects to the ones around it.

const RIGHT = new Set()
const NONE = new Set()
const fill = (set, text) => {
  for (const part of text.split(' ')) {
    const [a, b = a] = part.split('-').map((x) => parseInt(x, 16))
    for (let cp = a; cp <= b; cp++) set.add(cp)
  }
}
// Letters that only join the one before them (alef, dal, reh, waw...).
fill(
  RIGHT,
  '0622-0625 0627 0629 062f-0632 0648 0671-0673 0675-0677 0688-0699 06c0 06c3-06cb 06cd 06cf 06d2-06d3 06d5 06ee-06ef 0710 0715-0719 071e 0728 072a 072c 072f 074d 0759-075b 076b-076c 0771 0773-0774 0778-0779 0870-0882 088e 08aa-08ac 08ae 08b1-08b2 08b9',
)
// Letters and signs that join nothing.
fill(NONE, '0600-0605 0608 060b-060f 061b-061f 0621 0640-0640 0660-066d 0674 06d4 06dd 06de 06e9 06f0-06f9 06fd-06fe 0700-070d 0887-0888 0890-0891 08ad 08e2')
NONE.delete(0x0640) // tatweel joins on both sides

// 'R' joins the letter before, 'D' both sides, 'C' causes joining,
// 'T' is passed over, 'U' joins nothing.
function joining(glyph) {
  const { cp } = glyph
  if (cp === 0x200d || cp === 0x0640) return 'C'
  if (cp === 0x200c) return 'U'
  if (glyph.mark || glyph.ignorable || cp === 0x070f) return 'T'
  if (RIGHT.has(cp)) return 'R'
  if (NONE.has(cp)) return 'U'
  if ((cp >= 0x0620 && cp <= 0x06ff) || (cp >= 0x0710 && cp <= 0x077f) || (cp >= 0x0860 && cp <= 0x08c9)) return 'D'
  return 'U'
}

function joinArabic(glyphs) {
  let prev = null
  let prevType = 'U'
  for (const glyph of glyphs) {
    const type = joining(glyph)
    if (type === 'T') continue
    const joins = (prevType === 'D' || prevType === 'C') && type !== 'U'
    if (prev && joins) prev.form = prev.form === 'fina' ? 'medi' : prev.form === 'isol' ? 'init' : prev.form
    glyph.form = type === 'U' ? null : joins ? 'fina' : 'isol'
    prev = glyph
    prevType = type
  }
}
