// Hot reload check for a scaffolded app running under `tylix dev`: saving a
// file must show up in an open browser tab without restarting anything.
//
//   node e2e/hot-reload.mjs <appDir> <baseUrl>
//
// Hosted frontends (app/views): a page edit reaches the open tab (Vite
// HMR) and the next server render; a backend edit restarts the server and
// the open tab reloads once it is back. With a compiled backend (server/,
// Rust or Go) the edit is to server/'s posts file, and a compile error
// there must show in the open tab until it is fixed.
// Native .tyx pages: page, component, app/loading.tyx and stylesheet edits
// reload the tab; a new page is routed without a manual restart.
//
// Every file it touches is put back afterwards.
import fs from 'node:fs'
import path from 'node:path'
import { createReport, launchBrowser, sleep, waitFor } from './lib/browser.mjs'

const appDir = path.resolve(process.argv[2] ?? '.')
const base = (process.argv[3] ?? 'http://localhost:3000').replace(/\/$/, '')
const hosted = fs.existsSync(path.join(appDir, 'app', 'views'))
const MARK = `HMR-${Date.now()}`

const originals = new Map()
function edit(rel, change) {
  const file = path.join(appDir, rel)
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  if (!originals.has(file)) originals.set(file, before)
  fs.writeFileSync(file, change(before ?? ''))
}
function restore() {
  for (const [file, content] of originals) {
    if (content === null) fs.rmSync(file, { force: true })
    else fs.writeFileSync(file, content)
  }
}

function findFile(dir, test) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = findFile(full, test)
      if (found) return found
    } else if (test(entry.name, full)) {
      return full
    }
  }
  return null
}

const rel = (file) => path.relative(appDir, file)
const serverHtml = async (url) => (await fetch(`${base}${url}`, { headers: { Accept: 'text/html' } })).text()

const report = createReport(`Hot reload against ${base} (${hosted ? 'hosted frontend' : 'native pages'})`)
const browser = await launchBrowser()
const page = await browser.newPage()

try {
  await waitFor(() => fetch(`${base}/`, { headers: { Accept: 'text/html' } }).then((r) => r.ok), { timeout: 60000, what: 'the dev server' })
  await page.goto(`${base}/`)
  await page.waitForLoadState('networkidle')

  if (hosted) {
    // The home page: pages/Index.* on the Tylix router (frontend.router:
    // "tylix"), pages/Home.* in apps that route themselves.
    const pagesDir = path.join(appDir, 'app', 'views', 'pages')
    const homeFile =
      fs.readdirSync(pagesDir).map((name) => path.join(pagesDir, name)).find((file) => /^index\.(tsx|jsx|vue|svelte|ts)$/i.test(path.basename(file))) ??
      findFile(pagesDir, (name) => /^home\.(tsx|jsx|vue|svelte|ts)$/i.test(name))
    const heading = 'Your full-stack app is ready.'

    await report.step('a saved page shows up in the open tab', async () => {
      edit(rel(homeFile), (s) => s.replace(heading, `${MARK} ready.`))
      await page.getByText(`${MARK} ready.`).waitFor({ timeout: 15000 })
    })

    await report.step('the next server render has the change too', async () => {
      await waitFor(async () => (await serverHtml('/')).includes(MARK), { what: 'the server-rendered page to change' })
    })

    // A compiled backend (server/, Rust or Go) is rebuilt by tylix dev,
    // which then reloads the tab; a Node API restarts the dev server.
    const serverDir = path.join(appDir, 'server')
    const compiled = fs.existsSync(serverDir)
    const controller = compiled
      ? findFile(serverDir, (name, full) => /^posts\.(go|rs)$/.test(name) && !full.includes(`${path.sep}target${path.sep}`))
      : findFile(path.join(appDir, 'app', 'controllers'), (name) => /\.(ts|js)$/.test(name))

    await report.step('a saved backend file restarts the server and reloads the open tab', async () => {
      await page.evaluate(() => {
        window.__beforeRestart = true
      })
      edit(rel(controller), (s) => `${s}\n// hot reload check ${MARK}\n`)
      await waitFor(
        () => page.evaluate(() => window.__beforeRestart === undefined).catch(() => false),
        { timeout: 180000, what: 'the tab to reload after the restart' },
      )
      await page.getByText(`${MARK} ready.`).waitFor({ timeout: 15000 })
    })

    if (compiled) {
      await report.step('a backend compile error shows in the open tab, and fixing it reloads the page', async () => {
        const working = fs.readFileSync(controller, 'utf8')
        const broken = controller.endsWith('.rs')
          ? '\nfn e2e_broken() { not_a_function(); }\n'
          : '\nfunc e2eBroken() { not_a_function() }\n'
        edit(rel(controller), (s) => `${s}${broken}`)
        await waitFor(async () => /not_a_function/.test(await page.content().catch(() => '')), {
          timeout: 180000,
          what: 'the compile error in the open tab',
        })
        const file = path.basename(controller)
        if (!(await page.content()).includes(file)) throw new Error(`the error page does not name ${file}`)
        fs.writeFileSync(controller, working)
        await page.getByText(`${MARK} ready.`).waitFor({ timeout: 180000 })
      })
    }
  } else {
    // Native pages: the dev server reloads the tab over /__tylix/hmr.
    const reloaded = async (fn, what) => {
      await page.evaluate(() => {
        window.__beforeReload = true
      })
      await fn()
      await waitFor(() => page.evaluate(() => window.__beforeReload === undefined).catch(() => false), {
        timeout: 20000,
        what,
      })
      await page.waitForLoadState('load')
    }

    const pagesDir = path.join(appDir, 'app', 'pages')
    const homeFile = path.join(pagesDir, 'Home.tyx')
    await report.step('a saved page reloads the open tab with the change', async () => {
      await reloaded(() => edit(rel(homeFile), (s) => s.replace(/^template\n/m, `template\n  <p>${MARK}-page</p>\n`)), 'a reload')
      await page.getByText(`${MARK}-page`).waitFor()
    })

    const component = findFile(path.join(pagesDir, 'components'), (name) => name.endsWith('.tyx'))
    if (component) {
      await report.step('a saved component reloads the open tab', async () => {
        await reloaded(() => edit(rel(component), (s) => `${s}\n`), 'a reload')
      })
    }

    for (const file of ['app/loading.tyx', 'app/index.html', 'app/tailwind-input.css']) {
      if (!fs.existsSync(path.join(appDir, file))) continue
      await report.step(`saving ${file} reloads the open tab`, async () => {
        await reloaded(() => edit(file, (s) => `${s}\n`), 'a reload')
      })
    }

    await report.step('a new page is routed without restarting by hand', async () => {
      edit('app/pages/HotReloadCheck.tyx', () => `page HotReloadCheck\n\ntemplate\n  <h1>${MARK}-new</h1>\n`)
      // Looked at in the browser: a native page's template is in its script,
      // not in the HTML. Until the restart is done, the old server answers
      // 404 or nobody does.
      await waitFor(
        async () => {
          const response = await page.goto(`${base}/hotreloadcheck`)
          if (response.status() !== 200) throw new Error(`status ${response.status()}`)
          await page.getByRole('heading', { name: `${MARK}-new` }).waitFor({ timeout: 5000 })
          return true
        },
        { timeout: 30000, what: '/hotreloadcheck to be served' },
      )
    })
  }
} finally {
  restore()
  await sleep(hosted ? 500 : 300)
  await browser.close()
  report.print()
  process.exitCode = report.failed ? 1 : 0
}
