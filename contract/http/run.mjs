// The HTTP conformance module (`http.*`, rfcs/0001-rust-backend.md step R2).
//
// Black-box cases for what every Tylix backend must answer the same way:
// pages from the page bundle, not-found and error pages, public/ files,
// security headers, cross-site write checks, request bodies, validated
// bodies (422), JSON and HTML compression, the PWA files, /health and maintenance mode. Each case states what the
// response must be; on top of that, every backend's response must match
// the Node backend's (status, headers, body) byte for byte.
//
//   node contract/http/run.mjs                    build the fixture, serve it with Node,
//                                                 Rust and Go (each from disk and from a
//                                                 pack), run every case on each
//   node contract/http/run.mjs --only rust        Node plus the backends named (rust,
//                                                 rust-pack, go, ...: contract/lib/backends.mjs)
//   node contract/http/run.mjs --base <url>       only the cases' own checks, against a
//                                                 server already serving the fixture
//   --keep                                        leave the work folder (path printed)
//
// The fixture is contract/http/fixture; its routes are app/routes/
// conformance.js for Node, crates/tylix/examples/http_conformance.rs for
// Rust and go/internal/cmd/http-conformance for Go.

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BACKENDS, selectBackends, wanted } from '../lib/backends.mjs'
import { collector, collectorEnv } from '../lib/collector.mjs'
import { fakeS3, s3Env } from '../lib/s3.mjs'
import { workerEnvironmentProblems } from '../lib/workers.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const fixture = path.join(root, 'contract', 'http', 'fixture')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null)

// ---- Requests ------------------------------------------------------------

const HTML = { accept: 'text/html,application/xhtml+xml' }
const NAV = { accept: 'text/html', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' }
const JSON_ACCEPT = { accept: 'application/json' }

// A multipart body, byte for byte: [name, value] or [name, bytes, filename, type].
function multipart(parts, { boundary = 'x-conformance', end = `--${boundary}--\r\n` } = {}) {
  const chunks = []
  for (const [name, value, filename, type] of parts) {
    const file = filename === undefined ? '' : `; filename="${filename}"`
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"${file}\r\n${type ? `Content-Type: ${type}\r\n` : ''}\r\n`), Buffer.from(value), Buffer.from('\r\n'))
  }
  return { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body: Buffer.concat([...chunks, Buffer.from(end)]) }
}

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.from('conformance\r\n--x-conf'.repeat(40), 'latin1')])
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

function uploadCases() {
  const file = (field, bytes, name, type) => ({ field, name, type, size: Buffer.byteLength(bytes), sha256: digest(bytes) })
  const one = (id, parts, expect, { path: urlPath = '/api/conformance/files', ...options } = {}) => ({
    id: `http.upload.${id}`,
    req: { method: 'POST', path: urlPath, ...multipart(parts, options) },
    expect: typeof expect === 'function' ? expect : (r) => json(r, 200, expect),
  })
  const refused = (field, message) => (r) => json(r, 422, { errors: { [field]: [message] } })
  const invalid = (r) => {
    json(r, 400, { error: 'Invalid form data' })
    eq(r.headers.connection, 'close', 'connection')
  }
  const tooLarge = (r) => {
    json(r, 413, { error: 'Request body too large' })
    eq(r.headers.connection, 'close', 'connection')
  }
  const odt = 'application/vnd.oasis.opendocument.text'
  // The type a file gets, on the route that takes any one file.
  const type = (id, bytes, claimed, expected) => {
    const data = Buffer.from(bytes, 'latin1')
    return one(`type.${id}`, [['f', data, 'f', claimed]], { body: {}, files: [file('f', data, 'f', expected)] }, { path: '/api/conformance/files/any' })
  }
  return [
    one('files-and-fields', [['title', 'old'], ['title', 'Zoë\r\n--x'], ['a', PNG, 'C:\\pics\\é.png', 'text/html'], ['empty', '', '', 'application/octet-stream'], ['b', 'a,b', 'b.csv', 'text/csv; charset=utf-8']], {
      body: { title: 'Zoë\r\n--x' },
      files: [file('a', PNG, 'é.png', 'image/png'), file('b', 'a,b', 'b.csv', 'text/csv')],
    }),
    one('chunked', [['a', PNG, 'a.png']], { body: {}, files: [file('a', PNG, 'a.png', 'image/png')] }),
    one('nothing', [], { body: {}, files: [] }),
    one('quoted-boundary', [['t', 'x']], { body: { t: 'x' }, files: [] }, { boundary: "a+b'c" }),
    one('too-big', [['a', Buffer.concat([PNG, Buffer.alloc(4000)]), 'a.png'], ['b', 'a,b', 'b.csv', 'text/csv']], refused('a', 'The file must be 4 KB or smaller.')),
    one('type', [['a', '<script>', 'a.csv', 'text/csv'], ['b', 'MZ', 'b.png', 'image/png']], (r) => json(r, 422, { errors: { a: ["This type of file isn't allowed."], b: ["This type of file isn't allowed."] } })),
    one('wrong-type-and-too-big', [['a', Buffer.alloc(5000, 'x'), 'a.txt', 'text/plain']], refused('a', "This type of file isn't allowed.")),
    one('too-many', [['a', PNG, 'a.png'], ['b', PNG, 'b.png'], ['c', PNG, 'c.png'], ['c', PNG, 'd.png']], refused('c', 'At most 2 files can be uploaded.')),
    one('only-one', [['a', 'x', 'a'], ['b', 'x', 'b']], refused('b', 'Only one file can be uploaded.'), { path: '/api/conformance/files/any' }),
    one('fields-too-large', [['t', 'x'.repeat(1500)], ['u', 'x'.repeat(1500)]], tooLarge),
    one('body-too-large', [['t', PNG, 'a.png'], ['a', Buffer.alloc(12000), 'a']], tooLarge),
    one('ends-early', [['a', PNG, 'a.png']], invalid, { end: '' }),
    one('no-name', [['b', 'x']], invalid, { end: '--x-conformance\r\nX-Other: 1\r\n\r\nx\r\n--x-conformance--\r\n' }),
    { id: 'http.upload.no-boundary', req: { method: 'POST', path: '/api/conformance/files', headers: { 'content-type': 'multipart/form-data' }, body: 'x' }, expect: invalid },
    { id: 'http.upload.json', req: { method: 'POST', path: '/api/conformance/files', headers: { 'content-type': 'application/json' }, body: '{"a":1}' }, expect: (r) => json(r, 200, { body: { a: 1 }, files: [] }) },
    // A route without upload() reads it as any other body.
    { id: 'http.upload.other-route', req: { method: 'POST', path: '/api/conformance/echo', ...multipart([['t', 'x']]) }, expect: (r) => json(r, 200, { body: {}, raw: multipart([['t', 'x']]).body.toString() }) },
    type('jpeg', '\xff\xd8\xff\xe0', 'image/png', 'image/jpeg'),
    type('webp', 'RIFF\x04\0\0\0WEBPVP8 ', '', 'image/webp'),
    type('avif', '\0\0\0\x20ftypavif', '', 'image/avif'),
    type('mp4', '\0\0\0\x20ftypisom', '', 'video/mp4'),
    type('pdf', '%PDF-1.7', 'text/plain', 'application/pdf'),
    type('zip', 'PK\x03\x04', 'text/plain', 'application/zip'),
    type('zip-as-odt', 'PK\x03\x04', odt, odt),
    type('text-as-odt', 'hello', odt, 'application/octet-stream'),
    type('text-as-png', 'hello', 'image/png', 'application/octet-stream'),
    type('html', '\xef\xbb\xbf\n<!-- a -->\n<!DOCTYPE html><p>', 'text/plain', 'text/html'),
    type('svg', '<?xml version="1.0"?><!-- <a> --><SVG onload="x">', 'image/png', 'image/svg+xml'),
    type('xml', '<?xml version="1.0"?><note>', 'Application/XML', 'application/xml'),
    type('none', 'hello', '', 'application/octet-stream'),
  ]
}

let counter = 0

// One request on a fresh connection, exactly as given (node:http adds only
// Host). Bodies are decoded per Content-Encoding.
function send(base, { method = 'GET', path: urlPath, headers = {}, body, requestId }) {
  const url = new URL(base)
  const id = requestId === undefined ? `conformance-${++counter}` : requestId
  const allHeaders = { ...(id ? { 'x-request-id': id } : {}), ...headers }
  const named = (h) => Object.keys(allHeaders).some((k) => k.toLowerCase() === h)
  if (body !== undefined && !named('content-length') && !named('transfer-encoding')) {
    allHeaders['content-length'] = Buffer.byteLength(body)
  }
  const sentAt = Date.now()
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: url.hostname, port: url.port, method, path: urlPath, headers: allHeaders, agent: false },
      (res) => {
        const chunks = []
        // When each piece arrived, for streamed pages.
        const arrivals = []
        res.on('data', (c) => {
          chunks.push(c)
          arrivals.push({ at: Date.now(), bytes: c })
        })
        res.on('end', () => {
          let raw = Buffer.concat(chunks)
          const encoding = res.headers['content-encoding']
          // A HEAD answer has the headers of a compressed body, but no body.
          if (raw.length && encoding === 'br') raw = zlib.brotliDecompressSync(raw)
          else if (raw.length && encoding === 'gzip') raw = zlib.gunzipSync(raw)
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: raw,
            text: raw.toString('utf8'),
            arrivals,
            took: Date.now() - sentAt,
            json() {
              return JSON.parse(raw.toString('utf8'))
            },
          })
        })
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

// ---- Checks --------------------------------------------------------------

class Failed extends Error {}
function check(condition, message) {
  if (!condition) throw new Failed(message)
}
function eq(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Failed(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}
const SECURITY = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cross-origin-opener-policy': 'same-origin-allow-popups',
  'cross-origin-resource-policy': 'same-origin',
}
// A page's ETag, from its bytes before compression.
const pageTag = (body) => `W/"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 16)}"`

function secured(r) {
  for (const [name, value] of Object.entries(SECURITY)) eq(r.headers[name], value, name)
  check(r.headers['content-security-policy']?.includes("frame-ancestors 'none'"), 'CSP (CSP_MODE=enforce) missing')
  // CSP_STRICT=enforce (the default): the enforced policy has no
  // 'unsafe-inline' scripts, only the hashes of the inline scripts left (the
  // status and maintenance pages', the bundle's csp.scriptHashes), and
  // nothing is sent report-only.
  const strict = r.headers['content-security-policy'] ?? ''
  check(!('content-security-policy-report-only' in r.headers), 'a report-only CSP next to the enforced strict one')
  const scriptSrc = strict.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src ')) ?? ''
  check(scriptSrc.startsWith("script-src 'self' 'sha256-"), `strict CSP script-src is ${JSON.stringify(scriptSrc)}`)
  check(!scriptSrc.includes("'unsafe-inline'"), "strict CSP allows 'unsafe-inline' scripts")
  check(!('strict-transport-security' in r.headers), 'HSTS on a plain HTTP request')
}
function page(r, { status = 200, contentType = 'text/html', contains = [], props, noStore = false }) {
  eq(r.status, status, 'status')
  eq(r.headers['content-type'], contentType, 'content-type')
  check(r.text.startsWith('<!DOCTYPE html>'), 'not an HTML document')
  check(r.text.trimEnd().endsWith('</html>'), 'document not complete')
  for (const text of contains) check(r.text.includes(text), `page lacks ${JSON.stringify(text)}`)
  if (props !== undefined) check(r.text.includes(props), `page props are not ${props}`)
  check(!r.text.includes('id="tylix-props">/*__TYLIX_PROPS__*/{}'), 'props slot left unfilled')
  if (noStore) eq(r.headers['cache-control'], 'no-store', 'cache-control')
  secured(r)
}
function builtIn(r, { status, code, title }) {
  eq(r.status, status, 'status')
  check(r.text.includes('<div class="card tone-'), 'not the built-in status page')
  check(r.text.includes(`<p class="code">${code}</p>`), `built-in page lacks code ${code}`)
  check(r.text.includes(`<h1>${title}</h1>`), `built-in page lacks title ${title}`)
  secured(r)
}
function json(r, status, body) {
  eq(r.status, status, 'status')
  eq(r.headers['content-type'], 'application/json', 'content-type')
  eq(r.json(), body, 'body')
  secured(r)
}
function file(r, contentType, bytes, { cache = 'public, max-age=3600' } = {}) {
  eq(r.status, 200, 'status')
  eq(r.headers['content-type'], contentType, 'content-type')
  eq(r.headers['cache-control'], cache, 'cache-control (production)')
  eq(r.headers['accept-ranges'], 'bytes', 'accept-ranges')
  if (bytes !== undefined) {
    check(r.body.equals(Buffer.from(bytes)), 'file bytes differ from public/')
    eq(r.headers.etag, etagOf(bytes), 'etag')
  }
  secured(r)
}
const fixtureFile = (rel) => fs.readFileSync(path.join(fixture, 'public', rel))

// public/ files (contract: static files). Each has a strong ETag made from
// its contents, the same on every server: the first 16 hex digits of its
// SHA-256 ("..."). The first 10 are the ?v= version pages link
// stylesheets with; a request whose v is the file's version may be kept
// for a year. If-None-Match (a list, W/ ignored, or *) answers 304. One
// `bytes=` range (first-last, first-, -suffix; If-Range with the ETag)
// answers 206, an unsatisfiable one 416; several ranges, or a malformed
// one, the whole file. Text files (CSS, JS, JSON, SVG, plain text, XML,
// manifests) of compression.minBytes to 8 MiB are compressed when
// accepted, with Vary and a weak ETag; never for a Range request.
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
const etagOf = (bytes) => `"${sha256(bytes).slice(0, 16)}"`
// Generated into the built fixture by prepare(): a text file worth
// compressing, and a file big enough to be streamed from disk.
const generatedFiles = () => {
  const lines = []
  for (let i = 0; i < 600; i++) lines.push(`export const item${i} = { id: ${i}, label: 'conformance item ${i}' }`)
  const big = Buffer.alloc(2 * 1024 * 1024)
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 8)) & 0xff
  return { 'app.js': Buffer.from(lines.join('\n') + '\n'), 'big.bin': big }
}
const GENERATED = generatedFiles()

// ---- Cases ---------------------------------------------------------------
// id, request, expect(response). `parity` (default 'full') says how the
// response is compared with Node's: 'full', 'status' (only status and
// content-type, for bodies with timings), or a function normalizing the body.

// router.redirects in the fixture's tylix.config (contract/router).
const redirect = (r, status, location) => {
  eq(r.status, status, 'status')
  eq(r.headers.location, location, 'location')
  eq(r.body.length, 0, 'body length')
}

const errorProps = (status, title, message, requestId, p) =>
  JSON.stringify({ status, code: String(status), title, message, requestId, path: p })
const NOT_FOUND_MESSAGE = "The page you're looking for doesn't exist or has been moved."

