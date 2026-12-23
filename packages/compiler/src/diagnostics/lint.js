// Warnings for what the compiler lets through but can't work when the
// page runs: a component that doesn't exist (its place stays empty), and a
// template name that nothing declares. `tylix check` and the editor's
// language server show them.
import path from 'node:path'
import { JS_GLOBALS, namesIn, snippetNames, tagsIn } from './scan.js'

const BUILT_IN_TAGS = new Set(['Portal'])

// On every page and component instance (__tylixExpose in the compiler's
// renderPageDocument.js), and in event handlers.
const INSTANCE_NAMES = ['$event', 'event', 'props', 'href', 'router', 'sanitizeHtml', 'trusted', 'can', 'cannot', 'canAny', 'hasRole', 't', 'setLocale', 'getLocale', 'search', 'searchErrors', 'setSearch']

// `doc`: a file's diagnoseTyx() result with its { text, file }. Only for a
// file that parses: without its symbols, every name would be unknown.
// `known` adds what the project gives: { capabilities, components }, sets
// of names (components: usable without an import).
// Returns [{ code, name, start, end, message }].
export function lintTyx(doc, known) {
  if (doc.kind !== 'page' && doc.kind !== 'component') return []
  const { text } = doc
  const out = []

  const imported = new Set((doc.imports ?? []).flatMap((i) => i.names.map((n) => n.local)))
  for (const tag of tagsIn(text)) {
    if (tag.closing || !/^[A-Z]/.test(tag.name) || imported.has(tag.name) || known.components.has(tag.name) || BUILT_IN_TAGS.has(tag.name)) continue
    out.push({ code: 'unknown-component', name: tag.name, start: tag.start, end: tag.end, message: `No component is called <${tag.name}>: import it, or add app/pages/components/${tag.name}.tyx.` })
  }

  const names = namesIn(text)
  const declared = new Set([...INSTANCE_NAMES, ...known.capabilities, ...imported, ...snippetNames(text)])
  for (const s of doc.symbols ?? []) declared.add(s.name.split('.')[0])
  // Fields made on the fly: this.timer = …
  for (const n of names) if (n.path?.length === 1 && n.path[0] === 'this') declared.add(n.name)
  // Module-level helpers, and names the script imports or destructures.
  const templateAt = names.find((n) => n.region === 'template')?.start ?? text.length
  const script = text.slice(0, templateAt)
  for (const m of script.matchAll(/^\s*(?:export\s+)?(?:async\s+)?(?:const|let|var|function|class|enum)\s+(\{[^}]*\}|\[[^\]]*\]|[\w$]+)/gm)) {
    for (const n of m[1].match(/[A-Za-z_$][\w$]*/g) ?? []) declared.add(n)
  }
  // [id].tyx: the page has `id`.
  for (const m of doc.file.matchAll(/\[(?:\.\.\.)?([\w$]+)\]/g)) declared.add(m[1])

  for (const n of names) {
    if (n.region !== 'template' || n.local || n.key || n.path?.length !== 0) continue
    if (declared.has(n.name) || JS_GLOBALS.has(n.name)) continue
    out.push({ code: 'unknown-name', name: n.name, start: n.start, end: n.end, message: `Nothing declares "${n.name}": it is undefined in the template.` })
  }
  return out
}

const pascal = (s) => s.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('')

// The components a page can use without importing them: every .tyx file
// under app/pages/components by its file name, as loadComponents in the CLI
// has them. What those files import can be used too (the caller adds it).
//
// name -> file. Of files with one name the shallowest has it; when two are
// equally deep neither does, and each is also there with its folders in
// front: admin/Card.tyx is AdminCard.
export function componentRegistry(root, files) {
  const dir = path.join(root, 'app', 'pages', 'components') + path.sep
  const groups = new Map()
  for (const file of files) {
    if (!file.startsWith(dir) || !file.endsWith('.tyx')) continue
    const segments = file.slice(dir.length).split(path.sep)
    const base = segments.pop().replace(/\.tyx$/, '')
    if (!groups.has(base)) groups.set(base, [])
    groups.get(base).push({ file, segments })
  }
  const out = new Map()
  for (const [base, group] of groups) {
    group.sort((a, b) => a.segments.length - b.segments.length || a.file.localeCompare(b.file))
    if (group.length === 1 || group[1].segments.length > group[0].segments.length) out.set(base, group[0].file)
  }
  for (const [base, group] of groups) {
    if (group.length < 2) continue
    for (const g of group) {
      const name = g.segments.map(pascal).join('') + base
      if (g.segments.length && !out.has(name)) out.set(name, g.file)
    }
  }
  return out
}
