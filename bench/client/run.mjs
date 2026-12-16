// Browser benchmark for native .tyx pages: the classic table-of-rows
// operations (create, replace, update, select, swap, remove, append,
// clear) on a .tyx page, the same page with one component per row, and a
// hand-written vanilla baseline, in headless Chromium.
//
//   node bench/client/run.mjs                      # all pages, 10 runs each
//   node bench/client/run.mjs --only tyx,vanilla --runs 20
//   node bench/client/run.mjs --json after.json    # save the medians
//   node bench/client/run.mjs --compare before.json
//   node bench/client/run.mjs --compiler ../other/packages/compiler
//
// Each run reloads the page, so every measurement starts from the same
// state, and the page is painted before the timed click. A measurement is
// one click: the handler, the DOM updates and the layout it forces
// (document.body.offsetHeight), read with performance.now() inside the
// page. Paint is not included. Memory is the
// JS heap after a forced garbage collection.
//
// Uses playwright-core (a root devDependency) with a browser already on
// the machine. Set CHROMIUM_PATH if yours is somewhere else.

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const pagesDir = path.join(here, 'pages')

const args = process.argv.slice(2)
function option(name, fallback) {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? fallback : args[at + 1]
}
const runs = Number(option('runs', 10))
const only = option('only', null)?.split(',')
const jsonOut = option('json', null)
const compareWith = option('compare', null)
// Another checkout's packages/compiler, to measure an older compiler on
// the same pages: --compiler ../tylix-main/packages/compiler
const compilerDir = path.resolve(option('compiler', path.join(here, '..', '..', 'packages', 'compiler')))
const { renderPageDocument } = await import(pathToFileURL(path.join(compilerDir, 'src', 'index.js')).href)

const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean)
const executablePath = CHROMIUM_CANDIDATES.find((p) => fs.existsSync(p))
if (!executablePath) {
  console.error('No Chromium found. Set CHROMIUM_PATH to a Chrome or Chromium binary.')
  process.exit(1)
}

// ---- pages -------------------------------------------------------------

const STYLE = `<style>
  body { font: 14px system-ui, sans-serif; }
  table { border-collapse: collapse; width: 100%; }
  td { padding: 2px 6px; border-bottom: 1px solid #ddd; }
  tr.danger { background: #fdd; }
  a { cursor: pointer; }
</style>`

const missing = path.join(here, '.none')
async function compile(source, components = {}) {
  const html = await renderPageDocument(source, components, {
    stylesheets: [],
    capabilitiesDir: missing,
    headFile: missing,
    shellFile: missing,
    loadingFile: missing,
    loadingBar: false,
    loadingScreen: false,
  })
  return html.replace('</head>', `${STYLE}\n</head>`)
}