const CASES = [
  // Pages
  { id: 'http.pages.root', req: { path: '/', headers: HTML }, expect: (r) => page(r, { contains: ['<title>Home</title>'], props: '{}' }) },
  { id: 'http.pages.static-route', req: { path: '/about', headers: HTML }, expect: (r) => page(r, { contains: ['<title>About</title>'] }) },
  { id: 'http.pages.index-route', req: { path: '/posts', headers: HTML }, expect: (r) => page(r, { contains: ['<title>Posts</title>'] }) },
  { id: 'http.pages.param', req: { path: '/posts/42', headers: HTML }, expect: (r) => page(r, { contains: ['<title>Post</title>'], props: '{"id":"42"}' }) },
  { id: 'http.pages.static-beats-param', req: { path: '/posts/new', headers: HTML }, expect: (r) => page(r, { contains: ['<title>New post</title>'], props: '{}' }) },
  { id: 'http.pages.two-params', req: { path: '/teams/core/members/7', headers: HTML }, expect: (r) => page(r, { props: '{"team":"core","id":"7"}' }) },
  {
    id: 'http.pages.param-decoded-and-escaped',
    req: { path: '/posts/a%20b%3C%2Fscript%3E%3C!--', headers: HTML },
    expect: (r) => page(r, { props: '<script type="application/json" id="tylix-props">{"id":"a b\\u003c/script>\\u003c!--"}</script>' }),
  },
  { id: 'http.pages.unicode-param', req: { path: '/posts/%C3%BC%F0%9F%98%80', headers: HTML }, expect: (r) => page(r, { props: '{"id":"ü😀"}' }) },
  {
    id: 'http.pages.slot-by-offset',
    req: { path: '/marker', headers: HTML },
    // The marker the page prints is in its own script file (below, with
    // the asset cases); the document has only the real slot, filled.
    expect: (r) => page(r, { contains: ['<script type="application/json" id="tylix-props">{}</script>'] }),
  },
  { id: 'http.pages.any-get', req: { path: '/posts/42' }, expect: (r) => page(r, { props: '{"id":"42"}' }) },
  { id: 'http.pages.json-accept', req: { path: '/about', headers: JSON_ACCEPT }, expect: (r) => page(r, {}) },
  {
    id: 'http.pages.head',
    req: { method: 'HEAD', path: '/posts/42', headers: HTML },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['content-type'], 'text/html', 'content-type')
      eq(r.body.length, 0, 'HEAD body length')
      secured(r)
    },
  },
  { id: 'http.pages.post-is-not-a-page', req: { method: 'POST', path: '/posts/42', headers: HTML, body: '' }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  { id: 'http.pages.trailing-slash', req: { path: '/posts/', headers: HTML }, expect: (r) => page(r, { status: 404, contains: ['<title>Not found</title>'] }) },
  { id: 'http.pages.case-sensitive', req: { path: '/Posts/1', headers: HTML }, expect: (r) => page(r, { status: 404, contains: ['<title>Not found</title>'] }) },
  // Page ETags (contract/pages/README.md): weak, from the page before
  // compression, and a 304 when the browser has it.
  {
    id: 'http.pages.etag',
    req: { path: '/posts/9', headers: HTML },
    expect: (r) => {
      page(r, { props: '{"id":"9"}' })
      eq(r.headers.etag, pageTag(r.body), 'etag')
    },
  },
  {
    id: 'http.pages.etag-compressed',
    req: { path: '/posts/9', headers: { ...HTML, 'accept-encoding': 'br' } },
    expect: (r) => {
      eq(r.headers['content-encoding'], 'br', 'content-encoding')
      eq(r.headers.etag, pageTag(r.body), 'etag')
    },
  },
  {
    id: 'http.pages.etag-head',
    first: { path: '/posts/9', headers: HTML },
    req: (first) => ({ method: 'HEAD', path: '/posts/9', headers: { ...HTML, 'if-none-match': `"other", ${first.headers.etag}` } }),
    expect: (r) => eq(r.status, 304, 'status'),
  },
  {
    id: 'http.pages.not-modified',
    first: { path: '/posts/9', headers: HTML },
    req: (first) => ({ path: '/posts/9', headers: { ...HTML, 'accept-encoding': 'br', 'if-none-match': first.headers.etag } }),
    expect: (r) => {
      eq(r.status, 304, 'status')
      eq(r.body.length, 0, 'body length')
      check(/^W\/"[0-9a-f]{16}"$/.test(r.headers.etag ?? ''), `etag is ${r.headers.etag}`)
      eq(r.headers['content-type'], undefined, 'content-type')
      eq(r.headers['content-encoding'], undefined, 'content-encoding')
      eq(r.headers.vary, 'Accept-Encoding', 'vary')
      secured(r)
    },
  },
  {
    id: 'http.pages.modified',
    first: { path: '/posts/8', headers: HTML },
    req: (first) => ({ path: '/posts/9', headers: { ...HTML, 'if-none-match': first.headers.etag } }),
    expect: (r) => page(r, { props: '{"id":"9"}' }),
  },
  {
    // A rule's Cache-Control goes on the 304 too.
    id: 'http.pages.not-modified-rule',
    req: { path: '/about', headers: { ...HTML, 'if-none-match': '*' } },
    expect: (r) => {
      eq(r.status, 304, 'status')
      eq(r.headers['cache-control'], 'public, max-age=60', 'cache-control')
    },
  },
  {
    // Error pages are never stored: no ETag, no 304.
    id: 'http.pages.no-etag-on-errors',
    req: { path: '/nowhere/at/all', headers: { ...HTML, 'if-none-match': '*' } },
    expect: (r) => {
      eq(r.status, 404, 'status')
      eq(r.headers.etag, undefined, 'etag')
    },
  },
  { id: 'http.pages.query-ignored', req: { path: '/posts/9?tab=x&y=%ZZ', headers: HTML }, expect: (r) => page(r, { props: '{"id":"9"}' }) },
  {
    id: 'http.pages.bad-escape-page',
    req: { path: '/posts/%E0%A4%A', headers: NAV },
    expect: (r) => {
      builtIn(r, { status: 400, code: '400', title: 'Bad request' })
      eq(r.headers['content-type'], 'text/html; charset=utf-8', 'content-type')
      eq(r.headers['cache-control'], 'no-store', 'cache-control')
    },
  },
  { id: 'http.pages.bad-escape-json', req: { path: '/posts/%E0%A4%A' }, expect: (r) => json(r, 400, { error: 'Bad request' }) },
  { id: 'http.redirects.route-id', req: { path: '/old-posts/42?tab=x&y=%ZZ', headers: HTML }, expect: (r) => redirect(r, 301, '/posts/42?tab=x&y=%ZZ') },
  { id: 'http.redirects.default-status', req: { path: '/legacy' }, expect: (r) => redirect(r, 302, '/about') },
  { id: 'http.redirects.raw-params', req: { path: '/old-posts/%E0%A4%A' }, expect: (r) => redirect(r, 301, '/posts/%E0%A4%A') },
  { id: 'http.redirects.stays-on-site', req: { path: '/go/%2F%2Fevil.example' }, expect: (r) => redirect(r, 308, '/%2F%2Fevil.example') },
  { id: 'http.redirects.head', req: { method: 'HEAD', path: '/legacy' }, expect: (r) => redirect(r, 302, '/about') },
  { id: 'http.redirects.api-first', req: { path: '/conformance/forbidden' }, expect: (r) => eq(r.status, 403, 'status') },
  { id: 'http.redirects.after-api', req: { path: '/conformance/elsewhere' }, expect: (r) => redirect(r, 307, '/docs') },
  { id: 'http.redirects.get-only', req: { method: 'POST', path: '/legacy', headers: HTML, body: '' }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  { id: 'http.redirects.trailing-slash', req: { path: '/legacy/', headers: HTML }, expect: (r) => page(r, { status: 404, contains: ['<title>Not found</title>'] }) },

  // Locale prefixes (contract/router, "Locale prefixes")
  { id: 'http.locales.prefixed-page', req: { path: '/fr/about', headers: HTML }, expect: (r) => page(r, { contains: ['<title>About</title>', 'data-tylix-locale-prefix="except-default"'] }) },
  { id: 'http.locales.prefixed-params', req: { path: '/fr/posts/42?tab=x', headers: HTML }, expect: (r) => page(r, { props: '{"id":"42"}' }) },
  { id: 'http.locales.locale-root', req: { path: '/fr', headers: HTML }, expect: (r) => eq(r.status, 200, 'status') },
  { id: 'http.locales.default-redirects', req: { path: '/en/about?x=1', headers: HTML }, expect: (r) => redirect(r, 301, '/about?x=1') },
  { id: 'http.locales.default-root', req: { path: '/en' }, expect: (r) => redirect(r, 301, '/') },
  { id: 'http.locales.bad-escape', req: { path: '/fr/posts/%E0%A4%A' }, expect: (r) => json(r, 400, { error: 'Bad request' }) },
  { id: 'http.locales.case-kept', req: { path: '/FR/about', headers: NAV }, expect: (r) => eq(r.status, 404, 'status') },
  { id: 'http.locales.no-page', req: { path: '/fr/nope', headers: NAV }, expect: (r) => eq(r.status, 404, 'status') },
  { id: 'http.locales.api-untouched', req: { path: '/fr/api/conformance/small' }, expect: (r) => json(r, 404, { error: 'Not found' }) },

  // Sitemap (contract/router, "Sitemap")
  {
    id: 'http.sitemap.xml',
    req: { path: '/sitemap.xml' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['content-type'], 'application/xml', 'content-type')
      for (const loc of ['https://conformance.example/', 'https://conformance.example/about', 'https://conformance.example/posts/1', 'https://conformance.example/posts/a%20b']) {
        if (!r.text.includes(`<loc>${loc}</loc>`)) throw new Error(`no <loc>${loc}</loc> in ${r.text}`)
      }
      for (const loc of ['/marker<', '/home<', '/posts/:id']) if (r.text.includes(loc)) throw new Error(`${loc} is listed`)
    },
  },
  {
    // The fixture has a public/robots.txt of its own: it wins over the
    // generated one.
    id: 'http.sitemap.own-robots-wins',
    req: { path: '/robots.txt' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['content-type'], 'text/plain', 'content-type')
      eq(r.text, 'User-agent: *\n', 'body')
    },
  },

  // Route rules (contract/router, "Route rules")
  { id: 'http.rules.body-limit-raised', req: { method: 'POST', path: '/api/conformance/upload', headers: { 'content-type': 'text/plain' }, body: 'u'.repeat(5000) }, expect: (r) => json(r, 200, { bytes: 5000 }) },
  {
    id: 'http.rules.body-limit-over',
    req: { method: 'POST', path: '/api/conformance/upload', headers: { 'content-type': 'text/plain' }, body: 'u'.repeat(9000) },
    expect: (r) => json(r, 413, { error: 'Request body too large' }),
  },
  { id: 'http.rules.body-limit-other-route', req: { method: 'POST', path: '/api/conformance/echo', headers: { 'content-type': 'text/plain' }, body: 'u'.repeat(5000) }, expect: (r) => json(r, 413, { error: 'Request body too large' }) },
  {
    id: 'http.rules.cache-page',
    req: { path: '/about', headers: HTML },
    expect: (r) => {
      page(r, { contains: ['<title>About</title>'] })
      eq(r.headers['cache-control'], 'public, max-age=60', 'cache-control')
    },
  },
  { id: 'http.rules.cache-head', req: { method: 'HEAD', path: '/about', headers: HTML }, expect: (r) => eq(r.headers['cache-control'], 'public, max-age=60', 'cache-control') },
  {
    id: 'http.rules.cache-api',
    req: { path: '/api/conformance/big' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['cache-control'], 'private, max-age=5', 'cache-control')
    },
  },
  {
    id: 'http.rules.cache-not-on-errors',
    req: { path: '/about/', headers: NAV },
    expect: (r) => {
      eq(r.status, 404, 'status')
      if (r.headers['cache-control'] === 'public, max-age=60') throw new Error('a 404 got the rule\'s Cache-Control')
    },
  },
  { id: 'http.rules.rate-first', req: { path: '/limited/a' }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  { id: 'http.rules.rate-second', req: { path: '/limited-too' }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  {
    id: 'http.rules.rate-over',
    req: { path: '/limited/b/c' },
    expect: (r) => {
      json(r, 429, { error: 'Too many requests' })
      const after = Number(r.headers['retry-after'])
      if (!(after >= 3590 && after <= 3600)) throw new Error(`Retry-After ${r.headers['retry-after']}`)
      eq(r.headers['cache-control'], 'no-store', 'cache-control')
    },
  },

  // Not found
  { id: 'http.not-found.folder', req: { path: '/docs/nope', headers: NAV }, expect: (r) => page(r, { status: 404, contains: ['<title>No such doc</title>'], props: '{}' }) },
  { id: 'http.not-found.lowercased', req: { path: '/DOCS/Nope', headers: NAV }, expect: (r) => page(r, { status: 404, contains: ['<title>No such doc</title>'] }) },
  {
    id: 'http.not-found.param-folder',
    req: { path: '/teams/core/nope', headers: NAV },
    expect: (r) => page(r, { status: 404, contains: ['<title>No such team page</title>'] }),
  },
  {
    id: 'http.not-found.error-page',
    req: { path: '/nope', headers: NAV },
    expect: (r) => page(r, { status: 404, contains: ['<title>Not found</title>'], props: errorProps(404, 'Page not found', NOT_FOUND_MESSAGE, '', '/nope') }),
  },
  {
    id: 'http.not-found.bad-escape',
    req: { path: '/%E0%A4%A', headers: NAV },
    expect: (r) => page(r, { status: 404, props: errorProps(404, 'Page not found', NOT_FOUND_MESSAGE, '', '/%E0%A4%A') }),
  },
  { id: 'http.not-found.json', req: { path: '/nope', headers: JSON_ACCEPT }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  { id: 'http.not-found.api', req: { path: '/api/nope', headers: HTML }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  {
    id: 'http.not-found.api-navigation',
    req: { path: '/api/nope', headers: NAV },
    expect: (r) => {
      page(r, { status: 404, contentType: 'text/html; charset=utf-8', noStore: true, props: errorProps(404, 'Page not found', NOT_FOUND_MESSAGE, '', '/api/nope') })
    },
  },
  {
    id: 'http.not-found.head',
    req: { method: 'HEAD', path: '/nope', headers: HTML },
    expect: (r) => {
      eq(r.status, 404, 'status')
      eq(r.headers['content-type'], 'application/json', 'content-type')
    },
  },

  // Error statuses from routes
  {
    id: 'http.errors.4xx-built-in-page',
    req: { path: '/conformance/forbidden', headers: NAV },
    expect: (r) => {
      builtIn(r, { status: 403, code: '403', title: 'Access denied' })
      check(r.text.includes('CONFORMANCE_FORBIDDEN'), 'the 4xx message is shown')
      check(!r.text.includes('Reference'), 'a 4xx page shows no reference')
    },
  },
  { id: 'http.errors.4xx-json', req: { path: '/conformance/forbidden' }, expect: (r) => json(r, 403, { error: 'CONFORMANCE_FORBIDDEN' }) },
  {
    id: 'http.errors.5xx-app-page',
    req: { path: '/conformance/maintenance', headers: NAV, requestId: 'conformance-maintenance' },
    expect: (r) => {
      page(r, {
        status: 503,
        contentType: 'text/html; charset=utf-8',
        noStore: true,
        contains: ['<title>Server error</title>'],
        props: errorProps(503, 'Service unavailable', "We're down for maintenance or overloaded. Please try again shortly.", 'conformance-maintenance', '/conformance/maintenance'),
      })
      eq(r.headers['retry-after'], '120', 'retry-after')
    },
  },
  {
    id: 'http.errors.5xx-json',
    req: { path: '/conformance/maintenance' },
    expect: (r) => {
      json(r, 503, { error: 'Service unavailable' })
      eq(r.headers['retry-after'], '120', 'retry-after')
    },
  },
  {
    id: 'http.errors.crash-page',
    req: { path: '/conformance/boom?x=1', headers: NAV, requestId: 'conformance-boom' },
    expect: (r) => {
      page(r, {
        status: 500,
        contentType: 'text/html; charset=utf-8',
        noStore: true,
        props: errorProps(500, 'Something went wrong', 'The server hit an unexpected error. Please try again in a moment.', 'conformance-boom', '/conformance/boom'),
      })
      check(!r.text.includes('CONFORMANCE_BOOM'), 'production page leaks the error')
    },
  },
  { id: 'http.errors.crash-json', req: { path: '/conformance/boom' }, expect: (r) => json(r, 500, { error: 'Internal server error' }) },

  // public/
  { id: 'http.static.css', req: { path: '/tailwind.css' }, expect: (r) => file(r, 'text/css', fixtureFile('tailwind.css')) },
  // An old version (a page from before a deploy): the current file, kept an hour.
  { id: 'http.static.versioned', req: { path: '/styles.css?v=0000000000' }, expect: (r) => file(r, 'text/css', fixtureFile('styles.css')) },
  { id: 'http.static.nested', req: { path: '/nested/data.json' }, expect: (r) => file(r, 'application/json', fixtureFile('nested/data.json')) },
  { id: 'http.static.encoded-name', req: { path: '/with%20space.txt' }, expect: (r) => file(r, 'text/plain', fixtureFile('with space.txt')) },
  { id: 'http.static.unknown-type', req: { path: '/blob.bin' }, expect: (r) => file(r, 'application/octet-stream', fixtureFile('blob.bin')) },
  { id: 'http.static.svg', req: { path: '/logo.svg', headers: HTML }, expect: (r) => file(r, 'image/svg+xml', fixtureFile('logo.svg')) },
  { id: 'http.static.png', req: { path: '/pwa-192.png' }, expect: (r) => file(r, 'image/png', fixtureFile('pwa-192.png')) },
  {
    id: 'http.static.head',
    req: { method: 'HEAD', path: '/robots.txt' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['content-type'], 'text/plain', 'content-type')
      eq(r.body.length, 0, 'HEAD body length')
    },
  },
  { id: 'http.static.folder', req: { path: '/nested' }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  { id: 'http.static.trailing-slash', req: { path: '/robots.txt/' }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  { id: 'http.static.traversal', req: { path: '/%2e%2e/package.json' }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  { id: 'http.static.traversal-encoded-slash', req: { path: '/..%2Fpackage.json' }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  { id: 'http.static.no-writes', req: { method: 'POST', path: '/robots.txt', body: '' }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  {
    id: 'http.static.package-folder',
    req: { path: '/_tylix/charts/index.js' },
    expect: (r) => {
      file(r, 'application/javascript', fs.readFileSync(path.join(root, 'packages', 'charts', 'src', 'index.js')))
    },
  },
  {
    // The browser client only: the rest of @tylix/auth stays on the server.
    id: 'http.static.package-subfolder',
    req: { path: '/_tylix/auth/client.js' },
    expect: (r) => {
      file(r, 'application/javascript', fs.readFileSync(path.join(root, 'packages', 'auth', 'src', 'client', 'client.js')))
    },
  },
  { id: 'http.static.package-subfolder-traversal', req: { path: '/_tylix/auth/..%2Findex.js' }, expect: (r) => json(r, 404, { error: 'Not found' }) },
  { id: 'http.static.package-traversal', req: { path: '/_tylix/charts/..%2F..%2Fpackage.json' }, expect: (r) => json(r, 404, { error: 'Not found' }) },

  // Caching: ETag, 304, ?v= versions
  {
    id: 'http.static.not-modified',
    req: { path: '/logo.svg', headers: { 'if-none-match': etagOf(fixtureFile('logo.svg')) } },
    expect: (r) => {
      eq(r.status, 304, 'status')
      eq(r.headers.etag, etagOf(fixtureFile('logo.svg')), 'etag')
      eq(r.headers['cache-control'], 'public, max-age=3600', 'cache-control')
      eq(r.body.length, 0, 'body length')
    },
  },
  {
    id: 'http.static.not-modified-list',
    req: { path: '/logo.svg', headers: { 'if-none-match': `"nope", W/${etagOf(fixtureFile('logo.svg'))}` } },
    expect: (r) => eq(r.status, 304, 'status'),
  },
  { id: 'http.static.not-modified-any', req: { path: '/logo.svg', headers: { 'if-none-match': '*' } }, expect: (r) => eq(r.status, 304, 'status') },
  {
    id: 'http.static.modified',
    req: { path: '/logo.svg', headers: { 'if-none-match': '"0000000000000000"' } },
    expect: (r) => file(r, 'image/svg+xml', fixtureFile('logo.svg')),
  },
  {
    id: 'http.static.version-immutable',
    req: { path: `/styles.css?v=${sha256(fixtureFile('styles.css')).slice(0, 10)}` },
    expect: (r) => file(r, 'text/css', fixtureFile('styles.css'), { cache: 'public, max-age=31536000, immutable' }),
  },
  {
    id: 'http.static.version-other-params',
    req: { path: `/styles.css?x=1&v=${sha256(fixtureFile('styles.css')).slice(0, 10)}` },
    expect: (r) => file(r, 'text/css', fixtureFile('styles.css'), { cache: 'public, max-age=31536000, immutable' }),
  },

  // Large files, streamed from disk; ranges
  { id: 'http.static.large', req: { path: '/big.bin' }, expect: (r) => file(r, 'application/octet-stream', GENERATED['big.bin']) },
  {
    id: 'http.static.large-head',
    req: { method: 'HEAD', path: '/big.bin' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['content-length'], String(GENERATED['big.bin'].length), 'content-length')
      eq(r.headers.etag, etagOf(GENERATED['big.bin']), 'etag')
      eq(r.body.length, 0, 'HEAD body length')
    },
  },
  ...[
    ['first-last', 'bytes=0-99', 0, 99],
    ['open-end', 'bytes=2097000-', 2097000, 2097151],
    ['suffix', 'bytes=-50', 2097102, 2097151],
    ['past-end', 'bytes=2097100-9999999', 2097100, 2097151],
    ['middle', 'bytes=1000000-1000009', 1000000, 1000009],
  ].map(([name, range, first, last]) => ({
    id: `http.static.range-${name}`,
    req: { path: '/big.bin', headers: { range } },
    expect: (r) => {
      eq(r.status, 206, 'status')
      eq(r.headers['content-range'], `bytes ${first}-${last}/${GENERATED['big.bin'].length}`, 'content-range')
      eq(r.headers['content-length'], String(last - first + 1), 'content-length')
      eq(r.headers['content-type'], 'application/octet-stream', 'content-type')
      eq(r.headers.etag, etagOf(GENERATED['big.bin']), 'etag')
      check(r.body.equals(GENERATED['big.bin'].subarray(first, last + 1)), 'range bytes differ')
    },
  })),
  {
    id: 'http.static.range-unsatisfiable',
    req: { path: '/big.bin', headers: { range: 'bytes=5000000-6000000' } },
    expect: (r) => {
      eq(r.status, 416, 'status')
      eq(r.headers['content-range'], `bytes */${GENERATED['big.bin'].length}`, 'content-range')
      eq(r.body.length, 0, 'body length')
    },
  },
  ...[
    ['several', { range: 'bytes=0-1,5-6' }],
    ['malformed', { range: 'bytes=abc' }],
    ['other-unit', { range: 'items=0-1' }],
    ['if-range-stale', { range: 'bytes=0-9', 'if-range': '"0000000000000000"' }],
  ].map(([name, headers]) => ({
    id: `http.static.range-${name}-whole`,
    req: { path: '/logo.svg', headers },
    expect: (r) => file(r, 'image/svg+xml', fixtureFile('logo.svg')),
  })),
  {
    id: 'http.static.range-if-range',
    req: { path: '/logo.svg', headers: { range: 'bytes=0-9', 'if-range': etagOf(fixtureFile('logo.svg')) } },
    expect: (r) => {
      eq(r.status, 206, 'status')
      check(r.body.equals(fixtureFile('logo.svg').subarray(0, 10)), 'range bytes differ')
    },
  },

  // Compression of text files
  ...[
    ['br', 'gzip, deflate, br'],
    ['gzip', 'gzip'],
  ].map(([encoding, accept]) => ({
    id: `http.static.compressed-${encoding}`,
    req: { path: '/app.js', headers: { 'accept-encoding': accept } },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['content-type'], 'application/javascript', 'content-type')
      eq(r.headers['content-encoding'], encoding, 'content-encoding')
      eq(r.headers.vary, 'Accept-Encoding', 'vary')
      eq(r.headers.etag, `W/${etagOf(GENERATED['app.js'])}`, 'etag')
      check(r.body.equals(GENERATED['app.js']), 'decoded bytes differ')
    },
  })),
  {
    id: 'http.static.compressible-not-accepted',
    req: { path: '/app.js', headers: { 'accept-encoding': 'identity' } },
    expect: (r) => {
      file(r, 'application/javascript', GENERATED['app.js'])
      check(!r.headers['content-encoding'], 'compressed without being asked')
      eq(r.headers.vary, 'Accept-Encoding', 'vary')
    },
  },
  {
    id: 'http.static.compressed-not-modified',
    req: { path: '/app.js', headers: { 'accept-encoding': 'br', 'if-none-match': `W/${etagOf(GENERATED['app.js'])}` } },
    expect: (r) => eq(r.status, 304, 'status'),
  },
  {
    id: 'http.static.compressed-range',
    req: { path: '/app.js', headers: { 'accept-encoding': 'br', range: 'bytes=0-15' } },
    expect: (r) => {
      eq(r.status, 206, 'status')
      check(!r.headers['content-encoding'], 'a range is never compressed')
      check(r.body.equals(GENERATED['app.js'].subarray(0, 16)), 'range bytes differ')
    },
  },
  {
    id: 'http.static.small-not-compressed',
    req: { path: '/logo.svg', headers: { 'accept-encoding': 'br' } },
    expect: (r) => {
      file(r, 'image/svg+xml', fixtureFile('logo.svg'))
      check(!r.headers['content-encoding'] && !r.headers.vary, 'a small file is sent as it is')
    },
  },
  {
    id: 'http.static.binary-not-compressed',
    req: { path: '/big.bin', headers: { 'accept-encoding': 'br', range: 'bytes=0-0' } },
    expect: (r) => check(!r.headers['content-encoding'] && !r.headers.vary, 'binary files are not compressed'),
  },

  // Headers
  {
    id: 'http.headers.request-id-kept',
    req: { path: '/api/conformance/small', requestId: 'abc.DEF_1:2-3' },
    expect: (r) => eq(r.headers['x-request-id'], 'abc.DEF_1:2-3', 'x-request-id'),
  },
  {
    id: 'http.headers.request-id-replaced',
    req: { path: '/api/conformance/small', requestId: 'not valid!' },
    expect: (r) => check(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(r.headers['x-request-id']), `x-request-id ${r.headers['x-request-id']}`),
    parity: 'status',
  },
  {
    id: 'http.headers.request-id-made',
    req: { path: '/health', requestId: null },
    expect: (r) => check(/^[0-9a-f-]{36}$/.test(r.headers['x-request-id'] ?? ''), 'no x-request-id'),
    parity: 'status',
  },
  {
    id: 'http.headers.api-no-store',
    req: { path: '/api/conformance/small' },
    expect: (r) => {
      json(r, 200, { ok: true })
      eq(r.headers['cache-control'], 'no-store', 'cache-control')
    },
  },
  {
    id: 'http.headers.no-hsts-without-trust-proxy',
    req: { path: '/api/conformance/small', headers: { 'x-forwarded-proto': 'https' } },
    expect: (r) => secured(r),
  },

  // Cross-site writes
  {
    id: 'http.csrf.cross-origin-write',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' },
    expect: (r) => json(r, 403, { error: 'Cross-site request blocked.' }),
  },
  {
    id: 'http.csrf.cross-site-without-origin',
    req: { method: 'DELETE', path: '/api/conformance/echo', headers: { 'sec-fetch-site': 'cross-site' } },
    expect: (r) => json(r, 403, { error: 'Cross-site request blocked.' }),
  },
  {
    id: 'http.csrf.same-origin',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { 'sec-fetch-site': 'same-origin', origin: 'https://evil.example' }, body: '' },
    expect: (r) => json(r, 200, { body: {}, raw: '' }),
  },
  {
    id: 'http.csrf.own-host',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { host: 'conformance.example:8080', origin: 'http://conformance.example:8080' }, body: '' },
    expect: (r) => json(r, 200, { body: {}, raw: '' }),
  },
  {
    id: 'http.csrf.trusted-origin',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { origin: 'https://trusted.example' }, body: '' },
    expect: (r) => json(r, 200, { body: {}, raw: '' }),
  },
  {
    id: 'http.csrf.app-url',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { origin: 'http://conformance.test', 'sec-fetch-site': 'cross-site' }, body: '' },
    expect: (r) => json(r, 200, { body: {}, raw: '' }),
  },
  { id: 'http.csrf.reads-pass', req: { path: '/api/conformance/small', headers: { origin: 'https://evil.example' } }, expect: (r) => json(r, 200, { ok: true }) },

  // Cookies: a value that isn't valid percent-encoding is kept as sent
  // (Node answered 400 on every matched route before 2026-12-08).
  {
    id: 'http.cookies.bad-escape',
    req: { path: '/api/conformance/small', headers: { cookie: 'theme=dark; bad=%E0%A4%A' } },
    expect: (r) => json(r, 200, { ok: true }),
  },

  // Bodies
  {
    id: 'http.body.json',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { 'content-type': 'application/json; charset=utf-8' }, body: '{"b":2,"a":[1,"ü"]}' },
    expect: (r) => json(r, 200, { body: { b: 2, a: [1, 'ü'] }, raw: '{"b":2,"a":[1,"ü"]}' }),
  },
  {
    id: 'http.body.plus-json',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { 'content-type': 'application/vnd.api+json' }, body: '{"x":1}' },
    expect: (r) => json(r, 200, { body: { x: 1 }, raw: '{"x":1}' }),
  },
  {
    id: 'http.body.invalid-json',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { 'content-type': 'application/json' }, body: '{"a":' },
    expect: (r) => json(r, 400, { error: 'Invalid JSON body' }),
  },
  {
    id: 'http.body.not-json',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { 'content-type': 'text/plain' }, body: 'hello {' },
    expect: (r) => json(r, 200, { body: {}, raw: 'hello {' }),
  },
  {
    id: 'http.body.too-large-declared',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x: 'y'.repeat(3000) }) },
    expect: (r) => {
      json(r, 413, { error: 'Request body too large' })
      eq(r.headers.connection, 'close', 'connection')
    },
  },
  {
    id: 'http.body.too-large-chunked',
    req: { method: 'POST', path: '/api/conformance/echo', headers: { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' }, body: 'z'.repeat(5000) },
    expect: (r) => {
      json(r, 413, { error: 'Request body too large' })
      eq(r.headers.connection, 'close', 'connection')
    },
  },
  {
    id: 'http.body.unmatched-route-first',
    req: { method: 'POST', path: '/api/nope', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(3000) },
    expect: (r) => json(r, 404, { error: 'Not found' }),
  },

  // Files (contract/http/uploads.md).
  ...uploadCases(),

  // Validated bodies: one schema, written as Node rules, Rust's
  // #[derive(Validate)] and Go's validate tags, must answer alike.
  ...[
    ['ok', '{"name":"Ada","email":"ada@example.com","age":36,"role":"admin","password":"hunter2hunter2","password_confirmation":"hunter2hunter2","admin":true}', 200,
      { name: 'Ada', email: 'ada@example.com', age: 36, role: 'admin', password: 'hunter2hunter2' }],
    ['optional-absent', '{"name":"Ada","email":"ada@example.com","password":"hunter2hunter2","password_confirmation":"hunter2hunter2"}', 200,
      { name: 'Ada', email: 'ada@example.com', password: 'hunter2hunter2' }],
    ['empty', '{}', 422,
      { errors: { name: ['Tell us your name.'], email: ['This field is required.'], password: ['This field is required.'] } }],
    ['no-body', '', 422,
      { errors: { name: ['Tell us your name.'], email: ['This field is required.'], password: ['This field is required.'] } }],
    ['types', '{"name":5,"email":true,"age":"x","role":3,"password":[]}', 422,
      { errors: { name: ['This field must be a string.'], email: ['This field must be a string.'], age: ['This field must be a whole number.'], role: ['This field must be a string.'], password: ['This field is required.'] } }],
    ['rules', '{"name":"Ada Augusta King, Countess of Lovelace","email":"ada@","age":12.5,"role":"root","password":"short","password_confirmation":"short"}', 422,
      { errors: { name: ['This field must be at most 20 characters.'], email: ['This field must be a valid email address.'], age: ['This field must be a whole number.'], role: ['This field must be one of: admin, member.'], password: ['This field must be at least 8 characters.'] } }],
    ['bounds', '{"name":"Ada","email":"a@b.co","age":121,"password":"hunter2hunter2","password_confirmation":"nope"}', 422,
      { errors: { age: ['This field must be at most 120.'], password: ['The confirmation does not match.'] } }],
    // Blank optional fields pass; what the handler then sees is the
    // language's own (null in Node, None in Rust, nil in Go): status only.
    ['blank-optional', '{"name":"Ada","email":"a@b.co","age":null,"role":"","password":"hunter2hunter2","password_confirmation":"hunter2hunter2"}', 200, null],
    ['not-an-object', '[1,2]', 422,
      { errors: { name: ['Tell us your name.'], email: ['This field is required.'], password: ['This field is required.'] } }],
  ].map(([name, body, status, want]) => ({
    id: `http.validation.${name}`,
    req: { method: 'POST', path: '/api/conformance/signup', headers: { 'content-type': 'application/json' }, body },
    expect: (r) => (want === null ? eq(r.status, status, 'status') : json(r, status, want)),
    ...(want === null ? { parity: 'status' } : {}),
  })),

  // JSON compression
  {
    id: 'http.compression.br',
    req: { path: '/api/conformance/big', headers: { 'accept-encoding': 'gzip, deflate, br' } },
    expect: (r) => {
      eq(r.headers['content-encoding'], 'br', 'content-encoding')
      eq(r.headers.vary, 'Accept-Encoding', 'vary')
      eq(r.json().items.length, 200, 'items')
    },
  },
  {
    id: 'http.compression.gzip',
    req: { path: '/api/conformance/big', headers: { 'accept-encoding': 'gzip' } },
    expect: (r) => {
      eq(r.headers['content-encoding'], 'gzip', 'content-encoding')
      eq(r.json().items[199], { i: 199, text: 'conformance' }, 'last item')
    },
  },
  {
    id: 'http.compression.none-accepted',
    req: { path: '/api/conformance/big', headers: { 'accept-encoding': 'identity, brotli' } },
    expect: (r) => {
      check(!r.headers['content-encoding'], 'compressed without being asked')
      eq(r.headers.vary, 'Accept-Encoding', 'vary')
    },
  },
  {
    id: 'http.compression.small',
    req: { path: '/api/conformance/small', headers: { 'accept-encoding': 'br' } },
    expect: (r) => {
      check(!r.headers['content-encoding'] && !r.headers.vary, 'a small body is sent as it is')
    },
  },

  // HTML compression: a page sent in one piece, as JSON
  {
    id: 'http.compression.page-br',
    req: { path: '/about', headers: { ...HTML, 'accept-encoding': 'gzip, deflate, br' } },
    expect: (r) => {
      page(r, { contains: ['<title>About</title>'] })
      eq(r.headers['content-encoding'], 'br', 'content-encoding')
      eq(r.headers.vary, 'Accept-Encoding', 'vary')
    },
  },
  {
    id: 'http.compression.page-gzip',
    req: { path: '/posts/42', headers: { ...HTML, 'accept-encoding': 'gzip' } },
    expect: (r) => {
      page(r, { contains: ['<title>Post</title>'], props: '{"id":"42"}' })
      eq(r.headers['content-encoding'], 'gzip', 'content-encoding')
    },
  },
  {
    id: 'http.compression.page-none-accepted',
    req: { path: '/about', headers: { ...HTML, 'accept-encoding': 'identity' } },
    expect: (r) => {
      page(r, { contains: ['<title>About</title>'] })
      check(!r.headers['content-encoding'], 'compressed without being asked')
      eq(r.headers.vary, 'Accept-Encoding', 'vary')
    },
  },
  {
    id: 'http.compression.page-head',
    req: { method: 'HEAD', path: '/about', headers: { ...HTML, 'accept-encoding': 'br' } },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['content-encoding'], 'br', 'content-encoding')
      eq(r.body.length, 0, 'body length')
    },
  },
  {
    id: 'http.compression.not-found-page',
    req: { path: '/nope', headers: { ...HTML, 'accept-encoding': 'br' } },
    expect: (r) => {
      page(r, { status: 404, contains: ['<title>Not found</title>'] })
      eq(r.headers['content-encoding'], 'br', 'content-encoding')
    },
  },

  // PWA
  {
    id: 'http.pwa.manifest',
    req: { path: '/manifest.webmanifest' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['content-type'], 'application/manifest+json; charset=utf-8', 'content-type')
      eq(r.headers['cache-control'], 'public, max-age=3600', 'cache-control')
      eq(r.json().name, 'Conformance', 'name')
    },
  },
  {
    id: 'http.pwa.worker',
    req: { path: '/sw.js' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['content-type'], 'text/javascript; charset=utf-8', 'content-type')
      eq(r.headers['cache-control'], 'no-cache, no-store, must-revalidate', 'cache-control')
      eq(r.headers['service-worker-allowed'], '/', 'service-worker-allowed')
      check(r.text.includes('/tailwind.css?v='), 'the worker precaches the versioned stylesheet')
    },
  },
  {
    id: 'http.pwa.offline-pages',
    req: { path: '/sw.js' },
    expect: (r) => check(/"offlinePages": \{\s*"urls": \[\s*"\/about"\s*\]/.test(r.text), 'the worker keeps /about (meta offline true) for offline use'),
  },
  {
    id: 'http.pwa.offline',
    req: { path: '/_tylix/offline' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.headers['content-type'], 'text/html; charset=utf-8', 'content-type')
    },
  },
  { id: 'http.pwa.head-tags', req: { path: '/about', headers: HTML }, expect: (r) => page(r, { contains: ['rel="manifest"', '/manifest.webmanifest'] }) },

  // Operations
  {
    id: 'http.ops.health',
    req: { path: '/health' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.json().status, 'ok', 'status field')
      check(Number.isInteger(r.json().uptime), 'uptime')
      eq(r.headers['cache-control'], 'no-store', 'cache-control')
    },
    parity: 'status',
  },
  {
    id: 'http.ops.ready',
    req: { path: '/ready' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      eq(r.json().status, 'ready', 'status field')
      check(typeof r.json().checks === 'object', 'checks')
    },
    // Node also checks its database here; the Rust server in R2 has none.
    parity: 'status',
  },
]

