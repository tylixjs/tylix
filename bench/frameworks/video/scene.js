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
  faint: '#4A5068',
  brand: '#3563FF',
  good: '#3DDC97',
  bad: '#FF5C5C',
}
const SANS = '"Noto Sans", sans-serif'
const MONO = '"JetBrains Mono", monospace'

const SERVERS = {
  'tylix-rust': { label: 'Tylix · Rust', color: '#3563FF', tylix: true },
  'tylix-go': { label: 'Tylix · Go', color: '#22A6F2', tylix: true },
  'tylix-node': { label: 'Tylix · Node', color: '#8EA9FF', tylix: true },
  adonis: { label: 'AdonisJS 6', color: '#A98BFA', tylix: false },
  laravel: { label: 'Laravel 12', color: '#FF5A4E', tylix: false },
}
const ORDER = Object.keys(SERVERS)

const rps = (server, scenario) => DATA.results.find((r) => r.server === server && r.scenario === scenario)?.rps ?? 0
const x = (a, b) => {
  const v = a / b
  return v >= 10 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1)
}

const SCENARIOS = [
  {
    id: 'json',
    title: 'A JSON route',
    request: 'GET /api/conformance/small  →  {"ok":true}',
    note: () =>
      `Tylix Node: ${x(rps('tylix-node', 'json'), rps('adonis', 'json'))}× AdonisJS (both on Node)   ·   Tylix Rust: ${x(rps('tylix-rust', 'json'), rps('laravel', 'json'))}× Laravel on PHP-FPM`,
  },
  {
    id: 'css',
    title: 'A 32 KB stylesheet',
    request: 'GET /app.css',
    note: () => "Laravel's files never reach PHP: Apache (written in C) serves them",
  },
  {
    id: 'css-br',
    title: 'The same stylesheet, as a browser asks for it',
    request: 'GET /app.css   Accept-Encoding: gzip, deflate, br',
    note: () => 'Tylix compresses once and keeps it · Apache compresses on every request · AdonisJS sends all 32 KB',
  },
  {
    id: 'css-304',
    title: 'A repeat visit: is my copy still good?',
    request: 'GET /app.css   If-None-Match: "…"   →   304 Not Modified',
    note: () => 'No body at all: this is pure framework overhead',
  },
  {
    id: 'photo',
    title: 'A 512 KB photo',
    request: 'GET /photo.jpg',
    note: () => `Big files favour Apache's sendfile · Tylix Rust is within ${Math.round((1 - rps('tylix-rust', 'photo') / rps('laravel', 'photo')) * 100)}%`,
  },
  {
    id: 'range',
    title: 'Seeking in a video: 1 MB of 8 MB',
    request: 'GET /video.mp4   Range: bytes=0-1048575   →   206',
    note: () => `Apache leads here: ${x(rps('laravel', 'range'), rps('tylix-rust', 'range'))}× Tylix Rust. Big media belongs on a CDN either way`,
  },
]

// ---- Timeline ----------------------------------------------------------------

const INTRO = 5
const SCENE = 9.5
const FEATURES = 8
const MEMORY = 6
const OUTRO = 7
export const DURATION = INTRO + SCENARIOS.length * SCENE + FEATURES + MEMORY + OUTRO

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
  text('Tylix 3 · one CPU core per server · median of 3 rounds of 10 s', 132, H - 52, { size: 22, color: C.muted, alpha })
}

// ---- Scenes ------------------------------------------------------------------

function intro(t) {
  const a = fade(t, INTRO, 0.6, 0.5)
  const rise = 40 * (1 - easeOut(span(t, 0, 1.2)))
  drawLogo(W / 2 - 165, 230 + rise, 220, a)
  text('Tylix 3 vs Laravel vs AdonisJS', W / 2, 590 + rise, { size: 84, weight: 800, align: 'center', alpha: a })
  text('Static files and a JSON route, measured', W / 2, 670 + rise, { size: 40, color: C.muted, align: 'center', alpha: a })
  const b = a * span(t, 1.2, 2)
  const chips = ORDER.map((k) => SERVERS[k])
  let cx = W / 2 - (chips.length * 250 + (chips.length - 1) * 20) / 2
  for (const chip of chips) {
    ctx.save()
    ctx.globalAlpha = b
    roundRect(cx, 760, 250, 64, 32, 'rgba(255,255,255,0.05)')
    roundRect(cx + 22, 784, 16, 16, 8, chip.color)
    ctx.restore()
    text(chip.label, cx + 52, 801, { size: 26, weight: 600, alpha: b })
    cx += 270
  }
  text('Requests per second · one CPU core each · higher is better', W / 2, 900, { size: 28, color: C.muted, align: 'center', alpha: b })
}

