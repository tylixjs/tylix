// The hosted-frontend build manifest (contract/frontend/README.md,
// rfcs/0003 step F1): what a backend needs to serve the document, so none
// of them reads tylix.config.
//
//   .tylix/frontend/manifest.json   settings and byte offsets into the shell
//   .tylix/frontend/index.html      a copy of dist/client/index.html
//
// `tylix build` writes both; `tylix start` reads them, and so do the Rust
// and Go servers. The document is put together from byte offsets
// (assembleDocument), never by searching the shell at request time.
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { inlineScriptHashes, loadingScreenHtml } from '@tylix/compiler'
import { resolveViewsDir } from '@tylix/shared'
import { serverBuildHash } from './serverRender.js'
import { GLOBALS_SCRIPT, globalsTags } from './session.js'

export const FRONTEND_DIR = path.join('.tylix', 'frontend')
export const MANIFEST_FILE = 'manifest.json'
export const SHELL_FILE = 'index.html'
export const MANIFEST_VERSION = 1

// Where a server-rendered page's markup goes in index.html.
export const SSR_OUTLET = '<!--ssr-outlet-->'

// The loading screen's root selector: the element each starter mounts in.
const LOADING_ROOT = '#root, #app, app-root'

// Byte offsets into the shell: after <head ...>, at </head>, after
// <body ...>, and at the outlet (null without one). The others are null
// when the tag is missing.
export function shellPositions(shell) {
  const text = Buffer.isBuffer(shell) ? shell.toString('latin1') : Buffer.from(shell).toString('latin1')
  // latin1 maps each byte to one character, so string indexes are byte
  // offsets.
  const headOpen = /<head[^>]*>/i.exec(text)
  const bodyOpen = /<body[^>]*>/i.exec(text)
  const headEnd = text.indexOf('</head>')
  const outlet = text.indexOf(SSR_OUTLET)
  return {
    head: headOpen ? headOpen.index + headOpen[0].length : null,
    headEnd: headEnd === -1 ? null : headEnd,
    body: bodyOpen ? bodyOpen.index + bodyOpen[0].length : null,
    outlet: outlet === -1 ? null : outlet,
  }
}

// The document settings from tylix.config (and the app's files). Dev
// uses this directly; `tylix build` writes it with the shell's offsets.
export function frontendSettings(baseDir, config, adapter, { extraHead = '' } = {}) {
  const frontend = config?.frontend ?? {}
  return {
    driver: adapter.name,
    fallback: adapter.ssrFallback ?? '',
    ssr: frontend.ssr === true && Boolean(adapter.ssr),
    protected: Array.isArray(frontend.protected) ? frontend.protected : [],
    login: frontend.loginPath ?? '/login',
    errors: existsSync(path.join(resolveViewsDir(baseDir), 'pages', 'errors')),
    channelsPort: config?.channels?.port ?? null,
    loadingScreen: config?.loadingScreen === false ? null : loadingScreenHtml({ root: LOADING_ROOT }),
    extraHead: extraHead ?? '',
  }
}

// Writes .tylix/frontend/ from a finished `vite build` (dist/client, and
// dist/server with SSR). Throws when the shell can't take the document's
// scripts.
export async function writeFrontendManifest(baseDir, { clientDir, serverDir = null, settings }) {
  const shell = await fs.readFile(path.join(clientDir, 'index.html'))
  const positions = shellPositions(shell)
  for (const [key, tag] of [['head', '<head>'], ['headEnd', '</head>'], ['body', '<body>']]) {
    if (positions[key] === null) throw new Error(`${path.relative(baseDir, path.join(clientDir, 'index.html'))} has no ${tag}.`)
  }
  if (!(positions.head <= positions.headEnd && positions.headEnd < positions.body)) {
    throw new Error('index.html must have <head>...</head> before <body>.')
  }
  if (positions.outlet !== null && positions.outlet < positions.body) {
    throw new Error(`index.html has ${SSR_OUTLET} outside <body>.`)
  }
  const manifest = {
    version: MANIFEST_VERSION,
    driver: settings.driver,
    shell: SHELL_FILE,
    ...positions,
    fallback: settings.fallback,
    ssr: settings.ssr,
    protected: settings.protected,
    login: settings.login,
    errors: settings.errors,
    channelsPort: settings.channelsPort,
    loadingScreen: settings.loadingScreen,
    extraHead: settings.extraHead,
    // The inline scripts every document has (the shell's own, the loading
    // screen's, the extra head's and the globals script), for a
    // Content-Security-Policy without 'unsafe-inline'.
    scriptHashes: documentScriptHashes(shell, settings),
    // With SSR: the digest of dist/server, which a Rust or Go backend's
    // render worker must have loaded (contract/frontend/render.md).
    serverBuild: settings.ssr && serverDir ? serverBuildHash(serverDir) : null,
    // The Tylix router's page table (frontend.router: "tylix"), or null
    // when the app routes itself; router.strictNotFound; router.redirects
    // with `to` resolved to a path ("Pages" and "Redirects" in the
    // contract). `protected` above already has the guarded pages' paths.
    pages: settings.pages ?? null,
    strictNotFound: settings.strictNotFound === true,
    redirects: settings.redirects ?? [],
  }
  const dir = path.join(baseDir, FRONTEND_DIR)
  await fs.rm(dir, { recursive: true, force: true })
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, SHELL_FILE), shell)
  await fs.writeFile(path.join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n')
  await ensureGitignore(baseDir)
  return manifest
}

