import { parentPort } from 'node:worker_threads'

// Runs `.tyx` type checks for the dev server on a worker thread.
//
// The TypeScript checker takes ~600 ms per page and is synchronous, so
// running it inside the request used to hold up every page load (and
// every API call queued behind it). Here it keeps TypeScript and the
// parsed lib files warm for the whole session, off the main thread.
//
// Messages in:  { id, entryUrl, source, options }
// Messages out: { id, diagnostics } or { id, error }

const compilers = new Map()

function loadCompiler(entryUrl) {
  const key = entryUrl ?? '@tylix/compiler'
  let compiler = compilers.get(key)
  if (!compiler) {
    compiler = import(key)
    compilers.clear() // a hot-reloaded compiler replaces the old one
    compilers.set(key, compiler)
  }
  return compiler
}

parentPort.on('message', async ({ id, entryUrl, source, options }) => {
  try {
    const { diagnoseTyx } = await loadCompiler(entryUrl)
    const { diagnostics } = diagnoseTyx(source, { ...options, typecheck: true })
    // Plain objects only: diagnostics cross the thread boundary.
    parentPort.postMessage({
      id,
      diagnostics: diagnostics.map((d) => JSON.parse(JSON.stringify(d))),
    })
  } catch (err) {
    parentPort.postMessage({ id, error: String(err?.stack ?? err) })
  }
})
