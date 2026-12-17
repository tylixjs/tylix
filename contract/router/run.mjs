// The router contract on every backend (contract/router/README.md; RT3):
// each implementation answers every case in vectors.json, and every answer
// must be the one the vector expects.
//
//   node contract/router/run.mjs                   Node, Rust and Go
//   node contract/router/run.mjs --only node,rust  the backends named
//
// Node is @tylix/router/match. Rust is the tylix-router crate
// (examples/router_conformance.rs), Go the router package
// (internal/cmd/router-conformance); each prints its answers as JSON.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { matchRouteRules } from '../../packages/router/src/rules.js'
import { matchLocalized } from '../../packages/router/src/locales.js'
import { buildPath, createMatcher, createRedirects, pageRoute, pageRouteId, parseLocation, rankPages, validateRoutes } from '../../packages/router/src/match.js'
import { selectBackends, wanted } from '../lib/backends.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const vectorsFile = path.join(here, 'vectors.json')
const vectors = JSON.parse(fs.readFileSync(vectorsFile, 'utf8'))
const args = process.argv.slice(2)
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null

const plain = (value) => JSON.parse(JSON.stringify(value))

// What every case expects, per module, in the shape the programs answer.
export function expected(v) {
  const cases = (group) => group.cases.map((c) => c.expect)
  return {
    matching: v.matching.map(cases),
    building: v.building.map((c) => c.expect),
    location: v.location.map((c) => c.expect),
    pages: v.pages.map((c) => ({ route: c.route, id: c.id })),
    ranking: v.ranking.map((c) => c.ranked),
    validation: v.validation.map((c) => c.expect),
    redirects: v.redirects.map(cases),
    rules: v.rules.map(cases),
    locales: v.locales.map(cases),
  }
}

// @tylix/router/match's answers.
export function nodeAnswers(v) {
  const splitTarget = (t) => {
    const at = t.indexOf('?')
    return at === -1 ? [t, ''] : [t.slice(0, at), t.slice(at)]
  }
  return plain({
    matching: v.matching.map((group) => {
      const matcher = createMatcher(group.routes.map((p) => ({ path: p })))
      return group.cases.map((c) => {
        const hit = matcher.match(c.path)
        if (!hit) return null
        const route = group.routes.indexOf(hit.route.path)
        return hit.error ? { route, error: hit.error } : { route, params: hit.params }
      })
    }),
    building: v.building.map((c) => {
      try {
        return { path: buildPath(c.pattern, c.params, c.search) }
      } catch {
        return { error: true }
      }
    }),
    location: v.location.map((c) => parseLocation(c.target)),
    pages: v.pages.map((c) => ({ route: pageRoute(c.file), id: pageRouteId(c.file) })),
    ranking: v.ranking.map((c) => rankPages(c.discovered.map((p) => ({ path: p }))).map((r) => r.path)),
    validation: v.validation.map((c) => validateRoutes(c.routes).map((p) => ({ index: p.index, code: p.code }))),
    redirects: v.redirects.map((group) => {
      const table = createRedirects(group.redirects)
      return group.cases.map((c) => {
        const hit = table.match(...splitTarget(c.target))
        return hit ? { status: hit.status, location: hit.location } : null
      })
    }),
    rules: v.rules.map((group) => group.cases.map((c) => matchRouteRules(group.rules, c.method, c.target))),
    locales: v.locales.map((group) => {
      const matcher = createMatcher(group.routes.map((p) => ({ path: p })))
      const matchPage = (p) => {
        const hit = matcher.match(p)
        if (!hit) return null
        const route = group.routes.indexOf(hit.route.path)
        return hit.error ? { route, error: hit.error } : { route, params: hit.params }
      }
      return group.cases.map((c) => {
        const r = matchLocalized(group.settings, matchPage, ...splitTarget(c.target))
        return r === null ? null : r.redirect ? { redirect: r.redirect } : { ...r.page, locale: r.locale }
      })
    }),
  })
}

// [{ module, index, got, want }] where the answers differ.
export function compare(answers, want) {
  const failures = []
  for (const [module, cases] of Object.entries(want)) {
    cases.forEach((w, index) => {
      const got = answers?.[module]?.[index]
      if (!isDeepStrictEqual(plain(got ?? null), plain(w))) failures.push({ module, index, got: got ?? null, want: w })
    })
  }
  return failures
}

const want = expected(vectors)
// matching and redirects are groups of cases; every other module is a list.
const GROUPED = new Set(['matching', 'redirects', 'rules', 'locales'])
const size = (module, cases) => (GROUPED.has(module) ? cases.flat(1).length : cases.length)
const total = Object.entries(want).reduce((n, [m, cases]) => n + size(m, cases), 0)
const counts = Object.entries(want)
  .map(([m, cases]) => `${m} ${size(m, cases)}`)
  .join(', ')

let failed = false
function report(name, answers) {
  const failures = compare(answers, want)
  if (failures.length === 0) {
    console.log(`✔ ${name}: ${total}/${total} cases (${counts})`)
    return
  }
  failed = true
  console.log(`✘ ${name}: ${failures.length} of ${total} cases disagree`)
  for (const f of failures.slice(0, 20)) console.log(`    ${f.module}[${f.index}]\n      got  ${JSON.stringify(f.got)}\n      want ${JSON.stringify(f.want)}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (wanted(only, 'node')) report('node', nodeAnswers(vectors))
  for (const backend of selectBackends(only, { module: 'router' })) {
    const bin = backend.fixture('router')
    const result = spawnSync(bin, [vectorsFile], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    if (result.status !== 0) {
      failed = true
      console.log(`✘ ${backend.name}: ${bin} exited ${result.status ?? result.signal}\n${result.stderr}`)
      continue
    }
    report(backend.name, JSON.parse(result.stdout))
  }
  if (failed) process.exitCode = 1
}
