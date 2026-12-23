// What a visitor does to a server-rendered form before the page's scripts
// have run is still there afterwards, in the page and in what the form sends.
//
//   node e2e/early-typing.mjs <base url>
//
// The scripts are held back until the form is filled in, as on a slow
// connection. Works on every frontend with ssr on, the native .tyx pages
// included, and registers nobody (the request is answered here). Run by
// frontends.mjs.
import { createReport, launchBrowser, sleep, waitFor } from './lib/browser.mjs'

const [base] = process.argv.slice(2)
if (!base) {
  console.error('Usage: node e2e/early-typing.mjs <base url>')
  process.exit(2)
}

const PASSWORD = 'Sup3r-secret!'
const SUBMIT = /^\s*(Create account|Sign up)\s*$/
const report = createReport(`Typing before the page's scripts run, against ${base}`)
const browser = await launchBrowser()
const problems = []

try {
  const context = await browser.newContext()
  const page = await context.newPage()
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`))
  page.on('console', (msg) => {
    if (/hydrat|rendered again/i.test(msg.text()) && ['warning', 'error'].includes(msg.type())) problems.push(`${msg.type()}: ${msg.text()}`)
  })

  let release
  const held = new Promise((resolve) => (release = resolve))
  let scripts = 0
  await page.route('**/*', async (route) => {
    if (route.request().resourceType() !== 'script') return route.fallback()
    scripts++
    await held
    return route.fallback().catch(() => {})
  })
  let sent = null
  await page.route('**/api/register', (route) => {
    sent = route.request().postDataJSON()
    return route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ errors: { email: ['Answered by the check.'] } }) })
  })

  const terms = page.locator('input[type=checkbox]')
  await report.step('the form can be filled in before any script has run', async () => {
    await page.goto(`${base}/register`, { waitUntil: 'commit' })
    await page.fill('#name', 'Ada Lovelace', { timeout: 15000 })
    await page.fill('#email', 'ada@example.com')
    await page.fill('#password', PASSWORD)
    await terms.check()
    // Still typing here when the scripts arrive, in the middle of the text.
    await page.locator('#confirmPassword').pressSequentially(PASSWORD.replace('-', ''))
    await page.evaluate((at) => document.activeElement.setSelectionRange(at, at), PASSWORD.indexOf('-'))
    if (!scripts) throw new Error('the page asked for no script, so nothing was held back')
  })

  await report.step('it is all still there once the page has taken over', async () => {
    release()
    await page.waitForLoadState('load')
    await page.locator('button:enabled', { hasText: SUBMIT }).waitFor()
    await sleep(500)
    const values = await page.evaluate(() => ['name', 'email', 'password', 'confirmPassword'].map((id) => document.getElementById(id).value))
    const expected = ['Ada Lovelace', 'ada@example.com', PASSWORD, PASSWORD.replace('-', '')]
    if (JSON.stringify(values) !== JSON.stringify(expected)) throw new Error(`the fields have ${JSON.stringify(values)}`)
    if (!(await terms.isChecked())) throw new Error('the checkbox is no longer ticked')
  })

  await report.step('typing goes on where the caret was', async () => {
    await page.keyboard.type('-')
    const value = await page.inputValue('#confirmPassword')
    if (value !== PASSWORD) throw new Error(`the field has ${JSON.stringify(value)}`)
  })

  await report.step('the form sends what was typed', async () => {
    await page.locator('button', { hasText: SUBMIT }).click()
    await waitFor(() => sent, { timeout: 5000, what: `the form to be sent; it says ${JSON.stringify(await page.getByRole('alert').allTextContents())}` })
    const { name, email, password } = sent
    if (name !== 'Ada Lovelace' || email !== 'ada@example.com' || password !== PASSWORD) throw new Error(`sent ${JSON.stringify(sent)}`)
  })

  await report.step('no unexpected browser errors', async () => {
    if (problems.length) throw new Error(problems.join('\n'))
  })
} finally {
  await browser.close()
  report.print()
  process.exitCode = report.failed ? 1 : 0
}
