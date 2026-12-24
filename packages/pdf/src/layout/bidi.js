// Text that mixes directions: which way each part of a line runs, by the
// Unicode Bidirectional Algorithm (UAX #9). Arabic and Hebrew run right to
// left; the numbers and Latin words in them run left to right.
//
// Direction marks (LRM, RLM) count; the embedding and isolate controls,
// which plain text rarely has, are left out.

import { mirrored } from '../fonts/shape.js'

export const RTL = /[\u0590-\u08ff\u200f\ufb1d-\ufdff\ufe70-\ufeff\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u

const classes = new Map()

function classOf(ch) {
  let c = classes.get(ch)
  if (c === undefined) {
    c = computeClass(ch)
    if (classes.size < 10000) classes.set(ch, c)
  }
  return c
}

function computeClass(ch) {
  const cp = ch.codePointAt(0)
  if (cp === 0x200e) return 'L'
  if (cp === 0x200f) return 'R'
  if (cp === 0x061c) return 'AL'
  if ((cp >= 0x30 && cp <= 0x39) || (cp >= 0x06f0 && cp <= 0x06f9) || /[\u00b2\u00b3\u00b9\u2070-\u2079\u2080-\u2089]/.test(ch)) return 'EN'
  if ((cp >= 0x0660 && cp <= 0x0669) || cp === 0x066b || cp === 0x066c || (cp >= 0x0600 && cp <= 0x0605) || cp === 0x06dd || cp === 0x08e2) return 'AN'
  if (/[\p{Mn}\p{Me}]/u.test(ch)) return 'NSM'
  if (/[+\-\u207a\u207b\u208a\u208b\u2212\ufb29\ufe62\ufe63\uff0b\uff0d]/.test(ch)) return 'ES'
  if (/[#%\u00b0\u00b1\u066a\u2030-\u2034\u212e\p{Sc}]/u.test(ch)) return 'ET'
  if (/[,./:\u00a0\u060c\u202f\u2044]/.test(ch)) return 'CS'
  if (/\s/.test(ch)) return 'WS'
  if (/\p{Cf}/u.test(ch)) return 'BN'
  if (/\p{L}|\p{N}|\p{Mc}|[\u061b-\u061f\u066d\u06d4\u05be\u05c0\u05c3\u05c6\u05f3\u05f4]/u.test(ch)) {
    if ((cp >= 0x0600 && cp <= 0x07bf) || (cp >= 0x0860 && cp <= 0x08ff) || (cp >= 0xfb50 && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfeff) || (cp >= 0x1ec70 && cp <= 0x1eeff)) return 'AL'
    return RTL.test(ch) ? 'R' : 'L'
  }
  return 'ON'
}

const strong = (c) => c === 'L' || c === 'R' || c === 'AL'

/** The way a paragraph runs when nothing says so: as its first letter does. */
export function baseLevel(chars, direction) {
  if (direction === 'rtl') return 1
  if (direction === 'ltr') return 0
  for (const ch of chars) {
    const c = classOf(ch)
    if (strong(c)) return c === 'L' ? 0 : 1
  }
  return 0
}

const OPENING = '([{\u2329\u3008\u27e8\u27e6'
const CLOSING = ')]}\u232a\u3009\u27e9\u27e7'

/** The embedding level of each character (odd: right to left). */
export function levels(chars, base) {
  const original = chars.map(classOf)
  const t = [...original]
  const n = t.length
  const edge = base ? 'R' : 'L'
  // Invisible characters take the class of what is before them.
  for (let i = 0; i < n; i++) if (t[i] === 'NSM' || t[i] === 'BN') t[i] = i ? t[i - 1] : edge
  // European digits after an Arabic letter.
  let last = edge
  for (let i = 0; i < n; i++) {
    if (strong(t[i])) last = t[i]
    else if (t[i] === 'EN' && last === 'AL') t[i] = 'AN'
  }
  for (let i = 0; i < n; i++) if (t[i] === 'AL') t[i] = 'R'
  // A separator inside a number, and signs next to one, are part of it.
  for (let i = 1; i < n - 1; i++) {
    if (t[i] === 'ES' && t[i - 1] === 'EN' && t[i + 1] === 'EN') t[i] = 'EN'
    else if (t[i] === 'CS' && t[i - 1] === t[i + 1] && (t[i - 1] === 'EN' || t[i - 1] === 'AN')) t[i] = t[i - 1]
  }
  for (let i = 0; i < n; i++) {
    if (t[i] !== 'ET') continue
    let end = i
    while (end < n && t[end] === 'ET') end++
    if ((i > 0 && t[i - 1] === 'EN') || t[end] === 'EN') t.fill('EN', i, end)
    i = end - 1
  }
  for (let i = 0; i < n; i++) if (t[i] === 'ES' || t[i] === 'ET' || t[i] === 'CS') t[i] = 'ON'
  last = edge
  for (let i = 0; i < n; i++) {
    if (t[i] === 'L' || t[i] === 'R') last = t[i]
    else if (t[i] === 'EN' && last === 'L') t[i] = 'L'
  }

  pairBrackets(chars, original, t, edge)

  // What is between two letters of one direction runs that way; the rest
  // as the paragraph does.
  const side = (c) => (c === 'EN' || c === 'AN' ? 'R' : c)
  for (let i = 0; i < n; i++) {
    if (t[i] !== 'ON' && t[i] !== 'WS') continue
    let end = i
    while (end < n && (t[end] === 'ON' || t[end] === 'WS')) end++
    const before = i ? side(t[i - 1]) : edge
    const after = end < n ? side(t[end]) : edge
    t.fill(before === after ? before : edge, i, end)
    i = end - 1
  }
  return t.map((c) => (base ? (c === 'R' ? 1 : 2) : c === 'R' ? 1 : c === 'L' ? 0 : 2))
}

// Both brackets of a pair run the same way: that of the text inside, or
// around, them.
function pairBrackets(chars, original, t, edge) {
  const open = []
  const pairs = []
  for (const [i, ch] of chars.entries()) {
    if (t[i] !== 'ON') continue
    if (OPENING.includes(ch)) {
      // Deeper than this, the algorithm stops looking (BD16).
      if (open.length === 63) break
      open.push(i)
    } else {
      const kind = CLOSING.indexOf(ch)
      if (kind < 0) continue
      for (let k = open.length - 1; k >= 0; k--) {
        if (OPENING.indexOf(chars[open[k]]) !== kind) continue
        pairs.push([open[k], i])
        open.length = k
        break
      }
    }
  }
  const side = (c) => (c === 'EN' || c === 'AN' ? 'R' : c)
  for (const [a, b] of pairs.sort((x, y) => x[0] - y[0])) {
    const inside = new Set(t.slice(a + 1, b).map(side))
    let to = null
    if (inside.has(edge)) to = edge
    else if (inside.has('L') || inside.has('R')) {
      const other = edge === 'L' ? 'R' : 'L'
      let before = edge
      for (let i = a - 1; i >= 0; i--) {
        if (side(t[i]) === 'L' || side(t[i]) === 'R') {
          before = side(t[i])
          break
        }
      }
      to = before === other ? other : edge
    }
    if (!to) continue
    for (const i of [a, b]) {
      t[i] = to
      for (let k = i + 1; k < t.length && original[k] === 'NSM'; k++) t[k] = to
    }
  }
}

/** Items with a level, in the order they are drawn from left to right. */
export function visualOrder(items, levelOf) {
  const out = [...items]
  let high = 0
  let low = Infinity
  for (const item of items) {
    const level = levelOf(item)
    high = Math.max(high, level)
    if (level % 2) low = Math.min(low, level)
  }
  for (let level = high; level >= low; level--) {
    for (let i = 0; i < out.length; i++) {
      if (levelOf(out[i]) < level) continue
      let end = i
      while (end < out.length && levelOf(out[end]) >= level) end++
      for (let a = i, b = end - 1; a < b; a++, b--) [out[a], out[b]] = [out[b], out[a]]
      i = end - 1
    }
  }
  return out
}

/**
 * Runs of rich text split where the direction changes; each part gets its
 * level and that of its paragraph (base). The same runs when nothing in
 * them runs right to left.
 */
export function directRuns(runs, direction) {
  if (direction !== 'rtl' && !runs.some((run) => RTL.test(run.text))) return runs
  const out = []
  let line = [] // { ch, run }
  const flush = (newline) => {
    const chars = line.map((c) => c.ch)
    const base = baseLevel(chars, direction)
    const found = levels(chars, base)
    let current = null
    line.forEach(({ ch, run }, i) => {
      if (current && current.of === run && current.level === found[i]) current.text += ch
      else {
        current = { ...run, of: run, text: ch, level: found[i], base }
        out.push(current)
      }
    })
    if (newline) out.push({ ...newline, text: '\n', level: base, base })
    line = []
  }
  for (const run of runs) {
    for (const ch of run.text.replace(/\r\n?/g, '\n')) {
      if (ch === '\n') flush(run)
      else line.push({ ch, run })
    }
  }
  if (line.length) flush(null)
  return out
}

/** One line of plain text as [{ text, rtl }], from left to right. */
export function visualRuns(text, direction) {
  const chars = [...text]
  const base = baseLevel(chars, direction)
  const found = levels(chars, base)
  const runs = []
  chars.forEach((ch, i) => {
    const last = runs.at(-1)
    if (last && last.level === found[i]) last.text += ch
    else runs.push({ text: ch, level: found[i] })
  })
  return visualOrder(runs, (run) => run.level).map((run) => ({ text: run.text, rtl: run.level % 2 === 1 }))
}

const graphemes = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

/** What a reader sees as one character: a letter with its marks. */
export const letters = (text) => (graphemes ? [...graphemes.segment(text)].map((s) => s.segment) : [...text])

/** Text in the order it is drawn, for a font without shaping. */
export const reversed = (text) => letters(text).reverse().map((ch) => mirrored(ch)).join('')
