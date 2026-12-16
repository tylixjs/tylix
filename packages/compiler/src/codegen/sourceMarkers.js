// Dev only: `/*@Posts:14*/` comments in the generated code, naming the
// .tyx unit (the page, a component's tag, `layout`, `loading`) and the
// line of its file the code that follows comes from. The dev server reads
// them back to turn a browser stack frame into a .tyx file and line
// (cli/src/server/devLocate.js). Off unless a caller turns them on, so
// production output never has them.
let current = null

// Runs build() with markers for `unit`, whose script and template start on
// those lines of its file. `unit` null runs it without markers.
export function withSourceMarkers(unit, lines, build) {
  const previous = current
  current = unit ? { unit: String(unit).replace(/[^\w$.-]/g, '_'), script: lines.script ?? 1, template: lines.template ?? 1 } : null
  try {
    return build()
  } finally {
    current = previous
  }
}

// For a statement (its line counts from the start of the script).
export function scriptMarker(line) {
  return current && line ? `/*@${current.unit}:${current.script + line - 1}*/` : ''
}

// For template code (its line counts from the start of the template).
export function templateMarker(line) {
  return current && line ? `/*@${current.unit}:${current.template + line - 1}*/` : ''
}

// The line `offset` is on (1-based).
export function lineOfOffset(source, offset) {
  let line = 1
  for (let i = 0; i < offset && i < source.length; i++) if (source.charCodeAt(i) === 10) line++
  return line
}