const rowsSource = fs.readFileSync(path.join(pagesDir, 'Rows.tyx'), 'utf8')
// The component variant is the same page with the row markup moved into
// <BenchRow>, so both always run the same actions.
const componentSource = rowsSource
  .replace('page Rows', 'page RowsComponent')
  .replace(
    /\{\{#each row in rows\}\}[\s\S]*?\{\{\/each\}\}/,
    `{{#each row in rows}}
        <BenchRow row="{{ row }}" selected="{{ row.id === selected }}" onSelect="{{ select }}" onRemove="{{ remove }}" />
{{/each}}`,
  )

// The same rows in a virtual list (rows 25 px tall, in a 600 px
// scroller): only the rows in view are built. Measured on its own (see
// VIRTUAL below), since the checks count every row.
const virtualSource = rowsSource
  .replace('page Rows', 'page RowsVirtual')
  .replace('{{#each row in rows}}', '{{#each row in rows key row.id virtual 25}}')
  .replace('<table>', '<div id="scroller" style="height: 600px; overflow-y: auto"><table>')
  .replace('</table>', '</table></div>')

const PAGES = {
  vanilla: async () => fs.readFileSync(path.join(pagesDir, 'vanilla.html'), 'utf8'),
  tyx: () => compile(rowsSource),
  'tyx-component': () =>
    compile(componentSource, { BenchRow: fs.readFileSync(path.join(pagesDir, 'BenchRow.tyx'), 'utf8') }),
}
const pageNames = Object.keys(PAGES).filter((name) => !only || only.includes(name))

// ---- operations --------------------------------------------------------

const click = (id) => `#${id}`
const row = (n, what) => `#tbody tr:nth-child(${n}) a.${what}`
const times = (n, steps) => Array.from({ length: n }, () => steps).flat()

// setup: clicks before the warmup, warmup: clicks that get the engine
// warm, measure: the one click that is timed.
const OPERATIONS = [
  { name: 'create 1,000 rows', warmup: times(5, [click('run'), click('clear')]), measure: click('run') },
  { name: 'replace 1,000 rows', warmup: times(5, [click('run')]), measure: click('run') },
  { name: 'update every 10th row', setup: [click('run')], warmup: times(5, [click('update')]), measure: click('update') },
  {
    name: 'select a row',
    setup: [click('run')],
    warmup: [5, 6, 7, 8, 9].map((n) => row(n, 'select')),
    measure: row(2, 'select'),
  },
  { name: 'swap two rows', setup: [click('run')], warmup: times(4, [click('swaprows')]), measure: click('swaprows') },
  {
    name: 'remove a row',
    setup: [click('run')],
    warmup: [10, 9, 8, 7, 6].map((n) => row(n, 'remove')),
    measure: row(2, 'remove'),
  },
  { name: 'create 10,000 rows', warmup: times(3, [click('run'), click('clear')]), measure: click('runlots') },
  { name: 'append 1,000 rows', warmup: times(3, [click('run'), click('add'), click('clear')]), setupAfter: [click('run')], measure: click('add') },
  { name: 'clear 1,000 rows', warmup: times(5, [click('run'), click('clear')]), setupAfter: [click('run')], measure: click('clear') },
]

// ---- browser -----------------------------------------------------------

const html = {}
for (const name of pageNames) html[name] = await PAGES[name]()

const server = http.createServer((req, res) => {
  const name = decodeURIComponent(req.url.slice(1))
  // Anything else a page asks for (its favicon) is empty, not an error.
  if (!html[name]) {
    res.writeHead(204).end()
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html[name])
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/`

const browser = await chromium.launch({ executablePath, headless: true, args: ['--js-flags=--expose-gc'] })
const chromiumVersion = browser.version()
const context = await browser.newContext()
const page = await context.newPage()
const cdp = await context.newCDPSession(page)
const pageErrors = []
page.on('pageerror', (err) => pageErrors.push(err.message))
page.on('console', (msg) => {
  if (msg.type() === 'error') pageErrors.push(msg.text())
})

async function open(name) {
  await page.goto(base + name)
  await page.waitForSelector('#run')
}

async function clickAll(selectors) {
  for (const selector of selectors) {
    await page.evaluate((s) => document.querySelector(s).click(), selector)
  }
}

// Lets the browser lay out and paint what the setup clicks built, so the
// timed click always starts from a rendered page (removing rows that were
// never laid out is much cheaper, and which happened depended on timing).
async function settle() {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  )
}

async function measure(selector) {
  return page.evaluate((s) => {
    const el = document.querySelector(s)
    if (!el) throw new Error(`Nothing matches ${s}`)
    const start = performance.now()
    el.click()
    document.body.offsetHeight
    return performance.now() - start
  }, selector)
}

async function heapMb() {
  await cdp.send('HeapProfiler.collectGarbage')
  await cdp.send('HeapProfiler.collectGarbage')
  const { usedSize } = await cdp.send('Runtime.getHeapUsage')
  return usedSize / 1024 / 1024
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// Checks the page really did the operations, so a broken page can't post
// a fast time.
async function rowCount() {
  return page.evaluate(() => document.querySelectorAll('#tbody tr').length)
}

// ---- virtual list --------------------------------------------------------
//
// 10,000 rows built at once in the plain list, against a virtual list,
// and scrolling the virtual one to its middle (the window moves and
// rebuilds its rows).
const VIRTUAL = only && !only.includes('tyx') ? [] : [
  { name: 'create 10,000 rows, virtual', measure: click('runlots') },
]
if (VIRTUAL.length) html['tyx-virtual'] = (await compile(virtualSource)).replace('</head>', '<style>#tbody tr { height: 25px; }</style>\n</head>')

const results = {}
for (const name of pageNames) {
  results[name] = {}
  process.stdout.write(`${name}: `)
  for (const op of OPERATIONS) {
    const samples = []
    for (let i = 0; i < runs; i++) {
      await open(name)
      await clickAll(op.setup ?? [])
      await clickAll(op.warmup ?? [])
      await clickAll(op.setupAfter ?? [])
      await settle()
      samples.push(await measure(op.measure))
    }
    results[name][op.name] = median(samples)
    process.stdout.write('.')
  }

  // An older compiler measured with --compiler may break here (wrong row
  // counts, a crashed tab): its timings above are still reported.
  try {
    // Sanity: the operations change the table the way they should.
    await open(name)
    await clickAll([click('run')])
    const afterRun = await rowCount()
    await clickAll([click('add'), row(1, 'remove')])
    const afterAddRemove = await rowCount()
    await clickAll([click('clear')])
    const afterClear = await rowCount()
    if (afterRun !== 1000 || afterAddRemove !== 1999 || afterClear !== 0) {
      throw new Error(`${name}: wrong row counts (${afterRun}, ${afterAddRemove}, ${afterClear})`)
    }

    // Memory: the page alone, with 1,000 rows, and after five create/clear
    // cycles (which should land back near the first number).
    await open(name)
    results[name]['memory: ready (MB)'] = await heapMb()
    await clickAll([click('run')])
    results[name]['memory: 1,000 rows (MB)'] = await heapMb()
    await clickAll(times(5, [click('run'), click('clear')]))
    results[name]['memory: 5x create/clear (MB)'] = await heapMb()
  } catch (err) {
    process.stdout.write(` checks failed: ${String(err.message).split('\n')[0]}`)
    process.exitCode = 1
  }
  process.stdout.write(' done\n')
}

if (VIRTUAL.length) {
  results.tyx ??= {}
  process.stdout.write('tyx-virtual: ')
  for (const op of VIRTUAL) {
    const samples = []
    for (let i = 0; i < runs; i++) {
      await open('tyx-virtual')
      await settle()
      samples.push(await measure(op.measure))
    }
    results.tyx[op.name] = median(samples)
    process.stdout.write('.')
  }
  const samples = []
  for (let i = 0; i < runs; i++) {
    await open('tyx-virtual')
    await clickAll([click('runlots')])
    await settle()
    samples.push(
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            const scroller = document.getElementById('scroller')
            const start = performance.now()
            scroller.scrollTop = 125000
            // The window follows on the next frame; then layout.
            requestAnimationFrame(() => requestAnimationFrame(() => {
              document.body.offsetHeight
              resolve(performance.now() - start)
            }))
          }),
      ),
    )
  }
  results.tyx['scroll a 10,000 row virtual list (2 frames)'] = median(samples)
  const built = await rowCount()
  if (built > 100) {
    process.stdout.write(` checks failed: the virtual list built ${built} rows`)
    process.exitCode = 1
  }
  process.stdout.write(` done (${built} rows built of 10,000)\n`)
}

await browser.close()
server.close()

if (pageErrors.length) {
  console.error('\nErrors in the page:')
  for (const message of [...new Set(pageErrors)].slice(0, 10)) console.error(`  ${message}`)
  process.exitCode = 1
}

// ---- report ------------------------------------------------------------

// Saved first, so a report problem never loses a long run.
if (jsonOut) {
  fs.writeFileSync(jsonOut, JSON.stringify({ runs, date: new Date().toISOString(), results }, null, 2) + '\n')
}

const previous = compareWith ? JSON.parse(fs.readFileSync(compareWith, 'utf8')).results : null
const metrics = [...new Set(pageNames.flatMap((n) => Object.keys(results[n] ?? {})))]
// A metric a page has no value for (its checks failed) shows as "-".
const fmt = (v) => (typeof v === 'number' ? v.toFixed(v >= 100 ? 0 : 2) : '-')

console.log(`\nMedian of ${runs} runs, ms (memory in MB). Chromium ${chromiumVersion}`)
const header = ['', ...pageNames.flatMap((n) => (n !== 'vanilla' && results.vanilla ? [n, 'x vanilla'] : [n]))]
const table = [header]
for (const metric of metrics) {
  const line = [metric]
  for (const name of pageNames) {
    const value = results[name][metric]
    let cell = fmt(value)
    const before = previous?.[name]?.[metric]
    if (typeof before === 'number' && typeof value === 'number') {
      const change = ((value - before) / before) * 100
      cell += ` (${change >= 0 ? '+' : ''}${change.toFixed(0)}%)`
    }
    line.push(cell)
    if (name !== 'vanilla' && results.vanilla) {
      const base = results.vanilla[metric]
      line.push(metric.startsWith('memory') || typeof value !== 'number' || typeof base !== 'number' ? '' : `${(value / base).toFixed(2)}x`)
    }
  }
  table.push(line)
}
const widths = header.map((_, col) => Math.max(...table.map((r) => String(r[col]).length)))
for (const r of table) console.log(r.map((c, col) => (col === 0 ? String(c).padEnd(widths[col]) : String(c).padStart(widths[col]))).join('  '))
if (previous) console.log(`\n(percentages: change from ${compareWith})`)

if (jsonOut) console.log(`\nSaved to ${jsonOut}`)
