// The cover image of a post in a starter: picked in the form, sent as
// multipart/form-data, checked by its bytes, stored and served again.
//
//   node e2e/uploads.mjs <base url> <email:password>
//
// Works on every frontend, the native .tyx pages included, and creates no
// post. Run by frontends.mjs.
import { createReport, launchBrowser } from './lib/browser.mjs'

const [base, account] = process.argv.slice(2)
if (!base || !account) {
  console.error('Usage: node e2e/uploads.mjs <base url> <email:password>')
  process.exit(2)
}
const at = account.indexOf(':')

// A 1x1 PNG, with bytes of every value after its end (which viewers skip):
// larger than MAX_BODY_BYTES (1 MB), and broken by any text conversion.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const IMAGE = Buffer.concat([PIXEL, Buffer.from(Uint8Array.from({ length: 1_400_000 }, (_, i) => (i * 7 + (i >> 8)) % 256))])

const report = createReport(`Uploads against ${base}`)
const browser = await launchBrowser()
const problems = []

try {
  const context = await browser.newContext()
  const page = await context.newPage()
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`))
  const input = page.locator('input[type=file]:enabled')
  const pick = (buffer) => input.setInputFiles({ name: 'cover.png', mimeType: 'image/png', buffer })

  await report.step('the dashboard has a file input', async () => {
    await page.goto(`${base}/login`)
    const logIn = page.getByRole('button', { name: 'Log in', exact: true })
    await logIn.and(page.locator(':enabled')).waitFor()
    await page.fill('#email', account.slice(0, at))
    await page.fill('#password', account.slice(at + 1))
    await logIn.click()
    await page.waitForURL(`${base}/dashboard`)
    // The .tyx starter has the form in a dialog.
    const dialog = page.getByRole('button', { name: 'New Post' })
    await input.or(dialog).first().waitFor()
    if (await dialog.count()) await dialog.click()
    await input.waitFor()
  })

  await report.step('a page called cover.png is refused', async () => {
    await pick(Buffer.from('<!doctype html><script>alert(1)</script>'))
    await page.getByText("This type of file isn't allowed.").waitFor()
  })

  await report.step('an image larger than MAX_BODY_BYTES is stored and shown', async () => {
    await pick(IMAGE)
    const preview = page.getByAltText('Cover preview')
    await preview.waitFor()
    const src = await preview.getAttribute('src')
    if (!/^\/uploads\/images\/[0-9a-f]{32}\.png$/.test(src ?? '')) throw new Error(`src: ${src}`)
    const stored = await context.request.get(base + src)
    if (stored.headers()['content-type'] !== 'image/png') throw new Error(`content-type: ${stored.headers()['content-type']}`)
    if (!(await stored.body()).equals(IMAGE)) throw new Error('the stored bytes differ')
  })

  await report.step('without a session it is 401', async () => {
    const res = await fetch(`${base}/api/uploads`, { method: 'POST', body: new FormData() })
    if (res.status !== 401) throw new Error(`HTTP ${res.status}`)
  })

  await report.step('no unexpected browser errors', async () => {
    if (problems.length) throw new Error(problems.join('\n'))
  })
} finally {
  await browser.close()
  report.print()
  process.exitCode = report.failed ? 1 : 0
}
