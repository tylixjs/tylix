// Renders the comparison video from results.json:
//
//   node bench/frameworks/video/render.mjs [--results ../results.json]
//        [--out tylix-laravel-adonis.mp4] [--fps 30] [--chromium path]
//        [--stills 3,12.5,40 --stills-dir dir]   (PNG frames at those times)
//
// Each frame is drawn by scene.js on a canvas in headless Chromium
// (playwright-core), at an exact time, and piped to ffmpeg (H.264, MP4).
// Needs Chromium and ffmpeg with libx264; uses the system fonts Noto Sans
// and JetBrains Mono.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..', '..')
const args = process.argv.slice(2)
const flag = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback)

const resultsFile = path.resolve(flag('results', path.join(here, '..', 'results.json')))
const out = path.resolve(flag('out', path.join(here, 'tylix-laravel-adonis.mp4')))
const fps = Number(flag('fps', 30))
const chromium = flag('chromium', ['/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => fs.existsSync(p)))

const { chromium: launcher } = createRequire(path.join(root, 'package.json'))('playwright-core')

const data = JSON.parse(fs.readFileSync(resultsFile, 'utf8'))
const machineLine = fs.existsSync(resultsFile.replace(/\.json$/, '.md'))
  ? /^Machine: ([^,]+)/m.exec(fs.readFileSync(resultsFile.replace(/\.json$/, '.md'), 'utf8'))?.[1]
  : null
if (machineLine) data.machine = `${machineLine.replace(/\(R\)|\(TM\)|CPU @ [\d.]+GHz/g, '').replace(/\s+/g, ' ').trim()} laptop, 2 cores / 4 threads`
data.machine ??= `${os.cpus()[0].model}`
data.tylix = /Tylix ([\d.]+)/.exec(data.info['tylix-node'].version)[1]
// How each server ran, from the versions the results were measured with.
const version = (name, pattern) => pattern.exec(data.info[name].version)?.[1] ?? '?'
data.setups = [
  `Tylix ${data.tylix}: tylix start on Node ${version('tylix-node', /Node v(\d+)/)}, and the Rust and Go release binaries`,
  `Laravel for Rust ${version('laravel-rust', /Rust (\S+)/)} and for Go ${version('laravel-go', /Go v(\S+)/)}, both in beta: release builds serving public/ themselves`,
  `Laravel ${version('laravel-php', /Framework (\S+?),/)} on PHP ${version('laravel-php', /PHP (\d+\.\d+)/)}: Apache httpd 2.4 + PHP-FPM with OPcache. Octane, which is faster, not included`,
  `AdonisJS ${version('adonis', /core (\S+?),/)} on Node ${version('adonis', /Node v(\d+)/)} with @adonisjs/static, production build (AdonisJS 7 needs Node 24)`,
]

// scene.js as a classic script: file:// pages cannot import modules.
const scene = fs.readFileSync(path.join(here, 'scene.js'), 'utf8').replace(/^export /gm, '')
const page = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#0A0C13}canvas{display:block}</style></head>
<body><canvas id="c" width="1920" height="1080"></canvas>
<script>const DATA = ${JSON.stringify(data)};</script>
<script>${scene}; window.draw = draw; window.DURATION = DURATION;</script></body></html>`
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-video-'))
const htmlFile = path.join(dir, 'index.html')
fs.writeFileSync(htmlFile, page)

const browser = await launcher.launch({ executablePath: chromium, args: ['--font-render-hinting=none', '--disable-lcd-text'] })
try {
  const tab = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 })
  const errors = []
  tab.on('pageerror', (e) => errors.push(e.message))
  await tab.goto(`file://${htmlFile}`)
  await tab.evaluate(async () => {
    await Promise.all(['400 20px "Noto Sans"', '800 20px "Noto Sans"', '400 20px "JetBrains Mono"', '700 20px "JetBrains Mono"'].map((f) => document.fonts.load(f)))
  })
  if (errors.length) throw new Error(errors.join('\n'))
  const duration = await tab.evaluate(() => window.DURATION)
  if (flag('stills', null)) {
    const stillsDir = path.resolve(flag('stills-dir', here))
    fs.mkdirSync(stillsDir, { recursive: true })
    for (const t of flag('stills').split(',').map(Number)) {
      const png = await tab.evaluate((at) => (window.draw(at), document.getElementById('c').toDataURL('image/png')), t)
      const file = path.join(stillsDir, `still-${t}.png`)
      fs.writeFileSync(file, Buffer.from(png.slice(png.indexOf(',') + 1), 'base64'))
      console.log(file)
    }
    if (errors.length) throw new Error(errors.join('\n'))
    process.exitCode = 0
  } else {
  const frames = Math.round(duration * fps)

  const ffmpeg = spawn(
    'ffmpeg',
    ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-', '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out],
    { stdio: ['pipe', 'inherit', 'inherit'] },
  )
  const finished = new Promise((resolve, reject) => ffmpeg.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}`)))))

  const started = Date.now()
  for (let i = 0; i < frames; i++) {
    const png = await tab.evaluate((t) => {
      window.draw(t)
      return document.getElementById('c').toDataURL('image/png')
    }, i / fps)
    const buf = Buffer.from(png.slice(png.indexOf(',') + 1), 'base64')
    if (!ffmpeg.stdin.write(buf)) await new Promise((r) => ffmpeg.stdin.once('drain', r))
    if (i % fps === 0) process.stdout.write(`\r${Math.round((i / frames) * 100)}%  frame ${i}/${frames}`)
  }
  ffmpeg.stdin.end()
  await finished
  if (errors.length) throw new Error(errors.join('\n'))
  console.log(`\r${out}: ${frames} frames, ${duration} s, rendered in ${Math.round((Date.now() - started) / 1000)} s`)
  }
} finally {
  await browser.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
