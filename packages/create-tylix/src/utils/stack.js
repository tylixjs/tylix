// The "Built with" row on the starter's home page: the Tylix logo, the
// frontend framework's (React, Vue, Svelte, Angular) and a compiled
// backend's (Rust, Go). A Tylix app on Node shows Tylix alone; React on
// Rust shows Tylix, React and Rust.
//
// Templates mark the spot with a line holding "tylix:stack" in a comment
// ({/* tylix:stack */} or <!-- tylix:stack -->); fillStack puts the row
// there. The logos are copied to public/logos/.
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const LOGOS_DIR = path.resolve(__dirname, '..', '..', 'assets', 'logos')

const NAMES = { react: 'React', vue: 'Vue', svelte: 'Svelte', angular: 'Angular', rust: 'Rust', go: 'Go' }
// Dark marks, inverted on the dark theme (.tx-stack-mono in tylix-ui.css).
const MONO = new Set(['rust', 'angular'])
const MARKER = /^([ \t]*).*\btylix:stack\b.*$/m

// [{ id, name, src, mono }] in display order: Tylix, the frontend, the backend.
export function stackLogos(config) {
  const logos = [{ id: 'tylix', name: 'Tylix', src: '/logo-mark.svg', mono: false }]
  for (const id of [config.frontend, config.backend]) {
    if (id && NAMES[id]) logos.push({ id, name: NAMES[id], src: `/logos/${id}.svg`, mono: MONO.has(id) })
  }
  return logos
}

// The row's markup, each line starting with `indent`. jsx: className.
export function stackMarkup(config, { jsx = false, indent = '' } = {}) {
  const cls = jsx ? 'className' : 'class'
  const lines = [
    `<div ${cls}="tx-stack">`,
    `  <span ${cls}="tx-stack-label">Built with</span>`,
    ...stackLogos(config).map(
      (logo) =>
        `  <span ${cls}="tx-stack-item"><img src="${logo.src}" alt="" ${cls}="${logo.mono ? 'tx-stack-mono' : ''}" />${logo.name}</span>`,
    ),
    '</div>',
  ]
  return lines.map((line) => indent + line.replace(` ${cls}=""`, '')).join('\n')
}

// Replaces the marker line in `source` with the row, at its indentation.
// Text without a marker comes back as it was.
export function fillStack(source, config, { jsx = false } = {}) {
  return source.replace(MARKER, (_, indent) => stackMarkup(config, { jsx, indent }))
}

// Copies the logos the row uses (all but Tylix's, which is public/ already)
// to <project>/public/logos.
export async function copyStackLogos(config, targetDir) {
  const logos = stackLogos(config).filter((logo) => logo.id !== 'tylix')
  if (logos.length === 0) return
  const dir = path.join(targetDir, 'public', 'logos')
  await fs.mkdir(dir, { recursive: true })
  for (const logo of logos) await fs.copyFile(path.join(LOGOS_DIR, `${logo.id}.svg`), path.join(dir, `${logo.id}.svg`))
}
