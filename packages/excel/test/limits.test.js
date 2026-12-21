import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import { readWorkbook, fromXlsx, toXlsx } from '../src/index.js'
import { readZip, writeZip } from '../src/zip.js'

const zeros = (n) => new Uint8Array(n)

test('a part that unzips past maxPartBytes is refused while unzipping', async () => {
  const zip = await writeZip([{ name: 'big.xml', data: zeros(2 * 1024 * 1024) }])
  assert.ok(zip.length < 20_000, `compressed to ${zip.length} bytes`)
  const entry = readZip(zip, { maxPartBytes: 1024 * 1024 }).get('big.xml')
  await assert.rejects(entry.read(), /big\.xml unzips to more than 1 MB/)
  // Within the limit it reads.
  assert.equal((await readZip(zip, { maxPartBytes: 3 * 1024 * 1024 }).get('big.xml').read()).length, 2 * 1024 * 1024)
})

test('the parts together are limited by maxBytes', async () => {
  const zip = await writeZip([
    { name: 'a.xml', data: zeros(600 * 1024) },
    { name: 'b.xml', data: zeros(600 * 1024) },
  ])
  const entries = readZip(zip, { maxBytes: 1024 * 1024 })
  await entries.get('a.xml').read()
  await assert.rejects(entries.get('b.xml').read(), /b\.xml unzips to more than 1 MB \(with the other parts\)/)
})

test('a workbook with more cells than maxCells is refused, and { sheets } or a higher limit reads it', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ a: i, b: `x${i}` }))
  const bytes = await toXlsx(rows)
  await assert.rejects(readWorkbook(bytes, { maxCells: 20 }), /more than 20 cells/)
  const back = await fromXlsx(bytes, { maxCells: 200 })
  assert.equal(back.length, 50)
})

// A local server: it is on a private address, so it also shows that
// private addresses are refused unless allowed.
async function serve(t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}`
}

test('URLs: private addresses are refused unless allowed, every redirect is checked, and size is capped', async (t) => {
  const bytes = await toXlsx([{ a: 1 }])
  const base = await serve(t, (req, res) => {
    if (req.url === '/book.xlsx') return res.end(Buffer.from(bytes))
    if (req.url === '/hop') {
      res.writeHead(302, { location: req.headers['x-target'] ?? `http://localhost:${req.socket.localPort}/book.xlsx` })
      return res.end()
    }
    res.end(Buffer.alloc(64 * 1024))
  })
  await assert.rejects(readWorkbook(`${base}/book.xlsx`), /127\.0\.0\.1 is a private address/)
  await assert.rejects(readWorkbook('http://169.254.169.254/latest/meta-data'), /private address/)
  await assert.rejects(readWorkbook('http://[::ffff:127.0.0.1]/x'), /private address/)
  await assert.rejects(readWorkbook(`${base}/book.xlsx`, { remote: false }), /turned off/)

  const trusted = { allowPrivate: true, hosts: ['127.0.0.1'] }
  assert.deepEqual((await fromXlsx(`${base}/book.xlsx`, { remote: trusted })).map(Object.values), [[1]])
  // The redirect goes to localhost, which isn't in hosts: checked again.
  await assert.rejects(readWorkbook(`${base}/hop`, { remote: trusted }), /localhost is not in the allowed hosts/)
  await assert.rejects(readWorkbook(`${base}/big`, { remote: { allowPrivate: true, maxBytes: 1024 } }), /larger than/)
})

test('the remote helper is the same file in @tylix/excel and @tylix/pdf', () => {
  const excel = fs.readFileSync(new URL('../src/remote.js', import.meta.url), 'utf8')
  const pdf = fs.readFileSync(new URL('../../pdf/src/util/remote.js', import.meta.url), 'utf8')
  assert.equal(excel, pdf)
})
