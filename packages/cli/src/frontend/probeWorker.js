// Starts a render worker the way a Rust or Go binary does
// (contract/frontend/render.md) and reads its hello, for `tylix doctor`:
// is Node there, does the worker load dist/server, and which build does it
// report. The worker is ended right after.
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { trialFlags } from './renderPermissions.js'

// Resolves the hello ({ ready, version, build, ... }). Rejects when Node
// can't be started, or nothing comes back within timeoutMs.
export async function probeRenderWorker({ node = 'node', script, entry, cwd, timeoutMs = 15000 }) {
  const { stdout: version } = await promisify(execFile)(node, ['--version']).catch(() => ({ stdout: '' }))
  const args = [...trialFlags(version), script, ...(entry ? [entry] : [])]
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(node, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NODE_ENV: 'production' } })
    } catch (err) {
      reject(new Error(`can't start ${node}: ${err.message}`))
      return
    }
    let buffered = Buffer.alloc(0)
    let stderr = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdin.end()
      if (child.exitCode === null) child.kill()
      fn(value)
    }
    const timer = setTimeout(() => finish(reject, new Error(`the render worker didn't answer within ${timeoutMs} ms`)), timeoutMs)
    child.on('error', (err) => finish(reject, new Error(`can't start ${node}: ${err.message}`)))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.stdout.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk])
      if (buffered.length < 4) return
      const length = buffered.readUInt32BE(0)
      if (buffered.length < 4 + length) return
      try {
        finish(resolve, JSON.parse(buffered.subarray(4, 4 + length).toString('utf8')))
      } catch {
        finish(reject, new Error('the render worker sent a hello that is not JSON'))
      }
    })
    // 'close', not 'exit': a hello written just before exiting is read first.
    child.on('close', (code) => {
      const detail = stderr.trim().split('\n').slice(-3).join(' ')
      finish(reject, new Error(`the render worker exited (code ${code}) before it was ready${detail ? `: ${detail}` : ''}`))
    })
  })
}
