import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import vm from 'node:vm'
import { assembleDocument, documentScriptHashes, readFrontendManifest, shellPositions, writeFrontendManifest } from './manifest.js'
import { GLOBALS_SCRIPT, channelsPortGlobal, httpErrorGlobal, serverRenderGlobals, sessionGlobal } from './session.js'
import { serverBuildHash } from './serverRender.js'

const SHELL = '<!DOCTYPE html>\n<html lang="en">\n<head lang="x">\n  <title>Café ✓</title>\n</head>\n<body class="a">\n  <div id="root"><!--ssr-outlet--></div>\n</body>\n</html>\n'

test('shellPositions gives byte offsets, past multi-byte characters', () => {
  const bytes = Buffer.from(SHELL)
  const p = shellPositions(bytes)
  assert.equal(bytes.subarray(p.head - '<head lang="x">'.length, p.head).toString(), '<head lang="x">')
  assert.equal(bytes.subarray(p.headEnd, p.headEnd + 7).toString(), '</head>')
  assert.equal(bytes.subarray(p.body - '<body class="a">'.length, p.body).toString(), '<body class="a">')
  assert.equal(bytes.subarray(p.outlet, p.outlet + 17).toString(), '<!--ssr-outlet-->')
  // The title has 3 bytes more than characters.
  assert.equal(p.headEnd, SHELL.indexOf('</head>') + 3)
  assert.equal(shellPositions('<html></html>').outlet, null)
})

test('assembleDocument puts each piece at its offset, the globals in one JSON block', () => {
  const session = { user: { name: '</script>& \u2028' } }
  const error = { status: 400, code: '400', title: 'Bad request', message: 'm', requestId: '', path: '/%ZZ' }
  const screen = '<div id="tylix-loading-screen"></div>'
  const assembled = assembleDocument(Buffer.from(SHELL), shellPositions(SHELL), {
    outlet: '<p>hi</p>',
    renderHead: '<style>s</style>',
    extraHead: '<link rel="manifest">',
    loadingScreen: screen,
    globals: [channelsPortGlobal(6001), sessionGlobal(session), httpErrorGlobal(error), ...serverRenderGlobals({})],
  })
  const block = `<script type="application/json" id="tylix-globals">{"CHANNELS_PORT":6001,"SESSION":${JSON.stringify(session).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028')},"ERROR":${JSON.stringify(error)},"SSR":true,"DATA":{}}</script><script>${GLOBALS_SCRIPT}</script>`
  let html = SHELL.replace('<head lang="x">', `<head lang="x">${block}`)
  html = html.replace('<!--ssr-outlet-->', '<p>hi</p>')
  html = html.replace('</head>', '<style>s</style><link rel="manifest">\n</head>')
  html = html.replace(/<body[^>]*>/i, (open) => `${open}\n  ${screen}`)
  assert.equal(assembled, html)

  // The script sets the same globals the page always had.
  const json = /id="tylix-globals">(.*?)<\/script>/.exec(assembled)[1]
  assert.ok(!/[<>&\u2028\u2029]/.test(json), 'nothing in the block can end it')
  const window = {}
  vm.runInNewContext(GLOBALS_SCRIPT, { window, document: { getElementById: () => ({ textContent: json }) } })
  assert.deepEqual(JSON.parse(JSON.stringify(window)), {
    __TYLIX_CHANNELS_PORT__: 6001,
    __TYLIX_SESSION__: session,
    __TYLIX_ERROR__: error,
    __TYLIX_SSR__: true,
    __TYLIX_DATA__: {},
  })
})

test('documentScriptHashes: the shell, loading screen and extra head scripts, and the globals script', () => {
  const sha = (code) => `'sha256-${crypto.createHash('sha256').update(code).digest('base64')}'`
  const shell = '<html><head><script>theme()</script><script type="module" src="/a.js"></script></head><body></body></html>'
  assert.deepEqual(
    documentScriptHashes(shell, { loadingScreen: '<div></div><script>hide()</script>', extraHead: '<script>sw()</script>' }),
    [sha('theme()'), sha('hide()'), sha('sw()'), sha(GLOBALS_SCRIPT)].sort(),
  )
})

test('the outlet takes the fallback, and a shell without one is left alone', () => {
  const html = assembleDocument(SHELL, shellPositions(SHELL), { outlet: '<app-root></app-root>' })
  assert.match(html, /<div id="root"><app-root><\/app-root><\/div>/)
  const plain = '<html><head></head><body></body></html>'
  assert.equal(assembleDocument(plain, shellPositions(plain), { outlet: 'x' }), plain)
})

test('channelsPortGlobal: the configured port, else CHANNELS_PORT, else 6001', () => {
  const saved = process.env.CHANNELS_PORT
  try {
    delete process.env.CHANNELS_PORT
    assert.deepEqual(channelsPortGlobal(null), ['CHANNELS_PORT', '6001'])
    process.env.CHANNELS_PORT = '7003'
    assert.deepEqual(channelsPortGlobal(undefined), ['CHANNELS_PORT', '7003'])
    assert.deepEqual(channelsPortGlobal(7100), ['CHANNELS_PORT', '7100'])
  } finally {
    if (saved === undefined) delete process.env.CHANNELS_PORT
    else process.env.CHANNELS_PORT = saved
  }
})

test('writeFrontendManifest writes the shell and its offsets, and refuses a shell without <body>', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-manifest-'))
  try {
    const clientDir = path.join(dir, 'dist', 'client')
    await fs.mkdir(clientDir, { recursive: true })
    await fs.writeFile(path.join(clientDir, 'index.html'), SHELL)
    const settings = { driver: 'react', fallback: '', ssr: true, protected: ['/dashboard/**'], login: '/login', errors: false, channelsPort: null, loadingScreen: null, extraHead: '' }
    const serverDir = path.join(dir, 'dist', 'server')
    await fs.mkdir(path.join(serverDir, 'assets'), { recursive: true })
    await fs.writeFile(path.join(serverDir, 'entry-server.js'), 'export const render = () => ({})\n')
    await fs.writeFile(path.join(serverDir, 'assets', 'chunk.js'), 'export {}\n')
    const written = await writeFrontendManifest(dir, { clientDir, serverDir, settings })
    const { manifest, shell } = await readFrontendManifest(dir)
    assert.deepEqual(manifest, written)
    assert.equal(shell.toString(), SHELL)
    assert.deepEqual(
      Object.keys(manifest),
      ['version', 'driver', 'shell', 'head', 'headEnd', 'body', 'outlet', 'fallback', 'ssr', 'protected', 'login', 'errors', 'channelsPort', 'loadingScreen', 'extraHead', 'scriptHashes', 'serverBuild', 'pages', 'strictNotFound', 'redirects'],
    )
    // SSR: the digest the render worker reports for the dist/server it loaded.
    assert.equal(manifest.serverBuild, serverBuildHash(serverDir))
    assert.match(manifest.serverBuild, /^[0-9a-f]{64}$/)
    assert.equal((await writeFrontendManifest(dir, { clientDir, serverDir, settings: { ...settings, ssr: false } })).serverBuild, null)
    assert.equal(await fs.readFile(path.join(dir, '.tylix', '.gitignore'), 'utf8'), '*\n')

    await fs.writeFile(path.join(clientDir, 'index.html'), '<html><head></head></html>')
    await assert.rejects(writeFrontendManifest(dir, { clientDir, settings }), /has no <body>/)

    await fs.writeFile(path.join(dir, '.tylix', 'frontend', 'manifest.json'), '{"version":2}')
    await assert.rejects(readFrontendManifest(dir), /format version 2/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
