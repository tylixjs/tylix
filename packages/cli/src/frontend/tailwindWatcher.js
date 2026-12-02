import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

// Keeps one `tailwindcss --watch` process running for the dev server.
//
// Running the CLI once per save rebuilt every page's classes from scratch
// (3+ s on a 120-page app), and the dev server waited for a full build
// before it listened. In watch mode Tailwind keeps its class cache, so a
// save rebuilds in ~300 ms, and an existing public/tailwind.css is served
// while the first build runs.
//
// Tailwind 3 and 4 both print "Rebuilding..." when a build starts and
// "Done in ..." when it ends (on stderr), and skip writing the output when
// it didn't change, so those lines are how builds are tracked.

const STARTED = /Rebuilding/
const FINISHED = /Done in/i

export function startTailwindWatcher(baseDir, { onBuilt = () => {}, log = console } = {}) {
  const bin = path.join(baseDir, 'node_modules', '.bin', 'tailwindcss')
  const input = path.join(baseDir, 'app', 'tailwind-input.css')
  const output = path.join(baseDir, 'public', 'tailwind.css')
  if (!existsSync(bin) || !existsSync(input)) return null

  // stdin stays open: Tailwind 3 exits when its stdin closes, which is
  // what we want if this process dies without cleaning up.
  const child = spawn(bin, ['-i', input, '-o', output, '--watch'], {
    cwd: baseDir,
    stdio: ['pipe', 'ignore', 'pipe'],
  })

  let building = true // the initial build
  let builds = 0
  let alive = true
  let waiters = []
  let errorText = ''

  const settleWaiters = () => {
    const list = waiters
    waiters = []
    for (const w of list) w()
  }

  let pending = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    pending += chunk
    const lines = pending.split('\n')
    pending = lines.pop()
    for (const line of lines) {
      if (STARTED.test(line)) {
        building = true
        errorText = ''
      } else if (FINISHED.test(line)) {
        building = false
        builds++
        onBuilt({ initial: builds === 1 })
        settleWaiters()
      } else if (line.trim()) {
        // Anything else is a warning or a CSS error. Show it once per build.
        errorText += line + '\n'
        if (/error/i.test(line)) log.error(`Tailwind: ${line.trim()}`)
      }
    }
  })

  child.on('exit', () => {
    alive = false
    building = false
    settleWaiters()
  })
  child.on('error', (err) => {
    log.error(`Tailwind watcher failed to start: ${err.message}`)
  })

  function waitForBuild(maxMs) {
    if (!alive || !building) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, maxMs)
      waiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  return {
    output,
    get alive() {
      return alive
    },
    get hasOutput() {
      return existsSync(output)
    },
    // Resolves once the first build is done (for a project that has no
    // tailwind.css yet, so the first page isn't unstyled).
    ready(maxMs = 20_000) {
      return builds > 0 ? Promise.resolve() : waitForBuild(maxMs)
    },
    // Called after a page or component was saved. Tailwind notices the
    // same save through its own watcher; give it a moment to start, then
    // wait for that build so the reload gets the new classes. If the build
    // ends after this gives up, onBuilt still fires and the browser swaps
    // the stylesheet without a reload.
    async settle({ graceMs = 60, maxMs = 3000 } = {}) {
      if (!alive) return
      if (!building) await new Promise((r) => setTimeout(r, graceMs))
      await waitForBuild(maxMs)
    },
    get lastError() {
      return errorText
    },
    close() {
      if (!alive) return
      child.stdin.end()
      child.kill('SIGTERM')
    },
  }
}
