// Draws one frame of the comparison video on a 1920x1080 canvas: draw(t)
// is a pure function of the time t in seconds, so render.mjs can step
// through frames one by one. DATA (results.json) is set before this runs.
/* global DATA */
const W = 1920
const H = 1080
const canvas = document.getElementById('c')
const ctx = canvas.getContext('2d')

const C = {
  bg: '#0A0C13',
  panel: '#121624',
  line: '#232838',
  ink: '#ECEBF1',
  muted: '#8B90A5',
  brand: '#3D6DFF',
  good: '#3DDC97',
}
const SANS = '"Noto Sans", sans-serif'
const MONO = '"JetBrains Mono", monospace'

// Color says which framework, the tag says which language: three hues that
// stay apart for color-blind viewers, instead of seven that don't.
const FRAMEWORKS = {
  tylix: { name: 'Tylix', color: '#3D6DFF' },
  laravel: { name: 'Laravel', color: '#E8553F' },
  adonis: { name: 'AdonisJS', color: '#199E70' },
}
const server = (framework, tag) => ({ ...FRAMEWORKS[framework], framework, tag, tylix: framework === 'tylix' })
const SERVERS = {
  'tylix-rust': server('tylix', 'Rust'),
  'tylix-go': server('tylix', 'Go'),
  'tylix-node': server('tylix', 'Node'),
  'laravel-rust': server('laravel', 'Rust'),
  'laravel-go': server('laravel', 'Go'),
  'laravel-php': server('laravel', 'PHP'),
  adonis: server('adonis', 'Node'),
}
const ORDER = Object.keys(SERVERS)
const nameOf = (k) => `${SERVERS[k].name} ${SERVERS[k].tag}`

const result = (server, scenario) => DATA.results.find((r) => r.server === server && r.scenario === scenario)
const rps = (server, scenario) => result(server, scenario)?.rps ?? 0
const x = (a, b) => {
  const v = a / b
  return v >= 10 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1)
}

const SCENARIOS = [
  {
    id: 'json',
    short: 'JSON route',
    title: 'A JSON route',
    request: 'GET /api/conformance/small  →  {"ok":true}',
    note: () =>
      `Tylix is ${x(rps('tylix-rust', 'json'), rps('laravel-rust', 'json'))}× Laravel in Rust and ${x(rps('tylix-go', 'json'), rps('laravel-go', 'json'))}× in Go, and ${x(rps('tylix-node', 'json'), rps('adonis', 'json'))}× AdonisJS on Node`,
  },
  {
    id: 'css',
    short: 'Stylesheet, 32 KB',
    title: 'A 32 KB stylesheet',
    request: 'GET /app.css',
    note: () => "Laravel PHP's files never reach PHP: Apache, written in C, serves them, faster than Tylix Node does",
  },
  {
    id: 'css-br',
    short: '…as a browser asks',
    title: 'The same stylesheet, as a browser asks for it',
    request: 'GET /app.css   Accept-Encoding: gzip, deflate, br',
    note: () => 'Tylix sends 2.7 KB, compressed once and kept · Apache compresses every time · the others send all 32 KB',
  },
  {
    id: 'css-304',
    short: '…a repeat visit (304)',
    title: 'A repeat visit: is my copy still good?',
    request: 'GET /app.css   If-None-Match: "…"   →   304 Not Modified',
    note: () => 'No body to send: this is pure overhead. Tylix Node trails Apache and both compiled Laravels here',
  },
  {
    id: 'photo',
    short: 'Photo, 512 KB',
    title: 'A 512 KB photo',
    request: 'GET /photo.jpg',
    note: () => `Big files favour Apache's sendfile: ${Math.round((rps('laravel-php', 'photo') / rps('tylix-rust', 'photo') - 1) * 100)}% ahead of Tylix Rust`,
  },
  {
    id: 'range',
    short: '1 MB of a video',
    title: 'Seeking in a video: 1 MB of 8 MB',
    request: 'GET /video.mp4   Range: bytes=0-1048575   →   206',
    note: () => `Apache leads: ${x(rps('laravel-php', 'range'), rps('tylix-rust', 'range'))}× Tylix Rust. Tylix Go and Laravel Go tie. Big media belongs on a CDN either way`,
  },
]

