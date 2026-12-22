// Computes the solid form of each icon in src/icons.json and writes
// src/solid.json: { Name: 'path data' }. Run it after adding or changing
// an icon, before `npm run generate`:
//
//   npm install --no-save pathkit-wasm svgo   (Skia's path operations; shorter paths)
//   npm run solid
//
// A closed shape is filled, and what is drawn inside it is cut out of it.
// What is outside, and an icon without a closed shape, stays a line, a
// little bolder. OPEN lists the shapes to fill although their outline has a
// gap (a person's shoulders), KEEP the ones not to fill, FRONT the ones that
// lie in front of another, with a gap around them. DRAW has another outline
// to start from. Shapes are numbered by subpath, from 0.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { parsePath } from '../../pdf/src/graphics/svgPath.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { OPEN, KEEP, FRONT, DRAW } = JSON.parse(fs.readFileSync(path.join(root, 'src/solid-rules.json'), 'utf-8'))

let PathKit, optimize
try {
  const require = createRequire(import.meta.url)
  const wasm = require.resolve('pathkit-wasm/bin/pathkit.wasm')
  ;({ optimize } = await import('svgo'))
  PathKit = await require('pathkit-wasm/bin/pathkit.js')({ wasmBinary: fs.readFileSync(wasm) })
} catch (error) {
  console.error(`This needs: npm install --no-save pathkit-wasm svgo\n${error.message}`)
  process.exit(1)
}

const DETAIL = 1.5 // the lines cut out of a shape, or beside one
const GAP = 1 // around a shape in front of another
const LINE = 2 // an icon that is only lines
const icons = JSON.parse(fs.readFileSync(path.join(root, 'src/icons.json'), 'utf-8'))

function shapeToPath(tag, a) {
  const n = (k) => Number(a[k] ?? 0)
  if (tag === 'path') return a.d
  if (tag === 'line') return `M${n('x1')} ${n('y1')}L${n('x2')} ${n('y2')}`
  if (tag === 'polyline' || tag === 'polygon') return `M${a.points}${tag === 'polygon' ? 'Z' : ''}`
  if (tag === 'circle' || tag === 'ellipse') {
    const rx = n(tag === 'circle' ? 'r' : 'rx')
    const ry = n(tag === 'circle' ? 'r' : 'ry')
    return `M${n('cx') - rx} ${n('cy')}a${rx} ${ry} 0 1 0 ${rx * 2} 0a${rx} ${ry} 0 1 0 ${-rx * 2} 0Z`
  }
  const [x, y, w, h] = [n('x'), n('y'), n('width'), n('height')]
  const r = Math.min(Number(a.rx ?? a.ry ?? 0), w / 2, h / 2)
  if (!r) return `M${x} ${y}h${w}v${h}h${-w}Z`
  const arc = (dx, dy) => `a${r} ${r} 0 0 1 ${dx} ${dy}`
  return `M${x + r} ${y}h${w - 2 * r}${arc(r, r)}v${h - 2 * r}${arc(-r, r)}h${2 * r - w}${arc(-r, -r)}v${2 * r - h}${arc(r, -r)}Z`
}

const VERBS = { M: PathKit.MOVE_VERB, L: PathKit.LINE_VERB, C: PathKit.CUBIC_VERB, Z: PathKit.CLOSE_VERB }

