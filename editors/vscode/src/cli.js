// What the commands type into a terminal and read back, without VS Code:
// names go into a shell, so only these patterns get there.
const NAME = /^[A-Za-z][A-Za-z0-9_]*(?:\/[A-Za-z][A-Za-z0-9_]*)*$/
const FIELDS = /^[A-Za-z_]\w*:[A-Za-z]\w*(?::[\w,]+)*(?:\s+[A-Za-z_]\w*:[A-Za-z]\w*(?::[\w,]+)*)*$/

// The JSON `tylix check --format=json` printed (a config may log before
// it), or null.
function readCheck(stdout) {
  for (let at = stdout.indexOf('['); at !== -1; at = stdout.indexOf('\n[', at + 1)) {
    try {
      const parsed = JSON.parse(stdout.slice(at))
      if (Array.isArray(parsed)) return parsed
    } catch {
      // Not the start of it.
    }
  }
  return null
}

module.exports = { FIELDS, NAME, readCheck }
