// An OpenID Connect provider on 127.0.0.1 for the contract: discovery, keys,
// token and userinfo. Nobody signs in to it; `answer(location, claims)` is
// the consent page: it takes the URL a server sent the browser to and gives
// the callback's query back.
import crypto from 'node:crypto'
import http from 'node:http'

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url')

export async function startProvider({ clientId, clientSecret }) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  const codes = new Map()
  const people = new Map()
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const url = new URL(req.url, issuer)
    if (url.pathname === '/.well-known/openid-configuration') {
      return send(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/keys`,
        userinfo_endpoint: `${issuer}/userinfo`,
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
      })
    }
    if (url.pathname === '/keys') return send(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] })
    if (url.pathname === '/userinfo') {
      const person = people.get((req.headers.authorization ?? '').replace(/^Bearer /, ''))
      return person ? send(200, person) : send(401, { error: 'invalid_token' })
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let text = ''
      for await (const chunk of req) text += chunk
      const form = new URLSearchParams(text)
      const entry = codes.get(form.get('code'))
      codes.delete(form.get('code'))
      const basic = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`
      const challenge = crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
      if (req.headers.authorization !== basic) return send(401, { error: 'invalid_client' })
      if (!entry || entry.challenge !== challenge || entry.redirectUri !== form.get('redirect_uri')) return send(400, { error: 'invalid_grant' })
      const now = Math.floor(Date.now() / 1000)
      const claims = { iss: issuer, aud: clientId, iat: now, exp: now + 300, nonce: entry.nonce, ...entry.claims }
      const signed = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`
      const signature = crypto.sign('sha256', Buffer.from(signed), entry.forged ? stranger : privateKey).toString('base64url')
      const accessToken = crypto.randomBytes(16).toString('hex')
      people.set(accessToken, { sub: entry.claims.sub, ...entry.userinfo })
      return send(200, { access_token: accessToken, token_type: 'Bearer', id_token: `${signed}.${signature}` })
    }
    send(404, { error: 'not_found' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const issuer = `http://127.0.0.1:${server.address().port}`
  return {
    issuer,
    answer(location, claims, { userinfo = {}, forged = false } = {}) {
      const asked = new URL(location).searchParams
      const code = crypto.randomBytes(16).toString('hex')
      codes.set(code, { claims, userinfo, forged, nonce: asked.get('nonce'), challenge: asked.get('code_challenge'), redirectUri: asked.get('redirect_uri') })
      return `code=${code}&state=${encodeURIComponent(asked.get('state'))}`
    },
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))),
  }
}