// Subpaths with absolute commands, whether each is closed, and points
// along it.
function subpaths(markup) {
  const out = []
  for (const [, tag, attrs] of markup.matchAll(/<(path|circle|rect|line|polyline|polygon|ellipse)((?: [a-z][a-z0-9-]*='[^']*')+)\/>/g)) {
    const a = Object.fromEntries([...attrs.matchAll(/ ([a-z][a-z0-9-]*)='([^']*)'/g)].map((m) => [m[1], m[2]]))
    let current = null
    for (const [verb, ...at] of parsePath(shapeToPath(tag, a))) {
      const cmd = [VERBS[verb], ...at]
      if (cmd[0] === PathKit.MOVE_VERB) {
        current = { cmds: [], filled: a.fill === 'currentColor' }
        out.push(current)
      } else if (current?.closed) {
        const [x, y] = current.points[0]
        current = { cmds: [[PathKit.MOVE_VERB, x, y]], filled: current.filled }
        out.push(current)
      }
      current.cmds.push(cmd)
      if (cmd[0] === PathKit.CLOSE_VERB) current.closed = true
      current.points ??= [[cmd[1], cmd[2]]]
      sample(current, cmd)
    }
  }
  return out
    .filter((s) => s.cmds.length > 1)
    .map((s) => {
      const [first, last] = [s.points[0], s.points.at(-1)]
      return { ...s, closed: s.closed || (s.points.length > 3 && Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.35), area: Math.abs(area(s.points)) }
    })
}

function sample(s, cmd) {
  const c = cmd.slice(1)
  const [x0, y0] = s.points.at(-1)
  if (cmd[0] === PathKit.LINE_VERB) for (let t = 1; t <= 8; t++) s.points.push([x0 + ((c[0] - x0) * t) / 8, y0 + ((c[1] - y0) * t) / 8])
  if (cmd[0] === PathKit.CUBIC_VERB) {
    for (let i = 1; i <= 10; i++) {
      const t = i / 10
      const k = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3]
      s.points.push([k[0] * x0 + k[1] * c[0] + k[2] * c[2] + k[3] * c[4], k[0] * y0 + k[1] * c[1] + k[2] * c[3] + k[3] * c[5]])
    }
  }
}

const area = (p) => p.reduce((s, [x, y], i) => s + x * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * y, 0) / 2

function inside([x, y], polygon) {
  let hit = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]
    const [xj, yj] = polygon[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit
  }
  return hit
}
const share = (s, of) => s.points.filter((p) => inside(p, of.points)).length / s.points.length

const { UNION, DIFFERENCE } = PathKit.PathOp
const pathOf = (s) => PathKit.FromCmds(s.cmds)
const line = (s, width) => pathOf(s).stroke({ width, cap: PathKit.StrokeCap.ROUND, join: PathKit.StrokeJoin.ROUND }).simplify()
const area2 = (s, width) => {
  const p = pathOf(s)
  if (!s.cmds.some((c) => c[0] === PathKit.CLOSE_VERB)) p.close()
  return p.simplify().op(line(s, width), UNION) && p
}
const all = (paths) => paths.reduce((a, b) => (a.op(b, UNION), a), PathKit.NewPath())

// The path as SVG data. Skia keeps an arc as a conic, which is an SVG arc
// when it is part of a circle.
function data(p) {
  let [x, y] = [0, 0]
  const f = (...v) => v.map((n) => String(Math.round(n * 1000) / 1000)).join(' ')
  return p.toCmds().map(([verb, ...c]) => {
    const from = [x, y]
    if (verb !== PathKit.CLOSE_VERB) [x, y] = verb === PathKit.CONIC_VERB ? c.slice(2, 4) : c.slice(-2)
    if (verb === PathKit.MOVE_VERB) return `M${f(...c)}`
    if (verb === PathKit.LINE_VERB) return `L${f(...c)}`
    if (verb === PathKit.QUAD_VERB) return `Q${f(...c)}`
    if (verb === PathKit.CUBIC_VERB) return `C${f(...c)}`
    if (verb === PathKit.CLOSE_VERB) return 'Z'
    const [x1, y1, x2, y2, w] = c
    const [a, b] = [Math.hypot(x1 - from[0], y1 - from[1]), Math.hypot(x2 - x1, y2 - y1)]
    const turn = (x1 - from[0]) * (y2 - y1) - (y1 - from[1]) * (x2 - x1)
    if (Math.abs(a - b) < 0.02 * Math.max(a, b, 0.1) && w > 0.01 && w < 0.9999) {
      const r = (a * w) / Math.sqrt(1 - w * w)
      return `A${f(r, r)} 0 0 ${turn > 0 ? 1 : 0} ${f(x2, y2)}`
    }
    const k = (4 * w) / (3 * (1 + w)) // the cubic closest to the conic
    const mix = (p0, p1) => p0 + (p1 - p0) * k
    return `C${f(mix(from[0], x1), mix(from[1], y1), mix(x2, x1), mix(y2, y1), x2, y2)}`
  }).join('')
}

export function solid(name, markup) {
  const parts = subpaths(DRAW[name] ?? markup)
  const fillable = (s, i) => (s.closed ? !(KEEP[name] ?? []).includes(i) : (OPEN[name] ?? []).includes(i))
  const closed = parts.filter(fillable)
  const outer = closed.filter((s) => !closed.some((o) => o !== s && o.area > s.area && share(s, o) > 0.85))
  if (!outer.length) return data(all(parts.map((s) => line(s, LINE))))
  const front = (FRONT[name] ?? []).map((i) => parts[i])
  const body = all(outer.filter((s) => !front.includes(s)).map((s) => area2(s, DETAIL)))
  for (const s of front) {
    body.op(area2(s, DETAIL + 2 * GAP), DIFFERENCE)
    body.op(area2(s, DETAIL), UNION)
  }
  const rest = parts.filter((s) => !outer.includes(s) && !front.includes(s))
  // A line along the edge of a shape (the ground under a house) is not in it.
  const within = (s) => s.points.filter((p) => outer.some((o) => inside(p, o.points) && Math.min(...o.points.map((q) => Math.hypot(p[0] - q[0], p[1] - q[1]))) > 0.6)).length / s.points.length
  const details = all(rest.filter((s) => within(s) > 0.15).map((s) => line(s, DETAIL)))
  const beside = details.copy()
  beside.op(body, DIFFERENCE)
  body.op(details, DIFFERENCE)
  body.op(beside, UNION)
  body.op(all(rest.filter((s) => within(s) <= 0.15).map((s) => line(s, DETAIL))), UNION)
  return data(body)
}

const shorter = (d) =>
  optimize(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill-rule="evenodd" d="${d}"/></svg>`, {
    multipass: true,
    plugins: [{ name: 'convertPathData', params: { floatPrecision: 2, makeArcs: { threshold: 6, tolerance: 1 } } }],
  }).data.match(/ d="([^"]*)"/)[1]

const out = Object.fromEntries(Object.keys(icons).sort().map((name) => [name, shorter(solid(name, icons[name]))]))
fs.writeFileSync(path.join(root, 'src/solid.json'), JSON.stringify(out, null, 2) + '\n')
console.log(`Wrote src/solid.json: ${Object.keys(out).length} icons, ${Math.round(JSON.stringify(out).length / 1024)} KB`)
