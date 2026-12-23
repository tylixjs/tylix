// Two-factor sign-in in a starter, with codes made here in place of an
// authenticator app: turn it on from the dashboard, sign in with a code and
// with a recovery code, turn it off again.
//
//   node e2e/two-factor.mjs <base url> <email:password>
//
// Works on every frontend, the native .tyx pages included, and leaves the
// account as it was. Run by frontends.mjs and backend.mjs.
import { generateTotp } from '../packages/auth/src/index.js'
import { createReport, launchBrowser } from './lib/browser.mjs'

const [base, account] = process.argv.slice(2)
if (!base || !account) {
  console.error('Usage: node e2e/two-factor.mjs <base url> <email:password>')
  process.exit(2)
}
const at = account.indexOf(':')
const email = account.slice(0, at)
const password = account.slice(at + 1)

const report = createReport(`Two-factor sign-in against ${base}`)
const browser = await launchBrowser()
const problems = []

try {
  const context = await browser.newContext()
  const page = await context.newPage()
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`))
  page.on('console', (msg) => {
    if (msg.type() !== 'error' || /Failed to load resource: the server responded with a status of 4\d\d/.test(msg.text())) return
    problems.push(`console error: ${msg.text()}`)
  })
  const section = page.getByTestId('two-factor')
  const button = (name, within = section) => within.getByRole('button', { name, exact: true })
  const alert = (text) => page.getByRole('alert').filter({ hasText: text }).waitFor()
  const answer = async (value, name) => {
    await page.fill('#two-factor-value', value)
    await button(name).click()
  }
  const logIn = async () => {
    await context.clearCookies()
    await page.goto(`${base}/login`)
    await button('Log in', page).and(page.locator(':enabled')).waitFor()
    await page.fill('#email', email)
    await page.fill('#password', password)
    await button('Log in', page).click()
  }
  const enterCode = async (code) => {
    await page.fill('#code', code)
    await button('Continue', page).click()
  }
  const shownCodes = async () => {
    const items = section.getByTestId('recovery-codes').getByRole('listitem')
    await items.first().waitFor()
    return items.allInnerTexts()
  }
  // Each code works once: the first for the half minute before this one.
  const totp = (steps) => generateTotp(secret, { time: Date.now() + steps * 30_000 })
  let secret = ''
  let codes = []

  await report.step('the dashboard asks for the password first', async () => {
    await logIn()
    await page.waitForURL(`${base}/dashboard`)
    await section.getByText('Off.').waitFor()
    await button('Turn on').click()
    await answer('not the password', 'Continue')
    await alert('Your current password is incorrect.')
  })

  await report.step('it shows a QR code and the key', async () => {
    await answer(password, 'Continue')
    secret = (await section.getByTestId('two-factor-secret').innerText()).trim()
    if (!/^[A-Z2-7]{32}$/.test(secret)) throw new Error(`key: ${secret}`)
    const qr = section.getByRole('img', { name: 'QR code for your authenticator app' })
    const [box, path] = [await qr.getAttribute('viewBox'), await qr.locator('path').getAttribute('d')]
    const drawn = await qr.locator('path').boundingBox()
    if (!/^0 0 (\d+) \1$/.test(box ?? '') || !/^M4 4h7v1h-7z/.test(path ?? '') || !(drawn?.width > 100)) throw new Error(`QR code: ${box} ${path?.slice(0, 40)} ${JSON.stringify(drawn)}`)
  })

  await report.step('a wrong code changes nothing; the right one shows recovery codes', async () => {
    await answer('nope', 'Turn on')
    await alert('This code is wrong or was used already.')
    await answer(await totp(-1), 'Turn on')
    codes = await shownCodes()
    if (codes.length !== 10 || !codes.every((c) => /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(c.trim()))) throw new Error(`codes: ${codes.join(', ')}`)
    await button('I saved them').click()
    await section.getByText('10 recovery codes left').waitFor()
  })

  await report.step('the password alone no longer signs in', async () => {
    await logIn()
    await page.locator('#code').waitFor()
    if (!new URL(page.url()).pathname.startsWith('/login')) throw new Error(`went to ${page.url()}`)
    const cookies = (await context.cookies()).map((c) => c.name)
    if (cookies.includes('tylix_access_token')) throw new Error(`cookies: ${cookies.join(', ')}`)
    await enterCode('nope')
    await alert('This code is wrong or was used already.')
    await enterCode(await totp(0))
    await page.waitForURL(`${base}/dashboard`)
    await section.getByText('10 recovery codes left').waitFor()
  })

  await report.step('a recovery code signs in, once', async () => {
    await logIn()
    await enterCode(codes[0].trim().toLowerCase())
    await page.waitForURL(`${base}/dashboard`)
    await section.getByText('9 recovery codes left').waitFor()
  })

  await report.step('a sign-in that ran out goes back to the password', async () => {
    await context.clearCookies()
    await page.goto(`${base}/login?two_factor=1&next=%2Fdashboard`)
    await button('Continue', page).and(page.locator(':enabled')).waitFor()
    await enterCode('123456')
    await alert('This sign-in has expired. Log in again.')
    await page.locator('#password').waitFor()
  })

  await report.step('new recovery codes, then off again', async () => {
    await logIn()
    await enterCode(codes[1].trim())
    await page.waitForURL(`${base}/dashboard`)
    await button('Make new codes').click()
    await answer(codes[2].trim(), 'Make new codes')
    codes = await shownCodes()
    await button('I saved them').click()
    await section.getByText('10 recovery codes left').waitFor()
    await button('Turn off').click()
    await answer(codes[0].trim(), 'Turn off')
    await section.getByText('Off.').waitFor()
    await logIn()
    await page.waitForURL(`${base}/dashboard`)
  })

  await report.step('no unexpected browser errors', async () => {
    if (problems.length) throw new Error(problems.join('\n'))
  })
} finally {
  await browser.close()
  report.print()
  process.exitCode = report.failed ? 1 : 0
}
