// Prepares the apps bench/frameworks/run.mjs measures, in apps/ (not in git):
//
//   tylix     the HTTP contract fixture (contract/http/fixture), built with
//             `tylix build`; served by Node (`tylix start`), Rust and Go
//   laravel   Laravel 12 (composer create-project), cached for production
//             (`php artisan optimize`), served by Apache httpd + PHP-FPM
//   adonis    AdonisJS 6 (create-adonisjs 2, slim kit) with @adonisjs/static,
//             built with `node ace build`
//
// Every app gets the same public/ files and a GET /api/conformance/small
// route answering {"ok":true}. Run it again after changing Tylix: the
// Tylix build and the Rust and Go binaries are always rebuilt; Laravel and
// Adonis are created once.
//
//   node bench/frameworks/setup.mjs
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const apps = path.join(here, 'apps')
fs.mkdirSync(apps, { recursive: true })

function run(cmd, args, options = {}) {
  console.log(`$ ${cmd} ${args.join(' ')}${options.cwd ? `   (in ${path.relative(root, options.cwd)})` : ''}`)
  const result = spawnSync(cmd, args, { stdio: 'inherit', ...options, env: { ...process.env, ...options.env } })
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${result.status ?? result.signal})`)
}

// ---- The shared public/ files ------------------------------------------

// Deterministic bytes, so every app serves the same files.
function noise(size, seed) {
  const out = Buffer.alloc(size)
  let block = Buffer.from(seed)
  for (let at = 0; at < size; at += 32) {
    block = crypto.createHash('sha256').update(block).digest()
    block.copy(out, at)
  }
  return out
}

function sharedFiles() {
  // A stylesheet of the size a real one has (32 KB), compressible as one is.
  const rules = []
  for (let i = 0; rules.join('\n').length < 32 * 1024; i++) {
    rules.push(`.c-${i} { margin: ${i % 8}px ${i % 5}px; padding: ${i % 6}px; color: #${(i * 2654435761 % 0xffffff).toString(16).padStart(6, '0')}; display: ${['flex', 'grid', 'block'][i % 3]}; }`)
  }
  return {
    'app.css': Buffer.from(rules.join('\n') + '\n'),
    // Already-compressed media: noise, as a JPEG or an MP4 is to a compressor.
    'photo.jpg': noise(512 * 1024, 'photo'),
    'video.mp4': noise(8 * 1024 * 1024, 'video'),
  }
}

function writeShared(dir) {
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, bytes] of Object.entries(sharedFiles())) fs.writeFileSync(path.join(dir, name), bytes)
}

// ---- Tylix ----------------------------------------------------------------

// Production settings; no access log, as the other servers keep none.
export const TYLIX_ENV = {
  NODE_ENV: 'production',
  AUTH_SECRET: 'bench-secret-not-for-production-0123456789abcdef0123',
  DATABASE_DRIVER: 'sqlite',
  DATABASE_FILENAME: 'storage/bench.sqlite',
  APP_URL: 'http://127.0.0.1',
  APP_DEBUG: 'false',
  AUTO_PORT: 'false',
  LOG_LEVEL: 'error',
  ACCESS_LOG: 'false',
  WORKERS: '1',
}