// ---- Timeline ----------------------------------------------------------------

const TIMELINE = [
  { d: 5.5, draw: intro, footer: false },
  ...SCENARIOS.map((s) => ({ d: 9, draw: (t, d) => race(t, d, s) })),
  { d: 9, draw: headToHead },
  { d: 7.5, draw: latency },
  { d: 9, draw: features },
  { d: 7, draw: memory },
  { d: 10, draw: everyNumber },
  { d: 9, draw: outro, footer: false },
]
export const DURATION = TIMELINE.reduce((sum, s) => sum + s.d, 0)

// ---- Helpers -----------------------------------------------------------------

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v))
const ease = (v) => {
  v = clamp(v)
  return v < 0.5 ? 4 * v * v * v : 1 - (-2 * v + 2) ** 3 / 2
}
const easeOut = (v) => 1 - (1 - clamp(v)) ** 3
// 0 → 1 between a and b
const span = (t, a, b) => clamp((t - a) / (b - a))
// Fade in over the first `inn` seconds, out over the last `out` of [0, d].
const fade = (t, d, inn = 0.5, out = 0.45) => Math.min(span(t, 0, inn), 1 - span(t, d - out, d))

function text(str, px, py, { size = 32, weight = 400, color = C.ink, font = SANS, align = 'left', alpha = 1, baseline = 'alphabetic' } = {}) {
  ctx.save()
  ctx.globalAlpha *= alpha
  ctx.font = `${weight} ${size}px ${font}`
  ctx.fillStyle = color
  ctx.textAlign = align
  ctx.textBaseline = baseline
  ctx.fillText(str, px, py)
  ctx.restore()
}

function roundRect(px, py, w, h, r, fill) {
  ctx.beginPath()
  ctx.roundRect(px, py, Math.max(w, 0), h, Math.min(r, Math.max(w, 0) / 2, h / 2))
  ctx.fillStyle = fill
  ctx.fill()
}

// A bar from the baseline: square where it starts, rounded where it ends.
function bar(px, py, w, h, color, alpha = 1) {
  ctx.save()
  ctx.globalAlpha *= alpha
  ctx.beginPath()
  const r = Math.min(8, Math.max(w, 0) / 2)
  ctx.roundRect(px, py, Math.max(w, 0), h, [0, r, r, 0])
  ctx.fillStyle = color
  ctx.fill()
  ctx.restore()
}

function widthOf(str, size, weight = 400, font = SANS) {
  ctx.save()
  ctx.font = `${weight} ${size}px ${font}`
  const w = ctx.measureText(str).width
  ctx.restore()
  return w
}

// "■ Tylix [Rust]": the framework's color, its name, the language as a tag.
function serverLabel(k, px, middle, { size = 32, alpha = 1 } = {}) {
  const s = SERVERS[k]
  ctx.save()
  ctx.globalAlpha *= alpha
  roundRect(px, middle - 9, 18, 18, 5, s.color)
  ctx.restore()
  text(s.name, px + 34, middle + 1, { size, weight: 700, alpha, baseline: 'middle' })
  const at = px + 34 + widthOf(s.name, size, 700) + 14
  const tagSize = Math.round(size * 0.66)
  const w = widthOf(s.tag, tagSize, 600, MONO) + 20
  ctx.save()
  ctx.globalAlpha *= alpha
  roundRect(at, middle - tagSize * 0.85, w, tagSize * 1.7, 8, 'rgba(255,255,255,0.10)')
  ctx.restore()
  text(s.tag, at + 10, middle + 1, { size: tagSize, weight: 600, font: MONO, alpha, baseline: 'middle' })
}

function heading(title, sub, a, mono = false) {
  text(title, 120, 140, { size: 62, weight: 800, alpha: a })
  text(sub, 120, 196, { size: 28, font: mono ? MONO : SANS, color: C.muted, alpha: a })
}

