// tylix check [paths...] [--typecheck | --no-typecheck] [--no-backend | --backend] [--format=pretty|json|github]
//
// Parses (and, in TypeScript projects, typechecks) every .tyx file
// under app/ -- pages, components, layouts and capabilities -- and
// reports each problem with its file, line and column. A template name that
// nothing declares and a component tag no component has are warnings, the
// same as in the editor: they compile, and show nothing. With a compiled
// backend (Rust: cargo check, Go: go vet), it runs that on server/ too,
// unless paths or --no-backend are given; --backend runs only that. Exits 1 when anything is wrong,
// so it can gate CI.
//
//   --format=github  prints GitHub Actions annotations, so errors show
//                    up inline on the pull request.
import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, loadConfig, exists as pathExists } from '@tylix/shared'
import { withRouteRules } from '../server/routeRules.js'
import { loadTranslations, messageKeysUsed, translationGaps, LANG_DIR } from '../server/i18n.js'
import { pageRouteTable } from '../server/pageRoutes.js'
import { loadApiHelpersForTypecheck } from '../server/pageSources.js'

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.tylix'])

async function walkTyx(target, out = []) {
  const stat = await fs.stat(target).catch(() => null)
  if (!stat) return out
  if (stat.isFile()) {
    if (target.endsWith('.tyx')) out.push(target)
    return out
  }
  for (const entry of await fs.readdir(target, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
    await walkTyx(path.join(target, entry.name), out)
  }
  return out
}

export { loadApiHelpersForTypecheck }

// What the app's files give a template without declaring it there: its
// capabilities, the components under app/pages/components, and what any
// file imports (a component's imports are there for the pages that use it).
// Read from the whole app, also when only some files are checked.
async function appNames(baseDir, { componentRegistry, detectTyxKind, extractImports }) {
  const files = await walkTyx(path.join(baseDir, 'app'))
  const capabilities = new Set()
  const components = new Set(componentRegistry(baseDir, files).keys())
  for (const file of files) {
    const source = await fs.readFile(file, 'utf-8')
    const { kind, name } = detectTyxKind(source)
    if (kind === 'capability') capabilities.add(name)
    if (kind !== 'page' && kind !== 'component') continue
    try {
      for (const i of extractImports(source).imports) for (const n of i.names) components.add(n.local)
    } catch {
      // Bad import lines are an error of that file.
    }
  }
  return { capabilities, components }
}

// lintTyx's warnings in the shape of diagnoseTyx's.
function nameWarnings(found, source, offsetToPosition) {
  return found.map(({ code, start, end, message }) => {
    const from = offsetToPosition(source, start)
    const to = offsetToPosition(source, end)
    return { severity: 'warning', origin: 'names', code, message, line: from.line, column: from.column, endLine: to.line, endColumn: to.column, offset: start, length: end - start }
  })
}

// Project settings check needs: the compiler switches from tylix.config
// and whether to typecheck (TypeScript projects do, like `tylix dev`).
async function projectSettings(baseDir) {
  const language = await detectLanguage(baseDir)
  let compiler = withRouteRules({}, baseDir)
  let configError = null
  let config = null
  try {
    config = await loadConfig(baseDir, language)
    compiler = withRouteRules(config?.compiler, baseDir)
  } catch (err) {
    configError = err
  }
  return { language, compiler, configError, config }
}

/**
 * Checks .tyx files and returns
 *   { files: [{ file, kind, diagnostics, warnings }], errorCount, checked }
 * without printing anything. `lint: false` leaves out the warnings for
 * unknown names and components.
 */
export async function runCheck({
  baseDir = process.cwd(),
  paths = [],
  typecheck,
  lint = true,
} = {}) {
  const compiler = await import('@tylix/compiler')
  const { diagnoseTyx } = compiler
  const settings = await projectSettings(baseDir)
  const doTypecheck = typecheck ?? settings.language === 'typescript'
  const apiHelpersSource = doTypecheck ? await loadApiHelpersForTypecheck(baseDir) : ''

  const roots = paths.length > 0 ? paths.map((p) => path.resolve(baseDir, p)) : [path.join(baseDir, 'app')]
  const files = []
  for (const root of roots) await walkTyx(root, files)
  files.sort()

  // app/lang: a file that doesn't load is an error; t("key") with a key
  // the default locale lacks is one too, in the .tyx file that uses it.
  let translations = null
  let i18nError = null
  try {
    translations = loadTranslations(baseDir, settings.config?.i18n)
  } catch (err) {
    i18nError = err.message
  }
  const known = translations ? translations.messages[translations.default] : null

  const names = lint ? await appNames(baseDir, compiler) : null

  const results = []
  let errorCount = i18nError ? 1 : 0
  let checked = 0
  for (const file of files) {
    const source = await fs.readFile(file, 'utf-8')
    const diagnosed = diagnoseTyx(source, {
      language: settings.compiler,
      typecheck: doTypecheck,
      apiHelpersSource,
    })
    const { kind, diagnostics, warnings = [] } = diagnosed
    if (kind === 'other') continue
    if (names && !diagnostics.some((d) => d.origin !== 'typecheck')) {
      warnings.push(...nameWarnings(compiler.lintTyx({ ...diagnosed, text: source, file }, names), source, compiler.offsetToPosition))
      warnings.sort((a, b) => a.offset - b.offset)
    }
    if (known) {
      for (const use of messageKeysUsed(source)) {
        if (use.key in known) continue
        diagnostics.push({
          line: use.line,
          column: use.column,
          endLine: use.line,
          endColumn: use.column + use.key.length,
          offset: use.offset,
          length: use.key.length,
          severity: 'error',
          message: `No message "${use.key}" in ${LANG_DIR}/${translations.default}.json`,
          origin: 'i18n',
        })
      }
    }
    checked++
    errorCount += diagnostics.length
    results.push({ file, source, kind, diagnostics, warnings })
  }

  // The page route table (contract/router): a route ID used twice or a bad
  // `id` in meta is an error in the page; a page that can never be shown is
  // a warning. Pages that don't parse are reported above already.
  const routeWarnings = []
  if (paths.length === 0) {
    try {
      const table = await pageRouteTable(baseDir, { language: settings.compiler })
      for (const p of table.problems) {
        if (p.code === 'page-error') continue
        if (p.severity !== 'error') {
          routeWarnings.push(p)
          continue
        }
        const entry = results.find((r) => path.relative(baseDir, r.file).split(path.sep).join('/') === p.file)
        if (!entry) continue
        const offset = entry.source.split('\n').slice(0, p.line - 1).reduce((n, l) => n + l.length + 1, 0) + p.column - 1
        entry.diagnostics.push({ line: p.line, column: p.column, endLine: p.line, endColumn: p.column + 1, offset, length: 1, severity: 'error', message: p.message, origin: 'routes' })
        errorCount++
      }
      // Route IDs written in .tyx files (href(), navigateTo(),
      // router.navigate()) must name a page, with its params and allowed
      // search values (routes/routeRefs.js).
      if (table.routes.length) {
        const { findRouteRefs, checkRouteRefs } = await import('../routes/routeRefs.js')
        for (const entry of results) {
          for (const p of checkRouteRefs(findRouteRefs(entry.source, entry.file), table.routes)) {
            const offset = entry.source.split('\n').slice(0, p.line - 1).reduce((n, l) => n + l.length + 1, 0) + p.column - 1
            entry.diagnostics.push({ line: p.line, column: p.column, endLine: p.line, endColumn: p.column + 1, offset, length: 1, severity: 'error', message: p.message, origin: 'routes' })
            errorCount++
          }
        }
      }
    } catch {
      // A pages folder that can't be read is reported by the files above.
    }
  }

  // A hosted frontend on the Tylix router: route IDs written in its
  // source must name a page, with its params and allowed search values
  // (routes/routeRefs.js). Bad page meta or search rules are errors too.
  const routeErrors = paths.length === 0 ? await hostedRouteErrors(baseDir, settings.config) : []
  errorCount += routeErrors.length

  return {
    routeWarnings,
    routeErrors,
    files: results,
    errorCount,
    checked,
    typecheck: doTypecheck,
    settings,
    i18n: { error: i18nError, gaps: translationGaps(translations) },
  }
}

const SOURCE_FILE = /\.(jsx?|tsx?|mjs|vue|svelte)$/

async function walkSources(dir, out = []) {
  let entries = []
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walkSources(full, out)
    } else if (SOURCE_FILE.test(entry.name) && !/\.(d|generated)\.[jt]s$|\.generated\.d\.ts$/.test(entry.name)) out.push(full)
  }
  return out
}

