import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { renderPdf } from '../src/index.js'

// A 1x1 PNG.
function png() {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(body))
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, 255, 0, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const latin = (bytes) => Buffer.from(bytes).toString('latin1')
// Text without kerning adjustments: "[(A) 40 (LT)] TJ" reads as "(ALT)".
const shown = (bytes) => latin(bytes).replace(/\)\s*-?[\d.]+\s*\(/g, '')

test('<img> in html: a file on the server is not read (its alt text shows) unless htmlFiles is on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-pdf-'))
  fs.writeFileSync(path.join(dir, 'secret.png'), png())
  const html = '<p>Hi</p><img src="secret.png" alt="ALT-TEXT"><img src="../../../../etc/hostname" alt="NO">'
  const off = shown(await renderPdf({ basePath: dir, compress: false, content: [{ html }] }))
  assert.ok(off.includes('ALT-TEXT'), 'alt text shown')
  assert.ok(!off.includes('/Subtype /Image'), 'no image embedded')
  const on = latin(await renderPdf({ basePath: dir, compress: false, htmlFiles: true, content: [{ html: '<img src="secret.png">' }] }))
  assert.ok(on.includes('/Subtype /Image'), 'with htmlFiles the file is used')
})

test('URLs: private addresses are refused unless allowed, every redirect is checked', async (t) => {
  const image = png()
  const server = http.createServer((req, res) => {
    if (req.url === '/a.png') return res.end(image)
    res.writeHead(302, { location: `http://localhost:${req.socket.localPort}/a.png` })
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`

  await assert.rejects(renderPdf({ content: [{ image: `${base}/a.png` }] }), /127\.0\.0\.1 is a private address/)
  await assert.rejects(renderPdf({ content: [{ html: '<img src="http://169.254.169.254/latest/meta-data/x.png">' }] }), /private address/)
  await assert.rejects(renderPdf({ remote: false, content: [{ image: `${base}/a.png` }] }), /turned off/)

  const trusted = { allowPrivate: true, hosts: ['127.0.0.1'] }
  const bytes = await renderPdf({ remote: trusted, compress: false, content: [{ image: `${base}/a.png` }] })
  assert.ok(latin(bytes).includes('/Subtype /Image'))
  await assert.rejects(renderPdf({ remote: trusted, content: [{ image: `${base}/hop` }] }), /localhost is not in the allowed hosts/)
})
