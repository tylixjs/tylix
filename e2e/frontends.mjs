// The frontend matrix: every starter, scaffolded fresh from this checkout,
// must pass the same checks in development and in production.
//
//   node e2e/frontends.mjs                         all frontends
//   node e2e/frontends.mjs --only react,vue        some of them
//   node e2e/frontends.mjs --reuse                 keep apps from an earlier run (skips scaffolding)
//   node e2e/frontends.mjs --skip-production       dev checks only
//   node e2e/frontends.mjs --no-ssr                frontend.ssr off (client rendering)
//   node e2e/frontends.mjs --backend go            the API served by the Rust or Go binary: in dev
//                                                  behind tylix dev (rfcs/0003 F4), in production
//                                                  the binary alone (F2, F3)
//
// Per frontend (React, Vue, Svelte and Angular, each with SSR on, plus the
// native .tyx pages):
//   dev         parity.mjs --ssr   auth, routing, API, SSR, hydration
//               hot-reload.mjs     saved files reach the open tab
//               error-pages.mjs    error boundary, 404/400/500 pages
//               passkeys.mjs       add, sign in with and remove a passkey
//               two-factor.mjs     codes from an authenticator app
//               uploads.mjs        a post's cover image
//               early-typing.mjs   a form filled in before the scripts ran
//                                  (with SSR)
//               remember-me.mjs    native only: the login page's checkbox
//               dev-tools.mjs      native only: tylix check, compile error
//                                  locations, runtime overlay, DevTools panel
//   production  tylix build, then tylix start with two workers:
//               parity.mjs --ssr --existing (the account from the dev run)
//               passkeys.mjs, two-factor.mjs, uploads.mjs,
//               early-typing.mjs, remember-me.mjs
//               error-pages.mjs --production
//
// With --backend rust or go (hosted frontends only), the app is scaffolded
// with create-tylix --backend (rfcs/0003 F5), so the API is server/. In
// dev, tylix dev builds and runs it behind the Node frontend host:
// hot-reload.mjs edits server/'s
// posts file and breaks it to see the compile error in the open tab, and
// error-pages.mjs writes its abort() routes in Go or Rust. In production
// tylix build packs dist/client and .tylix/frontend into the binary,
// tylix start runs it (SSR through its render worker,
// contract/frontend/render.md), and parity.mjs logs in with an account
// made through the API and verified with a token signed with AUTH_SECRET.
//
// Apps go in $TYLIX_E2E_DIR (default: <tmp>/tylix-e2e), linked to the
// packages in this checkout. Exits non-zero if any check failed.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sleep, waitFor } from './lib/browser.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORK = process.env.TYLIX_E2E_DIR ?? path.join(os.tmpdir(), 'tylix-e2e')
const BASE_PORT = Number(process.env.BASE_PORT ?? 4300)

const ALL = ['react', 'vue', 'svelte', 'angular', 'tylix']
const flag = (name) => process.argv.includes(name)
const onlyArg = process.argv.indexOf('--only')
const frontends = onlyArg > -1 ? process.argv[onlyArg + 1].split(',') : ALL
for (const f of frontends) {
  if (!ALL.includes(f)) {
    console.error(`Unknown frontend "${f}". Pick from: ${ALL.join(', ')}`)
    process.exit(2)
  }
}
const reuse = flag('--reuse')
const skipProduction = flag('--skip-production')
const noSsr = flag('--no-ssr')
const backendArg = process.argv.indexOf('--backend')
const backend = backendArg > -1 ? process.argv[backendArg + 1] : 'node'
const COMPILED = ['rust', 'go']
if (backend !== 'node') {
  if (!COMPILED.includes(backend)) {
    console.error(`Unknown backend "${backend}". Pick from: node, ${COMPILED.join(', ')}`)
    process.exit(2)
  }
  if (frontends.includes('tylix')) {
    console.error(`--backend ${backend} checks hosted frontends; native pages on ${backend} are e2e/backend.mjs. Use --only react,vue,svelte,angular.`)
    process.exit(2)
  }
}

