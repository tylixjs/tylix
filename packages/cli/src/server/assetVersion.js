import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

// Stylesheets a project may have in public/, in link order. tailwind.css
// comes from the Tailwind build; styles.css is the project's own file
// (or the precompiled starter styles for non-Tailwind projects). Listing
// styles.css last lets a project override Tailwind output.
export const STYLESHEET_CANDIDATES = ['tailwind.css', 'styles.css']

// Pages link these files with ?v=<hash of the contents>. Their names never
// change, so without it a deploy that changes the CSS could still be served
// the old copy for hours by the browser cache, a CDN or the service worker
// (which serves top-level public/ files cache first), and the new markup
// would render without its styles. A changed file gets a new URL instead.
const versions = new Map()

export async function fileVersion(filePath) {
  const stat = await fs.stat(filePath)
  const known = versions.get(filePath)
  if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) return known.hash
  const hash = crypto.createHash('sha256').update(await fs.readFile(filePath)).digest('hex').slice(0, 10)
  versions.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, hash })
  return hash
}

// The stylesheet URLs a page links, in order, each with its version.
export async function resolveStylesheets(baseDir) {
  const found = []
  for (const file of STYLESHEET_CANDIDATES) {
    const full = path.join(baseDir, 'public', file)
    try {
      found.push(`/${file}?v=${await fileVersion(full)}`)
    } catch {
      // not in this project
    }
  }
  return found
}
