import fs from 'node:fs'
import { looksSecret } from './mask.js'

export const HISTORY_FILE = '.tylix_tinker_history'
const MAX_LINES = 1000

// Tinker's own history file rather than Node's setupHistory(), so lines
// that hold a secret stay in the session (the up arrow finds them) and are
// never written. Same format as Node's: newest line first, one per line.
// Only the current user can read the file (mode 600).
//
//   const history = createHistory(file, { enabled })
//   history.attach(replServer)      loads it, then saves after every line
//   history.clear()                 empties the file and the session's
export function createHistory(file, { enabled = true } = {}) {
  let server = null

  function write(lines) {
    fs.writeFileSync(file, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 })
    fs.chmodSync(file, 0o600) // `mode` only counts when the file is new
  }

  return {
    enabled,
    attach(replServer) {
      server = replServer
      if (!enabled) return
      if (fs.existsSync(file)) {
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
        server.history.push(...lines.slice(0, MAX_LINES))
      }
      let warned = false
      server.on('history', (entries) => {
        // A multi-line entry is one item, oldest line first.
        const lines = entries.filter((entry) => !looksSecret(entry)).flatMap((entry) => entry.split('\n').reverse())
        try {
          write(lines.slice(0, MAX_LINES))
        } catch (err) {
          if (!warned) console.error(`Could not save the history: ${err.message}`)
          warned = true
        }
      })
    },
    // Takes one answer (to a question Tinker asked) out of the history.
    forget(line) {
      if (server?.history?.[0] === line) server.history.shift()
    },
    clear() {
      if (server) server.history.length = 0
      if (fs.existsSync(file)) write([])
      console.log('History cleared.')
    },
  }
}
