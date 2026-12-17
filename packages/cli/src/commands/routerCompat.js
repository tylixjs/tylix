// tylix router:compat [--json]
// tylix upgrade [--write]
//
// The router's update ladder (docs/roadmap/ROUTER.md): router:compat lists
// what changes, page by page, when an app moves to the Tylix router; upgrade
// moves a hosted frontend's hand-written routes to folder pages
// (upgrade/routerUpgrade.js).
//
// Native .tyx apps: what the router engine (navigation.engine: "router")
// does differently from the classic one for each page, and pages whose URL
// changed with route groups (3.0). Hosted frontends on their framework's
// router: what `tylix upgrade` would do and which router APIs need a
// person. Hosted frontends on the Tylix router: pages in groups.
import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, loadConfig, loadEnv, resolveViewsDir } from '@tylix/shared'
import { pageRouteTable } from '../server/pageRoutes.js'
import { applyRouterUpgrade, planRouterUpgrade, routerImports } from '../upgrade/routerUpgrade.js'

const posix = (p) => p.split(path.sep).join('/')
const isGroup = (segment) => segment.length > 1 && segment.startsWith('_')

// A page file's path before route groups (3.0): every folder counted.
export function pathBeforeGroups(page) {
  const parts = page.replace(/\.[^./]+$/, '').split('/')
  const segments = parts
    .map((s, i) => (i === parts.length - 1 && s === 'Index' ? null : /^\[(.+)\]$/.test(s) ? `:${s.slice(1, -1)}` : s.toLowerCase()))
    .filter((s) => s !== null)
  return `/${segments.join('/')}`
}

// The engine is "router" unless the config names "classic" (the 2.x
// default); `explicit` says whether the config names one at all.
function navigationOf(config) {
  const nav = config.navigation
  if (typeof nav === 'string' || nav == null) return { mode: nav ?? 'document', engine: 'router', explicit: false }
  return { mode: nav.mode ?? 'document', engine: nav.engine ?? 'router', explicit: nav.engine != null }
}

// { kind: 'native' | 'hosted' | 'none', engine, mode, pages: [{ page,
//   path, changes: [{ change, when }] }], notes: [string], upgrade? }
export async function collectCompat(baseDir) {
  await loadEnv(baseDir)
  const config = await loadConfig(baseDir, await detectLanguage(baseDir))
  const nativeDir = path.join(baseDir, 'app', 'pages')
  const hasNative = await fs.access(nativeDir).then(() => true, () => false)

  if (hasNative) {
    const { mode, engine, explicit } = navigationOf(config)
    const ssr = config.ssr === true || config.ssr?.enabled === true
    const { routes } = await pageRouteTable(baseDir, { language: config.compiler })
    const pages = []
    for (const route of routes) {
      if (route.alias) continue
      const changes = []
      const source = await fs.readFile(path.join(baseDir, route.source), 'utf8').catch(() => '')
      if (mode === 'client') {
        if (route.permissions.length) {
          changes.push({ when: 'router engine', change: 'navigates in place after the server checks the visitor (a guest goes to /login?next=…, a visitor without the permission sees the forbidden screen at its address); the classic engine reloads the page' })
        }
        if (/\bautofocus\b/.test(source)) changes.push({ when: 'router engine', change: 'its [autofocus] element gets focus after a navigation' })
        if (ssr && (route.needs.length || route.prefetch.length || /^load\b/m.test(source))) {
          changes.push({ when: 'router engine with ssr', change: 'its data comes with the navigation from /_tylix/nav: the server makes these API calls for the visitor, not the browser' })
        }
      }
      const folders = route.page.split('/').slice(0, -1)
      if (folders.some(isGroup)) {
        changes.push({ when: 'since 3.0', change: `its URL is ${route.path}; before route groups it was ${pathBeforeGroups(route.page)}` })
      }
      if (changes.length) pages.push({ page: route.source, path: route.path, changes })
    }
    const notes = []
    if (mode !== 'client') {
      notes.push(`navigation is "${mode}": every link loads the page, so the engine changes nothing until navigation is { mode: "client" }`)
    } else if (engine === 'classic') {
      notes.push(
        'navigateTo() and router.navigate() resolve to { status } (completed, redirected, cancelled, blocked, superseded, failed, reloaded)',
        'a newer navigation supersedes one in flight; router.block(() => dirty) guards leaving a page',
        'focus moves to the new page, and the title is announced',
        'tylix:navigateerror (503, offline) and tylix:updateavailable (a new deploy) can be listened for',
        'hover prefetch stops with Save-Data or on 2G, and keeps 20 pages at most',
      )
    } else if (explicit) {
      notes.push('navigation.engine is "router": the changes above are how pages behave now')
    } else {
      notes.push(
        'the router engine is the default since 3.0: the changes above are how pages behave now',
        'to keep the 2.x behavior for a while, set navigation: { mode: "client", engine: "classic" } (supported through 3.x)',
      )
    }
    return { kind: 'native', engine, mode, pages, notes }
  }

  const viewsDir = resolveViewsDir(baseDir)
  if (config.frontend?.router === 'tylix') {
    const { hostedPageTable } = await import('../frontend/hostedPages.js')
    const table = await hostedPageTable(baseDir)
    const pages = table.pages
      .filter((p) => !p.alias && p.file.split('/').slice(0, -1).some(isGroup))
      .map((p) => ({ page: posix(path.relative(baseDir, path.join(viewsDir, 'pages', p.file))), path: p.path, changes: [{ when: 'since 3.0', change: `its URL is ${p.path}; before route groups it was ${pathBeforeGroups(p.file)}` }] }))
    return { kind: 'hosted', engine: 'tylix', mode: 'client', pages, notes: ['the frontend routes with the Tylix router already'] }
  }

  const plan = await planRouterUpgrade(baseDir)
  if (!plan.routeFile) return { kind: 'none', pages: [], notes: ['no .tyx pages and no route file of react-router, vue-router, @angular/router or the old Svelte starter under app/views'] }
  const pages = plan.moves.map((m) => ({
    page: posix(path.relative(baseDir, m.from)),
    path: m.path === '*' ? '(not found)' : m.path,
    changes: [{ when: 'tylix upgrade', change: m.skip ? 'stays where it is (its target exists)' : `moves to ${posix(path.relative(baseDir, m.to))}` }],
  }))
  return { kind: 'hosted', engine: plan.framework, mode: 'client', pages, notes: [...plan.problems, ...plan.manual], upgrade: plan }
}

