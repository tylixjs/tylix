// Warnings for what the compiler lets through but can't work when the
// page runs: a component that doesn't exist (its place stays empty), and a template name that
// nothing declares. With the quick fixes for them.
import { JS_GLOBALS, namesIn, snippetNames, tagsIn } from './scan.js'


const BUILT_IN_TAGS = new Set(['Portal'])

// On every page and component instance (__tylixExpose in the compiler's
// renderPageDocument.js), and in event handlers.
const INSTANCE_NAMES = ['$event', 'event', 'props', 'href', 'router', 'sanitizeHtml', 'trusted', 'can', 'cannot', 'canAny', 'hasRole', 't', 'setLocale', 'getLocale', 'search', 'searchErrors', 'setSearch']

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

// The edit that imports a component: { start, end, newText } offsets.
// Into the braces of an import of the same package when there is one, else
// a line of its own after the last import or the header.
export function importEdit(text, name, specifier) {
  const lines = text.split('\n')
  const starts = [0]
  for (const l of lines) starts.push(starts.at(-1) + l.length + 1)
  const templateLine = lines.findIndex((l) => /^template\s*$/.test(l))
  const limit = templateLine === -1 ? lines.length : templateLine
  const local = specifier.startsWith('.')
  let last = -1
  for (let i = 0; i < limit; i++) {
    if (!/^[ \t]*(?:import\b.*|\}\s*)from\s*["'][^"']+["']\s*;?\s*$/.test(lines[i])) continue
    last = i
    const braces = !local && /^[ \t]*import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/.exec(lines[i])
    if (braces && braces[2] === specifier) {
      const at = starts[i] + lines[i].indexOf('}')
      const end = starts[i] + lines[i].slice(0, lines[i].indexOf('}')).trimEnd().length
      return { start: end, end: at, newText: `${braces[1].trim() && !braces[1].trim().endsWith(',') ? ',' : ''} ${name} ` }
    }
  }
  const line = `import ${local ? name : `{ ${name} }`} from "${specifier}"`
  if (last !== -1) return { start: starts[last + 1], end: starts[last + 1], newText: `${line}\n` }
  const header = lines.findIndex((l) => /^\s*(page|component)\b/.test(l))
  const at = Math.min(starts[header + 1], text.length)
  return { start: at, end: at, newText: `\n${line}\n${(lines[header + 1] ?? '').trim() === '' ? '' : '\n'}` }
}

// The edit that declares a state field, in the `state` section or a new one
// before the first other section.
export function stateEdit(text, name) {
  const section = /^state[ \t]*\r?\n/m.exec(text)
  if (section) {
    const at = section.index + section[0].length
    return { start: at, end: at, newText: `  ${name}: null\n` }
  }
  const next = /^(?:load|computed|watch|provide|inject|form|action|onMount|onDestroy|template)\b/m.exec(text)
  const at = next ? next.index : text.length
  return { start: at, end: at, newText: `state\n  ${name}: null\n\n` }
}

// The closest declared name to a misspelt one, or null.
export function closestName(name, candidates) {
  let best = null
  let bestDistance = Math.max(1, Math.floor(name.length / 3)) + 1
  for (const c of candidates) {
    const d = distance(name.toLowerCase(), c.toLowerCase(), bestDistance)
    if (d < bestDistance) {
      best = c
      bestDistance = d
    }
  }
  return best
}

// Edits between two words; two neighbouring letters swapped are one.
function distance(a, b, limit) {
  if (Math.abs(a.length - b.length) >= limit) return limit
  let above = []
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j], above[j - 2] + 1)
    }
    above = row
    row = next
  }
  return row[b.length]
}
