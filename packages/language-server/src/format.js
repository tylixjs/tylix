// The .tyx formatter: indentation, blank lines and trailing space.
//
// Lines are never joined or split. In the script a line break can be
// syntax (`draft: "" persist`, `posts: GET "/api/posts"`), and in the
// template where to break is the author's choice. So all that changes is
// the space at either end of a line and the blank lines between them, and
// lines that begin inside text that is kept to the letter (a template
// literal, <pre>, an attribute's value) don't change at all.
//
// Before an answer is given, both versions are parsed by the compiler and
// have to mean the same (sameMeaning), or the file is left alone.
import { Lexer } from '@tylix/compiler/src/lexer/Lexer.js'
import { parseTemplate } from '@tylix/compiler/src/parser/parseTemplate.js'
import { SECTION_KEYWORDS } from './analysis.js'
import { mustacheEnd, regionsOf } from './regions.js'

const SECTIONS = new Set(Object.values(SECTION_KEYWORDS).flat())
// Written at the left margin beside the sections: helpers and types.
const HELPERS = new Set(['import', 'export', 'type', 'interface', 'enum', 'const', 'let', 'function', 'class'])
// Sections whose entries can be a bare word that is also a section's name.
const WORD_SECTIONS = new Set(['meta', 'inject', 'provide', 'uses', 'needs', 'permissions', 'prefetch', 'background', 'search'])
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

// A line that starts, or follows one that ends, like this goes on with
// the statement above it.
const STARTS_ON = /^(?:\?\.|\.(?!\.)|\?(?!\?=)|:|&&|\|\||\||&|[=!]==?|[<>*%+\-/^]=?(?=\s)|(?:and|or|is|has|instanceof)\s+(?!:))/
const ENDS_ON = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&&=', '||=', '??=', '&&', '||', '??', '|', '&', '+', '-', '*', '/', '%', '?', ':', '=>', '==', '===', '!=', '!==', '<=', '>=', 'and', 'or', 'is', 'has', 'not', 'instanceof'])

// The compiler's lexer, also saying where each token ends.
class SpanLexer extends Lexer {
  skipWhitespaceAndComments() {
    const last = this.tokens.at(-1)
    if (last && last.end === undefined) last.end = this.pos
    super.skipWhitespaceAndComments()
  }
}

function tokensOf(code) {
  return new SpanLexer(code)
    .tokenize()
    .filter((t) => t.type !== 'EOF')
    .map((t) => ({ start: t.start, end: t.end ?? t.start + 1, raw: code.slice(t.start, t.end ?? t.start + 1), type: t.type, value: t.value }))
}