// Maintenance mode (`tylix off`): a second phase, run after CASES with
// storage/framework/maintenance.json written once for every server, so all
// of them hold the same password hash and cookie token.
const MAINTENANCE = { password: 'conformance pass', message: "Back at 10 — we're <upgrading>.", retryAfter: 120 }
const FORM = { ...NAV, 'content-type': 'application/x-www-form-urlencoded' }
const maintenanceCases = (token) => [
  {
    id: 'http.maintenance.json',
    req: { path: '/api/conformance/small', headers: JSON_ACCEPT },
    expect: (r) => {
      json(r, 503, { error: MAINTENANCE.message, maintenance: true })
      eq(r.headers['retry-after'], '120', 'retry-after')
      eq(r.headers['cache-control'], 'no-store', 'cache-control')
    },
  },
  {
    id: 'http.maintenance.page',
    req: { path: '/posts?page=2', headers: NAV },
    expect: (r) => {
      eq(r.status, 503, 'status')
      eq(r.headers['content-type'], 'text/html; charset=utf-8', 'content-type')
      eq(r.headers['retry-after'], '120', 'retry-after')
      for (const text of ['Down for maintenance', "Back at 10 — we're &lt;upgrading&gt;.", '<form method="post" action="/_maintenance">', 'name="next" value="/posts?page=2"']) {
        check(r.text.includes(text), `page lacks ${JSON.stringify(text)}`)
      }
      secured(r)
    },
  },
  {
    // A service worker (@tylix/pwa) passing a page load on with
    // fetch(event.request): Chrome sends Sec-Fetch-Dest: empty, mode navigate.
    id: 'http.maintenance.page-via-service-worker',
    req: { path: '/posts', headers: { accept: 'text/html', 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'navigate' } },
    expect: (r) => {
      eq(r.status, 503, 'status')
      eq(r.headers['content-type'], 'text/html; charset=utf-8', 'content-type')
      check(r.text.includes('Down for maintenance'), 'not the maintenance page')
    },
  },
  {
    id: 'http.maintenance.health-exempt',
    req: { path: '/health' },
    expect: (r) => eq(r.status, 200, 'status'),
    parity: 'status',
  },
  {
    id: 'http.maintenance.wrong-password-form',
    req: { method: 'POST', path: '/_maintenance', headers: FORM, body: 'password=nope&next=%2Fposts%3Fpage%3D2' },
    expect: (r) => {
      eq(r.status, 401, 'status')
      check(r.text.includes("That password isn't right."), 'no error on the page')
      check(!('set-cookie' in r.headers), 'a cookie for a wrong password')
    },
  },
  {
    id: 'http.maintenance.wrong-password-json',
    req: { method: 'POST', path: '/_maintenance', headers: { 'content-type': 'application/json' }, body: '{"password":"nope"}' },
    expect: (r) => json(r, 401, { error: "That password isn't right.", maintenance: true }),
  },
  {
    id: 'http.maintenance.right-password-form',
    req: { method: 'POST', path: '/_maintenance', headers: FORM, body: 'password=conformance+pass&next=%2Fposts%3Fpage%3D2' },
    expect: (r) => {
      eq(r.status, 303, 'status')
      eq(r.headers.location, '/posts?page=2', 'location')
      eq(r.headers['set-cookie'], [`tylix_maintenance=${token}; Path=/; Max-Age=43200; HttpOnly; SameSite=Lax`], 'set-cookie')
    },
  },
  {
    id: 'http.maintenance.right-password-json',
    req: { method: 'POST', path: '/_maintenance', headers: { 'content-type': 'application/json' }, body: '{"password":"conformance pass"}' },
    expect: (r) => {
      json(r, 200, { ok: true })
      eq(r.headers['set-cookie'], [`tylix_maintenance=${token}; Path=/; Max-Age=43200; HttpOnly; SameSite=Lax`], 'set-cookie')
    },
  },
  {
    id: 'http.maintenance.offsite-next',
    req: { method: 'POST', path: '/_maintenance', headers: FORM, body: 'password=conformance%20pass&next=%2F%2Fevil.example' },
    expect: (r) => {
      eq(r.status, 303, 'status')
      eq(r.headers.location, '/', 'location')
    },
  },
  {
    id: 'http.maintenance.cookie-lets-in',
    req: { path: '/api/conformance/small', headers: { cookie: `theme=dark; tylix_maintenance=${token}` } },
    expect: (r) => json(r, 200, { ok: true }),
  },
  {
    id: 'http.maintenance.forged-cookie',
    req: { path: '/api/conformance/small', headers: { cookie: `tylix_maintenance=${'0'.repeat(64)}` } },
    expect: (r) => eq(r.status, 503, 'status'),
  },
]

