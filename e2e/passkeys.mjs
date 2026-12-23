// Passkeys in a starter, with Chromium's virtual authenticator as the
// device: sign in with the password, add a passkey on the dashboard, sign
// out, sign in with the passkey ("Remember me" unticked, then ticked),
// remove it.
//
//   node e2e/passkeys.mjs <base url> <email:password>
//
// Works on every frontend, the native .tyx pages included. Run by
// frontends.mjs and backend.mjs.
import { createReport, launchBrowser } from './lib/browser.mjs'

const [base, account] = process.argv.slice(2)
if (!base || !account) {
  console.error('Usage: node e2e/passkeys.mjs <base url> <email:password>')
  process.exit(2)
}
const at = account.indexOf(':')
const email = account.slice(0, at)
const password = account.slice(at + 1)

const report = createReport(`Passkeys against ${base}`)
const browser = await launchBrowser()
const problems = []

// A device with a fingerprint reader that always says yes.
async function device(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  })
  return {
    credentials: async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials,
  }
}

try {
  const context = await browser.newContext()
  const page = await context.newPage()
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`))
  page.on('console', (msg) => {
    if (msg.type() !== 'error' || /Failed to load resource: the server responded with a status of 4\d\d/.test(msg.text())) return
    problems.push(`console error: ${msg.text()}`)
  })
  const authenticator = await device(page)
  const add = page.getByRole('button', { name: 'Add a passkey' })
  const signIn = page.getByRole('button', { name: 'Sign in with a passkey' })
  const list = page.getByTestId('passkeys')
  const signInCookies = async () => {
    const all = await context.cookies()
    const names = ['tylix_access_token', 'tylix_refresh_token']
    const cookies = all.filter((c) => names.includes(c.name))
    if (cookies.length !== names.length) throw new Error(`cookies: ${all.map((c) => c.name).join(', ')}`)
    return cookies
  }

  await report.step('the login page offers a passkey next to the password', async () => {
    await page.goto(`${base}/login`)
    await signIn.waitFor()
  })

  await report.step('no passkey on the device: the closed dialog shows no error', async () => {
    await signIn.click()
    await signIn.and(page.locator(':enabled')).waitFor()
    if (!new URL(page.url()).pathname.startsWith('/login')) throw new Error(`went to ${page.url()}`)
    if (await page.getByRole('alert').count()) throw new Error(`a closed dialog showed: ${await page.getByRole('alert').first().innerText()}`)
  })

  await report.step('the dashboard adds a passkey for this device', async () => {
    await page.fill('#email', email)
    await page.fill('#password', password)
    await page.getByRole('button', { name: 'Log in' }).click()
    await page.waitForURL(`${base}/dashboard`)
    await add.click()
    await list.getByText('Passkey', { exact: true }).waitFor()
    const made = await authenticator.credentials()
    if (made.length !== 1) throw new Error(`the device has ${made.length} passkeys`)
  })

  await report.step('adding it twice says so', async () => {
    await add.click()
    await page.getByRole('alert').filter({ hasText: 'This device already has a passkey' }).waitFor()
  })

  await report.step('signed out, the passkey signs in without a password', async () => {
    await context.clearCookies()
    await page.goto(`${base}/login`)
    const other = await context.newPage()
    await other.goto(`${base}/login`)
    await other.getByRole('button', { name: 'Log in' }).waitFor()
    await signIn.click()
    await page.waitForURL(`${base}/dashboard`)
    await list.getByText('Passkey', { exact: true }).waitFor()
    const cookies = await signInCookies()
    if (cookies.some((c) => c.expires !== -1)) throw new Error('"Remember me" is unticked, and the cookies outlive the browser')
    await other.close()
  })

  await report.step('with "Remember me" ticked, it outlives the browser', async () => {
    await context.clearCookies()
    await page.goto(`${base}/login`)
    await signIn.waitFor()
    await page.getByLabel('Remember me').check()
    await signIn.click()
    await page.waitForURL(`${base}/dashboard`)
    await list.getByText('Passkey', { exact: true }).waitFor()
    if ((await signInCookies()).some((c) => c.expires === -1)) throw new Error('the cookies end with the browser')
  })

  await report.step('a removed passkey is gone, and no longer signs in', async () => {
    await list.getByRole('button', { name: 'Remove' }).click()
    await page.getByText('No passkeys yet.').waitFor()
    await context.clearCookies()
    await page.goto(`${base}/login`)
    await signIn.click()
    await page.getByRole('alert').filter({ hasText: "This passkey isn't recognised." }).waitFor()
  })

  await report.step('no unexpected browser errors', async () => {
    if (problems.length) throw new Error(problems.join('\n'))
  })
} finally {
  await browser.close()
  report.print()
  process.exitCode = report.failed ? 1 : 0
}
