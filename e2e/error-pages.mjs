// Error page check for a scaffolded app.
//
//   node e2e/error-pages.mjs <appDir> <baseUrl>                dev: adds a page that throws, checks, removes it
//   node e2e/error-pages.mjs <appDir> <baseUrl> --keep         dev, and leave the page for a production build
//   node e2e/error-pages.mjs <appDir> <baseUrl> --production   against `tylix start`, page already built in
//
// Hosted frontends: "tylix make:page Crash" adds /crash, which is then made
// to throw while rendering. The starter's error boundary must show its
// error page (the navbar still works, and leaving the page clears it);
// development shows the error, production does not. The server must not
// answer the page with a broken document.
// Every app: unknown URLs and server errors reach a browser as pages, and
// API clients keep JSON. A route file (app/routes/e2e-errors.ts, or with a
// compiled backend server/'s routes/e2e_errors.go or .rs) calls
// abort(403), abort(503) and throws; each status must reach the browser as
// the app's own page from pages/errors/ (4xx / 5xx: .tyx for native pages,
// the framework's components for hosted ones) with the real HTTP status.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createReport, launchBrowser, waitFor } from './lib/browser.mjs'

const appDir = path.resolve(process.argv[2] ?? '.')
const base = (process.argv[3] ?? 'http://localhost:3000').replace(/\/$/, '')
const production = process.argv.includes('--production')
const keep = process.argv.includes('--keep')
const frontendDir = path.join(appDir, 'app', 'views')
const hosted = fs.existsSync(frontendDir)
const CRASH = 'E2E_CRASH_CHECK'

// Snapshot of the frontend sources, to undo make:page afterwards.
function snapshot(dir, out = new Map()) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) snapshot(full, out)
    else out.set(full, fs.readFileSync(full, 'utf8'))
  }
  return out
}
function restoreSnapshot(dir, before) {
  for (const [file] of snapshot(dir)) if (!before.has(file)) fs.rmSync(file)
  for (const [file, content] of before) if (fs.readFileSync(file, 'utf8') !== content) fs.writeFileSync(file, content)
}

// A guarded throw, so type checkers don't flag the rest as unreachable.
const THROW = `const crash = true\n  if (crash) throw new Error('${CRASH}')`
// Pages on the Tylix router are kebab-case (crash.jsx); older starters keep
// the name (Crash.jsx), except Angular's.
const CRASH_FILES = ['Crash.tsx', 'Crash.jsx', 'Crash.vue', 'Crash.svelte', 'crash.tsx', 'crash.jsx', 'crash.vue', 'crash.svelte', 'crash.ts']
const crashFile = () => CRASH_FILES.map((f) => path.join(frontendDir, 'pages', f)).find((f) => fs.existsSync(f))