function setupTylix() {
  const dir = path.join(apps, 'tylix')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.cpSync(path.join(root, 'contract', 'http', 'fixture'), dir, { recursive: true })
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
  fs.mkdirSync(path.join(dir, 'storage'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.env'), Object.entries(TYLIX_ENV).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  writeShared(path.join(dir, 'public'))
  run(process.execPath, [path.join(root, 'packages', 'cli', 'src', 'index.js'), 'build'], { cwd: dir, env: { NODE_ENV: 'production' } })
  // .tylix/config.json, which the Rust and Go servers read.
  const backendConfig = pathToFileURL(path.join(root, 'packages', 'cli', 'src', 'server', 'backendConfig.js')).href
  run(process.execPath, ['--input-type=module', '-e', `import { readUserConfig, writeBackendConfig } from ${JSON.stringify(backendConfig)}; await writeBackendConfig(process.cwd(), await readUserConfig(process.cwd()))`], { cwd: dir })

  // Release builds of the Rust and Go servers (the HTTP contract's fixture
  // servers: the Tylix server library with the fixture's routes).
  run('cargo', ['build', '--release', '-q', '--manifest-path', path.join(root, 'crates', 'Cargo.toml'), '-p', 'tylix', '--example', 'http_conformance'])
  fs.mkdirSync(path.join(here, 'bin'), { recursive: true })
  fs.copyFileSync(path.join(root, 'crates', 'target', 'release', 'examples', 'http_conformance'), path.join(here, 'bin', 'tylix-rust'))
  fs.chmodSync(path.join(here, 'bin', 'tylix-rust'), 0o755)
  run('go', ['build', '-o', path.join(here, 'bin', 'tylix-go'), './internal/cmd/http-conformance'], { cwd: path.join(root, 'go') })
  // The load generator (bench/frameworks/load, no dependencies).
  run('go', ['build', '-o', path.join(here, 'bin', 'load'), '.'], { cwd: path.join(here, 'load') })
}

// ---- Laravel --------------------------------------------------------------

const LARAVEL_API_ROUTES = `<?php

use Illuminate\\Support\\Facades\\Route;

Route::get('/conformance/small', fn () => ['ok' => true]);
`

function setupLaravel() {
  const dir = path.join(apps, 'laravel')
  if (!fs.existsSync(path.join(dir, 'artisan'))) {
    // --no-install: the dependencies come next, without the dev ones
    // (PHPUnit, Pint), with a retry for downloads cut short.
    run('composer', ['create-project', '--no-interaction', '--no-install', '--no-scripts', 'laravel/laravel', 'laravel', '12.*'], { cwd: apps })
  }
  for (let attempt = 1; !fs.existsSync(path.join(dir, 'vendor', 'laravel', 'framework')); attempt++) {
    try {
      run('composer', ['install', '--no-dev', '--no-interaction', '--prefer-dist', '--optimize-autoloader'], { cwd: dir })
    } catch (err) {
      if (attempt === 3) throw err
    }
  }
  if (!fs.existsSync(path.join(dir, '.env'))) fs.copyFileSync(path.join(dir, '.env.example'), path.join(dir, '.env'))
  if (!/^APP_KEY=\S+/m.test(fs.readFileSync(path.join(dir, '.env'), 'utf8'))) {
    run('php', ['artisan', 'config:clear'], { cwd: dir })
    run('php', ['artisan', 'key:generate', '--force'], { cwd: dir })
  }
  // An API route, as `php artisan install:api` would add it (without
  // Sanctum, which the route doesn't use).
  fs.writeFileSync(path.join(dir, 'routes', 'api.php'), LARAVEL_API_ROUTES)
  const bootstrap = path.join(dir, 'bootstrap', 'app.php')
  const source = fs.readFileSync(bootstrap, 'utf8')
  if (!source.includes("api: __DIR__.'/../routes/api.php'")) {
    fs.writeFileSync(bootstrap, source.replace("web: __DIR__.'/../routes/web.php',", "web: __DIR__.'/../routes/web.php',\n        api: __DIR__.'/../routes/api.php',"))
  }
  writeShared(path.join(dir, 'public'))
  // Production: no debug, an optimized autoloader, cached config and routes.
  const env = fs.readFileSync(path.join(dir, '.env'), 'utf8')
  fs.writeFileSync(path.join(dir, '.env'), env.replace(/^APP_ENV=.*$/m, 'APP_ENV=production').replace(/^APP_DEBUG=.*$/m, 'APP_DEBUG=false').replace(/^LOG_LEVEL=.*$/m, 'LOG_LEVEL=error'))
  run('composer', ['dump-autoload', '--optimize', '--no-dev', '--no-interaction'], { cwd: dir })
  run('php', ['artisan', 'optimize'], { cwd: dir })
}

// ---- AdonisJS -------------------------------------------------------------

const ADONIS_ROUTES = `import router from '@adonisjs/core/services/router'

router.get('/', async () => 'It works!')
router.get('/api/conformance/small', async () => ({ ok: true }))
`

function setupAdonis() {
  const dir = path.join(apps, 'adonis')
  if (!fs.existsSync(path.join(dir, 'ace.js'))) {
    // create-adonisjs 3 needs Node 24; 2.x makes AdonisJS 6 apps on Node 20+.
    run('npx', ['-y', 'create-adonisjs@2', 'adonis', '--kit=slim', '--pkg=npm', '--no-git-init'], { cwd: apps, env: { CI: 'true' } })
    run('npm', ['install', '@adonisjs/static@1'], { cwd: dir })
    run('node', ['ace', 'configure', '@adonisjs/static'], { cwd: dir })
  }
  fs.writeFileSync(path.join(dir, 'start', 'routes.ts'), ADONIS_ROUTES)
  writeShared(path.join(dir, 'public'))
  run('node', ['ace', 'build'], { cwd: dir })
  run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: path.join(dir, 'build') })
}

const only = process.argv.slice(2)
if (import.meta.url !== pathToFileURL(process.argv[1]).href) {
  // Imported by run.mjs for TYLIX_ENV: nothing to set up.
} else {
if (!only.length || only.includes('tylix')) setupTylix()
if (!only.length || only.includes('laravel')) setupLaravel()
if (!only.length || only.includes('adonis')) setupAdonis()
console.log('\nReady: node bench/frameworks/run.mjs')
}
