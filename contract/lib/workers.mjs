// A Rust or Go server's render workers are started without the app's
// secrets (contract/frontend/render.md, "Running workers"): code that ends
// up in a page's server build can't read them. Checked from outside, in
// /proc (Linux; elsewhere it is skipped).
import fs from 'node:fs'

const WORKER = /renderWorker\.js|pageRenderWorker\.js/i
const SECRET = /SECRET|PASSWORD|TOKEN|DATABASE|_KEY$|REDIS|MAIL|SMTP/

const read = (file) => {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return '' // it ended meanwhile
  }
}

// The problems found, one line each. `secrets` are values that must not
// appear under any name.
export function workerEnvironmentProblems(serverPid, secrets) {
  if (process.platform !== 'linux') return []
  const workers = fs
    .readdirSync('/proc')
    .filter((pid) => /^\d+$/.test(pid))
    .filter((pid) => read(`/proc/${pid}/status`).includes(`\nPPid:\t${serverPid}\n`) && WORKER.test(read(`/proc/${pid}/cmdline`)))
  if (workers.length === 0) return ['no render worker is running']
  const problems = new Set()
  for (const pid of workers) {
    for (const entry of read(`/proc/${pid}/environ`).split('\0')) {
      const name = entry.slice(0, entry.indexOf('='))
      if (SECRET.test(name)) problems.add(`the render worker has ${name}`)
      else if (secrets.some((secret) => entry.includes(secret))) problems.add(`the render worker has a secret's value in ${name}`)
    }
  }
  return [...problems]
}
