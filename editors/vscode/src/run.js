// Runs a fixed command line and gives back what it printed; through a shell
// because npx is a script on Windows.
const { spawn } = require('node:child_process')

function run(command, cwd, { token, timeout } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, timeout })
    const out = { stdout: '', stderr: '' }
    child.stdout.on('data', (d) => (out.stdout += d))
    child.stderr.on('data', (d) => (out.stderr += d))
    token?.onCancellationRequested(() => child.kill())
    child.on('error', (err) => resolve({ ...out, stderr: err.message }))
    child.on('close', () => resolve(out))
  })
}

module.exports = { run }
