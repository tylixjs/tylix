// Find references and rename for what a .tyx file declares (state,
// computed values, actions, props, forms, load entries), for capability
// members used across the app, and for components.
//
// `project.files()` gives every .tyx file: [{ file, text, kind, name,
// symbols, imports }], unsaved text included; `project.componentFile(doc,
// tag)` the file a component tag means.
import { namesIn as scanNames, tagsIn as scanTags } from './scan.js'
import { nameRange, offsetAt, positionAt, wordAt } from './analysis.js'

const MEMBER_KINDS = new Set(['state', 'computed', 'action', 'prop', 'form', 'load', 'inject'])

// What the scanners found in a file, kept as long as its entry is.
const scanned = new WeakMap()
function scan(doc) {
  let hit = scanned.get(doc)
  if (hit?.text !== doc.text) {
    hit = { text: doc.text }
    scanned.set(doc, hit)
  }
  return hit
}
const namesIn = (doc) => (scan(doc).names ??= scanNames(doc.text))
const tagsIn = (doc) => (scan(doc).tags ??= scanTags(doc.text))

const memberOf = (symbols, name) => (symbols ?? []).find((s) => s.name === name && MEMBER_KINDS.has(s.kind))

function declaration(text, symbol) {
  const r = nameRange(text, symbol.line, symbol.name)
  return { start: offsetAt(text, r.start), end: offsetAt(text, r.end) }
}

// What the cursor is on: { type: 'member', file, symbol } (file: where it
// is declared) | { type: 'capability', name, file } | { type:
// 'component', file } | null. `doc` is { file, text, kind, name, symbols,
// imports }.
export function targetAt(doc, position, project) {
  const offset = offsetAt(doc.text, position)
  const { word, start, end } = wordAt(doc.text, offset)
  if (!word) return null

  for (const s of doc.symbols ?? []) {
    if (!MEMBER_KINDS.has(s.kind) || s.name !== word) continue
    const d = declaration(doc.text, s)
    if (d.start === start && d.end === end) return { type: 'member', file: doc.file, symbol: s }
  }

  const header = /^\s*(component|capability|page)\s+([A-Za-z_$][\w$]*)/.exec(doc.text)
  if (header && start === header[0].length - header[2].length) {
    if (header[1] === 'capability') return { type: 'capability', name: word, file: doc.file }
    return { type: 'component', file: doc.file }
  }

  const componentFile = /^[A-Z]/.test(word) ? project.componentFile(doc, word) : null
  for (const tag of tagsIn(doc)) {
    if (tag.start === start) return componentFile ? { type: 'component', file: componentFile } : null
    const attr = tag.attributes.find((a) => offset >= a.start && offset <= a.end)
    if (!attr) continue
    const file = /^[A-Z]/.test(tag.name) ? project.componentFile(doc, tag.name) : null
    const child = file && project.files().find((f) => f.file === file)
    const prop = child && (child.symbols ?? []).find((s) => s.kind === 'prop' && s.name === attr.name)
    return prop ? { type: 'member', file, symbol: prop } : null
  }

  const used = namesIn(doc).find((n) => n.start === start)
  if (!used) {
    if (componentFile && /^[ \t]*import\b/.test(doc.text.slice(doc.text.lastIndexOf('\n', start) + 1))) return { type: 'component', file: componentFile }
    // `uses Auth`, or a name in a section the scanner has no say in.
    return null
  }
  const own = ownMember(used, doc)
  if (own) return { type: 'member', file: doc.file, symbol: own }
  const caps = project.capabilities()
  if (used.path?.length === 1 && !used.local && caps.has(used.path[0])) {
    const cap = caps.get(used.path[0])
    const symbol = memberOf(cap.symbols, word)
    return symbol ? { type: 'member', file: cap.file, symbol, capability: cap.name } : null
  }
  if (used.path?.length === 0 && !used.local && caps.has(word)) return { type: 'capability', name: word, file: caps.get(word).file }
  return null
}

// The member of the file itself that a name is, or null.
function ownMember(n, doc) {
  if (!n.path || (n.key && !n.shorthand)) return null
  const viaThis = n.path.length === 1 && n.path[0] === 'this'
  const viaProps = n.path.length === 1 && n.path[0] === 'props' && !n.local
  const bare = n.region === 'template' && n.path.length === 0 && !n.local
  const viaThisProps = n.path.length === 2 && n.path[0] === 'this' && n.path[1] === 'props'
  if (viaProps || viaThisProps) return (doc.symbols ?? []).find((s) => s.kind === 'prop' && s.name === n.name) ?? null
  return viaThis || bare ? memberOf(doc.symbols, n.name) : null
}

// Uses of a file's own member in that file, declaration first.
function usesInOwnFile(doc, symbol) {
  const out = [{ file: doc.file, ...declaration(doc.text, symbol), declaration: true }]
  // `watch` entries name the field: query(value) { … }
  for (const s of doc.symbols ?? []) {
    if (s.kind !== 'watch' || s.name.split('.')[0] !== symbol.name) continue
    const d = declaration(doc.text, { ...s, name: symbol.name })
    if (d.end > d.start) out.push({ file: doc.file, ...d })
  }
  for (const n of namesIn(doc)) {
    if (n.name !== symbol.name || ownMember(n, doc)?.name !== symbol.name) continue
    if (out.some((o) => o.start === n.start)) continue
    out.push({ file: doc.file, start: n.start, end: n.end, shorthand: n.shorthand })
  }
  return out
}

