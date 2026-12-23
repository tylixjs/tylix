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

// The backend's part of what `tylix check` found: errors in .rs and .go
// files, and a failure without a place (a manifest cargo can't read) at the
// manifest. An older `tylix` has no --backend and answers for the whole app.
function backendErrors(found) {
  const manifests = { 'cargo check': 'server/Cargo.toml', 'go vet': 'server/go.mod' }
  return found
    .map((d) => (d.file ? d : { ...d, file: manifests[d.origin] ?? null, line: 1, column: 1 }))
    .filter((d) => /\.(rs|go)$|(^|[\\/])(Cargo\.toml|go\.mod)$/.test(d.file ?? ''))
}

module.exports = { FIELDS, NAME, backendErrors, readCheck }