// What is known about each line before any is moved:
//   parent      the innermost thing open where the line starts, a chain:
//               { line, kind, prev }
//   closes      the line of what its leading closers close, or null
//   keep        it begins inside text kept to the letter
//   comment     the line a comment it is inside of began on
//   more        steps in beyond its parent's
//   root        it is at its section's own level: 0 or 1 steps in
//   blocks      only block tags, one of them ending or beginning here
class Layout {
  constructor(text) {
    this.text = text
    this.starts = [0]
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) this.starts.push(i + 1)
    this.lines = this.starts.map(() => ({ parent: null, closes: null, keep: false, comment: null, more: 0, root: 1, blocks: false, blockTag: false, other: false, region: null, note: false }))
    this.open = null
    this.at = 0 // lines before this one have their parent
    this.busy = -1 // the line that has had something other than closers
  }

  lineOf(offset) {
    let lo = 0
    let hi = this.starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.starts[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  // Every line that starts at or before `offset` starts in what is open now.
  reach(offset) {
    const line = this.lineOf(offset)
    while (this.at <= line) this.lines[this.at++].parent = this.open
    return line
  }

  push(offset, kind) {
    const line = this.reach(offset)
    this.busy = line
    this.open = { line, kind, prev: this.open }
    return this.open
  }

  pop(offset) {
    const line = this.reach(offset)
    const closed = this.open
    if (!closed) return null
    this.open = closed.prev
    if (this.busy !== line && closed.line !== line) this.lines[line].closes = closed.line
    return closed
  }

  // Something that is neither: closers after it on the line don't lead.
  mark(offset) {
    this.busy = this.reach(offset)
    return this.busy
  }

  // The lines that begin inside [start, end) stay as they are.
  keep(start, end) {
    const first = this.mark(start)
    const last = this.reach(end)
    for (let l = first + 1; l <= last; l++) this.lines[l].keep = true
    this.busy = last
  }

  // They move with the comment's first line.
  comment(start, end) {
    const first = this.mark(start)
    const last = this.reach(end)
    for (let l = first + 1; l <= last; l++) this.lines[l].comment = first
    this.busy = last
  }
}

const CONTROL = new Set(['if', 'else', 'for', 'while', 'switch', 'repeat'])
const isBracketOpen = (raw) => raw === '{' || raw === '(' || raw === '['
const isBracketClose = (raw) => raw === '}' || raw === ')' || raw === ']'

// JavaScript between start and end: a section of the script, or the inside
// of {{ }}. `sections`: what to do with a line at the script's own level.
function layoutCode(layout, start, end, atTopLevel = null) {
  const { text, lines } = layout
  const code = text.slice(start, end)
  const tokens = tokensOf(code)
  const base = layout.open
  let control = null // an if, for, switch, … whose { is to come
  let previous = null
  let lineBefore = -1
  let labelled = false // the line before is `case x:`
  let from = 0
  const notes = [] // comments waiting for the line they are about

  const gap = (a, b) => {
    let i = a
    while (i < b) {
      const line = code[i] === '/' && code[i + 1] === '/'
      if (line || (code[i] === '/' && code[i + 1] === '*')) {
        const stop = line ? code.indexOf('\n', i) : code.indexOf('*/', i + 2) + 2
        const close = line && stop === -1 ? b : stop
        const at = layout.lineOf(start + i)
        if (text.slice(layout.starts[at], start + i).trim() === '') notes.push(at)
        layout.comment(start + i, start + close - (line ? 0 : 1))
        i = close
      } else i++
    }
  }

  tokens.forEach((t, n) => {
    gap(from, t.start)
    from = t.end
    const offset = start + t.start
    const line = layout.lineOf(offset)
    const first = line !== lineBefore && text.slice(layout.starts[line], offset).trim() === ''
    if (isBracketClose(t.raw)) {
      if (layout.open !== base) layout.pop(offset)
      control = null
    } else {
      layout.reach(offset)
      if (first) {
        const inside = layout.open === base ? null : layout.open
        const block = inside ? inside.kind === '{' || inside.kind === 'switch' : atTopLevel !== null
        const label = inside?.kind === 'switch' && (t.raw === 'case' || (t.raw === 'default' && tokens[n + 1]?.raw === ':'))
        if (inside?.kind === 'switch' && !label) lines[line].more++
        const top = !inside && atTopLevel ? atTopLevel(t, tokens[n + 1], line) : null
        if (top) lines[line].root = top.root
        if (block && !label && !top?.starts && previous && ((STARTS_ON.test(code.slice(t.start, t.start + 40)) && !(!inside && /^\w+\s*[:(]/.test(code.slice(t.start, t.start + 40)))) || (ENDS_ON.has(previous.raw) && !labelled))) lines[line].more++
        for (const note of notes) if (note < line) lines[note].note = line
        notes.length = 0
        labelled = label
      }
      if (CONTROL.has(t.raw) && previous?.raw !== '.' && previous?.raw !== '?.') control = { word: t.raw, open: layout.open, line }
      if (isBracketOpen(t.raw)) {
        const body = t.raw === '{' && control?.open === layout.open && previous?.raw !== '=>' ? control : null
        const opened = layout.push(offset, body?.word === 'switch' ? 'switch' : t.raw)
        // The body belongs to the `if`, however many lines its condition has.
        if (body) {
          opened.line = body.line
          control = null
        }
      } else if (t.raw.includes('\n')) layout.keep(offset, start + t.end - 1)
      else layout.mark(offset)
    }
    previous = t
    lineBefore = layout.lineOf(start + t.end - 1)
  })
  gap(from, code.length)
  while (layout.open !== base) layout.open = layout.open.prev
}

function layoutScript(layout, region) {
  let section = null
  layoutCode(layout, region.start, region.end, (token, next, line) => {
    const indented = /^[ \t]/.test(layout.text.slice(layout.starts[line], layout.starts[line] + 1))
    const named = [':', '(', '=', ',', '.', '?'].includes(next?.raw ?? '')
    const nextLine = next && layout.lineOf(region.start + next.start)
    if (SECTIONS.has(token.raw) && !named && !(indented && WORD_SECTIONS.has(section))) {
      section = token.raw
      const alone = nextLine !== line
      // title "…" and layout "…" have nothing below them.
      if (!alone && ['title', 'layout'].includes(section)) section = null
      layout.lines[line].heads = alone
      return { root: 0, starts: true }
    }
    const helper = (HELPERS.has(token.raw) || (token.raw === 'async' && next?.raw === 'function')) && !named
    if (helper && !(indented && section)) {
      section = null
      return { root: 0, starts: true }
    }
    return { root: section ? 1 : 0, starts: false }
  })
}

// The template (or `head`): elements, blocks and what is in {{ }}.
function layoutMarkup(layout, region) {
  const { text, lines } = layout
  const end = region.end
  let i = region.start

  // `at` closes something other than what is open.
  const misplaced = (at, what) => {
    const line = layout.lineOf(at)
    const open = layout.open
    if (!open) return problemAt(line, `${what} closes nothing`)
    return problemAt(open.line, `${open.label} is still open at ${what} on line ${line + 1}`)
  }

  const mustache = (at, limit) => {
    const close = mustacheEnd(text, at, limit)
    if (close === -1) throw problemAt(layout.lineOf(at), '{{ is never closed')
    const [head, mark, word] = /^\{\{\s*([#/@]?)([a-z]*)/.exec(text.slice(at, at + 40))
    const middle = mark === '#' && (word === 'else' || word === 'then' || word === 'catch')
    const line = layout.lineOf(at)
    if (mark === '/' || middle) {
      let block = layout.open
      if (block?.kind !== 'block') throw misplaced(at, `{{${mark}${word}}}`)
      if (mark === '/') block = layout.pop(at)
      else {
        layout.pop(at)
        layout.open = block
      }
      lines[line].blockTag = true
      if (block.line !== line) lines[line].blocks = true
    }
    if (mark === '#' && !middle) lines[line].blockTag = true
    else if (mark !== '/' && !middle) {
      lines[line].other = true
    }
    // The braces hold their own lines, as brackets do.
    const outer = layout.open
    if (mark !== '/') {
      if (!middle) layout.push(at, '{{')
      else {
        layout.reach(at)
        layout.busy = line
        layout.open = { line, kind: '{{', prev: outer }
      }
      const from = at + (mark ? head.length : 2)
      if (text.slice(at, close).includes('\n')) layoutCode(layout, from, close - 2)
      layout.pop(close - 2)
    }
    if (mark === '#' && !middle) {
      layout.reach(close - 1)
      layout.open = { line, kind: 'block', prev: outer, label: `{{#${word}}}` }
    }
    if (mark !== '/') layout.busy = layout.lineOf(close - 1)
    return close
  }

  while (i < end) {
    if (/\s/.test(text[i])) {
      i++
      continue
    }
    if (text.startsWith('{{', i)) {
      i = mustache(i, end)
      continue
    }
    if (text.startsWith('<!--', i)) {
      const close = text.indexOf('-->', i)
      if (close === -1 || close >= end) throw problemAt(layout.lineOf(i), 'the comment is never closed')
      layout.comment(i, close + 2)
      i = close + 3
      continue
    }
    const closing = /^<\/([A-Za-z][\w.:-]*)\s*>/.exec(text.slice(i, i + 200))
    if (closing) {
      lines[layout.lineOf(i)].other = true
      if (layout.open?.kind !== 'element') throw misplaced(i, `</${closing[1]}>`)
      layout.pop(i)
      i += closing[0].length
      continue
    }
    const opening = /^<([A-Za-z][\w.:-]*)/.exec(text.slice(i, i + 200))
    if (!opening) {
      lines[layout.mark(i)].other = true
      i++
      continue
    }

    const start = i
    const name = opening[1]
    lines[layout.lineOf(i)].other = true
    layout.push(i, 'tag')
    i += opening[0].length
    let selfClosed = false
    let attribute = ''
    for (;;) {
      if (i >= end) throw problemAt(layout.lineOf(start), `<${name} has no ">"`)
      const c = text[i]
      if (/\s/.test(c)) i++
      else if (c === '>' || (c === '/' && text[i + 1] === '>')) {
        layout.pop(i)
        selfClosed = c === '/'
        i += selfClosed ? 2 : 1
        layout.busy = layout.lineOf(i - 1)
        break
      } else if (text.startsWith('{{', i)) i = mustache(i, end)
      else if (c === '"' || c === "'") {
        const close = text.indexOf(c, i + 1)
        if (close === -1 || close >= end) throw problemAt(layout.lineOf(i), 'an attribute’s quote is never closed')
        let from = i
        for (let at = text.indexOf('{{', i); at !== -1 && at < close; at = text.indexOf('{{', from)) {
          value(from, at, attribute)
          from = mustache(at, close)
        }
        value(from, close, attribute)
        i = close + 1
      } else {
        const word = /^[^\s=>"'/{]+/.exec(text.slice(i, i + 200))
        layout.mark(i)
        if (word && text[i - 1] !== '=') attribute = word[0]
        i += word ? word[0].length : 1
      }
    }
    if (name === 'pre' && !selfClosed) {
      const close = text.indexOf('</pre>', i)
      if (close === -1 || close >= end) throw problemAt(layout.lineOf(start), '<pre> is never closed')
      layout.keep(i - 1, close)
      i = close + '</pre>'.length
    } else if (!selfClosed && !VOID.has(name)) {
      layout.open = { line: layout.lineOf(start), kind: 'element', prev: layout.open, label: `<${name}>` }
    }
  }
  if (layout.open) throw problemAt(layout.open.line, `${layout.open.label} is never closed`)
  layout.reach(Math.max(region.start, end - 1))

  // Text in an attribute: only `class` doesn't mind its line breaks moving.
  function value(from, to, attribute) {
    if (attribute === 'class') layout.mark(from)
    else if (to > from) layout.keep(from, to)
  }
}

function layoutStyle(layout, region) {
  const { text, lines } = layout
  let began = -1 // the line the statement under way began on
  const waiting = [] // lines that go on with it
  let i = region.start
  while (i < region.end) {
    const c = text[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2)
      const stop = close === -1 || close >= region.end ? region.end : close + 2
      layout.comment(i, stop - 1)
      i = stop
      continue
    }
    const line = layout.reach(i)
    const flat = layout.open?.kind !== '('
    if (flat && c !== '}') {
      if (began === -1) began = line
      else if (line !== began && waiting.at(-1) !== line && text.slice(layout.starts[line], i).trim() === '') waiting.push(line)
    }
    if (c === '"' || c === "'") {
      let j = i + 1
      while (j < region.end && text[j] !== c && !(text[j] === '\n' && text[j - 1] !== '\\')) j += text[j] === '\\' && text[j + 1] !== '\n' ? 2 : 1
      layout.keep(i, Math.min(j, region.end - 1))
      i = j + 1
      continue
    }
    if (c === '{' || c === '(' || c === '[') {
      // The lines of a selector are its equals: a,\n b {
      if (c === '{') {
        waiting.length = 0
        began = -1
      }
      layout.push(i, c === '{' ? c : '(')
    } else if (c === '}' || c === ')' || c === ']') {
      layout.pop(i)
      if (c === '}') settle()
    } else {
      layout.mark(i)
      if (c === ';' && flat) settle()
    }
    i++
  }
  layout.open = null
  layout.reach(Math.max(region.start, region.end - 1))

  // A declaration's further lines are a step in: transition: a,\n  b;
  function settle() {
    for (const l of waiting) lines[l].more++
    waiting.length = 0
    began = -1
  }
}

// ------------------------------------------------------------ the lines

const columnZero = (layout, n) => /^\S/.test(layout.text.slice(layout.starts[n], layout.starts[n] + 1))
const isBlank = (layout, n) => layout.text.slice(layout.starts[n], layout.starts[n + 1]).trim() === ''
const inside = (line, kind) => {
  for (let p = line.parent; p; p = p.prev) if (p.kind === kind) return true
  return false
}

// Whether the file writes block tags at the left margin: most of those
// inside an element are. Outside of one it shows when what is in the block
// is at the margin too.
function flushBlocks(layout) {
  let flush = 0
  let nested = 0
  layout.lines.forEach((l, n) => {
    if (l.region !== 'template' || !isBlockLine(layout, n)) return
    const zero = columnZero(layout, n)
    if (inside(l, 'element')) zero ? flush++ : nested++
    else if (zero) {
      let next = n + 1
      while (next < layout.lines.length && isBlank(layout, next)) next++
      const below = layout.lines[next]
      if (below?.region === 'template' && inside(below, 'block') && !isBlockLine(layout, next) && columnZero(layout, next)) flush++
    }
  })
  return flush > nested
}

// Whether the template's outermost lines are written at the left margin.
// With flush blocks those in a block are outermost too.
function flushRoot(layout, flush) {
  let zero = 0
  let indented = 0
  layout.lines.forEach((l, n) => {
    if (l.region !== 'template' || l.keep || l.comment !== null || isBlank(layout, n)) return
    const outermost = flush ? !isBlockLine(layout, n) && !['element', 'tag', '{{'].some((k) => inside(l, k)) : !l.parent
    if (outermost) columnZero(layout, n) ? zero++ : indented++
  })
  return zero > indented
}

// A line of block tags alone, that opens, turns or closes a block which
// has other lines.
const isBlockLine = (layout, n) => layout.lines[n].blocks && layout.lines[n].blockTag && !layout.lines[n].other

// What the file has wrong that the formatter can't go on with. `line` is
// 0-based.
class Problem extends Error {}
const problemAt = (line, message) => new Problem(`line ${line + 1}: ${message}`)

/**
 * { text, edits: [{ start, end, newText }] } (offsets), or { problem }, in
 * words, when there is nothing safe to do. `problem` is null for a file
 * that isn't Tylix or that the compiler's lexer can't read.
 *   tabSize, insertSpaces  as in LSP's FormattingOptions
 *   markup                 'nested': the template is a step in, and what
 *                          is in {{#if}} and the like one more. 'flush':
 *                          those tags are at the left margin and don't
 *                          count. 'auto': as the file mostly has it, for
 *                          them and for the outermost lines
 */
export function formatTyx(text, { tabSize = 2, insertSpaces = true, markup = 'auto' } = {}) {
  const regions = regionsOf(text)
  if (regions.length === 0) return { problem: null }
  const layout = new Layout(text)
  try {
    for (const r of regions) {
      if (r.end <= r.start) continue
      layout.at = Math.max(layout.at, layout.lineOf(r.start) + 1)
      layout.open = null
      if (r.kind === 'script') layoutScript(layout, r)
      else if (r.kind === 'style') layoutStyle(layout, r)
      else layoutMarkup(layout, r)
      layout.open = null
      for (let l = layout.lineOf(r.start); l < layout.lines.length && layout.starts[l] < r.end; l++) if (layout.starts[l] >= r.start) layout.lines[l].region = r.kind
    }
  } catch (err) {
    return { problem: err instanceof Problem ? err.message : null }
  }
  markBlocks(layout)
  const flush = markup === 'auto' ? flushBlocks(layout) : markup === 'flush'
  const rootAt = { script: null, style: 1, head: 1, template: markup === 'auto' && flushRoot(layout, flush) ? 0 : 1 }

  const { lines, starts } = layout
  const raw = starts.map((s, n) => text.slice(s, n + 1 < starts.length ? starts[n + 1] : text.length))
  const defaultEol = /\r\n/.test(text) ? '\r\n' : '\n'
  const widthOf = (s) => [.../^[ \t]*/.exec(s)[0]].reduce((w, c) => (c === '\t' ? w + tabSize - (w % tabSize) : w + 1), 0)
  const space = (width) => (insertSpaces ? ' '.repeat(width) : '\t'.repeat(Math.floor(width / tabSize)) + ' '.repeat(width % tabSize))

  const width = []
  const indentOf = (n) => {
    const l = lines[n]
    if (l.region === null) return 0 // the header, `template`, `style`
    if (l.comment !== null) return width[l.comment] + Math.max(0, widthOf(raw[n]) - widthOf(raw[l.comment]))
    if (l.region === 'template' && flush && isBlockLine(layout, n)) return 0
    if (l.closes !== null) return width[l.closes]
    let parent = l.parent
    while (flush && parent?.kind === 'block') parent = parent.prev
    return (parent ? width[parent.line] + tabSize : (rootAt[l.region] ?? l.root) * tabSize) + l.more * tabSize
  }
  for (let n = 0; n < lines.length; n++) {
    const l = lines[n]
    if (l.region === 'script' && l.comment === null && !l.parent && isNote(raw[n])) {
      // A comment goes with the line it is above; one that ends a section
      // stays in it.
      const next = l.note === false ? null : lines[l.note]
      l.root = next && !next.parent && next.root === 1 ? 1 : widthOf(raw[n]) > 0 ? 1 : 0
    } else if (l.note !== false && l.comment === null && lines[l.note].parent === l.parent && lines[l.note].closes === null) l.more = lines[l.note].more
    width[n] = l.keep ? widthOf(raw[n]) : indentOf(n)
  }

  // Blank lines: one at most, none at the start of a section, one before.
  const out = raw.map((line, n) => {
    const eol = /\r?\n$/.exec(line)?.[0] ?? ''
    const body = line.slice(0, line.length - eol.length)
    if (lines[n].keep) return line
    // The end of this line is inside what the next one is kept for.
    const tail = lines[n + 1]?.keep ? body.trimStart() : body.trim()
    return tail === '' && !lines[n + 1]?.keep ? '' : space(width[n]) + tail + (eol || defaultEol)
  })
  const isHead = (n) => (lines[n].region === null && n > 0) || lines[n].heads
  const isTopNote = (n) => lines[n].region === 'script' && !lines[n].keep && width[n] === 0 && (isNote(raw[n]) || lines[n].comment !== null)
  const chunks = raw.map(() => '')
  let last = -1 // the last line with something on it
  let gap = -1 // the first blank line since
  for (let n = 0; n < out.length; n++) {
    if (out[n] === '') {
      if (gap === -1) gap = n
      continue
    }
    if (last !== -1) {
      let head = n
      while (head < out.length && out[head] !== '' && isTopNote(head)) head++
      const wantsGap = (head < out.length && out[head] !== '' && isHead(head) && !(last > -1 && isTopNote(last) && gap === -1)) || (lines[last].region === null && last === firstLine(out))
      if (gap !== -1 && (wantsGap || !isHead(last))) chunks[gap] = /\r?\n$/.exec(raw[gap])[0]
      else if (wantsGap) chunks[n] = defaultEol
    }
    chunks[n] += out[n]
    last = n
    gap = -1
  }

  const result = chunks.join('')
  if (result === text) return { text, edits: [] }
  if (!sameMeaning(text, result)) return { problem: null }
  const edits = []
  chunks.forEach((chunk, n) => {
    if (chunk === raw[n]) return
    let a = 0
    while (a < chunk.length && a < raw[n].length && chunk[a] === raw[n][a]) a++
    let b = 0
    while (b < chunk.length - a && b < raw[n].length - a && chunk.at(-1 - b) === raw[n].at(-1 - b)) b++
    edits.push({ start: starts[n] + a, end: starts[n] + raw[n].length - b, newText: chunk.slice(a, chunk.length - b) })
  })
  return { text: result, edits }
}

const isNote = (line) => /^\s*(?:\/\/|\/\*)/.test(line)
const firstLine = (out) => out.findIndex((l) => l !== '')

// `{{#if x}}` alone on its line with its {{/if}} on another: seen from the
// opening side, which layoutMarkup can't know when it gets there.
function markBlocks(layout) {
  const opened = new Set()
  for (const l of layout.lines) for (let p = l.parent; p; p = p.prev) if (p.kind === 'block') opened.add(p.line)
  for (const n of opened) if (layout.lines[n].blockTag) layout.lines[n].blocks = true
}

// ----------------------------------------------------------- the check

const POSITIONS = new Set(['line', 'start', 'end', 'offset', 'length', 'pos', 'column'])

function meaningOf(text) {
  return regionsOf(text).map((r) => {
    const part = text.slice(r.start, r.end)
    if (r.kind === 'style') return ['style', part.replace(/\s+/g, ' ').trim()]
    if (r.kind === 'script') {
      let end = 0
      // With each token whether it is on a new line: the parser asks.
      return ['script', tokensOf(part).map((t) => {
        const broken = part.slice(end, t.start).includes('\n')
        end = t.end
        return [t.type, t.raw, broken]
      })]
    }
    return [r.kind, parseTemplate(part.trim(), {})]
  })
}

const plain = (key, value) => {
  if (POSITIONS.has(key) && typeof value === 'number') return undefined
  if (value?.name === 'class' && typeof value.value === 'string') return { ...value, value: value.value.replace(/\s+/g, ' ').trim() }
  return value
}

export function sameMeaning(before, after) {
  try {
    return JSON.stringify(meaningOf(before), plain) === JSON.stringify(meaningOf(after), plain)
  } catch {
    return false
  }
}