// Runs a command to completion, appending its output to `log`.
function run(cmd, args, { cwd, env, log }) {
  return new Promise((resolve) => {
    const out = fs.openSync(log, 'a')
    fs.writeSync(out, `\n$ ${cmd} ${args.join(' ')}\n`)
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', out, out] })
    child.on('exit', (code) => {
      fs.closeSync(out)
      resolve(code ?? 1)
    })
  })
}

// Runs one check script, printing its report as it comes.
function check(script, args, { log }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'e2e', script), ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const collect = (chunk) => {
      output += chunk
      process.stdout.write(String(chunk).replace(/^/gm, '    '))
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('exit', (code) => {
      fs.appendFileSync(log, `\n# ${script} ${args.join(' ')}\n${output}`)
      resolve({ ok: code === 0, output })
    })
  })
}

// Starts a long-running tylix command (dev, start) and waits until it
// serves pages. stop() ends it the way Ctrl+C would.
async function serve(appDir, args, { port, env, log }) {
  const out = fs.openSync(log, 'a')
  const child = spawn(process.execPath, [path.join(appDir, 'node_modules', '@tylix', 'cli', 'src', 'index.js'), ...args], {
    cwd: appDir,
    env: { ...process.env, ...env },
    stdio: ['ignore', out, out],
  })
  let exited = false
  child.on('exit', () => {
    exited = true
    fs.closeSync(out)
  })
  const stop = async () => {
    if (exited) return
    child.kill('SIGTERM')
    for (let i = 0; i < 50 && !exited; i++) await sleep(100)
    if (!exited) child.kill('SIGKILL')
  }
  try {
    await waitFor(
      async () => {
        if (exited) throw new Error('the server exited')
        const res = await fetch(`http://localhost:${port}/`, { headers: { Accept: 'text/html' } })
        return res.status < 500
      },
      // tylix dev builds a compiled backend first: a cold cargo build takes minutes.
      { timeout: backend === 'node' ? 120000 : 900000, interval: 500, what: `tylix ${args[0]} on port ${port}` },
    )
  } catch (err) {
    await stop()
    throw err
  }
  return { stop }
}

async function scaffold(frontend, name, log) {
  const args = [
    path.join(ROOT, 'packages', 'create-tylix', 'src', 'index.js'),
    name,
    '--yes',
    '--frontend',
    frontend,
    '--language',
    'ts',
    '--database',
    'sqlite',
    '--auth',
    'yes',
    '--styling',
    'tailwind',
    '--no-git',
    '--backend',
    backend,
  ]
  const code = await run(process.execPath, args, { cwd: WORK, env: { TYLIX_LOCAL: '1' }, log })
  if (code !== 0) throw new Error(`scaffolding failed (see ${log})`)
  linkSafeTypes(path.join(WORK, name))
}

