// E2E: a native app served with the strictest policy (CSP_MODE=enforce,
// CSP_TRUSTED_TYPES=true) in a real browser: pages hydrate, client
// navigation loads the next page's script, {{@html}} shows wrapped markup
// and refuses the rest, the service worker registers, and in development the
// error overlay shows.
//
//   node e2e/trusted-types.mjs
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createReport, launchBrowser, waitFor } from './lib/browser.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(root, 'packages', 'cli', 'src', 'index.js')
const app = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-trusted-'))

const FILES = {
  'package.json': '{ "name": "trusted-types", "private": true, "type": "module" }\n',
  'tylix.config.js': "export default { ssr: true, navigation: { mode: 'client', engine: 'router' }, pwa: { name: 'Trusted', themeColor: '#0034CA' } }\n",
  '.env': 'APP_ENV=local\nAUTH_SECRET=trusted-types-e2e-secret-0123456789abcdef0123\nDATABASE_DRIVER=sqlite\nDATABASE_FILENAME=storage/app.sqlite\nCSP_MODE=enforce\nCSP_TRUSTED_TYPES=true\nLOG_LEVEL=error\n',
  'app/pages/Home.tyx':
    'page Home\n\ntitle "Home"\n\nstate\n  n: 0\n\ntemplate\n  <main id="home"><button onclick="{{ n = n + 1 }}">{{ n }}</button><a href="/second">next</a></main>\n',
  'app/pages/Second.tyx':
    'page Second\n\ntitle "Second"\n\nstate\n  on: false\n  body: "<b onclick=\'x()\'>clean</b><img src=x onerror=\'window.__ran = 1\'>"\n  own: "<i>own</i>"\n\ntemplate\n  <main id="second">\n    <button onclick="{{ on = true }}">show</button>\n    {{#if on}}<article>{{@html sanitizeHtml(body)}}</article><aside>{{@html trusted(own)}}</aside>{{/if}}\n    <a href="/third">next</a>\n  </main>\n',
  // Only its component calls sanitizeHtml(): the page's own script doesn't.
  'app/pages/Third.tyx':
    'page Third\n\nimport Note from "./components/Note"\n\ntitle "Third"\n\nstate\n  body: "<b onclick=\'x()\'>clean</b>"\n\ntemplate\n  <main id="third"><Note body="{{ body }}" /></main>\n',
  'app/pages/components/Note.tyx':
    'component Note\n\nprops\n  body: string\n\nstate\n  on: false\n\ntemplate\n  <section>\n    <button onclick="{{ on = true }}">more</button>\n    <article>{{@html sanitizeHtml(body)}}</article>\n    {{#if on}}<aside>{{@html trusted("<i>own</i>")}}</aside>{{/if}}\n  </section>\n',
  'app/pages/Raw.tyx':
    'page Raw\n\ntitle "Raw"\n\nstate\n  on: false\n  body: "<b>raw</b>"\n\ntemplate\n  <main id="raw"><button onclick="{{ on = true }}">show</button>{{#if on}}<p>{{@html body}}</p>{{/if}}</main>\n',
}
for (const [file, text] of Object.entries(FILES)) {
  fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true })
  fs.writeFileSync(path.join(app, file), text)
}
for (const dir of ['public', 'storage']) fs.mkdirSync(path.join(app, dir), { recursive: true })
fs.symlinkSync(path.join(root, 'node_modules'), path.join(app, 'node_modules'), 'dir')

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

async function serve(command) {
  const port = await freePort()
  const child = spawn(process.execPath, [CLI, command, '--port', String(port)], { cwd: app, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: String(port) } })
  child.output = ''
  child.stdout.on('data', (d) => (child.output += d))
  child.stderr.on('data', (d) => (child.output += d))
  const base = `http://127.0.0.1:${port}`
  await waitFor(async () => (await fetch(base + '/health')).ok, { timeout: 60000, what: `tylix ${command}: ${child.output}` })
  return { base, stop: () => new Promise((resolve) => (child.once('exit', resolve), child.kill('SIGTERM'))) }
}