function printImports(baseDir, imports) {
  if (!imports.length) return
  console.log('\nFramework router imports to change when you switch:')
  // One heading per file and module, however many import lines it has.
  const byFile = new Map()
  for (const i of imports) {
    const key = `${posix(path.relative(baseDir, i.file))} (${i.module})`
    byFile.set(key, [...(byFile.get(key) ?? []), ...i.names])
  }
  for (const [heading, names] of byFile) {
    console.log(`  ${heading}`)
    for (const n of names) console.log(`    ${n.name} → ${n.becomes}`)
  }
}

export async function routerCompat(args = []) {
  const baseDir = process.cwd()
  const result = await collectCompat(baseDir)
  if (args.includes('--json')) {
    const { upgrade, ...rest } = result
    console.log(JSON.stringify({ ...rest, ...(upgrade ? { imports: upgrade.imports.map((i) => ({ ...i, file: posix(path.relative(baseDir, i.file)) })) } : {}) }, null, 2))
    return
  }
  const title =
    result.kind === 'native'
      ? `Native pages (navigation ${result.mode}, engine ${result.engine})`
      : result.kind === 'hosted'
        ? `Hosted frontend (${result.engine === 'tylix' ? 'Tylix router' : result.engine})`
        : 'Nothing to check'
  console.log(title)
  if (result.pages.length === 0 && result.kind !== 'none') console.log('  No page behaves differently.')
  for (const p of result.pages) {
    console.log(`\n  ${p.path}  ${p.page}`)
    for (const c of p.changes) console.log(`    [${c.when}] ${c.change}`)
  }
  if (result.notes.length) {
    console.log(result.kind === 'native' ? '\nFor every page with the router engine:' : '\nNotes:')
    for (const n of result.notes) console.log(`  - ${n}`)
  }
  if (result.upgrade) printImports(baseDir, result.upgrade.imports)
}

export async function upgrade(args = []) {
  const baseDir = process.cwd()
  await loadEnv(baseDir)
  const config = await loadConfig(baseDir, await detectLanguage(baseDir))
  if (config.frontend?.router === 'tylix') {
    console.log('✔ The frontend routes with the Tylix router already. Run "tylix router:compat" for pages that behave differently.')
    return
  }
  const plan = await planRouterUpgrade(baseDir)
  if (!plan.routeFile) {
    console.log('Nothing to upgrade: no route file of react-router, vue-router, @angular/router or the old Svelte starter under app/views.')
    return
  }
  const rel = (f) => posix(path.relative(baseDir, f))
  const write = args.includes('--write')
  console.log(`${write ? 'Moving' : 'Would move'} the routes of ${rel(plan.routeFile)} (${plan.framework}) to folder pages:`)
  for (const m of plan.moves) console.log(`  ${(m.path === '*' ? 'not found' : m.path).padEnd(22)} ${rel(m.from)} → ${m.skip ? '(stays: target exists)' : rel(m.to)}`)
  for (const m of plan.metas) console.log(`  meta ${JSON.stringify(m.meta)} in ${rel(m.file)}`)
  if (plan.layout) console.log(`  layout: ${rel(plan.layout.file)} re-exports ${rel(plan.layout.source)}`)
  for (const u of plan.unrouted) console.log(`  not a route: ${rel(u.from)} → ${rel(u.to)}`)
  if (plan.problems.length) {
    console.log('\nLeft for you (the upgrade could not read these):')
    for (const p of plan.problems) console.log(`  ⚠ ${p}`)
  }
  if (write) {
    const { written } = await applyRouterUpgrade(baseDir, plan)
    console.log(`\n✔ ${written.length} file(s) written. Imports of moved files are updated, ${rel(plan.routeFile)} included, so the app still runs on its current router.`)
  } else {
    console.log('\nNothing written yet: run "tylix upgrade --write" (commit first, so the moves are easy to review).')
  }
  console.log('\nThen, by hand:')
  for (const m of plan.manual) console.log(`  - ${m}`)
  // After the moves, under the files' new names.
  printImports(baseDir, write ? (await routerImports(plan.viewsDir)).filter((i) => i.file !== plan.routeFile) : plan.imports)
}
