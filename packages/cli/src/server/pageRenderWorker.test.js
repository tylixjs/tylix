// The page render worker over its frames (contract/pages/render.md), as a
// Rust or Go backend drives it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderPageDocumentParts, renderSharedAssets, ASSETS_PATH } from '@tylix/compiler'

const here = path.dirname(fileURLToPath(import.meta.url))
const missing = '/nonexistent'

function frame(header, body = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(header))
  const out = Buffer.alloc(8 + json.length + body.length)
  out.writeUInt32BE(json.length, 0)
  json.copy(out, 4)
  out.writeUInt32BE(body.length, 4 + json.length)
  body.copy(out, 8 + json.length)
  return out
}

// The worker, with each message from it as { header, body }.
function startWorker() {
  const child = spawn(process.execPath, [path.join(here, 'pageRenderWorker.js')], { stdio: ['pipe', 'pipe', 'inherit'] })
  const queue = []
  const waiting = []
  let buffered = Buffer.alloc(0)
  child.stdout.on('data', (chunk) => {
    buffered = Buffer.concat([buffered, chunk])
    for (;;) {
      if (buffered.length < 4) return
      const h = buffered.readUInt32BE(0)
      if (buffered.length < 8 + h) return
      const b = buffered.readUInt32BE(4 + h)
      if (buffered.length < 8 + h + b) return
      const message = { header: JSON.parse(buffered.subarray(4, 4 + h)), body: Buffer.from(buffered.subarray(8 + h, 8 + h + b)) }
      buffered = buffered.subarray(8 + h + b)
      const next = waiting.shift()
      if (next) next(message)
      else queue.push(message)
    }
  })
  return {
    next: () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => waiting.push(resolve))),
    send: (header, body) => child.stdin.write(frame(header, body)),
    stop: () => child.stdin.end(),
  }
}

test('a streamed render sends the head first, then the page, then the rest', async () => {
  const caps = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-worker-caps-'))
  fs.writeFileSync(
    path.join(caps, 'Greeting.tyx'),
    'capability Greeting\n\nstate\n  text: ""\n\ninit\n  async {\n    const r = await useApi("/api/greeting")\n    if r.ok {\n      this.text = r.data.text\n    }\n  }\n',
  )
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: caps })
  const { html, page: pageFile } = await renderPageDocumentParts('page Home\n\ntitle "Café ☕"\n\nneeds Greeting\n\ntemplate\n  <h1>{{ Greeting.text }} é</h1>\n', {}, {
    stylesheets: [],
    capabilitiesDir: caps,
    headFile: missing,
    shellFile: missing,
    loadingFile: missing,
    assets,
  })
  const files = new Map([
    [ASSETS_PATH + assets.runtime.file, assets.runtime.code],
    [ASSETS_PATH + assets.app.file, assets.app.code],
    [ASSETS_PATH + pageFile.file, pageFile.code],
  ])
  const document = Buffer.from(html)
  const worker = startWorker()
  try {
    const hello = (await worker.next()).header
    assert.equal(hello.ready, true)
    assert.equal(hello.version, 1)

    // Answers loads until the result; returns every message.
    async function render(id, stream) {
      worker.send({ id, render: { url: '/', origin: 'http://localhost', userAgent: '', language: '', stream } }, document)
      const seen = []
      for (;;) {
        const m = await worker.next()
        seen.push(m)
        if (m.header.load) {
          const { seq, url } = m.header.load
          const body = files.has(url) ? files.get(url) : JSON.stringify({ text: 'Hi' })
          worker.send({ id, loaded: { seq, status: 200 } }, Buffer.from(body))
        } else if (m.header.done || m.header.failed) return seen
      }
    }

    const streamed = await render(1, true)
    assert.ok(streamed[0].header.part, 'the part comes first')
    const { resume } = streamed[0].header.part
    const head = streamed[0].body.toString('utf8')
    assert.match(head, /<title>Café ☕<\/title>/)
    assert.match(head, /<link rel="preload" href="\/_tylix\/assets\/runtime\.[0-9a-f]+\.js" as="script">/)
    // `resume` is a byte offset into the document sent: the plain document
    // goes on from there (the loading screen).
    assert.ok(document.subarray(resume).toString('utf8').startsWith('<div id="tylix-loading-screen"'))
    // Then the page, up to its script; after it the document goes on as
    // the original, and that is what done has.
    const parts = streamed.filter((m) => m.header.part)
    assert.equal(parts.length, 2)
    const page = parts[1].body.toString('utf8')
    assert.ok(page.startsWith('<div id="app"><h1>Hi é</h1></div>'), page.slice(0, 80))
    const tail = document.subarray(parts[1].header.part.resume).toString('utf8')
    assert.match(tail, /^\s*<\/body>/)
    const done = streamed.at(-1).header.done
    assert.equal(done.html, tail)

    // Without `stream`: no part, the whole document in done.
    const whole = await render(2, false)
    assert.equal(whole.filter((m) => m.header.part).length, 0)
    assert.equal(whole.at(-1).header.done.html, head + page + done.html)
  } finally {
    worker.stop()
    fs.rmSync(caps, { recursive: true, force: true })
  }
})