// What a backend's response must share with Node's.
const COMPARED_HEADERS = [
  'content-type',
  'cache-control',
  'cache-status',
  'content-encoding',
  'vary',
  'etag',
  'accept-ranges',
  'content-range',
  'retry-after',
  'service-worker-allowed',
  'location',
  'set-cookie',
  'x-request-id',
  'connection',
  ...Object.keys(SECURITY),
  'content-security-policy',
  'content-security-policy-report-only',
  'strict-transport-security',
]

function differences(reference, other, parity) {
  const out = []
  if (reference.status !== other.status) out.push(`status ${other.status}, Node ${reference.status}`)
  // 'headers': the body is another one each time, so its hash is too.
  const headers = parity === 'status' ? ['content-type'] : parity === 'headers' ? COMPARED_HEADERS.filter((h) => h !== 'etag' && h !== 'content-length') : COMPARED_HEADERS
  for (const name of headers) {
    // Node closes after every response on these fresh connections; only
    // "close" is part of the contract.
    const value = (r) => (name === 'connection' && r.headers[name] !== 'close' ? undefined : JSON.stringify(r.headers[name]))
    if (value(reference) !== value(other)) out.push(`${name}: ${value(other)}, Node ${value(reference)}`)
  }
  if (parity === 'full' && !reference.body.equals(other.body)) {
    let at = 0
    while (at < reference.body.length && reference.body[at] === other.body[at]) at++
    const around = (b) => JSON.stringify(b.subarray(Math.max(0, at - 40), at + 40).toString('utf8'))
    out.push(`body differs at byte ${at} (${other.body.length} vs Node ${reference.body.length} bytes):\n        got  ${around(other.body)}\n        Node ${around(reference.body)}`)
  }
  return out
}

// ---- Servers ---------------------------------------------------------------

