// tylix off: takes the site offline (maintenance mode).
// tylix on:  brings it back.
//
// Both only write or remove storage/framework/maintenance.json in the app
// folder; every running server (Node or Rust, every worker) notices within
// a second. See @tylix/core's http/maintenance.js.
import path from 'node:path'
import readline from 'node:readline'
import { goOffline, goOnline, maintenanceFile, readMaintenance, looksLikeApp, MAINTENANCE_COOKIE_SECONDS } from '@tylix/core'

// Asks for the password without echoing it.
function promptHidden(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('--password needs a value when there is no terminal to ask in: --password=<password>.'))
      return
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    let muted = false
    rl._writeToOutput = (text) => {
      if (!muted) rl.output.write(text)
    }
    rl.question(question, (answer) => {
      rl.close()
      process.stdout.write('\n')
      resolve(answer)
    })
    muted = true
  })
}

function hours(seconds) {
  return seconds % 3600 === 0 ? `${seconds / 3600} hours` : `${Math.round(seconds / 60)} minutes`
}

function requireApp(baseDir) {
  if (!looksLikeApp(baseDir)) {
    throw new Error(`${baseDir} doesn't look like a Tylix app (no tylix.config or package.json). Run this in the app's folder.`)
  }
}

// options: { password: string | true | undefined, message, retry, allow: string[] }
export async function maintenanceOff({ password, message, retry, allow = [] } = {}) {
  const baseDir = process.cwd()
  requireApp(baseDir)

  let secret = password
  if (secret === true) {
    secret = await promptHidden('Password for visitors who may still get in: ')
    if (secret === '') throw new Error('The password is empty. Leave out --password to go offline without one.')
    const again = await promptHidden('Type it again: ')
    if (again !== secret) throw new Error("The passwords don't match. Nothing was changed.")
  }

  const before = await readMaintenance(baseDir)
  const state = await goOffline(baseDir, { password: secret || null, message, retryAfter: retry, allow })
  const file = path.relative(baseDir, maintenanceFile(baseDir))

  console.log(before ? '\n✔ Maintenance settings updated. The site is still offline.\n' : '\n✔ The site is offline (maintenance mode).\n')
  console.log('  Visitors get a 503 "Down for maintenance" page; API calls get 503 JSON.')
  console.log('  /health, /ready and /metrics still answer.')
  if (state.message) console.log(`  Message:   ${state.message}`)
  if (state.retryAfter) console.log(`  Retry-After: ${state.retryAfter}s`)
  if (state.password) {
    console.log(`  Password:  set. Visitors who enter it on the page get in for ${hours(MAINTENANCE_COOKIE_SECONDS)}.`)
  } else {
    console.log('  Password:  none. Add one with --password to let your team in.')
  }
  if (state.allow.length) console.log(`  Allowed:   ${state.allow.join(', ')}`)
  if (before?.password && state.password) console.log('  Earlier password sessions were signed out: the password must be entered again.')
  console.log(`  State:     ${file}`)
  console.log('\n  Back online: npx tylix on\n')
  console.log('  Only this server is offline. With several servers, run "tylix off" on each.\n')
}

export async function maintenanceOn() {
  const baseDir = process.cwd()
  requireApp(baseDir)
  const state = await readMaintenance(baseDir)
  const wasOffline = await goOnline(baseDir)
  if (!wasOffline) {
    console.log('\nThe site is already online.\n')
    return
  }
  const since = state?.since ? new Date(state.since) : null
  const minutes = since && !Number.isNaN(since.getTime()) ? Math.max(0, Math.round((Date.now() - since.getTime()) / 60000)) : null
  console.log(`\n✔ The site is back online${minutes === null ? '' : ` (it was offline for ${minutes} minute${minutes === 1 ? '' : 's'})`}.\n`)
}
