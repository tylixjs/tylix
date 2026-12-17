// Dev only: turns browser stack frames into places in the app's files, for
// the error overlay (hotReload.js). POST /__tylix/locate with
//
//   { frames: [{ url, line, column }] }
//
// answers one entry per frame, or null where it has nothing better:
//
//   { file, abs, line, column, start, lines, language }
//
// Two kinds of frames are placed:
//   - a .tyx page's code (its document, or the shared app file under
//     /_tylix/assets/): the compiler wrote `/*@Unit:line*/` markers into it
//     in dev (compiler codegen/sourceMarkers.js). The nearest marker before
//     the frame names the unit (the page, `layout`, `loading`, a component's
//     tag) and its line; the unit is then found among the app's .tyx files.
//   - a hosted frontend's module served by Vite: its source map gives the
//     original file and line.
import fs from 'node:fs/promises'
import path from 'node:path'

const MARKER_RE = /\/\*@([\w$.-]+):(\d+)\*\//g
// How far back a marker may be: code after a method's last statement (a
// getter, the class's end) must not borrow it.
const MARKER_REACH = 20
const CONTEXT = 5
const MAX_LINE_CHARS = 300
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.tylix'])

// The last marker at or before (line, column) in `text`, 1-based.
export function markerBefore(text, line, column) {
  const lines = text.split('\n')
  if (line < 1 || line > lines.length) return null
  for (let n = line; n >= Math.max(1, line - MARKER_REACH); n--) {
    const upTo = n === line ? lines[n - 1].slice(0, Math.max(0, column - 1) + 1) : lines[n - 1]
    let found = null
    for (const m of upTo.matchAll(MARKER_RE)) found = m
    if (found) return { unit: found[1], line: Number(found[2]) }
  }
  return null
}

async function walkTyx(dir, out = []) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walkTyx(full, out)
    } else if (entry.name.endsWith('.tyx')) out.push(full)
  }
  return out
}

const pascal = (s) => s.replace(/(^|[-_ ])(\w)/g, (_, __, c) => c.toUpperCase())

// The file of a unit: the page of the document, its layout, the loading
// page, or a component (by file name, the name it declares, or the folder
// alias loadComponents gives a nested one: admin/Card.tyx is AdminCard).
async function fileOfUnit(unit, { baseDir, pageFile }) {
  const appDir = path.join(baseDir, 'app')
  if (unit === 'loading') return path.join(appDir, 'loading.tyx')
  // "layout" is the nearest _layout.tyx, "layout.1" the one it is nested
  // in, and so on (renderPageDocument's nested layouts).
  const layoutUnit = /^layout(?:\.(\d+))?$/.exec(unit)
  if (layoutUnit) {
    if (!pageFile) return null
    let skip = Number(layoutUnit[1] ?? 0)
    for (let dir = path.dirname(pageFile); dir.startsWith(appDir); dir = path.dirname(dir)) {
      const file = path.join(dir, '_layout.tyx')
      if ((await exists(file)) && skip-- === 0) return file
      if (dir === appDir) break
    }
    return null
  }
  if (pageFile) {
    const head = await readHead(pageFile)
    if (new RegExp(`^\\s*page\\s+${escapeRe(unit)}\\b`).test(head)) return pageFile
  }
  const files = await walkTyx(appDir)
  const byBase = files.find((f) => path.basename(f, '.tyx') === unit)
  if (byBase) return byBase
  for (const f of files) {
    const head = await readHead(f)
    if (new RegExp(`^\\s*(component|page)\\s+${escapeRe(unit)}\\b`).test(head)) return f
  }
  const componentsDir = path.join(appDir, 'pages', 'components')
  for (const f of files) {
    if (!f.startsWith(componentsDir + path.sep)) continue
    const segments = path.relative(componentsDir, f).split(path.sep)
    const base = path.basename(segments.pop(), '.tyx')
    if (segments.map(pascal).join('') + base === unit) return f
  }
  return null
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

async function exists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

async function readHead(file) {
  try {
    const handle = await fs.open(file)
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(400), 0, 400, 0)
      return buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return ''
  }
}

const LANGUAGES = { '.tyx': 'tyx', '.ts': 'ts', '.tsx': 'ts', '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.vue': 'vue', '.svelte': 'svelte', '.rs': 'rust', '.go': 'go' }

// The lines around `line` of a file (or of `content` when given).
export function codeFrame({ baseDir, file, line, column = 0, content = null }) {
  const lines = content.split('\n')
  const start = Math.max(1, line - CONTEXT)
  const end = Math.min(lines.length, line + CONTEXT)
  const relative = path.relative(baseDir, file)
  return {
    file: relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file,
    abs: file,
    line,
    column,
    start,
    lines: lines.slice(start - 1, end).map((l) => l.slice(0, MAX_LINE_CHARS)),
    language: LANGUAGES[path.extname(file)] ?? 'js',
  }
}

