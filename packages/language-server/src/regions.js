// The sections of a .tyx file as character ranges, and the virtual HTML
// and CSS documents an editor hands to its own language services.
//
// A virtual document has the .tyx file's exact length and lines: what is
// not HTML (or CSS) is blanked with spaces. A position in one is the same
// position in the other, so nothing has to be mapped back.
import { findSectionBoundaries } from '@tylix/compiler/src/parser/parsePageFile.js'

const HEADER = /^\s*(page|component|capability)\s+[A-Za-z_$][\w$]*/

// [{ kind: 'script' | 'head' | 'template' | 'style', start, end }], in
// order. `start` is after the section's keyword. [] for a file that is
// not Tylix.
export function regionsOf(text) {
  const header = HEADER.exec(text)
  if (!header) return []
  const base = header[0].length
  if (header[1] === 'capability') return [{ kind: 'script', start: base, end: text.length }]

  const marks = findSectionBoundaries(text.slice(base))
    .filter((b) => b.keyword === 'template' || b.keyword === 'style' || b.keyword === 'head')
    .map((b) => ({ kind: b.keyword, at: base + b.start, start: base + b.contentStart }))

  const out = []
  let scriptFrom = base
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i]
    if (scriptFrom !== null && m.at > scriptFrom) out.push({ kind: 'script', start: scriptFrom, end: m.at })
    scriptFrom = null
    let end = marks[i + 1]?.at ?? text.length
    if (m.kind === 'head') {
      // `head` ends at the next line that starts with a word.
      const next = /\n(?=[A-Za-z_$])/g
      next.lastIndex = m.start
      const hit = next.exec(text)
      if (hit && hit.index + 1 < end) {
        end = hit.index + 1
        scriptFrom = end
      }
    }
    out.push({ kind: m.kind, start: m.start, end })
  }
  if (scriptFrom !== null && scriptFrom < text.length) out.push({ kind: 'script', start: scriptFrom, end: text.length })
  return out
}

export function regionAt(text, offset, regions = regionsOf(text)) {
  return regions.find((r) => offset >= r.start && offset <= r.end) ?? null
}

// The offset just past the }} that closes the {{ at `open`, or -1.
// Braces and strings inside are skipped: {{ { y: 20 } }}, {{ "}}" }}.
export function mustacheEnd(text, open, limit = text.length) {
  let depth = 0
  let i = open + 2
  while (i < limit) {
    const c = text[i]
    if (c === '"' || c === "'" || c === '`') {
      const close = stringEnd(text, i, limit)
      if (close === -1) i++ // an apostrophe in prose, not a string
      else i = close
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      if (depth === 0) return text[i + 1] === '}' ? i + 2 : -1
      depth--
    }
    i++
  }
  return -1
}

// The offset past the string that starts at `i`, or -1 when it isn't
// closed (quotes: on the same line).
export function stringEnd(text, i, limit = text.length) {
  const quote = text[i]
  for (let j = i + 1; j < limit; j++) {
    const c = text[j]
    if (c === '\\') j++
    else if (c === quote) return j + 1
    else if (c === '\n' && quote !== '`') return -1
    else if (quote === '`' && c === '$' && text[j + 1] === '{') {
      let depth = 1
      j += 2
      while (j < limit && depth > 0) {
        if (text[j] === '{') depth++
        else if (text[j] === '}') depth--
        else if (text[j] === '"' || text[j] === "'" || text[j] === '`') {
          const end = stringEnd(text, j, limit)
          if (end !== -1) j = end - 1
        }
        j++
      }
      j--
    }
  }
  return -1
}

// Every {{ … }} between start and end: [{ start, end }]. One that is
// still open while typing runs to the end of its line.
export function mustachesIn(text, start, end) {
  const out = []
  let i = start
  for (;;) {
    i = text.indexOf('{{', i)
    if (i === -1 || i >= end) return out
    let close = mustacheEnd(text, i, end)
    if (close === -1) {
      const line = text.indexOf('\n', i)
      close = line === -1 || line > end ? end : line
    }
    out.push({ start: i, end: close })
    i = close
  }
}

const blank = (s) => s.replace(/[^\n\r]/g, ' ')

// `language`: 'html' (template and head, without their {{ }}) or 'css'.
export function virtualDocument(text, language) {
  const kinds = language === 'css' ? ['style'] : ['template', 'head']
  let out = ''
  let at = 0
  for (const r of regionsOf(text)) {
    if (!kinds.includes(r.kind)) continue
    out += blank(text.slice(at, r.start))
    let from = r.start
    if (language === 'html') {
      for (const m of mustachesIn(text, r.start, r.end)) {
        out += text.slice(from, m.start) + blank(text.slice(m.start, m.end))
        from = m.end
      }
    }
    out += text.slice(from, r.end)
    at = r.end
  }
  return out + blank(text.slice(at))
}

// The language of the virtual document that has something to say at
// `offset`: 'html', 'css', or null (script, or inside {{ }}).
export function embeddedLanguageAt(text, offset) {
  const region = regionAt(text, offset)
  if (region?.kind === 'style') return 'css'
  if (region?.kind !== 'template' && region?.kind !== 'head') return null
  const inside = mustachesIn(text, region.start, region.end).some((m) => offset > m.start + 1 && offset < m.end - 1)
  return inside ? null : 'html'
}
