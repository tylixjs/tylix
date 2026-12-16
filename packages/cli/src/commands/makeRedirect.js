// tylix make:redirect <from> <to> [--status=301]
//
// Adds a redirect to router.redirects in tylix.config (contract/router,
// "Redirects"): `from` a path pattern ("/old-posts/:id"), `to` a path
// ("/posts/:id") or a page's route ID ("posts.$id"). Checked against the
// app's pages and the other redirects first: nothing is written when it is
// wrong.
import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, loadConfig } from '@tylix/shared'
import { REDIRECT_STATUSES } from '@tylix/router/match'
import { pageRouteTable, resolveRedirects } from '../server/pageRoutes.js'

const CONFIG_FILES = ['tylix.config.ts', 'tylix.config.js', 'tylix.config.mjs']

// The index just past the bracket that closes the one at `open`, skipping
// strings and comments; -1 when there is none.
function closingBracket(source, open) {
  const pairs = { '[': ']', '{': '}', '(': ')' }
  const stack = []
  for (let i = open; i < source.length; i++) {
    const c = source[i]
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < source.length && source[i] !== c; i++) if (source[i] === '\\') i++
    } else if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++
    } else if (c === '/' && source[i + 1] === '*') {
      i = source.indexOf('*/', i + 2)
      if (i === -1) return -1
      i++
    } else if (pairs[c]) {
      stack.push(pairs[c])
    } else if (c === ']' || c === '}' || c === ')') {
      if (stack.pop() !== c) return -1
      if (stack.length === 0) return i + 1
    }
  }
  return -1
}

export function redirectEntry({ from, to, status }) {
  return `{ from: ${JSON.stringify(from)}, to: ${JSON.stringify(to)}${status ? `, status: ${status}` : ''} }`
}

// The config source with the redirect added, or null when there is no
// place to put it.
export function addRedirectToConfig(source, redirect) {
  const entry = redirectEntry(redirect)
  const list = /\bredirects\s*:\s*\[/.exec(source)
  if (list) {
    const open = list.index + list[0].length - 1
    const close = closingBracket(source, open)
    if (close === -1) return null
    const inside = source.slice(open + 1, close - 1)
    const indent = /\n([ \t]*)\S/.exec(inside)?.[1] ?? '      '
    const closeIndent = /\n([ \t]*)$/.exec(inside)?.[1] ?? indent.slice(2)
    const body = inside.trimEnd()
    const comma = body.trim() === '' || body.endsWith(',') || body.endsWith('[') ? '' : ','
    return `${source.slice(0, open + 1)}${body}${comma}\n${indent}${entry},\n${closeIndent}${source.slice(close - 1)}`
  }
  const router = /\brouter\s*:\s*\{/.exec(source)
  if (router) {
    const at = router.index + router[0].length
    return `${source.slice(0, at)}\n    redirects: [\n      ${entry},\n    ],${source.slice(at)}`
  }
  const open = /export\s+default\s+(?:defineConfig\s*\(\s*)?\{[ \t]*\n?/.exec(source)
  if (!open) return null
  const at = open.index + open[0].length
  const block = `  // Redirects, applied before pages on every backend: \`to\` is a path or\n  // a page's route ID (tylix routes lists them). 302 unless status says.\n  router: {\n    redirects: [\n      ${entry},\n    ],\n  },\n`
  return source.slice(0, at) + (source[at - 1] === '\n' ? '' : '\n') + block + source.slice(at)
}

export async function makeRedirect(args = []) {
  const baseDir = process.cwd()
  const [from, to] = args.filter((a) => !a.startsWith('--'))
  const statusArg = args.find((a) => a.startsWith('--status='))
  const status = statusArg ? Number(statusArg.slice('--status='.length)) : undefined
  if (!from || !to) {
    console.error('Usage: tylix make:redirect <from> <to> [--status=301]\n  e.g. tylix make:redirect /old-posts/:id posts.$id --status=301')
    process.exitCode = 1
    return
  }
  if (status !== undefined && !REDIRECT_STATUSES.includes(status)) {
    console.error(`✘ --status must be one of ${REDIRECT_STATUSES.join(', ')}.`)
    process.exitCode = 1
    return
  }

  let file = null
  for (const name of CONFIG_FILES) {
    const full = path.join(baseDir, name)
    if (await fs.stat(full).catch(() => null)) {
      file = full
      break
    }
  }
  if (!file) {
    console.error('✘ No tylix.config.ts or tylix.config.js here. Run this in a Tylix app.')
    process.exitCode = 1
    return
  }

  const config = await loadConfig(baseDir, await detectLanguage(baseDir))
  const existing = config.router?.redirects ?? []
  const source = await fs.readFile(file, 'utf8')
  // The text too: a config module imported earlier in this process is cached.
  const written = new RegExp(`\\bfrom\\s*:\\s*(["'\`])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1`).test(source)
  if (written || existing.some((r) => r?.from === from)) {
    console.error(`✘ router.redirects already has a redirect from "${from}".`)
    process.exitCode = 1
    return
  }
  const redirect = { from, to, ...(status ? { status } : {}) }
  const { withRouteRules } = await import('../server/routeRules.js')
  const { routes } = await pageRouteTable(baseDir, { language: withRouteRules(config.compiler, baseDir) })
  const { problems } = resolveRedirects([...existing, redirect], routes)
  const mine = problems.filter((p) => p.index === existing.length)
  const errors = mine.filter((p) => p.severity === 'error')
  if (errors.length) {
    for (const p of errors) console.error(`✘ ${p.message}`)
    process.exitCode = 1
    return
  }

  const next = addRedirectToConfig(source, redirect)
  if (next === null) {
    console.error(`✘ Couldn't find where to add it in ${path.basename(file)}. Add this to router.redirects yourself:\n  ${redirectEntry(redirect)}`)
    process.exitCode = 1
    return
  }
  await fs.writeFile(file, next)
  const target = to.startsWith('/') ? to : `${to} (${routes.find((r) => r.id === to)?.path})`
  console.log(`✔ ${path.basename(file)}: ${from} -> ${target}, ${status ?? 302}${status ? '' : ' (temporary; --status=301 for a permanent move)'}`)
  for (const p of mine) console.log(`⚠ ${p.message}`)
}