async function frameOfFile({ baseDir, file, line, column, content = null }) {
  let text = content
  if (text == null) {
    try {
      text = await fs.readFile(file, 'utf8')
    } catch {
      return null
    }
  }
  return codeFrame({ baseDir, file, line, column, content: text })
}

// ---- source maps (hosted frontends) ----

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_INDEX = Object.fromEntries([...B64].map((c, i) => [c, i]))

function decodeVlq(segment) {
  const out = []
  let value = 0
  let shift = 0
  for (const ch of segment) {
    const digit = B64_INDEX[ch]
    if (digit === undefined) return out
    value += (digit & 31) << shift
    if (digit & 32) shift += 5
    else {
      out.push(value & 1 ? -(value >>> 1) : value >>> 1)
      value = 0
      shift = 0
    }
  }
  return out
}

// The original position of generated (line, column), both 1-based, in a
// v3 source map: { source, line, column } or null.
export function originalPosition(map, line, column) {
  if (!map || typeof map.mappings !== 'string') return null
  const rows = map.mappings.split(';')
  let source = 0
  let srcLine = 0
  let srcCol = 0
  let best = null
  for (let r = 0; r < rows.length && r < line; r++) {
    let genCol = 0
    for (const segment of rows[r].split(',')) {
      if (!segment) continue
      const f = decodeVlq(segment)
      genCol += f[0]
      if (f.length < 4) continue
      source += f[1]
      srcLine += f[2]
      srcCol += f[3]
      if (r === line - 1 && genCol <= column - 1) best = { source, line: srcLine + 1, column: srcCol + 1 }
    }
  }
  if (!best || !map.sources?.[best.source]) return null
  return { source: map.sources[best.source], content: map.sourcesContent?.[best.source] ?? null, line: best.line, column: best.column }
}

async function locateViteFrame(vite, frame, baseDir) {
  const url = new URL(frame.url, 'http://x')
  if (url.pathname.includes('/node_modules/') || url.pathname.startsWith('/@')) return null
  url.searchParams.delete('t')
  url.searchParams.delete('v')
  const id = url.pathname + (url.search || '')
  const mod = (await vite.moduleGraph.getModuleByUrl(id)) ?? (await vite.moduleGraph.getModuleByUrl(url.pathname))
  const map = mod?.transformResult?.map
  if (!mod?.file) return null
  const original = map ? originalPosition(map, frame.line, frame.column) : null
  if (!original) return frameOfFile({ baseDir, file: mod.file, line: frame.line, column: frame.column })
  let file = original.source.replace(/^file:\/\//, '')
  if (!path.isAbsolute(file)) file = path.resolve(path.dirname(mod.file), file)
  return frameOfFile({ baseDir, file, line: original.line, column: original.column, content: original.content })
}

// ---- the endpoint ----

// `generated(url)`: the text a .tyx frame's URL served ({ text, pageFile }),
// or null. `vite()`: a hosted frontend's Vite dev server, or null.
export function createDevLocator({ baseDir, generated = () => null, vite = () => null }) {
  async function locateOne(frame) {
    if (!frame || typeof frame.url !== 'string' || !(frame.line > 0)) return null
    let pathname
    try {
      pathname = new URL(frame.url, 'http://x').pathname
    } catch {
      return null
    }
    const served = generated(pathname)
    if (served) {
      const marker = markerBefore(served.text, frame.line, frame.column ?? 1)
      if (!marker) return null
      const file = await fileOfUnit(marker.unit, { baseDir, pageFile: served.pageFile })
      if (!file) return null
      const located = await frameOfFile({ baseDir, file, line: marker.line })
      return located && { ...located, unit: marker.unit }
    }
    const server = vite()
    if (server) {
      try {
        return await locateViteFrame(server, frame, baseDir)
      } catch {
        return null
      }
    }
    return null
  }

  return {
    async locate(frames) {
      const list = Array.isArray(frames) ? frames.slice(0, 30) : []
      return Promise.all(list.map((f) => locateOne(f).catch(() => null)))
    },
    // POST /__tylix/locate
    async handle(req, res) {
      let body = req.body
      if (body === undefined || typeof body === 'string' || Buffer.isBuffer(body)) {
        try {
          body = JSON.parse(String(body ?? (await readBody(req))) || '{}')
        } catch {
          body = {}
        }
      }
      const frames = await this.locate(body?.frames)
      res.setHeader('Cache-Control', 'no-store')
      res.json({ frames })
    },
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