// [{ file (relative), line, column, message }] for a hosted app on the
// Tylix router; [] for any other app.
export async function hostedRouteErrors(baseDir, config) {
  const { usesTylixRouter, hostedPageTable } = await import('../frontend/hostedPages.js')
  if (!usesTylixRouter(config)) return []
  const { resolveViewsDir } = await import('@tylix/shared')
  const { findRouteRefs, checkRouteRefs } = await import('../routes/routeRefs.js')
  const viewsDir = resolveViewsDir(baseDir)
  const table = await hostedPageTable(baseDir)
  const rel = (file) => path.relative(baseDir, file).split(path.sep).join('/')
  const out = table.problems.map((p) => ({ file: rel(path.join(viewsDir, 'pages', p.file)), line: 1, column: 1, message: p.message }))
  for (const file of (await walkSources(viewsDir)).sort()) {
    const source = await fs.readFile(file, 'utf8')
    for (const p of checkRouteRefs(findRouteRefs(source, file), table.pages)) out.push({ file: rel(file), ...p })
  }
  return out
}

// The compiled backend's linter (cargo check, go vet), or null when the app has
// none. Resolves { label, command, ok, output, diagnostics }.
export async function runBackendLint({ baseDir = process.cwd() } = {}) {
  let config
  try {
    config = await loadConfig(baseDir, await detectLanguage(baseDir))
  } catch {
    return null
  }
  const { backendDriver } = await import('../server/backends/index.js')
  const driver = backendDriver(config?.backend)
  if (!driver?.lint || !driver.present(baseDir)) return null
  const result = await driver.lint(baseDir)
  return { label: driver.label, command: driver.lintCommand, dir: driver.dir(baseDir), ...result }
}