function makeCrashPage() {
  // Already there from an earlier --keep run (frontends.mjs --reuse).
  const existing = crashFile()
  if (existing && fs.readFileSync(existing, 'utf8').includes(CRASH)) return
  execFileSync(process.execPath, [path.join(appDir, 'node_modules', '@tylix', 'cli', 'src', 'index.js'), 'make:page', 'Crash'], {
    cwd: appDir,
    stdio: 'pipe',
  })
  const file = crashFile()
  if (!file) throw new Error('make:page Crash wrote no page')
  let source = fs.readFileSync(file, 'utf8')
  if (file.endsWith('crash.ts')) source = source.replace(/export (default )?class Crash \{/, (decl) => `${decl}\n  constructor() {\n  ${THROW}\n  }`)
  else if (/\.(tsx|jsx)$/.test(file)) source = source.replace(/export default function Crash\(\) \{/, `export default function Crash() {\n  ${THROW}`)
  else source = source.replace(/<script( setup)?( lang="ts")?>/, (tag) => `${tag}\n  ${THROW}`)
  if (!source.includes(CRASH)) throw new Error(`could not add the throw to ${file}`)
  fs.writeFileSync(file, source)
}

// The same three routes in the app's backend: a Node route file, or with
// a compiled backend (server/) a Go or Rust file registered next to the
// starter's posts routes.
const SERVER = path.join(appDir, 'server')
const backendLanguage = fs.existsSync(path.join(SERVER, 'go.mod')) ? 'go' : fs.existsSync(path.join(SERVER, 'Cargo.toml')) ? 'rust' : 'node'
const ROUTE_SETUP = {
  node: {
    files: {
      'app/routes/e2e-errors.ts': `import { abort } from '@tylix/core'
import type { Router } from '@tylix/core'

// Added by e2e/error-pages.mjs.
export async function routes(router: Router) {
  router.get('/e2e/forbidden', async () => abort(403, 'E2E_FORBIDDEN'))
  router.get('/e2e/maintenance', async () => abort(503, undefined, { headers: { 'Retry-After': '120' } }))
  router.get('/e2e/boom', async () => {
    throw new Error('E2E_BOOM')
  })
}
`,
    },
    edits: [],
  },
  go: {
    files: {
      'server/routes/e2e_errors.go': `package routes

import (
	"errors"

	"go.tylix.dev/tylix"
)

// Added by e2e/error-pages.mjs.
func e2eErrorRoutes(r *tylix.Router) {
	tylix.Get(r, "/e2e/forbidden", func(*tylix.Ctx) (any, error) {
		return nil, tylix.Abort(403, "E2E_FORBIDDEN")
	})
	tylix.Get(r, "/e2e/maintenance", func(*tylix.Ctx) (any, error) {
		return nil, tylix.NewHTTPError(503).Header("Retry-After", "120")
	})
	tylix.Get(r, "/e2e/boom", func(*tylix.Ctx) (any, error) {
		return nil, errors.New("E2E_BOOM")
	})
}
`,
    },
    edits: [['server/routes/routes.go', '\tpostRoutes(r)\n', '\tpostRoutes(r)\n\te2eErrorRoutes(r)\n']],
  },
  rust: {
    files: {
      'server/src/routes/e2e_errors.rs': `//! Added by e2e/error-pages.mjs.

use tylix::prelude::*;

pub fn routes(r: &mut Router) {
    r.get("/e2e/forbidden", forbidden);
    r.get("/e2e/maintenance", maintenance);
    r.get("/e2e/boom", boom);
}

async fn forbidden() -> Result<(), Error> {
    abort!(403, "E2E_FORBIDDEN");
}

async fn maintenance() -> Result<(), Error> {
    Err(HttpError::new(503).header("Retry-After", "120").into())
}

async fn boom() -> Result<(), Error> {
    Err(Error::internal("E2E_BOOM"))
}
`,
    },
    edits: [
      ['server/src/routes/mod.rs', 'mod posts;\n', 'mod e2e_errors;\nmod posts;\n'],
      ['server/src/routes/mod.rs', '    posts::routes(r);\n', '    posts::routes(r);\n    e2e_errors::routes(r);\n'],
    ],
  },
}[backendLanguage]

// Writes the routes (only what differs: an unchanged file kept by --reuse
// would just restart the server in the middle of the next steps) and
// returns how to take them out again.
function addRoutes() {
  const undo = []
  for (const [rel, content] of Object.entries(ROUTE_SETUP.files)) {
    const file = path.join(appDir, rel)
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
    if (current !== content) fs.writeFileSync(file, content)
    undo.push(() => fs.rmSync(file, { force: true }))
  }
  for (const [rel, from, to] of ROUTE_SETUP.edits) {
    const file = path.join(appDir, rel)
    const current = fs.readFileSync(file, 'utf8')
    if (!current.includes(to)) {
      if (!current.includes(from)) throw new Error(`${rel} has no "${from.trim()}" to register the routes after`)
      fs.writeFileSync(file, current.replace(from, to))
    }
    undo.push(() => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(to, from)))
  }
  return () => undo.reverse().forEach((fn) => fn())
}

const html = { headers: { Accept: 'text/html' } }
const report = createReport(`Error pages against ${base} (${hosted ? 'hosted frontend' : 'native pages'}, ${production ? 'production' : 'dev'})`)
const before = hosted ? snapshot(frontendDir) : null
const browser = await launchBrowser()
let removeRoutes = null

try {
  await waitFor(() => fetch(`${base}/`, html).then((r) => r.status < 500), { timeout: 60000, what: 'the server' })

  await report.step('an unknown API URL answers JSON 404', async () => {
    const res = await fetch(`${base}/api/e2e-does-not-exist`)
    if (res.status !== 404) throw new Error(`expected 404, got ${res.status}`)
    const body = await res.json()
    if (!body.error) throw new Error(`no error in ${JSON.stringify(body)}`)
  })

  await report.step('a malformed URL gives a browser a 400 page, not JSON', async () => {
    const res = await fetch(`${base}/%E0%A4%A`, { headers: { Accept: 'text/html', 'Sec-Fetch-Dest': 'document' } })
    // Hosted frontends hand unknown URLs to their router, which may answer
    // with its own 404; either way it must be a page.
    if (res.status >= 500) throw new Error(`got ${res.status}`)
    if (!/text\/html/.test(res.headers.get('content-type') ?? '')) throw new Error(`content-type ${res.headers.get('content-type')}`)
  })

  if (!production) {
    await report.step('a route file with abort() is picked up', async () => {
      // Rewriting an unchanged file (an app kept by --reuse) would only
      // restart the server in the middle of the next steps.
      removeRoutes = addRoutes()
      // A backend file: the dev server restarts (or rebuilds server/) to load it.
      await waitFor(() => fetch(`${base}/e2e/forbidden`).then((r) => r.status === 403).catch(() => false), {
        timeout: backendLanguage === 'node' ? 60000 : 300000,
        what: '/e2e/forbidden to answer 403',
      })
    })
  }

  await report.step('abort(403) answers API clients with JSON', async () => {
    const res = await fetch(`${base}/e2e/forbidden`)
    if (res.status !== 403) throw new Error(`expected 403, got ${res.status}`)
    const body = await res.json()
    if (body.error !== 'E2E_FORBIDDEN') throw new Error(`body ${JSON.stringify(body)}`)
  })

  const errorPageShows = async (url, { status, texts = [], absent = [] }) => {
    const res = await fetch(`${base}${url}`, html)
    if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}`)
    if (!/text\/html/.test(res.headers.get('content-type') ?? '')) throw new Error(`content-type ${res.headers.get('content-type')}`)
    const page = await browser.newPage()
    try {
      const response = await page.goto(`${base}${url}`)
      if (response?.status() !== status) throw new Error(`browser got ${response?.status()}`)
      if (!production) await page.keyboard.press('Escape').catch(() => {})
      const shown = page.getByTestId('http-error-page')
      await shown.waitFor({ timeout: 20000 })
      const text = await shown.innerText()
      for (const t of [String(status), ...texts]) if (!text.includes(t)) throw new Error(`page lacks "${t}": ${text}`)
      for (const t of absent) if (text.includes(t)) throw new Error(`page shows "${t}"`)
      return { res, page, text }
    } catch (err) {
      await page.close()
      throw err
    }
  }

  await report.step("abort(403) gives a browser the app's 4xx page", async () => {
    const { page } = await errorPageShows('/e2e/forbidden', { status: 403, texts: ['E2E_FORBIDDEN'] })
    try {
      if (hosted) {
        // A client-side navigation leaves the error behind.
        await page.getByTestId('http-error-page').getByRole('link', { name: 'Go home' }).click()
        await page.waitForURL(`${base}/`)
        await page.getByRole('heading', { name: /ready/ }).first().waitFor()
        if (await page.getByTestId('http-error-page').count()) throw new Error('error page still shown after navigating')
      }
    } finally {
      await page.close()
    }
  })

  await report.step('abort(503) keeps its status and Retry-After header', async () => {
    const { res, page } = await errorPageShows('/e2e/maintenance', { status: 503 })
    await page.close()
    if (res.headers.get('retry-after') !== '120') throw new Error(`Retry-After ${res.headers.get('retry-after')}`)
  })

  if (production) {
    await report.step("a crash gives a browser the app's 5xx page, without the error", async () => {
      const { page } = await errorPageShows('/e2e/boom', { status: 500, texts: ['Reference'], absent: ['E2E_BOOM'] })
      await page.close()
    })
  }

  if (hosted) {
    if (!production) {
      await report.step('make:page adds a page, made to throw while rendering', async () => {
        makeCrashPage()
        // Vite picks up the new page and route; no restart involved.
        await waitFor(() => fetch(`${base}/crash`, html).then((r) => r.status !== 404), { what: '/crash to exist' })
      })
    }

    const page = await browser.newPage()
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await report.step('the server answers the broken page without crashing', async () => {
      const res = await fetch(`${base}/crash`, html)
      const body = await res.text()
      // Either the server rendered the error page (500), or rendering
      // failed and the browser gets the page to render itself (200).
      if (![200, 500].includes(res.status)) throw new Error(`status ${res.status}`)
      if (!body.includes('</html>')) throw new Error('incomplete document')
      if (production && body.includes(CRASH)) throw new Error('production HTML leaks the error message')
    })

    await report.step("the starter's error page replaces the broken page", async () => {
      await page.goto(`${base}/crash`)
      // Dev opens Vite's overlay when server rendering failed; close it.
      if (!production) await page.keyboard.press('Escape').catch(() => {})
      const errorPage = page.getByTestId('error-page')
      await errorPage.waitFor({ timeout: 15000 })
      await errorPage.getByRole('heading', { name: 'Something went wrong' }).waitFor()
      const shown = await errorPage.innerText()
      if (!production && !shown.includes(CRASH)) throw new Error('dev error page does not show the error')
      if (production && shown.includes(CRASH)) throw new Error('production error page shows the error message')
    })

    await report.step('leaving the broken page clears the error', async () => {
      await page.evaluate(() => document.querySelector('vite-error-overlay')?.remove())
      await page.getByTestId('error-page').getByRole('link', { name: 'Go home' }).click()
      await page.waitForURL(`${base}/`)
      await page.getByRole('heading', { name: /ready/ }).first().waitFor()
      if (await page.getByTestId('error-page').count()) throw new Error('error page still shown')
    })

    await report.step('no page errors escaped the error boundary', async () => {
      const escaped = pageErrors.filter((m) => !m.includes(CRASH))
      if (escaped.length) throw new Error(escaped.join('\n'))
    })
  } else {
    await report.step('an unknown URL renders the app 404 page with status 404', async () => {
      const res = await fetch(`${base}/e2e/does/not/exist`, html)
      if (res.status !== 404) throw new Error(`expected 404, got ${res.status}`)
    })

    if (!production) {
      const file = path.join(appDir, 'app', 'pages', 'ErrorCheck.tyx')
      await report.step('a page with a template error shows the dev error page, naming the file', async () => {
        fs.writeFileSync(file, `page ErrorCheck\n\ntemplate\n  <div><p>mismatched</span></div>\n`)
        try {
          const res = await waitFor(async () => {
            const r = await fetch(`${base}/errorcheck`, html)
            return r.status === 404 ? null : r
          }, { timeout: 30000, what: '/errorcheck to be routed' })
          const body = await res.text()
          if (res.status !== 500) throw new Error(`expected 500, got ${res.status}`)
          if (!body.includes('ErrorCheck.tyx')) throw new Error('the error page does not name the file')
        } finally {
          fs.rmSync(file, { force: true })
        }
      })
    }
  }
} finally {
  if (hosted && !keep && !production) restoreSnapshot(frontendDir, before)
  if (!keep && !production) removeRoutes?.()
  await browser.close()
  report.print()
  process.exitCode = report.failed ? 1 : 0
}
