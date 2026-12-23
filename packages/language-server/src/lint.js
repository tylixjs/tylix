// The warnings for unknown names and components (in the compiler, shared
// with `tylix check`), and the quick fixes for them.
export { lintTyx } from '@tylix/compiler/src/diagnostics/lint.js'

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
