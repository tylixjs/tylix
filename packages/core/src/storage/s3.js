// S3 and what speaks its protocol (R2, MinIO, Spaces, ...), signed with
// Signature Version 4: https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-authenticating-requests.html
import crypto from 'node:crypto'

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest()
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')

// RFC 3986: everything but letters, digits and -._~ is escaped.
const escape = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
export const escapePath = (path) => path.split('/').map(escape).join('/')
const timestamp = (now) => now.toISOString().replace(/[:-]|\.\d{3}/g, '')

function sign({ method, path, query, headers, payload, region, secretAccessKey, amzDate }) {
  const names = Object.keys(headers).sort()
  const canonical = [method, path, query, names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), payload].join('\n')
  const date = amzDate.slice(0, 8)
  const scope = `${date}/${region}/s3/aws4_request`
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), 's3'), 'aws4_request')
  const signature = hmac(key, ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')).toString('hex')
  return { signature, signed: names.join(';') }
}

export function s3Target({ bucket, region, endpoint, pathStyle }, key) {
  const base = new URL(endpoint || `https://s3.${region}.amazonaws.com`)
  const host = pathStyle ? base.host : `${bucket}.${base.host}`
  const path = `${base.pathname.replace(/\/$/, '')}${pathStyle ? `/${escape(bucket)}` : ''}/${escapePath(key)}`
  return { origin: `${base.protocol}//${host}`, host, path }
}

// The headers of a signed request.
export function s3Headers(config, { method, key, type, sha256: payload, now = new Date() }) {
  const { host, path } = s3Target(config, key)
  const amzDate = timestamp(now)
  const headers = {
    ...(type ? { 'content-type': type } : {}),
    host,
    'x-amz-content-sha256': payload,
    'x-amz-date': amzDate,
    ...(config.sessionToken ? { 'x-amz-security-token': config.sessionToken } : {}),
  }
  const { signature, signed } = sign({ method, path, query: '', headers, payload, region: config.region, secretAccessKey: config.secretAccessKey, amzDate })
  const { host: _host, ...sent } = headers
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${amzDate.slice(0, 8)}/${config.region}/s3/aws4_request, SignedHeaders=${signed}, Signature=${signature}`,
  }
}

// A link that works for `seconds`.
export function s3SignedUrl(config, key, seconds, now = new Date()) {
  const { origin, host, path } = s3Target(config, key)
  const amzDate = timestamp(now)
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${config.accessKeyId}/${amzDate.slice(0, 8)}/${config.region}/s3/aws4_request`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(seconds),
    ...(config.sessionToken ? { 'X-Amz-Security-Token': config.sessionToken } : {}),
    'X-Amz-SignedHeaders': 'host',
  }
  const query = Object.keys(params).sort().map((name) => `${escape(name)}=${escape(params[name])}`).join('&')
  const { signature } = sign({ method: 'GET', path, query, headers: { host }, payload: 'UNSIGNED-PAYLOAD', region: config.region, secretAccessKey: config.secretAccessKey, amzDate })
  return `${origin}${path}?${query}&X-Amz-Signature=${signature}`
}
