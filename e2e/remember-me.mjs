// "Remember me" on the login page: ticked, the sign-in outlives the
// browser; unticked, its cookies end with it. A sign-in outlives its access
// token, and the login page's ?next= stays on the site.
//
//   node e2e/remember-me.mjs <base url> <email:password>
//
// Run by frontends.mjs for every starter.
import { createReport, launchBrowser } from './lib/browser.mjs'

const [base, account] = process.argv.slice(2)
if (!base || !account) {
  console.error('Usage: node e2e/remember-me.mjs <base url> <email:password>')
  process.exit(2)
}
const at = account.indexOf(':')

async function login(page, path) {
  await page.goto(base + path)
  await page.getByLabel('Remember me').waitFor()
  await page.fill('#email', account.slice(0, at))
  await page.fill('#password', account.slice(at + 1))
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
}

const report = createReport(`Remember me against ${base}`)
const browser = await launchBrowser()

try {
  for (const ticked of [false, true]) {
    await report.step(ticked ? 'ticked: the cookies outlive the browser' : 'unticked: the cookies end with the browser', async () => {
      const context = await browser.newContext()
      const page = await context.newPage()
      await page.goto(`${base}/login`)
      const box = page.getByLabel('Remember me')
      await box.waitFor()
      if (await box.isChecked()) throw new Error('it starts ticked')
      await page.fill('#email', account.slice(0, at))
      await page.fill('#password', account.slice(at + 1))
      if (ticked) await box.check()
      const [request] = await Promise.all([page.waitForRequest('**/api/login'), page.getByRole('button', { name: 'Log in', exact: true }).click()])
      if (request.postDataJSON().remember !== ticked) throw new Error(`sent ${JSON.stringify(Object.keys(request.postDataJSON()))}, remember: ${request.postDataJSON().remember}`)
      await page.waitForURL(`${base}/dashboard`)
      // auth.device only tells a known browser from a new one, and signs nobody
      // in: it stays either way.
      const cookies = (await context.cookies()).filter((c) => c.httpOnly && !c.name.endsWith('auth.device'))
      if (!cookies.length) throw new Error('no sign-in cookies')
      const wrong = cookies.filter((c) => (c.expires === -1) === ticked)
      if (wrong.length) throw new Error(`${wrong.map((c) => `${c.name} expires ${c.expires}`).join(', ')}`)
      await context.close()
    })
  }

  await report.step('a sign-in outlives its access token (15 minutes)', async () => {
    const context = await browser.newContext()
    const page = await context.newPage()
    await login(page, '/login')
    await page.waitForURL(`${base}/dashboard`)
    // Away from the dashboard, which would renew it by itself.
    await page.goto('about:blank')
    // What the browser has when the token runs out: the refresh cookie only.
    const kept = (await context.cookies()).filter((c) => c.path === '/api/auth')
    if (!kept.length) throw new Error('no refresh cookie')
    await context.clearCookies()
    await context.addCookies(kept)
    // The server can't see that cookie here, so it answers with the login
    // page, which renews the session and goes on to the page asked for.
    const renewed = page.waitForResponse((r) => r.url().endsWith('/api/auth/refresh') && r.ok())
    await page.goto(`${base}/dashboard`)
    await renewed
    await page.waitForURL(`${base}/dashboard`)
    await page.getByRole('heading', { level: 1 }).first().waitFor()
    await context.close()
  })

  await report.step('?next= goes to a page of this site only', async () => {
    for (const [next, ends] of [['/posts?page=1', '/posts?page=1'], ['/\t/evil.example/x', '/dashboard'], ['//evil.example/x', '/dashboard'], ['https://evil.example/x', '/dashboard']]) {
      const context = await browser.newContext()
      const page = await context.newPage()
      await page.route('**://evil.example/**', (route) => route.fulfill({ body: 'another site' }))
      await login(page, `/login?next=${encodeURIComponent(next)}`)
      await page.waitForURL((url) => url.pathname !== '/login')
      if (page.url() !== base + ends) throw new Error(`${JSON.stringify(next)} went to ${page.url()}, not ${ends}`)
      await context.close()
    }
  })
} finally {
  await browser.close()
  report.print()
  process.exitCode = report.failed ? 1 : 0
}
