import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assembleDocument, readFrontendManifest, shellPositions, writeFrontendManifest } from './manifest.js'
import { channelsPortScript, injectChannelsPort, injectHttpError, injectServerRender, injectSession, sessionScript } from './session.js'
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

test('assembleDocument matches the string injections it replaced', () => {
  const session = { user: { name: '</script>& ' } }
  const error = { status: 400, code: '400', title: 'Bad request', message: 'm', requestId: '', path: '/%ZZ' }
  const screen = '<div id="tylix-loading-screen"></div>'
  const assembled = assembleDocument(Buffer.from(SHELL), shellPositions(SHELL), {
    outlet: '<p>hi</p>',
    renderHead: '<style>s</style>',
    extraHead: '<link rel="manifest">',
    loadingScreen: screen,
    scripts: [channelsPortScript(6001), sessionScript(session), `window.__TYLIX_ERROR__=${JSON.stringify(error)}`, 'window.__TYLIX_SSR__=true;window.__TYLIX_DATA__={}'],
  })
  // What renderDocument did before the manifest, step by step.
  let html = SHELL.replace('<!--ssr-outlet-->', '<p>hi</p>')
  html = html.replace('</head>', '<style>s</style></head>')
  html = injectServerRender(html, {})
  html = html.replace('</head>', '<link rel="manifest">\n</head>')
  html = html.replace(/<body[^>]*>/i, (open) => `${open}\n  ${screen}`)
  html = injectChannelsPort(injectSession(injectHttpError(html, error), session), 6001)
  assert.equal(assembled, html)
})

test('the outlet takes the fallback, and a shell without one is left alone', () => {
  const html = assembleDocument(SHELL, shellPositions(SHELL), { outlet: '<app-root></app-root>' })
  assert.match(html, /<div id="root"><app-root><\/app-root><\/div>/)
  const plain = '<html><head></head><body></body></html>'
  assert.equal(assembleDocument(plain, shellPositions(plain), { outlet: 'x' }), plain)
})

test('channelsPortScript: the configured port, else CHANNELS_PORT, else 6001', () => {
  const saved = process.env.CHANNELS_PORT
  try {
    delete process.env.CHANNELS_PORT
    assert.equal(channelsPortScript(null), 'window.__TYLIX_CHANNELS_PORT__=6001')
    process.env.CHANNELS_PORT = '7003'
    assert.equal(channelsPortScript(undefined), 'window.__TYLIX_CHANNELS_PORT__=7003')
    assert.equal(channelsPortScript(7100), 'window.__TYLIX_CHANNELS_PORT__=7100')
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
      ['version', 'driver', 'shell', 'head', 'headEnd', 'body', 'outlet', 'fallback', 'ssr', 'protected', 'login', 'errors', 'channelsPort', 'loadingScreen', 'extraHead', 'serverBuild', 'pages', 'strictNotFound', 'redirects'],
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
