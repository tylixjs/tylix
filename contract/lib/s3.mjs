// A fake S3 with one bucket in the path (as MinIO). It keeps what it is
// sent, and refuses a request whose Signature Version 4 or payload hash it
// doesn't get to itself. The first PUT of a key with "retry" in it is a 503.
import crypto from 'node:crypto'
import http from 'node:http'

const KEY = 'conformance-key'
const SECRET = 'conformance/secret+key'
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest()
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')

export const s3Env = (port) => ({ S3_BUCKET: 'files', S3_REGION: 'eu-west-1', S3_ENDPOINT: `http://127.0.0.1:${port}`, S3_ACCESS_KEY_ID: KEY, S3_SECRET_ACCESS_KEY: SECRET, S3_SESSION_TOKEN: 'conformance-token' })

function signature(date, region, amzDate, canonical) {
  const key = ['aws4_request', 's3', region].reduceRight((k, part) => hmac(k, part), hmac(`AWS4${SECRET}`, date))
  return hmac(key, `AWS4-HMAC-SHA256\n${amzDate}\n${date}/${region}/s3/aws4_request\n${sha256(canonical)}`).toString('hex')
}

function problem(req, body) {
  const url = new URL(req.url, 'http://x')
  const named = (names) => names.split(';').map((n) => `${n}:${req.headers[n]}\n`).join('')
  if (url.searchParams.has('X-Amz-Signature')) {
    const sent = url.searchParams.get('X-Amz-Signature')
    const query = url.search.slice(1).replace(/&X-Amz-Signature=[^&]*$/, '')
    const amzDate = url.searchParams.get('X-Amz-Date')
    const [id, date, region] = url.searchParams.get('X-Amz-Credential').split('/')
    if (id !== KEY || url.searchParams.get('X-Amz-Security-Token') !== 'conformance-token') return 'InvalidAccessKeyId'
    const names = url.searchParams.get('X-Amz-SignedHeaders')
    return signature(date, region, amzDate, [req.method, url.pathname, query, named(names), names, 'UNSIGNED-PAYLOAD'].join('\n')) === sent ? null : 'SignatureDoesNotMatch'
  }
  const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')
  if (!auth) return 'AccessDenied'
  const [, id, date, region, names, sent] = auth
  if (id !== KEY || region !== 'eu-west-1') return 'InvalidAccessKeyId'
  const payload = req.headers['x-amz-content-sha256']
  if (payload !== sha256(body)) return 'XAmzContentSHA256Mismatch'
  for (const need of ['host', 'x-amz-content-sha256', 'x-amz-date', 'x-amz-security-token', ...(req.method === 'PUT' ? ['content-type'] : [])]) {
    if (!names.split(';').includes(need)) return `Unsigned ${need}`
  }
  return signature(date, region, req.headers['x-amz-date'], [req.method, url.pathname, '', named(names), names, payload].join('\n')) === sent ? null : 'SignatureDoesNotMatch'
}

export function fakeS3() {
  const objects = new Map() // "/files/key" -> { type, body }
  const requests = [] // "PUT /files/key 200"
  const failed = new Set()
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const at = req.url.split('?')[0]
      const answer = (status, text = '') => {
        requests.push(`${req.method} ${at} ${status}`)
        res.statusCode = status
        res.end(text)
      }
      const refused = problem(req, body)
      if (refused) return answer(403, `<Error><Code>${refused}</Code><Message>No.</Message></Error>`)
      if (req.method === 'PUT') {
        if (at.includes('retry') && !failed.has(at)) return failed.add(at), answer(503)
        objects.set(at, { type: req.headers['content-type'], body })
        return answer(200)
      }
      if (req.method === 'DELETE') return answer(objects.delete(at) ? 204 : 404)
      const found = objects.get(at)
      return found ? answer(200, found.body) : answer(404)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, objects, requests, close: () => server.close() })))
}