const report = createReport('Trusted Types (e2e/trusted-types.mjs)')
const browser = await launchBrowser()
let server
const check = (ok, message) => {
  if (!ok) throw new Error(message)
}
async function open(url) {
  const page = await browser.newPage()
  page.problems = []
  page.on('console', (m) => m.type() === 'error' && page.problems.push(m.text()))
  page.on('pageerror', (e) => page.problems.push(e.message))
  const response = await page.goto(server.base + url)
  check((response.headers()['content-security-policy'] ?? '').includes("require-trusted-types-for 'script'"), 'the policy is not sent')
  return page
}

try {
  const built = spawnSync(process.execPath, [CLI, 'build'], { cwd: app, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } })
  check(built.status === 0, `tylix build failed:\n${built.stdout}${built.stderr}`)
  server = await serve('start')

  let page
  await report.step('a rendered page hydrates, nothing is refused', async () => {
    page = await open('/')
    await page.click('#home button')
    check((await page.textContent('#home button')) === '1', 'the button does not count')
    await page.evaluate(() => (window.__same = true))
  })
  await report.step('client navigation runs the next page', async () => {
    await page.click('#home a')
    await page.waitForSelector('#second')
    check(await page.evaluate(() => window.__same === true), 'the page reloaded')
  })
  await report.step('{{@html}} shows sanitizeHtml() and trusted() markup', async () => {
    await page.click('#second button')
    const html = (sel) => page.$eval(sel, (el) => el.innerHTML.replace(/<!--.*?-->/g, ''))
    check((await html('#second article')) === '<b>clean</b><img src="x">', await html('#second article'))
    check((await html('#second aside')) === '<i>own</i>', await html('#second aside'))
    check(!(await page.evaluate(() => window.__ran)), 'the markup ran a script')
  })
  await report.step('and in a component, after navigating and on a first load', async () => {
    await page.click('#second a')
    await page.waitForSelector('#third')
    check(await page.evaluate(() => window.__same === true), 'the page reloaded')
    const first = await open('/third')
    for (const [name, p] of [['navigated', page], ['first load', first]]) {
      await p.click('#third button')
      const html = (sel) => p.$eval(sel, (el) => el.innerHTML.replace(/<!--.*?-->/g, ''))
      check((await html('#third article')) === '<b>clean</b>', `${name}: ${await html('#third article')}`)
      check((await html('#third aside')) === '<i>own</i>', `${name}: ${await html('#third aside')}`)
    }
    check(first.problems.length === 0, first.problems.join('\n'))
    await first.close()
  })
  await report.step('the service worker registers', async () => {
    await waitFor(() => page.evaluate(async () => Boolean(await navigator.serviceWorker.getRegistration())), { what: 'a registration' })
  })
  await report.step('no violation so far', async () => {
    // <img src=x> is a 404, not a violation.
    const found = page.problems.filter((p) => !/404/.test(p))
    check(found.length === 0, found.join('\n'))
    await page.close()
  })
  await report.step('{{@html}} with an unwrapped string is refused', async () => {
    const raw = await open('/raw')
    await raw.click('#raw button')
    await waitFor(() => raw.problems.some((p) => /TrustedHTML/.test(p)), { what: `a violation (${raw.problems})` })
    check((await raw.$('#raw p b')) === null, 'the raw markup is on the page')
    await raw.close()
  })
  await server.stop()

  server = await serve('dev')
  await report.step('development: the page works and the error overlay shows', async () => {
    const dev = await open('/')
    await dev.click('#home button')
    check((await dev.textContent('#home button')) === '1', `the button does not count: ${dev.problems}`)
    await dev.evaluate(() => setTimeout(() => { throw new Error('on purpose') }))
    await waitFor(() => dev.evaluate(() => Boolean(document.querySelector('tylix-error-overlay')?.shadowRoot?.textContent.includes('on purpose'))), { what: 'the overlay' })
    check(!dev.problems.some((p) => /Trusted/.test(p)), dev.problems.join('\n'))
    await dev.close()
    const third = await open('/third')
    await third.click('#third button')
    check((await third.$('#third article b')) && (await third.$('#third aside i')), `the component shows nothing: ${third.problems}`)
    await third.close()
  })
} finally {
  await server?.stop()
  await browser.close()
  fs.rmSync(app, { recursive: true, force: true })
}
report.print()
process.exit(report.failed ? 1 : 0)