// The @tylix packages are linked from this checkout, so TypeScript follows
// the link and resolves "vue" or "@angular/core" in their .d.ts files from
// the checkout's node_modules, not the app's. When the two installs differ
// by a patch release, the frontend type check fails on types that are the
// same in reality. preserveSymlinks makes it resolve them from the app, as
// an app installed from npm does.
function linkSafeTypes(appDir) {
  const file = path.join(appDir, 'app', 'views', 'tsconfig.json')
  if (!fs.existsSync(file)) return
  // Edited as text: some starters' tsconfig has comments (not JSON).
  const text = fs.readFileSync(file, 'utf8')
  if (text.includes('preserveSymlinks')) return
  const next = text.replace(/"compilerOptions"\s*:\s*\{/, (open) => `${open}\n    "preserveSymlinks": true,`)
  if (next === text) throw new Error(`no compilerOptions in ${file}`)
  fs.writeFileSync(file, next)
}

// frontend.ssr in tylix.config, as text (the starter writes "ssr: true").
function setSsr(appDir, ssr) {
  const file = path.join(appDir, 'tylix.config.ts')
  const text = fs.readFileSync(file, 'utf8')
  if (!/ssr:\s*(true|false)/.test(text)) throw new Error(`no "ssr:" in ${file}`)
  fs.writeFileSync(file, text.replace(/ssr:\s*(true|false)/, `ssr: ${ssr}`))
}

// A verified account made through the production API: register, then the
// verification link's token, signed with AUTH_SECRET as the server signs
// it (the dev mail log that gives the real link doesn't exist here).
async function createAccount(base, authSecret) {
  const { createTokenSigner, sha256Hex } = await import(path.join(ROOT, 'packages', 'auth', 'src', 'index.js'))
  const email = `e2e-${Date.now()}@example.test`
  const password = `e2e-Pass-${Math.random().toString(36).slice(2)}-9`
  const res = await fetch(`${base}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ name: 'E2E User', email, password }),
  })
  const body = await res.json().catch(() => ({}))
  if (res.status !== 201 && res.status !== 200) throw new Error(`register answered ${res.status}: ${JSON.stringify(body)}`)
  const user = body.user ?? body
  const eh = (await sha256Hex(`email-verify:${user.email}`)).slice(0, 32)
  const token = await createTokenSigner({ secret: authSecret }).sign({ uid: user.id, eh }, { type: 'email-verify', expiresIn: '24h' })
  const verify = await fetch(`${base}/api/auth/verify-email?token=${encodeURIComponent(token)}`, { headers: { Accept: 'application/json' } })
  if (verify.status !== 200) throw new Error(`verify-email answered ${verify.status}`)
  return `${email}:${password}`
}

const summary = []

async function runFrontend(frontend, index) {
  const name = `e2e-${frontend}`
  const appDir = path.join(WORK, name)
  const log = path.join(WORK, `${name}.log`)
  const devPort = BASE_PORT + index * 2
  const prodPort = devPort + 1
  const base = (port) => `http://localhost:${port}`
  const hosted = frontend !== 'tylix'
  const compiled = backend !== 'node'
  // parity.mjs and error-pages.mjs check server-rendered HTML with --ssr.
  const ssrArgs = hosted && !noSsr ? ['--ssr'] : []
  const failures = []
  const record = (label, ok) => {
    if (!ok) failures.push(label)
  }

  const mode = hosted ? (noSsr ? 'client rendered' : 'SSR') : 'native pages'
  console.log(`\n==> ${frontend} (${mode}${compiled ? `, ${backend} backend` : ''})  ${appDir}`)
  fs.writeFileSync(log, '')

  if (!reuse || !fs.existsSync(path.join(appDir, 'node_modules'))) {
    fs.rmSync(appDir, { recursive: true, force: true })
    console.log('  scaffolding and installing...')
    await scaffold(frontend, name, log)
  }
  linkSafeTypes(appDir)
  if (hosted) setSsr(appDir, !noSsr)

  // Dev ------------------------------------------------------------------
  let account = null
  let accountWorks = true
  const dev = await serve(appDir, ['dev', '--port', String(devPort)], { port: devPort, env: { APP_DEBUG: 'true' }, log })
  if (dev) console.log(`  tylix dev on :${devPort}`)
  if (dev) try {
    if (hosted) {
      const parity = await check('parity.mjs', [base(devPort), ...ssrArgs], { log })
      record('dev parity', parity.ok)
      // It may have stopped before the account was verified.
      accountWorks = parity.ok
      account = /account: (\S+)/.exec(parity.output)?.[1] ?? null
    } else {
      // The native pages' account, for the passkey checks.
      const secret = /^AUTH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(appDir, '.env'), 'utf8'))?.[1].trim()
      account = await createAccount(base(devPort), secret)
    }
    if (account && accountWorks) record('dev passkeys', (await check('passkeys.mjs', [base(devPort), account], { log })).ok)
    if (account && accountWorks) record('dev two-factor', (await check('two-factor.mjs', [base(devPort), account], { log })).ok)
    if (account && accountWorks) record('dev uploads', (await check('uploads.mjs', [base(devPort), account], { log })).ok)
    if (ssrArgs.length) record('dev early typing', (await check('early-typing.mjs', [base(devPort)], { log })).ok)
    if (!hosted && account && accountWorks) record('dev remember me', (await check('remember-me.mjs', [base(devPort), account], { log })).ok)
    record('dev hot reload', (await check('hot-reload.mjs', [appDir, base(devPort)], { log })).ok)
    // --keep: the throwing page and the abort() route file stay, so the
    // production build has them.
    const keep = !skipProduction ? ['--keep'] : []
    record('dev error pages', (await check('error-pages.mjs', [appDir, base(devPort), ...keep], { log })).ok)
    if (!hosted) record('dev tooling', (await check('dev-tools.mjs', [appDir, base(devPort)], { log })).ok)
  } finally {
    await dev.stop()
  }

  // Production -------------------------------------------------------------
  if (!skipProduction) {
    // Dev's debug build is not needed any more, and a Rust app's debug and
    // release targets together outgrow a small /tmp.
    if (backend === 'rust') fs.rmSync(path.join(appDir, 'server', 'target', 'debug'), { recursive: true, force: true })
    console.log('  tylix build')
    const built = (await run(process.execPath, [path.join(appDir, 'node_modules', '@tylix', 'cli', 'src', 'index.js'), 'build'], { cwd: appDir, log })) === 0
    record('production build', built)
    if (!built) console.log(`    ✘ build failed (see ${log})`)
    else {
      console.log(`  tylix start --workers 2 on :${prodPort}`)
      const env = { NODE_ENV: 'production', AUTH_SECRET: `e2e-${Date.now()}-${Math.random()}`, APP_DEBUG: 'false', APP_URL: base(prodPort) }
      if (compiled) {
        // A fresh database each run: the account is made below.
        const migrated = (await run(process.execPath, [path.join(appDir, 'node_modules', '@tylix', 'cli', 'src', 'index.js'), 'migrate:fresh', '--force'], { cwd: appDir, log })) === 0
        record('production migrate', migrated)
      }
      let prod
      try {
        prod = await serve(appDir, ['start', '--port', String(prodPort), '--workers', '2'], { port: prodPort, env, log })
      } catch (err) {
        console.log(`    ✘ ${err.message} (see ${log})`)
        record('production start', false)
      }
      if (prod) {
        try {
          if (compiled) {
            try {
              account = await createAccount(base(prodPort), env.AUTH_SECRET)
              accountWorks = true
            } catch (err) {
              console.log(`    ✘ creating an account: ${err.message}`)
            }
          }
          if (hosted) {
            if (account) record('production parity', (await check('parity.mjs', [base(prodPort), ...ssrArgs, '--existing', account], { log })).ok)
            else record(`production parity (no account from the ${compiled ? 'API' : 'dev run'})`, false)
          }
          if (account && accountWorks) record('production passkeys', (await check('passkeys.mjs', [base(prodPort), account], { log })).ok)
          if (account && accountWorks) record('production two-factor', (await check('two-factor.mjs', [base(prodPort), account], { log })).ok)
          if (account && accountWorks) record('production uploads', (await check('uploads.mjs', [base(prodPort), account], { log })).ok)
          if (ssrArgs.length) record('production early typing', (await check('early-typing.mjs', [base(prodPort)], { log })).ok)
          if (!hosted && account && accountWorks) record('production remember me', (await check('remember-me.mjs', [base(prodPort), account], { log })).ok)
          record('production error pages', (await check('error-pages.mjs', [appDir, base(prodPort), '--production'], { log })).ok)
        } finally {
          await prod.stop()
        }
      }
    }
  }

  summary.push({ frontend, failures, log })
}

fs.mkdirSync(WORK, { recursive: true })
console.log(`Frontend matrix: ${frontends.join(', ')}  (apps in ${WORK})`)
for (const [i, frontend] of frontends.entries()) {
  try {
    await runFrontend(frontend, ALL.indexOf(frontend) ?? i)
  } catch (err) {
    console.log(`    ✘ ${err.message}`)
    summary.push({ frontend, failures: [err.message], log: path.join(WORK, `e2e-${frontend}.log`) })
  }
}

console.log('\nSummary')
for (const { frontend, failures, log } of summary) {
  console.log(failures.length ? `  ✘ ${frontend}: ${failures.join(', ')} (log: ${log})` : `  ✔ ${frontend}`)
}
process.exitCode = summary.some((s) => s.failures.length) ? 1 : 0