function note(str, alpha) {
  roundRect(120, H - 178, W - 240, 72, 16, `rgba(61,109,255,${0.13 * alpha})`)
  text(str, 150, H - 141, { size: 29, weight: 600, alpha, baseline: 'middle' })
}

const logo = new Path2D(
  'M0 96 74 22Q96 0 120 0H552L482 77Q462 96 436 96Z M34 366 148 151Q160 127 190 127H290L163 366Z M218 339 294 192Q304 171 334 171H442L378 264Q368 277 353 283Z',
)
function drawLogo(px, py, height, alpha = 1) {
  ctx.save()
  ctx.globalAlpha *= alpha
  ctx.translate(px, py)
  const s = height / 366
  ctx.scale(s, s)
  ctx.fillStyle = C.brand
  ctx.fill(logo)
  ctx.restore()
}

function background(t) {
  ctx.fillStyle = C.bg
  ctx.fillRect(0, 0, W, H)
  // A slow glow drifting behind everything.
  const gx = W * (0.25 + 0.5 * (0.5 + 0.5 * Math.sin(t / 9)))
  const g = ctx.createRadialGradient(gx, -100, 0, gx, -100, 1100)
  g.addColorStop(0, 'rgba(53, 99, 255, 0.16)')
  g.addColorStop(1, 'rgba(53, 99, 255, 0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, W, H)
}

function footer(alpha) {
  drawLogo(80, H - 74, 26, alpha * 0.9)
  text(`Tylix ${DATA.tylix} · one CPU core per server · median of ${DATA.rounds} rounds of ${DATA.duration} s`, 132, H - 52, { size: 22, color: C.muted, alpha })
}

// ---- Scenes ------------------------------------------------------------------

function intro(t, d) {
  const a = fade(t, d, 0.6, 0.5)
  const rise = 40 * (1 - easeOut(span(t, 0, 1.2)))
  drawLogo(W / 2 - 150, 190 + rise, 200, a)
  text('Tylix vs Laravel vs AdonisJS', W / 2, 530 + rise, { size: 92, weight: 800, align: 'center', alpha: a })
  text('In Rust, Go, Node and PHP: files from public/ and a JSON route, measured', W / 2, 606 + rise, { size: 38, color: C.muted, align: 'center', alpha: a })
  const groups = Object.keys(FRAMEWORKS).map((f) => ({ ...FRAMEWORKS[f], tags: ORDER.filter((k) => SERVERS[k].framework === f).map((k) => SERVERS[k].tag) }))
  const cardW = 440
  const x0 = W / 2 - (groups.length * cardW + (groups.length - 1) * 30) / 2
  groups.forEach((g, i) => {
    const b = a * easeOut(span(t, 0.9 + i * 0.18, 1.6 + i * 0.18))
    const cx = x0 + i * (cardW + 30)
    ctx.save()
    ctx.globalAlpha = b
    roundRect(cx, 700, cardW, 150, 20, C.panel)
    roundRect(cx + 32, 738, 22, 22, 6, g.color)
    let tx = cx + 32
    for (const tag of g.tags) {
      const w = widthOf(tag, 26, 600, MONO) + 32
      roundRect(tx, 784, w, 44, 10, 'rgba(255,255,255,0.10)')
      text(tag, tx + 16, 807, { size: 26, weight: 600, font: MONO, baseline: 'middle' })
      tx += w + 12
    }
    ctx.restore()
    text(g.name, cx + 70, 750, { size: 36, weight: 700, alpha: b, baseline: 'middle' })
  })
  text('Requests per second on one CPU core · higher is better', W / 2, 930, { size: 28, color: C.muted, align: 'center', alpha: a * span(t, 1.6, 2.2) })
}

function race(t, d, scenario) {
  const a = fade(t, d)
  heading(scenario.title, scenario.request, a, true)

  // A 10-second run played in 4.4 seconds: each bar is the requests
  // served so far, at the measured rate.
  const RUN = 4.4
  const start = 0.8
  const p = span(t, start, start + RUN)
  const simulated = p * DATA.duration
  const rows = ORDER.map((k) => ({ k, r: rps(k, scenario.id) })).sort((m, n) => n.r - m.r)
  const best = rows[0].r * DATA.duration

  text(`${simulated.toFixed(1)} s`, W - 120, 140, { size: 54, weight: 700, font: MONO, align: 'right', color: p < 1 ? C.ink : C.muted, alpha: a })
  text(`of a ${DATA.duration} s run`, W - 120, 190, { size: 24, color: C.muted, align: 'right', alpha: a })

  const top = 246
  const rowH = 90
  const barH = 46
  const barX = 470
  const barMax = W - barX - 350
  rows.forEach(({ k, r }, i) => {
    const y = top + i * rowH
    const middle = y + rowH / 2
    const ra = a * easeOut(span(t, 0.15 + i * 0.06, 0.7 + i * 0.06))
    serverLabel(k, 120, middle, { alpha: ra })
    const served = r * simulated
    const w = (served / best) * barMax
    bar(barX, middle - barH / 2, w, barH, SERVERS[k].color, ra)
    // Requests so far, then req/s once the run ends.
    const done = span(t, start + RUN, start + RUN + 0.4)
    text(`${Math.round(served).toLocaleString('en-US')} requests`, barX + w + 20, middle + 1, { size: 26, font: MONO, color: C.muted, alpha: ra * (1 - done), baseline: 'middle' })
    const n = r.toLocaleString('en-US')
    text(n, barX + w + 20, middle + 1, { size: 34, weight: 700, font: MONO, alpha: ra * done, baseline: 'middle' })
    text('req/s', barX + w + 32 + widthOf(n, 34, 700, MONO), middle + 3, { size: 22, color: C.muted, alpha: ra * done, baseline: 'middle' })
  })
  ctx.fillStyle = `rgba(255,255,255,${0.16 * a})`
  ctx.fillRect(barX - 2, top + 10, 2, rows.length * rowH - 20)
  note(scenario.note(), a * span(t, start + RUN + 0.3, start + RUN + 0.9))
}

// The same language on both sides.
function headToHead(t, d) {
  const a = fade(t, d)
  heading('Same language, side by side', 'Requests per second · the same language on both sides, two of the six tests', a)
  const pairs = [
    ['Rust', 'tylix-rust', 'laravel-rust'],
    ['Go', 'tylix-go', 'laravel-go'],
    ['Node', 'tylix-node', 'adonis'],
  ]
  const panels = [
    { id: 'json', title: 'JSON route' },
    { id: 'css-br', title: '32 KB stylesheet, as a browser asks' },
  ]
  const panelW = (W - 240 - 60) / 2
  panels.forEach((panel, j) => {
    const px = 120 + j * (panelW + 60)
    const pa = a * easeOut(span(t, 0.2 + j * 0.5, 0.9 + j * 0.5))
    ctx.save()
    ctx.globalAlpha = pa
    roundRect(px, 240, panelW, 640, 20, C.panel)
    ctx.restore()
    text(panel.title, px + 36, 294, { size: 30, weight: 700, alpha: pa })
    const max = Math.max(...pairs.flatMap(([, m, n]) => [rps(m, panel.id), rps(n, panel.id)]))
    pairs.forEach(([language, m, n], i) => {
      const y = 330 + i * 182
      const grow = easeOut(span(t, 0.9 + j * 0.5 + i * 0.25, 2 + j * 0.5 + i * 0.25))
      const lead = rps(m, panel.id) >= rps(n, panel.id) ? [m, n] : [n, m]
      text(language, px + 36, y + 30, { size: 26, weight: 600, font: MONO, color: C.muted, alpha: pa })
      const ratio = `${SERVERS[lead[0]].name} ${x(rps(lead[0], panel.id), rps(lead[1], panel.id))}×`
      text(ratio, px + panelW - 36, y + 30, { size: 28, weight: 700, align: 'right', alpha: pa * grow })
      ;[m, n].forEach((k, l) => {
        const by = y + 48 + l * 50
        const w = (rps(k, panel.id) / max) * (panelW - 340) * grow
        text(SERVERS[k].name, px + 36, by + 22, { size: 25, weight: 600, alpha: pa, baseline: 'middle' })
        bar(px + 176, by, w, 42, SERVERS[k].color, pa)
        text(Math.round(rps(k, panel.id) * grow).toLocaleString('en-US'), px + 176 + w + 16, by + 23, { size: 27, weight: 700, font: MONO, alpha: pa, baseline: 'middle' })
      })
    })
  })
}

function latency(t, d) {
  const a = fade(t, d)
  heading('The slowest 1 in 100', 'p99 response time of the JSON route under 50 connections · lower is better', a)
  bars(t, a, ORDER.map((k) => ({ k, v: result(k, 'json')?.p99 ?? 0 })), (v) => (v < 100 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`))
}

function memory(t, d) {
  const a = fade(t, d)
  heading('Memory after the runs', 'Resident memory of each server, workers included · lower is better', a)
  bars(t, a, ORDER.map((k) => ({ k, v: DATA.info[k].memoryMb })), (v) => `${Math.round(v)} MB`)
}

// Smallest first: these are the scenes where less is better.
function bars(t, a, rows, format) {
  rows = [...rows].sort((m, n) => m.v - n.v)
  const max = Math.max(...rows.map((r) => r.v))
  const barX = 470
  const barMax = W - barX - 330
  rows.forEach(({ k, v }, i) => {
    const middle = 300 + i * 96
    const g = easeOut(span(t, 0.4 + i * 0.1, 1.7 + i * 0.1))
    serverLabel(k, 120, middle, { alpha: a * easeOut(span(t, 0.1 + i * 0.06, 0.6 + i * 0.06)) })
    const w = (v / max) * barMax * g
    bar(barX, middle - 25, w, 50, SERVERS[k].color, a)
    text(format(v * g), barX + w + 20, middle + 1, { size: 34, weight: 700, font: MONO, alpha: a, baseline: 'middle' })
  })
  ctx.fillStyle = `rgba(255,255,255,${0.16 * a})`
  ctx.fillRect(barX - 2, 264, 2, rows.length * 96 - 24)
}

function features(t, d) {
  const a = fade(t, d)
  heading('What each server does with a file', 'As set up by its own documentation, asked the way a browser asks', a)
  const cols = [
    { label: '304 Not\nModified', get: (f) => f.notModified },
    { label: '304 when\ncompressed', get: (f) => Boolean(f.compression) && f.notModifiedCompressed },
    { label: 'Range\n(video seek)', get: (f) => f.range },
    { label: 'Compressed', get: (f) => Boolean(f.compression) },
    { label: 'ETag from the\ncontents', get: (f) => Boolean(f.etag) && !/-/.test(f.etag) },
    { label: 'Cache-Control\nto cache it', get: (f) => Boolean(f.cacheControl) && !/max-age=0\b/.test(f.cacheControl) },
  ]
  const x0 = 500
  const cw = 222
  cols.forEach((c, j) => {
    c.label.split('\n').forEach((line, li) => text(line, x0 + j * cw + cw / 2, 262 + li * 30, { size: 24, weight: 600, color: C.muted, align: 'center', alpha: a }))
  })
  ORDER.forEach((k, i) => {
    const f = DATA.info[k]
    const y = 356 + i * 84
    roundRect(100, y - 38, W - 200, 76, 14, `rgba(255,255,255,${(i % 2 ? 0.02 : 0.045) * a})`)
    serverLabel(k, 130, y, { size: 30, alpha: a })
    cols.forEach((c, j) => {
      const on = easeOut(span(t, 0.7 + j * 0.35 + i * 0.05, 1.1 + j * 0.35 + i * 0.05))
      const ok = c.get(f)
      const cx = x0 + j * cw + cw / 2
      ctx.save()
      ctx.globalAlpha = a * on
      ctx.beginPath()
      ctx.arc(cx, y, 25 * (0.6 + 0.4 * on), 0, Math.PI * 2)
      ctx.fillStyle = ok ? 'rgba(61,220,151,0.16)' : 'rgba(255,255,255,0.05)'
      ctx.fill()
      ctx.lineWidth = 5
      ctx.lineCap = 'round'
      ctx.strokeStyle = ok ? C.good : C.muted
      ctx.beginPath()
      if (ok) {
        ctx.moveTo(cx - 11, y)
        ctx.lineTo(cx - 3, y + 9)
        ctx.lineTo(cx + 12, y - 9)
      } else {
        ctx.moveTo(cx - 9, y)
        ctx.lineTo(cx + 9, y)
      }
      ctx.stroke()
      ctx.restore()
    })
  })
}

// Every median in one table, the best of each row marked.
function everyNumber(t, d) {
  const a = fade(t, d)
  heading('All the numbers', 'Requests per second · the fastest in each row is marked', a)
  const x0 = 470
  const cw = (W - 120 - x0) / ORDER.length
  const right = (j) => x0 + (j + 1) * cw - 18
  ORDER.forEach((k, j) => {
    const s = SERVERS[k]
    ctx.save()
    ctx.globalAlpha = a
    roundRect(x0 + j * cw + 8, 250, cw - 16, 6, 3, s.color)
    ctx.restore()
    text(s.name, right(j), 294, { size: 26, weight: 700, align: 'right', alpha: a })
    text(s.tag, right(j), 326, { size: 22, weight: 600, font: MONO, color: C.muted, align: 'right', alpha: a })
  })
  SCENARIOS.forEach((s, i) => {
    const y = 396 + i * 92
    const ra = a * easeOut(span(t, 0.4 + i * 0.15, 0.9 + i * 0.15))
    roundRect(100, y - 38, W - 200, 76, 14, `rgba(255,255,255,${(i % 2 ? 0.02 : 0.045) * ra})`)
    text(s.short, 130, y + 1, { size: 27, weight: 600, alpha: ra, baseline: 'middle' })
    const best = Math.max(...ORDER.map((k) => rps(k, s.id)))
    ORDER.forEach((k, j) => {
      const v = rps(k, s.id)
      const first = v === best
      if (first) roundRect(x0 + j * cw + 8, y - 28, cw - 16, 56, 10, `rgba(61,220,151,${0.18 * ra})`)
      text(v ? v.toLocaleString('en-US') : '–', right(j), y + 1, { size: 29, weight: first ? 700 : 400, font: MONO, align: 'right', alpha: ra, baseline: 'middle' })
    })
  })
}

function outro(t) {
  // The last card stays up: the video ends on it.
  const a = span(t, 0, 0.6)
  drawLogo(120, 110, 80, a)
  text('How it was measured', 260, 168, { size: 54, weight: 800, alpha: a })
  const lines = [
    'Each server pinned to one CPU core, its hyperthread left idle; load from the other core',
    `HTTP/1.1, ${DATA.connections} keep-alive connections, ${DATA.duration} s per scenario, median of ${DATA.rounds} interleaved rounds`,
    'Production builds, no debug, no access logs, no database in any route',
    ...DATA.setups,
    `${DATA.machine} · ${String(DATA.date).slice(0, 10)}`,
  ]
  lines.forEach((l, i) => {
    const b = a * easeOut(span(t, 0.3 + i * 0.1, 0.8 + i * 0.1))
    ctx.save()
    ctx.globalAlpha = b
    roundRect(130, 258 + i * 70, 10, 10, 5, C.brand)
    ctx.restore()
    text(l, 166, 272 + i * 70, { size: 28, alpha: b })
  })
  text('Reproduce it: node bench/frameworks/setup.mjs && node bench/frameworks/run.mjs', 120, H - 70, { size: 26, font: MONO, color: C.muted, alpha: a * span(t, 1.4, 2) })
}

export function draw(t) {
  background(t)
  let at = t
  for (const [i, scene] of TIMELINE.entries()) {
    const last = i === TIMELINE.length - 1
    if (at < scene.d || last) {
      scene.draw(Math.min(at, scene.d), scene.d)
      if (scene.footer !== false) footer(fade(at, scene.d))
      return
    }
    at -= scene.d
  }
}