function race(t, scenario) {
  const a = fade(t, SCENE)
  text(scenario.title, 120, 150, { size: 64, weight: 800, alpha: a })
  text(scenario.request, 120, 210, { size: 28, font: MONO, color: C.muted, alpha: a })

  // A 10-second run played in 4.6 seconds: each bar is the requests
  // served so far.
  const RUN = 4.6
  const start = 0.9
  const p = span(t, start, start + RUN)
  const simulated = p * 10
  const rows = ORDER.map((k) => ({ k, r: rps(k, scenario.id) })).sort((m, n) => n.r - m.r)
  const best = rows[0].r * 10

  text(`${simulated.toFixed(1)} s`, W - 120, 150, { size: 56, weight: 700, font: MONO, align: 'right', color: p < 1 ? C.ink : C.muted, alpha: a })
  text('of a 10 s run', W - 120, 200, { size: 24, color: C.muted, align: 'right', alpha: a })

  const top = 290
  const rowH = 118
  const labelW = 330
  const barX = 120 + labelW
  const barMax = W - barX - 380
  rows.forEach(({ k, r }, i) => {
    const s = SERVERS[k]
    const y = top + i * rowH
    const enter = easeOut(span(t, 0.2 + i * 0.08, 0.8 + i * 0.08))
    const ra = a * enter
    text(s.label, 120, y + 46, { size: 34, weight: s.tylix ? 700 : 600, alpha: ra })
    roundRect(barX, y + 10, barMax, 56, 12, `rgba(255,255,255,${0.04 * ra})`)
    const served = r * simulated
    const w = (served / best) * barMax
    ctx.save()
    ctx.globalAlpha = ra
    const grad = ctx.createLinearGradient(barX, 0, barX + barMax, 0)
    grad.addColorStop(0, s.color)
    grad.addColorStop(1, s.color + 'CC')
    roundRect(barX, y + 10, w, 56, 12, grad)
    if (i === 0 && p >= 1) {
      ctx.shadowColor = s.color
      ctx.shadowBlur = 30 * span(t, start + RUN, start + RUN + 0.5)
      roundRect(barX, y + 10, w, 56, 12, grad)
    }
    ctx.restore()
    // Requests so far, then req/s once the run ends.
    const done = span(t, start + RUN, start + RUN + 0.4)
    text(`${Math.round(served).toLocaleString('en-US')} requests`, barX + Math.max(w, 0) + 22, y + 48, {
      size: 28,
      font: MONO,
      color: C.muted,
      alpha: ra * (1 - done),
    })
    text(`${r.toLocaleString('en-US')}`, barX + Math.max(w, 0) + 22, y + 50, { size: 38, weight: 700, font: MONO, alpha: ra * done })
    ctx.save()
    ctx.font = `700 38px ${MONO}`
    const nw = ctx.measureText(r.toLocaleString('en-US')).width
    ctx.restore()
    text('req/s', barX + Math.max(w, 0) + 34 + nw, y + 50, { size: 24, color: C.muted, alpha: ra * done })
  })

  const n = span(t, start + RUN + 0.3, start + RUN + 0.9)
  roundRect(120, H - 190, W - 240, 76, 16, `rgba(53,99,255,${0.12 * n * a})`)
  text(scenario.note(), 150, H - 140, { size: 30, weight: 600, alpha: n * a })
}

function features(t) {
  const a = fade(t, FEATURES)
  text('What each server does with a file', 120, 150, { size: 64, weight: 800, alpha: a })
  text('Asked once, the way a browser does', 120, 210, { size: 28, color: C.muted, alpha: a })
  const cols = [
    { label: '304 Not\nModified', get: (f) => f.notModified },
    { label: '304 when\ncompressed', get: (f) => f.notModifiedCompressed },
    { label: 'Range\n(video seek)', get: (f) => f.range },
    { label: 'Compressed', get: (f) => Boolean(f.compression) },
    { label: 'ETag from the\ncontents', get: (f) => Boolean(f.etag) && !/-/.test(f.etag) },
    { label: 'Cache-Control\nto cache it', get: (f) => Boolean(f.cacheControl) && !/max-age=0\b/.test(f.cacheControl) },
  ]
  const x0 = 520
  const cw = 220
  cols.forEach((c, j) => {
    c.label.split('\n').forEach((line, li) => text(line, x0 + j * cw + cw / 2, 300 + li * 32, { size: 24, weight: 600, color: C.muted, align: 'center', alpha: a }))
  })
  ORDER.forEach((k, i) => {
    const s = SERVERS[k]
    const f = DATA.info[k]
    const y = 420 + i * 108
    roundRect(100, y - 52, W - 200, 92, 16, `rgba(255,255,255,${(i % 2 ? 0.02 : 0.045) * a})`)
    ctx.save()
    ctx.globalAlpha = a
    roundRect(130, y - 16, 18, 18, 9, s.color)
    ctx.restore()
    text(s.label, 166, y + 2, { size: 32, weight: 700, alpha: a })
    cols.forEach((c, j) => {
      const on = easeOut(span(t, 0.8 + j * 0.35 + i * 0.05, 1.2 + j * 0.35 + i * 0.05))
      const ok = c.get(f)
      const cx = x0 + j * cw + cw / 2
      ctx.save()
      ctx.globalAlpha = a * on
      ctx.beginPath()
      ctx.arc(cx, y - 8, 26 * (0.6 + 0.4 * on), 0, Math.PI * 2)
      ctx.fillStyle = ok ? 'rgba(61,220,151,0.16)' : 'rgba(255,92,92,0.14)'
      ctx.fill()
      ctx.lineWidth = 5
      ctx.lineCap = 'round'
      ctx.strokeStyle = ok ? C.good : C.bad
      ctx.beginPath()
      if (ok) {
        ctx.moveTo(cx - 11, y - 8)
        ctx.lineTo(cx - 3, y + 1)
        ctx.lineTo(cx + 12, y - 17)
      } else {
        ctx.moveTo(cx - 9, y - 17)
        ctx.lineTo(cx + 9, y + 1)
        ctx.moveTo(cx + 9, y - 17)
        ctx.lineTo(cx - 9, y + 1)
      }
      ctx.stroke()
      ctx.restore()
    })
  })
  const n = span(t, 4, 4.6)
  text('Tylix gives the same ETag on Node, Rust and Go: after a deploy, a cached file is still a 304.', 120, H - 120, { size: 28, weight: 600, alpha: a * n })
}

