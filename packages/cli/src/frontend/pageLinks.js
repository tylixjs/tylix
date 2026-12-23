// The files a page needs besides the ones every page has, as <link> tags for
// its document (contract/frontend/README.md, "Building the document"). Each
// page is its own chunk, which the browser would otherwise only learn about
// when the app's first script has loaded and run. Styles are linked as
// stylesheets, so a server-rendered page is never seen without them; Vite's
// loader sees the tags and doesn't add its own.
import path from 'node:path'
import { nearestFile } from '@tylix/router/match'

const escape = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

// The page's layouts, as the router nests them: the nearest one, then the
// one above it for as long as each is in `nested` (its meta says so).
function layoutsOf(file, { layouts = [], nested }) {
  const out = []
  let layout = nearestFile(layouts, file)
  while (layout) {
    out.unshift(layout)
    const folder = layout.split('/').slice(0, -1)
    if (!nested.has(layout) || folder.length === 0) break
    layout = nearestFile(layouts, `${folder.slice(0, -1).join('/')}/`)
  }
  return out
}

// Vite's build output and the page table -> (page file) => markup.
// `nested`: the layouts whose meta has nested: true.
export function pageLinks(output, { pagesDir, base = '/', layouts, nested = new Set() }) {
  // Relative URLs only fit pages at the root.
  if (!/^(\/|https?:)/.test(base)) return () => ''
  const chunks = new Map(output.filter((o) => o.type === 'chunk').map((chunk) => [chunk.fileName, chunk]))
  const bySource = new Map()
  for (const chunk of chunks.values()) if (chunk.facadeModuleId) bySource.set(path.normalize(chunk.facadeModuleId.split('?')[0]), chunk.fileName)

  // A chunk with everything it imports, dependencies first.
  const collect = (names, scripts = new Set(), styles = new Set()) => {
    for (const name of names) {
      const chunk = chunks.get(name)
      if (!chunk || scripts.has(name)) continue
      scripts.add(name)
      collect(chunk.imports, scripts, styles)
      for (const file of chunk.viteMetadata?.importedCss ?? []) styles.add(file)
    }
    return { scripts, styles }
  }
  // index.html links these itself.
  const shared = collect([...chunks.values()].filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName))
  const url = (file) => escape(`${base.endsWith('/') ? base : `${base}/`}${file}`)

  return (file) => {
    const own = [...layoutsOf(file, { layouts, nested }), file].map((f) => bySource.get(path.normalize(path.join(pagesDir, f))))
    const { scripts, styles } = collect(own.filter(Boolean))
    return [
      ...[...styles].filter((f) => !shared.styles.has(f)).map((f) => `<link rel="stylesheet" crossorigin href="${url(f)}">`),
      ...[...scripts].filter((f) => !shared.scripts.has(f)).map((f) => `<link rel="modulepreload" crossorigin href="${url(f)}">`),
    ].join('')
  }
}
