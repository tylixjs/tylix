// Client navigation benchmark (docs/roadmap/ROUTER.md, section 10): the
// same .tyx app with the classic engine, the router engine, and no client
// navigation (every link a document load), in headless Chromium.
//
//   node bench/router/navigation.mjs                 20 pages, 100 navigations, 5 runs
//   node bench/router/navigation.mjs --navs 200 --runs 7 --json
//
// The app: a layout with a nav bar and PAGES pages, each a 100-row list
// and a link to the next page. One navigation is timed from Node: the
// click (in the page) until the next page's own element is in the DOM.
// Every mode pays the same DevTools-protocol round trip, so compare modes
// within one run. Heap: the page's JS heap after a forced collection,
// before and after the navigations (a leak shows as growth).
//
//   node bench/router/navigation.mjs --latency 60    what prefetching saves
//
// With --latency every page answers that many ms late, as over a network,
// and the reader stays on a page for --stay ms (400) before clicking. It
// compares links prefetched when they are in view (the default), on hover
// only (these clicks come without a hover, as on a phone), and documents.
//
// Uses playwright-core (a root devDependency) and a Chromium already on
// the machine (CHROMIUM_PATH otherwise), like bench/client.

import fs from 'node:fs'
import http from 'node:http'
import zlib from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { chromium } from 'playwright-core'
import { renderPageDocumentParts, renderSharedAssets, ASSETS_PATH } from '../../packages/compiler/src/renderPageDocument.js'

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name)
  return i === -1 ? fallback : process.argv[i + 1]
}
const PAGES = Number(arg('--pages', '20'))
const NAVS = Number(arg('--navs', '100'))
const RUNS = Number(arg('--runs', '5'))
const LATENCY = Number(arg('--latency', '0'))
const STAY = Number(arg('--stay', '400'))
const json = process.argv.includes('--json')