const ENV = {
  AUTH_SECRET: 'conformance-secret-not-for-production-0123456789abcdef',
  DATABASE_DRIVER: 'sqlite',
  DATABASE_FILENAME: 'storage/conformance.sqlite',
  MAX_BODY_BYTES: '2048',
  APP_URL: 'http://conformance.test',
  TRUSTED_ORIGINS: 'https://trusted.example',
  CSP_MODE: 'enforce',
  APP_DEBUG: 'false',
  TRUST_PROXY: 'false',
  AUTO_PORT: 'false',
  LOG_LEVEL: 'error',
  WORKERS: '1',
  METRICS: 'false',
  // Every server counts route rules' rate limits in its own process (a
  // sliding window); with a shared store they would count together, and
  // the servers run one after another on the same database.
  STORE_DRIVER: 'memory',
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

function run(cmd, cmdArgs, opts) {
  const result = spawnSync(cmd, cmdArgs, { stdio: 'pipe', encoding: 'utf8', ...opts })
  if (result.status !== 0) {
    throw new Error(`${cmd} ${cmdArgs.join(' ')} failed (${result.status}):\n${result.stdout}\n${result.stderr}`)
  }
  return result.stdout
}

function prepare(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.cpSync(fixture, dir, { recursive: true })
  for (const [name, bytes] of Object.entries(GENERATED)) fs.writeFileSync(path.join(dir, 'public', name), bytes)
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
  fs.mkdirSync(path.join(dir, 'storage'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.env'), Object.entries(ENV).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  run(process.execPath, [path.join(root, 'packages', 'cli', 'src', 'index.js'), 'build'], {
    cwd: dir,
    env: { ...process.env, NODE_ENV: 'production' },
  })
  writeRules(dir)
}

// .tylix/config.json, as tylix build writes it for an app with a Rust or
// Go backend (the fixtures name none): router.rules reach them through it.
function writeRules(dir) {
  run(process.execPath, ['--input-type=module', '-e', `import { readUserConfig, writeBackendConfig } from ${JSON.stringify(pathToFileURL(path.join(root, 'packages', 'cli', 'src', 'server', 'backendConfig.js')).href)}; await writeBackendConfig(process.cwd(), await readUserConfig(process.cwd()))`], { cwd: dir })
}

async function waitUntilUp(base, child, label) {
  const started = Date.now()
  while (Date.now() - started < 60000) {
    if (child.exitCode !== null) throw new Error(`${label} exited with ${child.exitCode}:\n${child.output}`)
    try {
      const r = await send(base, { path: '/health', requestId: null })
      if (r.status === 200) return
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`${label} did not answer /health within 60 s:\n${child.output}`)
}

function startServer(label, cmd, cmdArgs, { cwd, port, env = {} }) {
  const child = spawn(cmd, cmdArgs, {
    cwd,
    env: { ...process.env, ...ENV, ...env, NODE_ENV: 'production', PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.output = ''
  child.stdout.on('data', (d) => (child.output += d))
  child.stderr.on('data', (d) => (child.output += d))
  return { label, base: `http://127.0.0.1:${port}`, child }
}

// The shared script files of the built bundle (format 2): their names
// carry a hash, so the cases are made once the fixture is built.
function assetCases(dir) {
  const pagesDir = path.join(dir, '.tylix', 'pages')
  const manifest = JSON.parse(fs.readFileSync(path.join(pagesDir, 'manifest.json'), 'utf-8'))
  // Brotli when accepted, else gzip, else as it is; the body checked once
  // decoded.
  const encodings = [
    ['', undefined, undefined],
    ['-br', 'gzip, deflate, br', 'br'],
    ['-gzip', 'gzip, deflate', 'gzip'],
  ]
  // Each page's own code is an asset too (page.<hash>.js): every one as it
  // is, the first one in every encoding.
  let pageFiles = 0
  const cases = Object.entries(manifest.assets ?? {}).flatMap(([url, entry]) => {
    const kind = path.basename(entry.file).split('.')[0]
    const name = kind === 'page' ? `page-${pageFiles++}` : kind
    return encodings.slice(0, kind === 'page' && pageFiles > 1 ? 1 : encodings.length).map(([suffix, accept, encoding]) => ({
      id: `http.pages.asset-${name}${suffix}`,
      req: { path: url, headers: accept ? { 'accept-encoding': accept } : {} },
      expect: (r) => {
        eq(r.status, 200, 'status')
        eq(r.headers['content-type'], 'text/javascript; charset=utf-8', 'content-type')
        eq(r.headers['cache-control'], 'public, max-age=31536000, immutable', 'cache-control')
        eq(r.headers['content-encoding'], encoding, 'content-encoding')
        eq(r.headers.vary, 'Accept-Encoding', 'vary')
        check(r.body.equals(fs.readFileSync(path.join(pagesDir, entry.file))), 'asset bytes differ from the bundle')
        secured(r)
      },
    }))
  })
  cases.push({
    id: 'http.pages.asset-page-loads-it',
    req: { path: '/about', headers: HTML },
    expect: (r) => {
      for (const url of Object.keys(manifest.assets ?? {})) {
        if (!url.includes('/page.')) check(r.text.includes(`<script src="${url}"`), `page does not load ${url}`)
      }
      const own = /<script src="([^"]+)" data-tylix-page[^>]*><\/script>/.exec(r.text)?.[1]
      check(own && manifest.assets[own], 'page does not load its own script file')
      check(!r.text.includes('<script data-tylix-page>'), 'the page has an inline page script')
    },
  })
  // The marker text a page prints stays in its script file, untouched.
  const marker = fs.readFileSync(path.join(pagesDir, 'Marker.html'), 'utf-8')
  const markerSrc = /<script src="([^"]+)" data-tylix-page[^>]*><\/script>/.exec(marker)?.[1]
  cases.push({
    id: 'http.pages.slot-marker-in-page-file',
    req: { path: markerSrc ?? '/_tylix/assets/page.missing.js' },
    expect: (r) => {
      eq(r.status, 200, 'status')
      check(r.text.includes('<p>/*__TYLIX_PROPS__*/{}</p>'), 'the marker the page prints is gone')
    },
  })
  cases.push({
    id: 'http.pages.asset-unknown',
    req: { path: '/_tylix/assets/app.000000000000.js' },
    expect: (r) => json(r, 404, { error: 'Not found' }),
  })
  return cases
}

// ---- Main ----------------------------------------------------------------

// ---- server rendering (ssr: true) ----
// A copy of the fixture with `ssr` on, a capability that loads two of its
// API routes and a page that needs it (contract/pages/render.md). Rust and
// Go render through the page render worker; their documents must be
// Node's, byte for byte.
// `style scoped`: a page and a component (no props, a slot), each with
// styles that only reach their own elements.
const SCOPED_BADGE = 'component Badge\n\ntemplate\n  <span class="badge"><b>!</b><slot /></span>\n\nstyle scoped\n  .badge b { color: red }\n'
const SCOPED_PAGE = 'page Scoped\n\ntitle "Scoped"\n\ntemplate\n  <main id="scoped"><b>page</b><Badge><i>in</i></Badge></main>\n\nstyle scoped\n  :global(body) main > b, i { color: blue }\n'
const scopeOf = (source) => `data-t-${crypto.createHash('sha256').update(source).digest('hex').slice(0, 8)}`

const SSR_FILES = {
  'tylix.config.js': "export default { pwa: { name: 'Conformance', themeColor: '#0034CA' }, ssr: true, router: { rules: [{ path: '/kept/stale', cache: { server: '1s', stale: '1m' } }, { path: '/kept/control', cache: { server: '1m', control: 'public, max-age=5' } }, { path: '/kept/**', cache: { server: '1m' } }] } }\n",
  'app/capabilities/Conformance.tyx':
    'capability Conformance\n\nstate\n  small: null\n  count: 0\n\ninit\n  async {\n    const a = await useApi("/api/conformance/small")\n    const b = await useApi("/api/conformance/big")\n    this.small = a.data\n    this.count = b.ok ? b.data.items.length : -1\n  }\n',
  'app/pages/Rendered.tyx':
    'page Rendered\n\ntitle "Rendered"\n\nneeds Conformance\n\ntemplate\n  <main id="rendered"><p>{{ Conformance.small && Conformance.small.ok ? "small ok" : "no" }}</p><p>{{ Conformance.count }} items</p></main>\n',
  'app/capabilities/Slow.tyx': 'capability Slow\n\nstate\n  ok: false\n\ninit\n  async {\n    const r = await useApi("/api/conformance/slow")\n    this.ok = r.ok\n  }\n',
  'app/pages/Slow.tyx': 'page Slow\n\ntitle "Slow"\n\nneeds Slow\n\ntemplate\n  <p id="slow">{{ Slow.ok ? "slow ok" : "no" }}</p>\n',
  'app/capabilities/Stuck.tyx': 'capability Stuck\n\nstate\n  ok: false\n\ninit\n  async {\n    const r = await useApi("/api/conformance/stuck")\n    this.ok = r.ok\n  }\n',
  'app/pages/Stuck.tyx': 'page Stuck\n\ntitle "Stuck"\n\nneeds Stuck\n\ntemplate\n  <p id="stuck">{{ Stuck.ok ? "stuck ok" : "no" }}</p>\n',
  'app/pages/Awaits.tyx':
    'page Awaits\n\ntitle "Awaits"\n\naction\n  slow() {\n    return useApi("/api/conformance/slow")\n  }\n\ntemplate\n  <main id="awaits"><p>now</p>{{#await slow()}}<i>loading</i>{{#then r}}<b>{{ r.ok ? "slow ok" : "no" }}</b>{{/await}}</main>\n',
  'app/pages/components/Tile.tyx': 'component Tile\n\nprops\n  label: string\n\ntemplate\n  <div class="tile">{{ label }}</div>\n',
  'app/pages/Lazy.tyx': 'page Lazy\n\ntitle "Lazy"\n\ntemplate\n  <main id="lazy"><p>top</p><Tile lazy label="tile" /></main>\n',
  'app/pages/components/Badge.tyx': SCOPED_BADGE,
  'app/pages/Scoped.tyx': SCOPED_PAGE,
  // `load ... required`: an error answer is the page's answer.
  'app/pages/Required.tyx':
    'page Required\n\ntitle "Required"\n\nload\n  missing: "/api/conformance/missing" required\n\ntemplate\n  <p id="required">{{ missing.ok ? "loaded" : "no" }}</p>\n',
  'app/pages/Loaded.tyx':
    'page Loaded\n\ntitle "Required ok"\n\nload\n  small: "/api/conformance/small" required\n\ntemplate\n  <p id="required-ok">{{ small.ok ? "small ok" : "no" }}</p>\n',
  // `load ... stream`: the page doesn't wait; the answer follows it.
  'app/pages/Streamed.tyx':
    'page Streamed\n\ntitle "Streamed"\n\nload\n  slow: "/api/conformance/slow" stream\n\ntemplate\n  <p id="streamed">{{ slow.loading ? "loading" : "loaded" }}</p>\n',
  'app/pages/Visitor.tyx': 'page Visitor\n\ntitle "Visitor"\n\ntemplate\n  <p id="visitor">{{ navigator.language }} {{ navigator.userAgent }}</p>\n',
  'app/pages/Still.tyx': 'page Still\n\ntitle "Still"\n\nstate\n  n: 3\n\ntemplate\n  <main id="still"><b>{{ n }}</b><p>' + 'long enough to compress '.repeat(60) + '</p></main>\n',
  'app/pages/StillOff.tyx': 'page StillOff\n\ntitle "Still"\n\nmeta\n  prerender false\n\ntemplate\n  <p id="still-off">still</p>\n',
  'app/pages/Clock.tyx': 'page Clock\n\ntitle "Clock"\n\ntemplate\n  <p id="clock">{{ new Date().getFullYear() }}</p>\n',
  // The page cache: every render of a page has another number in it.
  'app/pages/kept/Page.tyx': 'page Page\n\ntitle "Kept"\n\ntemplate\n  <p id="kept">{{ Math.random() }}</p><p>' + 'long enough to compress '.repeat(60) + '</p>\n',
  'app/pages/kept/Control.tyx': 'page Control\n\ntitle "Kept"\n\ntemplate\n  <p id="kept">{{ Math.random() }}</p>\n',
  'app/pages/kept/Stale.tyx': 'page Stale\n\ntitle "Kept"\n\nneeds Slow\n\ntemplate\n  <p id="kept">{{ Math.random() }}</p><p>{{ Slow.ok ? "slow ok" : "no" }}</p>\n',
  'app/pages/kept/Visitor.tyx': 'page Visitor\n\ntitle "Kept"\n\ntemplate\n  <p id="kept">{{ navigator.language }}|{{ navigator.userAgent }}|{{ t("greeting") }}</p>\n',
  'app/pages/kept/Missing.tyx': 'page Missing\n\ntitle "Kept"\n\nload\n  missing: "/api/conformance/missing" required\n\ntemplate\n  <p id="kept">{{ missing.ok ? "loaded" : "no" }}</p>\n',
  // Translations: the visitor's tylix_locale cookie, else Accept-Language.
  'app/lang/en.json': '{ "greeting": "Hello", "items": { "one": "{count} item", "other": "{count} items" } }\n',
  'app/lang/fr.json': '{ "greeting": "Bonjour", "items": { "one": "{count} article", "other": "{count} articles" } }\n',
  'app/pages/Translated.tyx': 'page Translated\n\ntitle "Translated"\n\ntemplate\n  <p id="translated">{{ t("greeting") }}, {{ t("items", { count: 2 }) }}</p>\n',
}

function prepareSsr(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.cpSync(fixture, dir, { recursive: true })
  for (const [file, content] of Object.entries(SSR_FILES)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
  fs.mkdirSync(path.join(dir, 'storage'), { recursive: true })
  // A short render timeout, for the case that runs into it.
  const env = { ...ENV, TYLIX_RENDER_TIMEOUT_MS: '1000' }
  fs.writeFileSync(path.join(dir, '.env'), Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  run(process.execPath, [path.join(root, 'packages', 'cli', 'src', 'index.js'), 'build'], {
    cwd: dir,
    env: { ...process.env, NODE_ENV: 'production' },
  })
  writeRules(dir)
}

const keptNumber = (r) => /<p id="kept">([^<]*)<\/p>/.exec(r.body)?.[1]
const keptCase = (id, query, headers, expect, extra = {}) => ({
  id: `ssr.page-cache.${id}`,
  first: { path: `/kept/page?${query}`, headers: NAV },
  req: { path: `/kept/page?${query}`, headers: { ...NAV, ...headers } },
  expect,
  // The number in the page is another one on every server.
  parity: 'headers',
  ...extra,
})
const notFromCache = (r, first) => {
  page(r, {})
  eq(r.headers['cache-status'], undefined, 'Cache-Status')
  eq(r.headers['cache-control'], 'private, no-cache', 'Cache-Control')
  check(keptNumber(r) && keptNumber(r) !== keptNumber(first), 'rendered for this visitor')
}

// router.rules `cache: { server, stale }` (contract/pages, "Page cache").
const PAGE_CACHE_CASES = [
  keptCase('second-request', 'a=1', {}, (r, first) => {
    page(first, { contains: ['id="tylix-ssr"'] })
    eq(first.headers['cache-status'], 'Tylix; fwd=miss', 'the first Cache-Status')
    eq(r.headers['cache-status'], 'Tylix; hit', 'Cache-Status')
    eq(r.headers['cache-control'], 'private, no-cache', 'Cache-Control')
    check(keptNumber(r) && r.body.equals(first.body), 'the page is not rendered again')
    check(/^W\/"[0-9a-f]{16}"$/.test(r.headers.etag ?? ''), 'it has an ETag')
  }),
  keptCase('head', 'a=2', {}, (r, first) => {
    eq(r.headers['cache-status'], 'Tylix; hit', 'Cache-Status')
    eq(r.headers.etag, first.headers.etag, 'ETag')
  }, { req: { method: 'HEAD', path: '/kept/page?a=2', headers: NAV } }),
  keptCase('not-modified', 'a=3', {}, (r) => {
    eq(r.status, 304, 'status')
    eq(r.body.length, 0, 'body')
  }, { req: (first) => ({ path: '/kept/page?a=3', headers: { ...NAV, 'if-none-match': first.headers.etag } }) }),
  keptCase('compressed', 'a=4', { 'accept-encoding': 'br' }, (r, first) => {
    eq(r.headers['content-encoding'], 'br', 'content-encoding')
    eq(r.headers['cache-status'], 'Tylix; hit', 'Cache-Status')
    check(r.body.equals(first.body), 'the same page')
  }, { first: { path: '/kept/page?a=4', headers: { ...NAV, 'accept-encoding': 'br' } } }),
  keptCase('query', 'a=5', {}, (r, first) => {
    eq(r.headers['cache-status'], 'Tylix; fwd=miss', 'Cache-Status')
    check(keptNumber(r) !== keptNumber(first), 'another page')
  }, { req: { path: '/kept/page?a=6', headers: NAV } }),
  // A login neither reads the cache nor fills it.
  keptCase('signed-in', 'a=7', { cookie: 'tylix_access_token=x' }, notFromCache),
  keptCase('refresh-token', 'a=8', { cookie: 'a=b; tylix_refresh_token=x' }, notFromCache),
  keptCase('authorization', 'a=9', { authorization: 'Bearer x' }, notFromCache),
  keptCase('signed-in-first', 'a=10', {}, (r) => eq(r.headers['cache-status'], 'Tylix; fwd=miss', 'Cache-Status'), {
    first: { path: '/kept/page?a=10', headers: { ...NAV, cookie: 'tylix_access_token=x' } },
  }),
  // Client navigation gets the plain document.
  keptCase('navigation', 'a=11', { 'x-tylix-navigation': '1' }, (r) => {
    eq(r.headers['cache-status'], undefined, 'Cache-Status')
    check(!r.body.includes('id="tylix-ssr"'), 'not rendered')
  }),
  {
    // Rendered as nobody: nothing of the visitor who came first is in it.
    id: 'ssr.page-cache.anonymous',
    first: { path: '/kept/visitor', headers: { ...NAV, 'user-agent': 'First/1.0', 'accept-language': 'fr-CA,fr;q=0.8', cookie: 'theme=dark' } },
    req: { path: '/kept/visitor', headers: { ...NAV, 'user-agent': 'Second/1.0', 'accept-language': 'fr' } },
    expect(r, first) {
      page(first, { contains: ['<p id="kept">fr|Tylix server render|Bonjour</p>', '<html lang="fr"'] })
      eq(r.headers['cache-status'], 'Tylix; hit', 'Cache-Status')
      check(r.body.equals(first.body), 'the same page')
    },
  },
  {
    // Each locale has its own.
    id: 'ssr.page-cache.locale',
    first: { path: '/kept/visitor?b=1', headers: { ...NAV, 'accept-language': 'fr' } },
    req: { path: '/kept/visitor?b=1', headers: { ...NAV, 'accept-language': 'fr', cookie: 'tylix_locale=en' } },
    expect(r) {
      page(r, { contains: ['<p id="kept">en|Tylix server render|Hello</p>', '<html lang="en"'] })
      eq(r.headers['cache-status'], 'Tylix; fwd=miss', 'Cache-Status')
    },
  },
  {
    // Past its time, the old page is answered at once (its render takes
    // 400 ms) while the next one is rendered.
    id: 'ssr.page-cache.stale',
    first: { path: '/kept/stale', headers: NAV },
    wait: 1300,
    req: { path: '/kept/stale', headers: NAV },
    parity: 'headers',
    expect(r, first) {
      page(r, { contains: ['slow ok'] })
      eq(r.headers['cache-status'], 'Tylix; hit', 'Cache-Status')
      check(r.body.equals(first.body), 'the old page')
      check(r.took < 250, `answered at once (${r.took} ms)`)
    },
  },
  {
    id: 'ssr.page-cache.refreshed',
    first: { path: '/kept/stale', headers: NAV },
    wait: 700,
    req: { path: '/kept/stale', headers: NAV },
    parity: 'headers',
    expect(r, first) {
      eq(r.headers['cache-status'], 'Tylix; hit', 'Cache-Status')
      check(keptNumber(r) !== keptNumber(first), 'the page rendered meanwhile')
    },
  },
  {
    // An error page is never kept.
    id: 'ssr.page-cache.error',
    first: { path: '/kept/missing', headers: NAV },
    req: { path: '/kept/missing', headers: NAV },
    expect(r) {
      page(r, { status: 404, contentType: 'text/html; charset=utf-8', noStore: true })
      eq(r.headers['cache-status'], undefined, 'Cache-Status')
    },
  },
  {
    // The rule's own Cache-Control.
    id: 'ssr.page-cache.control',
    first: { path: '/kept/control', headers: NAV },
    req: { path: '/kept/control', headers: NAV },
    parity: 'headers',
    expect(r) {
      eq(r.headers['cache-control'], 'public, max-age=5', 'Cache-Control')
      eq(r.headers['cache-status'], 'Tylix; hit', 'Cache-Status')
    },
  },
]

// Pages `tylix build` rendered (contract/pages, "Prerendered pages"). What
// a page is rendered from at build time is in the bundle's manifest; the
// document is the one a render would give.
const PRERENDER_CASES = [
  {
    id: 'ssr.prerender.page',
    req: { path: '/still', headers: NAV },
    expect(r) {
      page(r, { contains: ['<main id="still"><b>3</b>', '<script type="application/json" id="tylix-ssr">{"page":"Still"'] })
      eq(r.headers['cache-control'], 'private, no-cache', 'Cache-Control')
      eq(r.headers['x-accel-buffering'], undefined, 'not streamed')
      check(/^W\/"[0-9a-f]{16}"$/.test(r.headers.etag ?? ''), 'it has an ETag')
      check(!r.body.includes('tylix-loading-screen'), 'the loading screen is left out')
    },
  },
  {
    id: 'ssr.prerender.not-modified',
    first: { path: '/still', headers: NAV },
    req: (first) => ({ path: '/still', headers: { ...NAV, 'if-none-match': first.headers.etag } }),
    expect(r) {
      eq(r.status, 304, 'status')
      eq(r.body.length, 0, 'body')
    },
  },
  {
    id: 'ssr.prerender.head',
    first: { path: '/still', headers: NAV },
    req: { method: 'HEAD', path: '/still', headers: NAV },
    expect: (r, first) => eq(r.headers.etag, first.headers.etag, 'ETag'),
  },
  {
    id: 'ssr.prerender.compressed',
    first: { path: '/still', headers: NAV },
    req: { path: '/still', headers: { ...NAV, 'accept-encoding': 'br' } },
    expect(r, first) {
      eq(r.headers['content-encoding'], 'br', 'content-encoding')
      check(r.body.equals(first.body), 'the same page')
    },
  },
  {
    // Signed in or not, the page is the same.
    id: 'ssr.prerender.signed-in',
    first: { path: '/still', headers: NAV },
    req: { path: '/still', headers: { ...NAV, cookie: 'tylix_access_token=x' } },
    expect: (r, first) => check(r.body.equals(first.body), 'the same page'),
  },
  {
    id: 'ssr.prerender.locale',
    req: { path: '/translated', headers: { ...NAV, 'accept-language': 'fr' } },
    expect(r) {
      page(r, { contains: ['<html lang="fr" data-tylix-locales="en fr">', '<p id="translated">Bonjour, 2 articles</p>'] })
      eq(r.headers['x-accel-buffering'], undefined, 'not streamed')
    },
  },
  {
    // A query string may matter to the page: rendered.
    id: 'ssr.prerender.query',
    req: { path: '/still?a=1', headers: NAV },
    expect: (r) => eq(r.headers['x-accel-buffering'], 'no', 'X-Accel-Buffering'),
  },
  {
    id: 'ssr.prerender.navigation',
    req: { path: '/still', headers: { ...NAV, 'x-tylix-navigation': '1' } },
    expect: (r) => check(!r.body.includes('id="tylix-ssr"'), 'the plain document'),
  },
  // Rendered per request: turned off, or not the same each time.
  ...['stilloff', 'clock', 'visitor', 'loaded'].map((name) => ({
    id: `ssr.prerender.not-${name}`,
    req: { path: `/${name}`, headers: NAV },
    ...(name === 'clock' ? { parity: 'headers' } : {}),
    expect: (r) => check(r.body.includes('id="tylix-ssr"') && (name === 'loaded' || r.headers['x-accel-buffering'] === 'no'), 'rendered for this request'),
  })),
]

const SSR_CASES = [
  ...PAGE_CACHE_CASES,
  ...PRERENDER_CASES,
  {
    id: 'ssr.page-rendered',
    req: { path: '/rendered', headers: NAV },
    expect(r) {
      page(r, { contains: ['<div id="app"><main id="rendered"><p>small ok</p><p>200 items</p></main></div>', '<script type="application/json" id="tylix-ssr">{"page":"Rendered"'] })
      eq(r.headers['cache-control'], 'private, no-cache', 'Cache-Control')
      check(!r.body.includes('tylix-loading-screen'), 'the loading screen is left out')
    },
  },
  {
    // Streamed: the top of the document (stylesheets, preload hints for
    // the shared scripts) goes out at once; the rest when the page's data
    // (400 ms away) is in.
    id: 'ssr.streamed-head',
    req: { path: '/slow', headers: NAV },
    expect(r) {
      page(r, { contains: ['<div id="app"><p id="slow">slow ok</p></div>', '<link rel="preload" href="/_tylix/assets/runtime.'] })
      eq(r.headers['x-accel-buffering'], 'no', 'X-Accel-Buffering')
      const end = r.arrivals.at(-1).at
      const early = Buffer.concat(r.arrivals.filter((a) => a.at <= end - 250).map((a) => a.bytes)).toString('utf8')
      check(early.includes('<link rel="preload" href="/_tylix/assets/app.'), 'the head arrives before the render is done')
      check(!early.includes('<div id="app"') && !early.includes('tylix-loading-screen'), 'nothing below the head arrives early')
    },
  },
  {
    // Compressed, the head still arrives first, and decodes on its own:
    // each piece is flushed.
    id: 'ssr.streamed-head-compressed',
    req: { path: '/slow', headers: { ...NAV, 'accept-encoding': 'gzip, br' } },
    expect(r) {
      page(r, { contains: ['<div id="app"><p id="slow">slow ok</p></div>'] })
      eq(r.headers['content-encoding'], 'br', 'content-encoding')
      eq(r.headers.vary, 'Accept-Encoding', 'vary')
      const end = r.arrivals.at(-1).at
      const early = Buffer.concat(r.arrivals.filter((a) => a.at <= end - 250).map((a) => a.bytes))
      const head = zlib.brotliDecompressSync(early, { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH }).toString('utf8')
      check(head.includes('<link rel="preload" href="/_tylix/assets/app.'), 'the head arrives, decodable, before the render is done')
      check(!head.includes('<div id="app"'), 'nothing below the head arrives early')
    },
  },
  {
    id: 'ssr.streamed-gzip',
    req: { path: '/slow', headers: { ...NAV, 'accept-encoding': 'gzip' } },
    expect(r) {
      page(r, { contains: ['<div id="app"><p id="slow">slow ok</p></div>'] })
      eq(r.headers['content-encoding'], 'gzip', 'content-encoding')
      const end = r.arrivals.at(-1).at
      const early = Buffer.concat(r.arrivals.filter((a) => a.at <= end - 250).map((a) => a.bytes))
      const head = zlib.gunzipSync(early, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8')
      check(head.includes('<link rel="preload" href="/_tylix/assets/app.'), 'the head arrives, decodable, before the render is done')
    },
  },
  {
    // {{#await}}: the page goes out with the block pending, without
    // waiting for it; the block follows when its data (400 ms away) is in.
    id: 'ssr.streamed-await',
    req: { path: '/awaits', headers: NAV },
    expect(r) {
      page(r, {
        contains: [
          '<main id="awaits"><p>now</p><!--await--><!--$r:0--><i>loading</i><!--$/r--><!--/await--></main>',
          '<template data-tylix-await="0"><b>slow ok</b></template><script type="application/json" data-tylix-arrived>{"blocks":[["0",[["0","then",{"ok":true,"status":200,"data":{"ok":true},"error":null,"debug":null}]]]],"loads":[["/api/conformance/slow",200,"application/json","{\\"ok\\":true}",1]]}</script>',
        ],
      })
      const at = (text) => r.arrivals.find((a, i) => Buffer.concat(r.arrivals.slice(0, i + 1).map((x) => x.bytes)).toString('utf8').includes(text))?.at
      const pageAt = at('<main id="awaits">')
      const blockAt = at('data-tylix-await="0"')
      check(pageAt !== undefined && blockAt !== undefined && blockAt - pageAt >= 250, `the page arrives before the block (${pageAt}, ${blockAt})`)
    },
  },
  {
    // A lazy component: rendered, between its own markers, with its own
    // node order, which the browser uses once it is seen.
    id: 'ssr.lazy-island',
    req: { path: '/lazy', headers: NAV },
    expect(r) {
      page(r, { contains: ['<main id="lazy"><p>top</p><!--lazy--><!--$i:0--><div class="tile">tile</div><!--$/i--><!--/lazy--></main>', '"islands":{"0":[0,'] })
    },
  },
  {
    // `style scoped`: the elements carry their file's attribute (slot
    // content its writer's), and the CSS is rewritten to match.
    id: 'ssr.scoped-style',
    req: { path: '/scoped', headers: NAV },
    expect(r) {
      const p = scopeOf(SCOPED_PAGE)
      const b = scopeOf(SCOPED_BADGE)
      page(r, {
        contains: [
          `<main id="scoped" ${p}><b ${p}>page</b><span class="badge" ${b}><b ${b}>!</b><i ${p}>in</i></span></main>`,
          `body main > b[${p}], i[${p}] { color: blue }`,
          `.badge b[${b}] { color: red }`,
        ],
      })
    },
  },
  {
    // The render times out after the head went out: the plain document
    // follows it (loading screen, empty #app), and the page renders in the
    // browser.
    id: 'ssr.streamed-fallback',
    req: { path: '/stuck', headers: NAV },
    expect(r) {
      page(r, { contains: ['<link rel="preload" href="/_tylix/assets/runtime.', '<div id="tylix-loading-screen"', '<div id="app"></div>'] })
      check(!r.body.includes('id="tylix-ssr"'), 'no server render')
      check(r.arrivals.length > 1 && r.arrivals.at(-1).at - r.arrivals[0].at >= 700, 'the head went out before the timeout')
    },
  },
  {
    // The render sees the visitor's language and user agent, as the page
    // would in their browser.
    id: 'ssr.visitor',
    req: { path: '/visitor', headers: { ...NAV, 'accept-language': 'fr-CA,fr;q=0.8', 'user-agent': 'Conformance/1.0' } },
    expect(r) {
      page(r, { contains: ['<p id="visitor">fr-CA Conformance/1.0</p>'] })
    },
  },
  {
    // t() renders in the visitor's language: Accept-Language by its
    // q-values, and the tylix_locale cookie (setLocale) above it; the
    // browser takes the page over in that locale.
    id: 'ssr.i18n-language',
    req: { path: '/translated', headers: { ...NAV, 'accept-language': 'de;q=0.9, fr-CA;q=0.95, en;q=0.1' } },
    expect(r) {
      page(r, { contains: ['<html lang="fr" data-tylix-locales="en fr">', '<p id="translated">Bonjour, 2 articles</p>', '"locale":"fr"'] })
    },
  },
  {
    id: 'ssr.i18n-cookie',
    req: { path: '/translated', headers: { ...NAV, 'accept-language': 'fr', cookie: 'tylix_locale=en' } },
    expect(r) {
      page(r, { contains: ['<html lang="en" data-tylix-locales="en fr">', '<p id="translated">Hello, 2 items</p>', '"locale":"en"'] })
    },
  },
  {
    // A required load answered 404: the app's 404 page, as abort(404)
    // would give, and nothing of the page.
    id: 'ssr.load-required-missing',
    req: { path: '/required', headers: NAV },
    expect(r) {
      page(r, { status: 404, contentType: 'text/html; charset=utf-8', noStore: true, contains: ['<title>Not found</title>', '"path":"/required"'] })
      check(!r.body.includes('id="required"'), 'the page is not sent')
    },
  },
  {
    id: 'ssr.load-required-ok',
    req: { path: '/loaded', headers: NAV },
    expect(r) {
      page(r, { contains: ['<p id="required-ok">small ok</p>', '<title>Required ok</title>'] })
      eq(r.headers['cache-control'], 'private, no-cache', 'Cache-Control')
    },
  },
  {
    // `load ... stream`: the page goes out loading without waiting for the
    // answer (400 ms away), which follows it for the browser to use.
    id: 'ssr.load-stream',
    req: { path: '/streamed', headers: NAV },
    expect(r) {
      page(r, {
        contains: [
          '<p id="streamed">loading</p>',
          '<script type="application/json" data-tylix-arrived>{"blocks":[],"loads":[["/api/conformance/slow",200,"application/json","{\\"ok\\":true}",1]]}</script>',
        ],
      })
      const at = (text) => r.arrivals.find((a, i) => Buffer.concat(r.arrivals.slice(0, i + 1).map((x) => x.bytes)).toString('utf8').includes(text))?.at
      const pageAt = at('<p id="streamed">')
      const answerAt = at('data-tylix-arrived')
      check(pageAt !== undefined && answerAt !== undefined && answerAt - pageAt >= 250, `the page arrives before the answer (${pageAt}, ${answerAt})`)
    },
  },
  // /_tylix/nav (contract/pages/navigation-data.md): a page's data for
  // client navigation, from a server render, for this visitor.
  {
    id: 'ssr.nav-data',
    req: { path: '/_tylix/nav?url=%2Frendered', headers: { accept: 'application/json' } },
    expect(r) {
      eq(r.status, 200, 'status')
      eq(r.headers['content-type'], 'application/json', 'content-type')
      eq(r.headers['cache-control'], 'private, no-cache', 'Cache-Control')
      const data = r.json()
      eq(Object.keys(data), ['page', 'loads'], 'fields')
      eq(data.page, 'Rendered', 'page')
      eq(data.loads.map(([key, status, type]) => [key, status, type]), [
        ['/api/conformance/small', 200, 'application/json'],
        ['/api/conformance/big', 200, 'application/json'],
      ], 'loads')
      eq(JSON.parse(data.loads[0][3]), { ok: true }, 'the answer itself')
      check(/^page;dur=\d+\.\d, render;dur=\d+\.\d$/.test(r.headers['server-timing'] ?? ''), `Server-Timing page and render (${r.headers['server-timing']})`)
    },
  },
  {
    id: 'ssr.nav-data-query',
    req: { path: '/_tylix/nav?url=%2Floaded%3Fa%3D1' },
    expect(r) {
      eq(r.status, 200, 'status')
      eq(r.json().page, 'Loaded', 'page')
      eq(r.json().loads.map(([key]) => key), ['/api/conformance/small'], 'loads')
    },
  },
  {
    id: 'ssr.nav-data-no-data',
    req: { path: '/_tylix/nav?url=%2Frequired' },
    expect(r) {
      eq(r.status, 204, 'status')
      eq(r.headers['cache-control'], 'private, no-cache', 'Cache-Control')
      eq(r.body.length, 0, 'body length')
      check(/^page;dur=\d+\.\d, render;dur=\d+\.\d$/.test(r.headers['server-timing'] ?? ''), `Server-Timing page and render (${r.headers['server-timing']})`)
    },
  },
  {
    id: 'ssr.nav-data-not-a-page',
    req: { path: '/_tylix/nav?url=%2Fnowhere%2Fat%2Fall' },
    expect(r) {
      json(r, 404, { error: 'Not found' })
      eq(r.headers['cache-control'], 'private, no-cache', 'Cache-Control')
    },
  },
  {
    id: 'ssr.nav-data-off-site',
    req: { path: '/_tylix/nav?url=%2F%2Fevil.example%2Fx' },
    expect(r) {
      json(r, 400, { error: 'url must be a path on this site.' })
    },
  },
  {
    id: 'ssr.nav-data-no-url',
    req: { path: '/_tylix/nav' },
    expect(r) {
      json(r, 400, { error: 'url must be a path on this site.' })
    },
  },
  {
    id: 'ssr.navigation-fetch-plain',
    req: { path: '/rendered', headers: { accept: 'text/html', 'x-tylix-navigation': '1' } },
    expect(r) {
      page(r, { contains: ['<div id="app"></div>'] })
      check(!r.body.includes('id="tylix-ssr"'), 'no server render for client navigation')
    },
  },
  {
    id: 'ssr.fetch-mode-cors-plain',
    req: { path: '/rendered', headers: { accept: 'text/html', 'sec-fetch-mode': 'cors' } },
    expect(r) {
      check(!r.body.includes('id="tylix-ssr"'), 'no server render for a fetch')
    },
  },
]

async function runCases(target, cases = CASES) {
  // Request ids restart for every backend, so their responses compare.
  counter = 0
  const results = new Map()
  let failed = 0
  for (const c of cases) {
    let response
    try {
      // A case with `first` sends that request before (and waits `wait` ms
      // after it), and may make its own from the answer.
      const first = c.first ? await send(target.base, c.first) : null
      if (c.wait) await new Promise((r) => setTimeout(r, c.wait))
      response = await send(target.base, typeof c.req === 'function' ? c.req(first) : c.req)
      c.expect(response, first)
      results.set(c.id, response)
    } catch (err) {
      failed++
      results.set(c.id, response ?? null)
      console.log(`  ✘ ${c.id}: ${err instanceof Failed ? err.message : err.stack}`)
    }
  }
  console.log(`${failed === 0 ? '✔' : '✘'} ${target.label}: ${cases.length - failed}/${cases.length} cases`)
  return { results, failed }
}

async function tracedRender(t, traces) {
  const traceId = (targetNumber += 1).toString(16).padStart(32, 'b')
  await send(t.base, { path: '/rendered', headers: { ...NAV, traceparent: `00-${traceId}-00f067aa0ba902b7-01` } })
  const spans = () => traces.spans.filter((s) => s.traceId === traceId)
  for (let i = 0; i < 60 && !spans().some((s) => s.kind === 2); i++) await pause(50)
  const [request] = spans().filter((s) => s.kind === 2)
  check(request, `no request span in ${JSON.stringify(spans().map((s) => s.name))}`)
  eq([request.service, request.parentSpanId, request.attributes['http.response.status_code']], [t.label, '00f067aa0ba902b7', 200], 'the request')
  const renders = spans().filter((s) => s.name === 'render')
  eq(renders.map((s) => [s.parentSpanId, s.attributes['url.path']]), [[request.spanId, '/rendered']], 'one render, in the request')
  const loads = spans().filter((s) => s.parentSpanId === renders[0].spanId)
  eq(loads.map((s) => [s.name, s.attributes['http.route']]).sort(), ['big', 'small'].map((n) => [`GET /api/conformance/${n}`, `/api/conformance/${n}`]), 'the loads, in the render')
}
let targetNumber = 0

// ---- Limits and shutdown ---------------------------------------------------
// On servers of their own: one request at a time (MAX_IN_FLIGHT=1), and
// SHUTDOWN_DELAY_MS so /ready can be asked while they drain, and short
// KEEP_ALIVE_TIMEOUT_MS and BODY_TIMEOUT_MS so idle connections and slow
// bodies end within the run. The
// optional header settings are on too, behind a trusted proxy. The steps
// depend on each other, so they run in order and the last one stops the
// server.
const LOAD_ENV = { MAX_IN_FLIGHT: '1', SHUTDOWN_DELAY_MS: '800', KEEP_ALIVE_TIMEOUT_MS: '1000', BODY_TIMEOUT_MS: '1500', TRUST_PROXY: 'true', HSTS_PRELOAD: 'true', CSP_TRUSTED_TYPES: 'true', METRICS: 'true', METRICS_TOKEN: 'metrics-secret' }
const pause = (ms) => new Promise((r) => setTimeout(r, ms))

const LOAD_STEPS = [
  [
    'http.headers.hsts-and-trusted-types',
    async (t) => {
      const over = (proto) => send(t.base, { path: '/api/conformance/small', headers: { 'x-forwarded-proto': proto } })
      const https = await over('https')
      eq(https.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains; preload', 'HSTS over HTTPS')
      const plain = await over('http')
      secured(plain) // no HSTS
      check(
        plain.headers['content-security-policy'].endsWith(
          "; object-src 'none'; require-trusted-types-for 'script'; trusted-types tylix default dompurify vue svelte-trusted-html angular angular#bundler goog#html",
        ),
        `Trusted Types missing from ${plain.headers['content-security-policy']}`,
      )
    },
  ],
  [
    'http.limits.header-size',
    async (t) => {
      const big = (bytes) => send(t.base, { path: '/api/conformance/small', headers: { 'x-big': 'a'.repeat(bytes) } })
      json(await big(12 * 1024), 200, { ok: true })
      eq((await big(20 * 1024)).status, 431, 'status above 16 KB')
    },
  ],
  [
    'http.limits.idle-connection',
    async (t) => {
      const { hostname, port } = new URL(t.base)
      const socket = net.connect(Number(port), hostname)
      let received = ''
      socket.on('data', (chunk) => (received += chunk))
      socket.on('error', () => {})
      const closed = new Promise((resolve) => socket.once('close', () => resolve('closed')))
      const ask = async (count) => {
        socket.write(`GET /api/conformance/small HTTP/1.1\r\nHost: ${hostname}:${port}\r\n\r\n`)
        for (let i = 0; i < 100 && received.split('HTTP/1.1 200').length - 1 < count; i++) await pause(20)
        eq(received.split('HTTP/1.1 200').length - 1, count, 'answers on one connection')
      }
      try {
        await ask(1)
        await pause(300)
        await ask(2) // still open inside the timeout
        // Node adds a second of its own to the timeout.
        eq(await Promise.race([closed, pause(5000).then(() => 'open')]), 'closed', 'an idle connection')
      } finally {
        socket.destroy()
      }
    },
  ],
  [
    'http.limits.slow-body',
    async (t) => {
      const { hostname, port } = new URL(t.base)
      // The body in two pieces, `wait` ms apart.
      const post = async (wait) => {
        const socket = net.connect(Number(port), hostname)
        let received = ''
        socket.on('data', (chunk) => (received += chunk))
        socket.on('error', () => {})
        const body = JSON.stringify({ slow: true })
        socket.write(`POST /api/conformance/echo HTTP/1.1\r\nHost: ${hostname}:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 4)}`)
        await pause(wait)
        if (!received) socket.write(body.slice(4))
        for (let i = 0; i < 50 && !received.includes('}'); i++) await pause(20)
        socket.destroy()
        return received
      }
      const fine = await post(400)
      const slow = await post(2200)
      check(fine.startsWith('HTTP/1.1 200'), `a body in two pieces: ${fine.split('\r\n')[0]}`)
      check(slow.startsWith('HTTP/1.1 408'), `a slow body: ${slow.split('\r\n')[0] || 'no answer'}`)
      check(slow.includes('{"error":"Request body took too long"}'), slow)
      check(/\r\nconnection: close\r\n/i.test(slow), 'the connection closes')
    },
  ],
  [
    'http.upload.stored',
    async (t) => {
      const post = (urlPath, parts) => send(t.base, { method: 'POST', path: urlPath, ...multipart(parts) })
      const kept = async (bytes, name, type, extension) => {
        const res = await post('/api/conformance/files/store', [['file', bytes, name, type]])
        eq(res.status, 201, 'status')
        const stored = JSON.parse(res.body.toString())
        check(new RegExp(`^kept/[0-9a-f]{32}\\${extension}$`).test(stored.key), `key ${stored.key}`)
        eq(stored.url, `/uploads/${stored.key}`, 'url')
        eq(stored.size, Buffer.byteLength(bytes), 'size')
        return send(t.base, { path: stored.url })
      }
      const image = await kept(PNG, '../../evil.html', 'text/html', '.png')
      eq(image.status, 200, 'the stored file')
      eq(image.headers['content-type'], 'image/png', 'content-type')
      check(image.body.equals(PNG), 'the stored bytes')
      // Markup never becomes a page of the site.
      const markup = await kept('<script>alert(1)</script>', 'a.html', 'text/html', '.bin')
      eq(markup.headers['content-type'], 'application/octet-stream', 'content-type of stored markup')
    },
  ],
  [
    'http.upload.big',
    async (t) => {
      // Above every buffer on the way, and over one timeout window.
      const bytes = crypto.randomBytes(5 * 1024 * 1024 + 3)
      const res = await send(t.base, { method: 'POST', path: '/api/conformance/files/any', ...multipart([['f', bytes, 'f']]) })
      eq(JSON.parse(res.body.toString()).files?.[0]?.sha256, digest(bytes), 'sha256')
    },
  ],
  [
    'http.upload.guarded',
    async (t) => {
      // Only the headers and the start of the body: the answer can't wait
      // for the rest.
      const { hostname, port } = new URL(t.base)
      const socket = net.connect(Number(port), hostname)
      let received = ''
      socket.on('data', (chunk) => (received += chunk))
      socket.on('error', () => {})
      socket.write(`POST /api/conformance/files/guarded HTTP/1.1\r\nHost: ${hostname}:${port}\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: 5000000\r\n\r\n--b\r\n`)
      for (let i = 0; i < 50 && !received.includes('}'); i++) await pause(20)
      socket.destroy()
      check(received.startsWith('HTTP/1.1 401'), received.split('\r\n')[0] || 'no answer')
      check(received.includes('{"error":"Not authenticated."}'), received)
      check(/\r\nconnection: close\r\n/i.test(received), 'the connection closes')
    },
  ],
  [
    'http.upload.slow',
    async (t) => {
      const { hostname, port } = new URL(t.base)
      const socket = net.connect(Number(port), hostname)
      let received = ''
      socket.on('data', (chunk) => (received += chunk))
      socket.on('error', () => {})
      const { headers, body } = multipart([['f', 'x'.repeat(3000), 'f.txt', 'text/plain']])
      socket.write(`POST /api/conformance/files/any HTTP/1.1\r\nHost: ${hostname}:${port}\r\nContent-Type: ${headers['content-type']}\r\nContent-Length: ${body.length}\r\n\r\n`)
      socket.write(body.subarray(0, 2000))
      for (let i = 0; i < 150 && !received.includes('}'); i++) await pause(20)
      socket.destroy()
      check(received.startsWith('HTTP/1.1 408'), received.split('\r\n')[0] || 'no answer')
      check(received.includes('{"error":"Request body took too long"}'), received)
    },
  ],
  [
    'http.upload.s3',
    async (t) => {
      const key = `${t.label}/retry me/é+(1).txt`
      const at = `/files/${t.label}/retry%20me/%C3%A9%2B%281%29.txt`
      const res = await send(t.base, { method: 'POST', path: '/api/conformance/files/s3', ...multipart([['key', key], ['file', 'hello', 'f.txt', 'text/plain']]) })
      const origin = `http://127.0.0.1:${s3.port}`
      const { url, signed, small } = JSON.parse(res.body.toString())
      eq(url, `${origin}${at}`, `url (${res.body})`)
      eq(small, `${origin}/files/b.txt`, 'small')
      const stored = s3.objects.get(at)
      eq(stored?.type, 'text/plain', 'content-type')
      eq(stored?.body.toString(), 'hello', 'body')
      check(!s3.objects.has('/files/b.txt'), 'deleted')
      eq(s3.requests.filter((r) => r.includes(at)).join(), `PUT ${at} 503,PUT ${at} 200`, 'requests')
      const link = await fetch(signed)
      eq([link.status, await link.text()].join(), '200,hello', 'the signed link')
      eq((await fetch(signed.replace('Expires=60', 'Expires=61'))).status, 403, 'a changed link')
    },
  ],
  [
    'http.upload.nothing-left',
    async (t) => {
      // A client that goes away in the middle of a file.
      const { hostname, port } = new URL(t.base)
      const socket = net.connect(Number(port), hostname)
      socket.on('error', () => {})
      socket.write(`POST /api/conformance/files/any HTTP/1.1\r\nHost: ${hostname}:${port}\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: 5000\r\n\r\n--b\r\nContent-Disposition: form-data; name="f"; filename="f"\r\n\r\n${'x'.repeat(2000)}`)
      await pause(150)
      socket.destroy()
      // The other servers under test use the folder too.
      const tmp = path.join(dir, 'storage', 'tmp')
      let left = []
      for (let i = 0; i < 100; i++) {
        left = fs.readdirSync(tmp)
        if (left.length === 0) return
        await pause(50)
      }
      check(false, `left in storage/tmp: ${left}`)
    },
  ],
  [
    'http.metrics',
    async (t) => {
      const scrape = (headers = { authorization: 'Bearer metrics-secret' }) => send(t.base, { path: '/metrics', headers })
      json(await scrape({}), 403, { error: 'Send the METRICS_TOKEN as a bearer token.' })
      json(await scrape({ authorization: 'Bearer metrics-secreT' }), 403, { error: 'Send the METRICS_TOKEN as a bearer token.' })
      await send(t.base, { path: '/api/conformance/small' })
      await send(t.base, { path: '/api/no-such-route/1' })
      await send(t.base, { path: '/api/no-such-route/2' })
      await pause(50)
      const res = await scrape()
      eq(res.status, 200, 'status')
      eq(res.headers['content-type'], 'text/plain; version=0.0.4; charset=utf-8', 'content-type')
      eq(res.headers['cache-control'], 'no-store', 'cache-control')
      const lines = res.body.toString().split('\n')
      const has = (pattern) => check(lines.some((line) => pattern.test(line)), `no line matches ${pattern}`)
      has(/^# TYPE http_requests_total counter$/)
      has(/^http_requests_total\{method="GET",route="\/api\/conformance\/small",status="200"\} [1-9]\d*$/)
      has(/^http_requests_total\{method="GET",route="not_found",status="404"\} [2-9]\d*$/)
      has(/^# TYPE http_request_duration_seconds histogram$/)
      has(/^http_request_duration_seconds_bucket\{method="GET",route="\/api\/conformance\/small",le="0.005"\} \d+$/)
      has(/^http_request_duration_seconds_bucket\{method="GET",route="\/api\/conformance\/small",le="\+Inf"\} [1-9]\d*$/)
      has(/^http_request_duration_seconds_count\{method="GET",route="\/api\/conformance\/small"\} [1-9]\d*$/)
      has(/^http_requests_in_flight 1$/) // this one
      has(/^http_requests_shed 0$/)
      has(/^process_resident_memory_bytes [1-9]\d+$/)
      has(/^process_uptime_seconds \d+$/)
      check(!lines.some((line) => line.includes('no-such-route')), 'a path that is no route has no series of its own')
    },
  ],
  [
    'http.overload.sheds',
    async (t) => {
      const running = send(t.base, { path: '/api/conformance/stuck' })
      await pause(200)
      const shed = await send(t.base, { path: '/api/conformance/small' })
      json(shed, 503, { error: 'The server is busy. Try again shortly.' })
      eq(shed.headers['retry-after'], '2', 'retry-after')
      eq(shed.headers['cache-control'], 'no-store', 'cache-control')
      secured(shed)
      const shedPage = await send(t.base, { path: '/', headers: NAV })
      page(shedPage, { status: 503, contentType: 'text/html; charset=utf-8', contains: ['Service unavailable'], noStore: true })
      eq(shedPage.headers['retry-after'], '2', 'retry-after')
      eq((await send(t.base, { path: '/health' })).status, 200, '/health while overloaded')
      eq((await send(t.base, { path: '/ready' })).status, 200, '/ready while overloaded')
      json(await running, 200, { ok: true })
      await pause(50)
      json(await send(t.base, { path: '/api/conformance/small' }), 200, { ok: true })
      return shedPage
    },
  ],
  [
    'http.shutdown.drains',
    async (t) => {
      const running = send(t.base, { path: '/api/conformance/stuck' })
      await pause(200)
      const exited = new Promise((resolve) => t.child.once('exit', resolve))
      t.child.kill('SIGTERM')
      await pause(200)
      const ready = await send(t.base, { path: '/ready' })
      json(ready, 503, { status: 'draining', checks: {} })
      eq(ready.headers['cache-control'], 'no-store', 'cache-control')
      eq(ready.headers.connection, 'close', 'connection')
      // Accepting has stopped, the open request hasn't.
      await pause(700)
      const refused = await send(t.base, { path: '/health' }).then(() => null, (err) => err.code)
      eq(refused, 'ECONNREFUSED', 'a new connection after the delay')
      json(await running, 200, { ok: true })
      eq(await Promise.race([exited, pause(3000).then(() => 'still running')]), 0, 'exit code')
    },
  ],
]

async function runLoadSteps(target) {
  let failed = 0
  const documents = []
  for (const [id, step] of LOAD_STEPS) {
    try {
      documents.push(await step(target))
    } catch (err) {
      failed++
      console.log(`  ✘ ${id}: ${err instanceof Failed ? err.message : err.stack}`)
    }
  }
  console.log(`${failed === 0 ? '✔' : '✘'} ${target.label}: ${LOAD_STEPS.length - failed}/${LOAD_STEPS.length} limit and shutdown cases`)
  return { failed, page: documents.find(Boolean) }
}

const base = option('--base')
if (base) {
  const { failed } = await runCases({ label: base, base })
  process.exit(failed === 0 ? 0 : 1)
}

const only = option('--only')
const backends = selectBackends(only, { module: 'http', variants: Object.keys(BACKENDS).map((name) => `${name}-pack`) })
const dir = process.env.TYLIX_HTTP_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-http-'))
const targets = []
let exitCode = 0
let traces = null
let s3 = null
// --part app or --part ssr runs one half on its own.
const part = option('--part')
try {
  console.log(`HTTP conformance (contract/http), fixture built in ${dir}`)
  if (part !== 'ssr') {
    prepare(dir)
    CASES.push(...assetCases(dir))
    targets.push(startServer('node', process.execPath, [path.join(root, 'packages', 'cli', 'src', 'index.js'), 'start'], { cwd: dir, port: await freePort() }))
    // Every other backend twice: serving the built app from disk, and from
    // the pack a release build embeds (<name>-pack).
    for (const backend of backends) {
      const fromDisk = wanted(only, backend.name)
      const fromPack = wanted(only, `${backend.name}-pack`)
      if (!fromDisk && !fromPack) continue
      const bin = backend.fixture('http')
      if (fromDisk) targets.push(startServer(backend.name, bin, ['--app', dir], { cwd: dir, port: await freePort() }))
      if (fromPack) {
        const pack = path.join(dir, `${backend.name}.pack`)
        backend.pack(dir, pack)
        targets.push(startServer(`${backend.name}-pack`, bin, ['--app', dir, '--pack', pack], { cwd: dir, port: await freePort() }))
      }
    }
    for (const t of targets) await waitUntilUp(t.base, t.child, t.label)

    const runs = []
    for (const t of targets) runs.push({ target: t, ...(await runCases(t)) })

    // Maintenance mode: one state file for every server, then the same cases.
    const { goOffline, goOnline } = await import(pathToFileURL(path.join(root, 'packages', 'core', 'src', 'http', 'maintenance.js')).href)
    const { token } = await goOffline(dir, MAINTENANCE)
    await new Promise((r) => setTimeout(r, 1200)) // servers look at the file once a second
    const maintenance = maintenanceCases(token)
    console.log('Maintenance mode')
    for (const t of targets) {
      const run = await runCases(t, maintenance)
      const r = runs.find((r) => r.target === t)
      for (const [id, response] of run.results) r.results.set(id, response)
      r.failed += run.failed
    }
    await goOnline(dir)
    for (const r of runs) if (r.failed > 0) exitCode = 1

    // Every backend against Node.
    const all = [...CASES, ...maintenance]
    const node = runs.find((r) => r.target.label === 'node')
    for (const r of runs) {
      if (r === node) continue
      let differ = 0
      for (const c of all) {
        const reference = node.results.get(c.id)
        const other = r.results.get(c.id)
        if (!reference || !other) continue
        const diffs = differences(reference, other, c.parity ?? 'full')
        if (diffs.length > 0) {
          differ++
          console.log(`  ✘ ${c.id} (${r.target.label} vs node):\n      ${diffs.join('\n      ')}`)
        }
      }
      console.log(`${differ === 0 ? '✔' : '✘'} ${r.target.label} matches node on ${all.length - differ}/${all.length} cases`)
      if (differ > 0) exitCode = 1
    }
  }

  if (part !== 'ssr') {
    console.log('Limits and shutdown')
    s3 = await fakeS3()
    Object.assign(LOAD_ENV, s3Env(s3.port))
    const limited = [startServer('node', process.execPath, [path.join(root, 'packages', 'cli', 'src', 'index.js'), 'start'], { cwd: dir, port: await freePort(), env: LOAD_ENV })]
    for (const backend of backends) {
      if (wanted(only, backend.name)) limited.push(startServer(backend.name, backend.fixture('http'), ['--app', dir], { cwd: dir, port: await freePort(), env: LOAD_ENV }))
    }
    targets.push(...limited)
    for (const t of limited) await waitUntilUp(t.base, t.child, t.label)
    const [node, ...others] = await Promise.all(limited.map(runLoadSteps))
    if (node.failed > 0) exitCode = 1
    others.forEach((other, i) => {
      if (other.failed > 0) exitCode = 1
      if (node.page && other.page && !node.page.body.equals(other.page.body)) {
        console.log(`  ✘ http.overload.sheds: ${limited[i + 1].label}'s 503 page is not node's`)
        exitCode = 1
      }
    })
  }

  // Server rendering, on its own build of the fixture.
  if (part !== 'app') {
    for (const t of targets) t.child.kill('SIGTERM')
    targets.length = 0
    const ssrDir = path.join(dir, 'ssr')
    console.log('Server rendering (ssr: true)')
    traces = await collector()
    const traced = (label) => ({ ...collectorEnv(traces.port), OTEL_SERVICE_NAME: label })
    prepareSsr(ssrDir)
    targets.push(startServer('node', process.execPath, [path.join(root, 'packages', 'cli', 'src', 'index.js'), 'start'], { cwd: ssrDir, port: await freePort(), env: traced('node') }))
    for (const backend of backends) {
      const fromDisk = wanted(only, backend.name)
      const fromPack = wanted(only, `${backend.name}-pack`)
      if (!fromDisk && !fromPack) continue
      const bin = backend.fixture('http')
      if (fromDisk) targets.push(startServer(backend.name, bin, ['--app', ssrDir], { cwd: ssrDir, port: await freePort(), env: traced(backend.name) }))
      if (fromPack) {
        const pack = path.join(ssrDir, `${backend.name}.pack`)
        backend.pack(ssrDir, pack)
        targets.push(startServer(`${backend.name}-pack`, bin, ['--app', ssrDir, '--pack', pack], { cwd: ssrDir, port: await freePort(), env: traced(`${backend.name}-pack`) }))
      }
    }
    for (const t of targets) await waitUntilUp(t.base, t.child, t.label)
    const ssrRuns = []
    for (const t of targets) {
      // The workers start with the server: the first render may still wait.
      await new Promise((r) => setTimeout(r, t.label === 'node' ? 0 : 1500))
      ssrRuns.push({ target: t, ...(await runCases(t, SSR_CASES)) })
    }
    // ssr.worker-environment: no secrets in the page render workers.
    for (const t of targets.slice(1)) {
      const problems = workerEnvironmentProblems(t.child.pid, [ENV.AUTH_SECRET])
      console.log(`${problems.length === 0 ? '✔' : '✘'} ${t.label}'s render workers have no secrets${problems.map((p) => `\n      ${p}`).join('')}`)
      if (problems.length > 0) exitCode = 1
    }
    // ssr.traced: a render and the page's API calls are part of the request.
    for (const t of targets) {
      try {
        await tracedRender(t, traces)
        console.log(`✔ ${t.label} traces a render and its loads`)
      } catch (err) {
        exitCode = 1
        console.log(`✘ ${t.label} traces a render and its loads: ${err instanceof Failed ? err.message : err.stack}`)
      }
    }
    const ssrNode = ssrRuns.find((r) => r.target.label === 'node')
    for (const r of ssrRuns) {
      if (r.failed > 0) exitCode = 1
      if (r === ssrNode) continue
      let differ = 0
      for (const c of SSR_CASES) {
        const a = ssrNode.results.get(c.id)
        const b = r.results.get(c.id)
        const found = a && b ? differences(a, b, c.parity ?? 'full') : []
        if (found.length > 0) {
          differ++
          console.log(`  ✘ ${c.id} (${r.target.label} vs node):\n      ${found.join('\n      ')}`)
        }
      }
      console.log(`${differ === 0 ? '✔' : '✘'} ${r.target.label} renders the same documents as node`)
      if (differ > 0) exitCode = 1
    }
  }
} catch (err) {
  console.error(err)
  exitCode = 1
} finally {
  for (const t of targets) t.child.kill('SIGTERM')
  traces?.close()
  s3?.close()
  if (flag('--keep') || process.env.TYLIX_HTTP_DIR) console.log(`Kept ${dir}`)
  else fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(exitCode)