function memory(t) {
  const a = fade(t, MEMORY)
  text('Memory after the runs', 120, 150, { size: 64, weight: 800, alpha: a })
  text('Resident memory of each server, workers included · lower is better', 120, 210, { size: 28, color: C.muted, alpha: a })
  const rows = ORDER.map((k) => ({ k, mb: DATA.info[k].memoryMb })).sort((m, n) => m.mb - n.mb)
  const max = Math.max(...rows.map((r) => r.mb))
  const barX = 450
  const barMax = W - barX - 300
  rows.forEach(({ k, mb }, i) => {
    const s = SERVERS[k]
    const y = 290 + i * 118
    const g = easeOut(span(t, 0.5 + i * 0.12, 1.8 + i * 0.12))
    text(s.label, 120, y + 46, { size: 34, weight: 700, alpha: a })
    roundRect(barX, y + 10, barMax, 56, 12, `rgba(255,255,255,${0.04 * a})`)
    ctx.save()
    ctx.globalAlpha = a
    roundRect(barX, y + 10, (mb / max) * barMax * g, 56, 12, s.color)
    ctx.restore()
    text(`${Math.round(mb * g)} MB`, barX + (mb / max) * barMax * g + 22, y + 50, { size: 38, weight: 700, font: MONO, alpha: a })
  })
}

function outro(t) {
  // The last card stays up: the video ends on it.
  const a = span(t, 0, 0.6)
  drawLogo(120, 150, 90, a)
  text('How it was measured', 280, 215, { size: 56, weight: 800, alpha: a })
  const lines = [
    'Each server pinned to one CPU core; its hyperthread left idle',
    'HTTP/1.1 load generator on the other core: 50 keep-alive connections',
    '10 s per scenario after a 2 s warm-up, median of 3 interleaved rounds',
    'Production setups, no access logs, no debug',
    'Laravel 12: Apache httpd 2.4 (event MPM) + PHP 8.4-FPM, OPcache on. Octane not included',
    'AdonisJS 6.21 production build with @adonisjs/static',
    `${DATA.machine ?? 'Intel i7-7600U laptop, 2 cores / 4 threads'} · ${String(DATA.date).slice(0, 10)}`,
  ]
  lines.forEach((l, i) => {
    const b = a * easeOut(span(t, 0.4 + i * 0.12, 0.9 + i * 0.12))
    ctx.save()
    ctx.globalAlpha = b
    roundRect(130, 312 + i * 78, 10, 10, 5, C.brand)
    ctx.restore()
    text(l, 166, 326 + i * 78, { size: 30, alpha: b })
  })
  text('Reproduce it: node bench/frameworks/setup.mjs && node bench/frameworks/run.mjs', 120, H - 110, { size: 28, font: MONO, color: C.muted, alpha: a * span(t, 1.4, 2) })
}

export function draw(t) {
  background(t)
  let at = t
  if (at < INTRO) return intro(at)
  at -= INTRO
  for (const s of SCENARIOS) {
    if (at < SCENE) {
      race(at, s)
      footer(fade(at, SCENE))
      return
    }
    at -= SCENE
  }
  if (at < FEATURES) {
    features(at)
    footer(fade(at, FEATURES))
    return
  }
  at -= FEATURES
  if (at < MEMORY) {
    memory(at)
    footer(fade(at, MEMORY))
    return
  }
  at -= MEMORY
  outro(Math.min(at, OUTRO))
}