const executablePath = [process.env.CHROMIUM_PATH, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  .filter(Boolean)
  .find((p) => fs.existsSync(p))
if (!executablePath) {
  console.error('No Chromium found. Set CHROMIUM_PATH to a Chrome or Chromium binary.')
  process.exit(1)
}

const missing = '/nonexistent'
const base = { stylesheets: [], capabilitiesDir: missing, headFile: missing, shellFile: missing, loadingFile: missing, loadingBar: false, loadingScreen: false }

const Layout = `
component Shell

template
  <div class="shell">
    <nav><a href="/p0">Home</a> <a href="/p1">One</a> <a href="/p2">Two</a></nav>
    <main data-tylix-slot="true"></main>
  </div>
`

const page = (i) => `
page P${i}

title "Page ${i}"

state
  rows: []

onMount {
  const rows = []
  for (let r = 0; r < 100; r++) rows.push({ id: r, label: "Row " + r + " of page ${i}" })
  this.rows = rows
}

template
  <section id="p${i}">
    <h1>Page ${i}</h1>
    <a id="next" href="/p${(i + 1) % PAGES}">Next</a>
    <ul>
      {{#each row in rows key row.id}}
        <li>{{ row.label }}</li>
      {{/each}}
    </ul>
  </section>
`

async function build(mode) {
  const engine = mode === 'classic' ? 'classic' : 'router'
  const assets = await renderSharedAssets({ capabilitiesDir: missing, navigationEngine: engine })
  const options = { ...base, assets, navigation: mode !== 'documents', prefetch: mode === 'in view' ? 'viewport' : 'hover', layout: Layout }
  const pages = new Map()
  const files = new Map([
    [ASSETS_PATH + assets.runtime.file, assets.runtime.code],
    [ASSETS_PATH + assets.app.file, assets.app.code],
  ])
  for (let i = 0; i < PAGES; i++) {
    const parts = await renderPageDocumentParts(page(i), {}, options)
    pages.set(`/p${i}`, parts.html)
    files.set(ASSETS_PATH + parts.page.file, parts.page.code) // the page's own code
  }
  return { pages, files, runtimeGzip: zlib.gzipSync(assets.runtime.code).length }
}

function serve(site) {
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname
    const code = site.files.get(pathname)
    if (code !== undefined) {
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=31536000, immutable' })
      return res.end(code)
    }
    const html = site.pages.get(pathname)
    if (html !== undefined) {
      if (LATENCY) await new Promise((r) => setTimeout(r, LATENCY))
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
      return res.end(html)
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found')
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const pct = (xs, p) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]

async function heapMB(cdp) {
  await cdp.send('HeapProfiler.collectGarbage')
  const { usedSize } = await cdp.send('Runtime.getHeapUsage')
  return usedSize / 1024 / 1024
}

async function measure(browser, origin) {
  const context = await browser.newContext()
  const tab = await context.newPage()
  const cdp = await context.newCDPSession(tab)
  await tab.goto(`${origin}/p0`)
  await tab.waitForSelector('#p0 li')
  // Warm-up: a lap round the pages.
  for (let i = 1; i <= PAGES; i++) {
    await tab.evaluate(() => document.getElementById('next').click())
    await tab.waitForSelector(`#p${i % PAGES} li`)
  }
  const heapBefore = await heapMB(cdp)
  const times = []
  for (let n = 1; n <= NAVS; n++) {
    const next = `#p${n % PAGES} li`
    if (LATENCY) await new Promise((r) => setTimeout(r, STAY))
    const start = performance.now()
    await tab.evaluate(() => document.getElementById('next').click())
    await tab.waitForSelector(next)
    times.push(performance.now() - start)
  }
  const heapAfter = await heapMB(cdp)
  await context.close()
  return { times, heapBefore, heapAfter }
}

const browser = await chromium.launch({ executablePath, headless: true })
const version = browser.version()
const results = []
try {
  // Every mode's site is served at once, and each run measures the modes
  // in turn, so a slow patch of the machine (thermal, other work) hits all
  // of them rather than one.
  const modes = LATENCY ? ['in view', 'hover', 'documents'] : ['classic', 'router', 'documents']
  const sites = {}
  for (const mode of modes) {
    const site = await build(mode)
    const server = await serve(site)
    sites[mode] = { site, server, origin: `http://127.0.0.1:${server.address().port}`, medians: [], p90s: [], growth: [] }
  }
  for (let r = 0; r < RUNS; r++) {
    for (const mode of r % 2 ? [...modes].reverse() : modes) {
      const s = sites[mode]
      const { times, heapBefore, heapAfter } = await measure(browser, s.origin)
      s.medians.push(median(times))
      s.p90s.push(pct(times, 0.9))
      s.growth.push(heapAfter - heapBefore)
    }
  }
  for (const mode of modes) {
    const { site, server, medians, p90s, growth } = sites[mode]
    server.close()
    results.push({
      mode,
      runtimeGzipKB: Math.round(site.runtimeGzip / 102.4) / 10,
      medianMs: Math.round(median(medians) * 10) / 10,
      spreadMs: [Math.round(Math.min(...medians) * 10) / 10, Math.round(Math.max(...medians) * 10) / 10],
      p90Ms: Math.round(median(p90s) * 10) / 10,
      heapGrowthMB: Math.round(median(growth) * 100) / 100,
    })
  }
} finally {
  await browser.close()
}

if (json) {
  console.log(JSON.stringify({ node: process.version, chromium: version, pages: PAGES, navs: NAVS, runs: RUNS, results }, null, 2))
} else {
  console.log(`Chromium ${version}, node ${process.version}: ${PAGES} pages, ${NAVS} navigations per run, median of ${RUNS} runs\n`)
  console.log(['mode', 'median ms', 'runs min-max', 'p90 ms', 'heap growth MB', 'runtime KB gzip'].join('\t'))
  for (const r of results) console.log([r.mode.padEnd(9), r.medianMs, `${r.spreadMs[0]}-${r.spreadMs[1]}`, r.p90Ms, r.heapGrowthMB, r.mode === 'documents' ? '-' : r.runtimeGzipKB].join('\t'))
}