// The 'sha256-…' sources of the inline scripts every document of this
// shell has, sorted.
export function documentScriptHashes(shell, { loadingScreen = null, extraHead = '' } = {}) {
  const text = Buffer.isBuffer(shell) ? shell.toString('utf8') : String(shell)
  return inlineScriptHashes(`${text}${loadingScreen ?? ''}${extraHead ?? ''}<script>${GLOBALS_SCRIPT}</script>`)
}

// .tylix/ is build output, as for the page bundle.
async function ensureGitignore(baseDir) {
  const file = path.join(baseDir, '.tylix', '.gitignore')
  if (!existsSync(file)) await fs.writeFile(file, '*\n')
}

// { manifest, shell } from .tylix/frontend, or null when it isn't there.
// Throws for a manifest this version can't read.
export async function readFrontendManifest(baseDir) {
  const dir = path.join(baseDir, FRONTEND_DIR)
  let text
  try {
    text = await fs.readFile(path.join(dir, MANIFEST_FILE), 'utf8')
  } catch {
    return null
  }
  const manifest = JSON.parse(text)
  if (manifest?.version !== MANIFEST_VERSION) {
    throw new Error(`${path.join(FRONTEND_DIR, MANIFEST_FILE)} is format version ${manifest?.version}; this reads ${MANIFEST_VERSION}. Run "tylix build" again.`)
  }
  const shell = await fs.readFile(path.join(dir, manifest.shell ?? SHELL_FILE))
  return { manifest, shell }
}

// The document for one request, from the shell and its offsets
// (contract/frontend/README.md, "Building the document"):
//   outlet       what replaces <!--ssr-outlet--> (rendered markup, or the
//                fallback)
//   links        the page's own <link> tags (pageLinks.js)
//   renderHead   head markup from a server render
//   extraHead    tags before </head> (PWA)
//   loadingScreen  markup after <body ...>, or null
//   globals      [NAME, JSON] for the globals block after <head ...>
//                (session.js), in order
export function assembleDocument(shell, positions, { outlet = '', links = '', renderHead = '', extraHead = '', loadingScreen = null, globals = [] }) {
  const bytes = Buffer.isBuffer(shell) ? shell : Buffer.from(shell)
  const insertions = []
  const at = (offset, text) => insertions.push({ offset: offset ?? 0, text })
  at(positions.head, globals.length ? globalsTags(globals) : '')
  at(positions.headEnd, links + renderHead + (extraHead ? `${extraHead}\n` : ''))
  if (loadingScreen) at(positions.body, `\n  ${loadingScreen}`)
  const parts = []
  let from = 0
  // Offsets are in order (head <= headEnd < body < outlet); a missing tag
  // (null, dev only) inserts at the start.
  insertions.sort((a, b) => a.offset - b.offset)
  for (const { offset, text } of insertions) {
    parts.push(bytes.subarray(from, offset), Buffer.from(text))
    from = offset
  }
  if (positions.outlet !== null && positions.outlet !== undefined) {
    parts.push(bytes.subarray(from, positions.outlet), Buffer.from(outlet))
    from = positions.outlet + SSR_OUTLET.length
  }
  parts.push(bytes.subarray(from))
  return Buffer.concat(parts).toString('utf8')
}
