// "Remember me" on the native login page: ticked, the sign-in outlives the
// browser; unticked, its cookies end with it.
//
//   node e2e/remember-me.mjs <base url> <email:password>
//
// Run by frontends.mjs for the .tyx starter, the one with the checkbox.
import { createReport, launchBrowser } from './lib/browser.mjs'

const [base, account] = process.argv.slice(2)
if (!base || !account) {
  console.error('Usage: node e2e/remember-me.mjs <base url> <email:password>')
  process.exit(2)
}
const at = account.indexOf(':')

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
} finally {
  await browser.close()
  report.print()
  process.exitCode = report.failed ? 1 : 0
}