// Warnings, not errors: a missing message shows the default locale's.
function gapLines(gaps) {
  const list = (keys) => keys.slice(0, 5).join(', ') + (keys.length > 5 ? `, and ${keys.length - 5} more` : '')
  const lines = []
  for (const { locale, missing, extra } of gaps) {
    if (missing.length) lines.push(`${locale}.json lacks ${missing.length} message(s), shown from the default: ${list(missing)}`)
    if (extra.length) lines.push(`${locale}.json has ${extra.length} message(s) the default lacks, never used as a fallback: ${list(extra)}`)
  }
  return lines
}

function escapeGithub(text) {
  return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

// What runCheck gives for no files (--backend).
const NOTHING = { files: [], errorCount: 0, checked: 0, routeWarnings: [], routeErrors: [], settings: {}, i18n: { error: null, gaps: [] } }

export async function check(args = []) {
  const baseDir = process.cwd()
  const formatArg = args.find((a) => a.startsWith('--format='))
  const format = formatArg ? formatArg.slice('--format='.length) : 'pretty'
  if (!['pretty', 'json', 'github'].includes(format)) {
    console.error(`Unknown --format "${format}" (expected pretty, json or github)`)
    process.exit(1)
  }
  const typecheck = args.includes('--typecheck')
    ? true
    : args.includes('--no-typecheck')
      ? false
      : undefined
  const paths = args.filter((a) => !a.startsWith('--'))

  const { formatDiagnostic } = await import('@tylix/compiler')
  const backendOnly = args.includes('--backend')
  const result = backendOnly ? NOTHING : await runCheck({ baseDir, paths, typecheck })
  const rel = (file) => path.relative(baseDir, file) || file
  const lint = backendOnly || (paths.length === 0 && !args.includes('--no-backend')) ? await runBackendLint({ baseDir }) : null
  // A failure with no file:line (a module that can't be fetched) still counts.
  const lintProblems = lint ? (lint.diagnostics.length || (lint.ok ? 0 : 1)) : 0

  if (format === 'json') {
    const out = result.files.flatMap((f) =>
      [...f.diagnostics, ...(f.warnings ?? [])].map(({ offset, ...d }) => ({ file: rel(f.file), ...d, offset })),
    )
    for (const { file, line, column, endLine, endColumn, message, origin } of lint?.diagnostics ?? []) {
      out.push({ file: rel(file), line, column, endLine, endColumn, message, origin })
    }
    if (lint && !lint.ok && lint.diagnostics.length === 0) out.push({ file: null, message: lint.output.trim(), origin: lint.command })
    if (result.i18n.error) out.push({ file: LANG_DIR, message: result.i18n.error, origin: 'i18n' })
    for (const w of result.routeWarnings) out.push({ file: w.file, line: w.line, column: w.column, severity: 'warning', message: w.message, origin: 'routes' })
    for (const e of result.routeErrors) out.push({ file: e.file, line: e.line, column: e.column, severity: 'error', message: e.message, origin: 'routes' })
    console.log(JSON.stringify(out, null, 2))
  } else if (format === 'github') {
    for (const f of result.files) {
      for (const d of f.diagnostics) {
        console.log(
          `::error file=${rel(f.file)},line=${d.line},col=${d.column},endLine=${d.endLine},endColumn=${d.endColumn},title=tylix ${d.origin}::${escapeGithub(d.message)}`,
        )
      }
      for (const w of f.warnings ?? []) {
        console.log(`::warning file=${rel(f.file)},line=${w.line},col=${w.column},title=tylix ${w.origin}::${escapeGithub(w.message)}`)
      }
    }
    for (const d of lint?.diagnostics ?? []) {
      console.log(`::error file=${rel(d.file)},line=${d.line},col=${d.column},title=${lint.command}::${escapeGithub(d.message)}`)
    }
    if (lint && !lint.ok && lint.diagnostics.length === 0) console.log(`::error title=${lint.command}::${escapeGithub(lint.output.trim())}`)
    if (result.i18n.error) console.log(`::error title=tylix i18n::${escapeGithub(result.i18n.error)}`)
    for (const line of gapLines(result.i18n.gaps)) console.log(`::warning title=tylix i18n::${escapeGithub(line)}`)
    for (const w of result.routeWarnings) console.log(`::warning file=${w.file},line=${w.line},col=${w.column},title=tylix routes::${escapeGithub(w.message)}`)
    for (const e of result.routeErrors) console.log(`::error file=${e.file},line=${e.line},col=${e.column},title=tylix routes::${escapeGithub(e.message)}`)
  } else {
    if (result.settings.configError) {
      console.log(`⚠ Could not load the project config (${result.settings.configError.message}); checking with default compiler options.`)
    }
    for (const f of result.files) {
      if (f.diagnostics.length === 0) continue
      console.log(`\n✘ ${rel(f.file)}`)
      for (const d of f.diagnostics) {
        console.log(
          formatDiagnostic(f.source, d, rel(f.file))
            .split('\n')
            .map((l) => `  ${l}`)
            .join('\n'),
        )
      }
    }
    for (const f of result.files) {
      if (!f.warnings?.length) continue
      console.log(`\n⚠ ${rel(f.file)}`)
      for (const w of f.warnings) {
        console.log(formatDiagnostic(f.source, w, rel(f.file)).split('\n').map((l) => `  ${l}`).join('\n'))
      }
    }
    if (result.i18n.error) console.log(`\n✘ ${LANG_DIR}\n  ${result.i18n.error}`)
    const gaps = gapLines(result.i18n.gaps)
    if (gaps.length) {
      console.log(`\n⚠ ${LANG_DIR}`)
      for (const line of gaps) console.log(`  ${line}`)
    }
    if (result.routeWarnings.length) {
      console.log('\n⚠ Page routes')
      for (const w of result.routeWarnings) console.log(`  ${w.file}:${w.line}:${w.column}: ${w.message}`)
    }
    if (result.routeErrors.length) {
      console.log('\n✘ Routes in app/views')
      for (const e of result.routeErrors) console.log(`  ${e.file}:${e.line}:${e.column}: ${e.message}`)
    }
    const bad = result.files.filter((f) => f.diagnostics.length > 0).length
    const what = result.typecheck ? 'parsed and typechecked' : 'parsed'
    const warned = result.files.reduce((n, f) => n + (f.warnings?.length ?? 0), 0)
    const also = warned ? `, ${warned} warning(s)` : ''
    const tyxProblems = result.errorCount - (result.i18n.error ? 1 : 0) - result.routeErrors.length
    if (backendOnly) {
      if (!lint) console.log('No Rust or Go backend here: nothing to check.')
    } else if (tyxProblems === 0) {
      console.log(`${result.i18n.error ? '\n' : ''}✔ ${result.checked} .tyx file(s) ${what}, no problems${also}.`)
    } else {
      console.log(
        `\n${tyxProblems} problem(s) in ${bad} of ${result.checked} .tyx file(s) (${what})${also}.`,
      )
    }
    if (result.i18n.error) console.log(`1 problem in ${LANG_DIR}/.`)
    if (result.routeErrors.length) console.log(`${result.routeErrors.length} route problem(s) in app/views.`)
    if (lint) {
      if (lint.ok) {
        console.log(`✔ ${lint.label} backend: ${lint.command}, no problems.`)
      } else {
        console.log(`\n✘ ${lint.label} backend: ${lint.command}`)
        const lines = lint.diagnostics.length
          ? lint.diagnostics.map((d) => `${rel(d.file)}:${d.line}:${d.column}: ${d.message}`)
          : lint.output.trim().split('\n')
        for (const line of lines) console.log(`  ${line}`)
        console.log(`\n${lintProblems} problem(s) in ${lint.dir}/ (${lint.command}).`)
      }
    }
  }

  if (result.errorCount > 0 || lintProblems > 0) process.exitCode = 1
}