// The tags that are the component in `file`: [{ doc, tag }].
function usesOfComponent(file, project) {
  const out = []
  for (const doc of project.files()) {
    if (doc.kind === 'capability') continue
    const means = new Map()
    for (const tag of tagsIn(doc)) {
      if (tag.closing || !/^[A-Z]/.test(tag.name)) continue
      if (!means.has(tag.name)) means.set(tag.name, project.componentFile(doc, tag.name))
      if (means.get(tag.name) === file) out.push({ doc, tag })
    }
  }
  return out
}

// [{ file, start, end, declaration?, shorthand? }]
export function referencesTo(target, project) {
  const files = project.files()
  const home = files.find((f) => f.file === target.file)

  if (target.type === 'member') {
    if (!home) return []
    const out = usesInOwnFile(home, target.symbol)
    if (home.kind === 'capability') {
      for (const f of files) {
        if (f.file === home.file || !f.text.includes(home.name)) continue
        for (const n of namesIn(f)) {
          if (n.name === target.symbol.name && !n.local && isCapabilityPath(n.path, home.name)) out.push({ file: f.file, start: n.start, end: n.end })
        }
      }
    }
    if (target.symbol.kind === 'prop') {
      for (const { doc, tag } of usesOfComponent(home.file, project)) {
        for (const a of tag.attributes) if (a.name === target.symbol.name) out.push({ file: doc.file, start: a.start, end: a.end })
      }
    }
    return out
  }

  if (target.type === 'capability') {
    const out = []
    for (const f of files) {
      if (!f.text.includes(target.name)) continue
      if (f.file === target.file) {
        const m = /^\s*capability\s+/.exec(f.text)
        if (m) out.push({ file: f.file, start: m[0].length, end: m[0].length + target.name.length, declaration: true })
        continue
      }
      for (const n of namesIn(f)) {
        if (n.name === target.name && !n.local && n.path?.length === 0 && !n.key) out.push({ file: f.file, start: n.start, end: n.end })
      }
    }
    return out
  }

  const out = []
  const header = home && /^\s*(?:component|page)\s+([A-Za-z_$][\w$]*)/.exec(home.text)
  if (header) out.push({ file: home.file, start: header[0].length - header[1].length, end: header[0].length, declaration: true })
  for (const { doc, tag } of usesOfComponent(target.file, project)) out.push({ file: doc.file, start: tag.start, end: tag.end })
  return out
}

const isCapabilityPath = (path, name) => path?.length === 1 && path[0] === name

// -------------------------------------------------------------- rename

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

// The range to rename at the cursor, or throws with the reason.
export function renameTarget(doc, position, project) {
  const target = targetAt(doc, position, project)
  if (!target) throw new Error('This name can’t be renamed: it isn’t declared in this app’s .tyx files.')
  if (target.type !== 'member') throw new Error(`Rename ${target.type}s by hand: the file’s name is part of it.`)
  if (target.symbol.kind === 'inject') throw new Error(`"${target.symbol.name}" is injected: its name belongs to the component that provides it.`)
  const home = project.files().find((f) => f.file === target.file)
  if (!home) throw new Error('The file that declares this name could not be read.')
  if (/\{[^{}]*\}\s*=\s*this\b/.test(home.text) && new RegExp(`\\{[^{}]*\\b${escape(target.symbol.name)}\\b[^{}]*\\}\\s*=\\s*this\\b`).test(home.text)) {
    throw new Error(`"${target.symbol.name}" is taken out of \`this\` by destructuring, which rename can’t follow.`)
  }
  return { target, home }
}

const escape = (s) => s.replace(/[$]/g, '\\$')

// Map of file -> [{ start, end, newText }]. Throws when the new name
// isn't usable, or when a changed file would no longer parse
// (`diagnose(text)` returns its errors).
export function renameEdits(doc, position, newName, project, diagnose) {
  if (!IDENTIFIER.test(newName)) throw new Error(`"${newName}" is not a name.`)
  const { target, home } = renameTarget(doc, position, project)
  const old = target.symbol.name
  if (newName === old) return new Map()
  if (memberOf(home.symbols, newName)) throw new Error(`${home.name} already has "${newName}".`)

  const edits = new Map()
  for (const r of referencesTo(target, project)) {
    if (!edits.has(r.file)) edits.set(r.file, [])
    edits.get(r.file).push({ start: r.start, end: r.end, newText: r.shorthand ? `${old}: ${newName}` : newName })
  }
  // A loop variable or parameter with the new name would capture it.
  for (const n of namesIn(home)) {
    if (n.region === 'template' && n.local && n.path?.length === 0 && n.name === newName) {
      throw new Error(`A loop variable or parameter in ${home.name}’s template is already called "${newName}".`)
    }
  }
  for (const [file, list] of edits) {
    const before = project.files().find((f) => f.file === file).text
    if (diagnose(before).length === 0 && diagnose(applyEdits(before, list)).length > 0) {
      throw new Error(`Renaming to "${newName}" would break ${file}.`)
    }
  }
  return edits
}

export function applyEdits(text, edits) {
  let out = text
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.newText + out.slice(e.end)
  return out
}

export const toRange = (text, { start, end }) => ({ start: positionAt(text, start), end: positionAt(text, end) })
