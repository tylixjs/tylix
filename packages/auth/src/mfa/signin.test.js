import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Authenticator } from '../../../../contract/auth/authenticator.mjs'
import { startProvider } from '../../../../contract/auth/provider.mjs'
import { createActivity, createAuth, createMagicLinks, createMemoryCounterStore, createOAuth, createPasskeys, formPostRedirect, memoryAdapter, oidc } from '../web.js'
import { createPasskey, usePasskey } from '../client/passkeys.js'
import { createAuthClient } from '../client/client.js'

const auth = createAuth({ secret: 'test-secret-that-is-long-enough-0123456789', adapter: memoryAdapter() })
const ann = { id: 7, name: 'Ann', email: 'ann@example.com' }
const request = (cookies = [], headers = {}) =>
  new Request('http://app.test/', { headers: { cookie: cookies.map((c) => c.split(';')[0]).join('; '), ...headers } })

function passkeys(options = {}) {
  return createPasskeys({ sealer: auth.sealer, store: createMemoryCounterStore(), rpId: 'app.test', origins: ['http://app.test'], ...options })
}

async function registered(device, server = passkeys()) {
  const { options, cookies } = await server.startRegistration(request(), ann)
  const result = await server.finishRegistration(request(cookies), ann, device.create(options))
  assert.equal(result.ok, true, result.error)
  return { server, credential: result.credential }
}

for (const alg of ['ES256', 'RS256']) {
  test(`a passkey (${alg}) is added and signs in, once per challenge`, async () => {
    const device = new Authenticator({ origin: 'http://app.test', alg, counts: true })
    const { server, credential } = await registered(device)
    const find = async (id) => (id === credential.id ? credential : null)
    const { options, cookies } = await server.startLogin(request())
    const answer = device.get(options)
    const first = await server.finishLogin(request(cookies), answer, find)
    assert.deepEqual([first.ok, first.credential, first.signCount], [true, credential, 2])
    assert.match(first.cookies[0], /^auth\.passkey=; Max-Age=0/)
    assert.equal((await server.finishLogin(request(cookies), answer, find)).error, 'expired')
  })
}

test('a passkey login is refused for another site, another challenge, or a copied key', async () => {
  const device = new Authenticator({ origin: 'http://app.test', counts: true })
  const { server, credential } = await registered(device)
  const attempt = async (change = {}, stored = credential) => {
    const { options, cookies } = await server.startLogin(request())
    device.origin = change.origin ?? 'http://app.test'
    device.verified = change.verified ?? true
    const answer = device.get({ ...options, ...change.options })
    return (await server.finishLogin(request(cookies), answer, async () => stored)).error
  }
  assert.equal(await attempt({ origin: 'https://evil.test' }), 'origin_mismatch')
  assert.equal(await attempt({ options: { rpId: 'evil.test' } }), 'rp_mismatch')
  assert.equal(await attempt({ options: { challenge: 'AAAA' } }), 'challenge_mismatch')
  assert.equal(await attempt({ verified: false }), 'user_not_verified')
  assert.equal(await attempt({}, { ...credential, signCount: 1000 }), 'counter')
  assert.equal(await attempt({}, null), 'unknown_credential')
})

test("a challenge belongs to one user and one purpose, and garbage isn't an error", async () => {
  const device = new Authenticator({ origin: 'http://app.test' })
  const server = passkeys()
  const { options, cookies } = await server.startRegistration(request(), ann)
  const made = device.create(options)
  assert.equal((await server.finishRegistration(request(cookies), { id: 8 }, made)).error, 'expired')
  assert.equal((await server.finishLogin(request(cookies), made, async () => null)).error, 'expired')
  for (const answer of [null, 5, {}, { type: 'public-key', id: 'x', response: {} }, { ...made, response: { ...made.response, attestationObject: 'AAAA' } }]) {
    const again = await server.startRegistration(request(), ann)
    assert.equal((await server.finishRegistration(request(again.cookies), ann, answer)).ok, false)
  }
})

// What a browser gives: ArrayBuffers instead of base64url text.
function browserOf(device) {
  const text = (buffer) => Buffer.from(buffer).toString('base64url')
  const buffer = (value) => new Uint8Array(Buffer.from(value, 'base64url')).buffer
  const buffers = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' ? buffer(v) : v]))
  return {
    async create({ publicKey: o }) {
      const made = device.create({ ...o, challenge: text(o.challenge), user: { ...o.user, id: text(o.user.id) } })
      return { id: made.id, type: made.type, response: { ...buffers(made.response), getTransports: () => made.response.transports } }
    },
    async get({ publicKey: o }) {
      const answer = device.get({ ...o, challenge: text(o.challenge) })
      return { id: answer.id, type: answer.type, response: buffers(answer.response) }
    },
  }
}

test('the browser helpers speak what the server expects', async () => {
  const credentials = browserOf(new Authenticator({ origin: 'http://app.test' }))
  const server = passkeys()
  const creation = await server.startRegistration(request(), ann, { exclude: [{ id: 'AAAA', transports: ['usb'] }] })
  const made = await server.finishRegistration(request(creation.cookies), ann, await createPasskey(creation.options, credentials))
  assert.equal(made.ok, true, made.error)
  assert.deepEqual(made.credential.transports, ['hybrid', 'internal'])
  const login = await server.startLogin(request())
  const entered = await server.finishLogin(request(login.cookies), await usePasskey(login.options, credentials), async () => made.credential)
  assert.equal(entered.ok, true, entered.error)
})

test("the auth client: a refusal throws the server's message, without a refresh", async () => {
  const calls = []
  const client = createAuthClient({
    fetch: async (url, init) => {
      calls.push([init?.method ?? 'GET', url, init?.body])
      if (url.endsWith('/magic-link')) return Response.json({ errors: { email: ['Enter a valid email address.'] } }, { status: 422 })
      return Response.json({ error: 'Too many requests.' }, { status: 401 })
    },
  })
  await assert.rejects(client.sendSignInLink('x', { returnTo: '/a' }), { message: 'Enter a valid email address.', status: 422 })
  await assert.rejects(client.signInWithPasskey(), { message: 'Too many requests.', status: 401 })
  assert.deepEqual(calls, [
    ['POST', '/api/auth/magic-link', '{"email":"x","returnTo":"/a"}'],
    ['POST', '/api/auth/passkey/options', '{}'],
  ])
  client.close()
})

test('a sign-in link works once, for its address, and only returns to this site', async () => {
  const links = createMagicLinks({ tokens: auth.tokens, store: createMemoryCounterStore() })
  const token = await links.issue(ann, { returnTo: 'https://evil.test/' })
  const link = await links.read(token)
  assert.deepEqual([link.userId, link.returnTo], [7, '/'])
  assert.equal(await link.matches({ email: 'ANN@example.com ' }), true)
  assert.equal(await link.matches({ email: 'new@example.com' }), false)
  const uses = await Promise.all([links.use(token), links.use(token)])
  assert.deepEqual(uses.sort(), [false, true])
  assert.equal(await links.read(token), null)
  assert.equal(await links.read(await auth.tokens.sign({ uid: 7 }, { type: 'email-verify', expiresIn: '1h' })), null)
  for (const bad of [undefined, '', 'x', 'a'.repeat(5000)]) assert.equal(await links.read(bad), null)
})

// The little of a model that createActivity uses.
function eventModel() {
  const rows = []
  const query = (filters = []) => ({
    where: (key, value) => query([...filters, (r) => r[key] === value]),
    orderBy: () => query(filters),
    limit: () => query(filters),
    get: async () => rows.filter((r) => filters.every((f) => f(r))).reverse(),
    delete: async () => 0,
  })
  return { rows, create: async (row) => rows.push({ ...row, created_at: '2026-12-22T10:00:00.000Z' }), query: () => query() }
}

test('activity: a new browser is told apart by its cookie, or its address and name', async () => {
  const seen = []
  const activity = createActivity({ model: eventModel(), onEvent: (e) => seen.push(e.type) })
  const from = (agent, cookies = []) => request(cookies, { 'user-agent': agent })
  const first = await activity.signedIn(from('Laptop'), 7, 'password')
  assert.equal(first.newDevice, false, 'the first sign-in of an account')
  assert.equal((await activity.signedIn(from('Laptop'), 7, 'password')).newDevice, false, 'the same browser without cookies')
  assert.equal((await activity.signedIn(from('Laptop 2', first.cookies), 7, 'password')).newDevice, false, 'the same browser, updated')
  assert.equal((await activity.signedIn(from('Phone'), 7, 'passkey')).newDevice, true)
  assert.equal((await activity.signedIn(from('Phone'), 8, 'passkey')).newDevice, false, 'another account')
  const list = await activity.list(7)
  assert.deepEqual([list.length, list[0].method, list[0].userAgent], [4, 'passkey', 'Phone'])
  assert.equal(seen.length, 5)
})

test('activity: a missing table never breaks a sign-in', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const fail = () => {
    throw new Error('no such table: auth_events')
  }
  const activity = createActivity({ model: { create: fail, query: fail } })
  const { newDevice, cookies } = await activity.signedIn(request(), 7, 'password')
  assert.deepEqual([newDevice, cookies.length], [false, 1])
  assert.deepEqual(await activity.list(7), [])
  assert.equal(warn.mock.callCount(), 1)
  assert.match(warn.mock.calls[0].arguments[0], /tylix migrate/)
})

test('oidc: endpoints from the issuer, a checked ID token, trustEmail', async () => {
  const server = await startProvider({ clientId: 'app', clientSecret: 's:/' })
  try {
    const oauth = createOAuth({ sealer: auth.sealer })
    const enter = async (claims, { options = {}, extra } = {}) => {
      const provider = oidc({ issuer: server.issuer, clientId: 'app', clientSecret: 's:/', redirectUri: 'http://app.test/cb', ...options })
      const { url, cookies } = await oauth.start(provider, request())
      const back = new Request(`http://app.test/cb?${server.answer(url, claims, extra)}`, { headers: { cookie: cookies[0].split(';')[0] } })
      return (await oauth.callback(provider, back)).profile
    }
    const plain = await enter({ sub: 'u1', email: 'a@x.test', email_verified: true, name: 'A' })
    assert.deepEqual([plain.provider, plain.id, plain.email, plain.emailVerified, plain.name], ['oidc', 'u1', 'a@x.test', true, 'A'])
    assert.equal((await enter({ sub: 'u1', email: 'a@x.test' })).emailVerified, false)
    assert.equal((await enter({ sub: 'u1', email: 'a@x.test' }, { options: { trustEmail: true } })).emailVerified, true)
    assert.equal((await enter({ sub: 'u1', email: 'a@x.test', email_verified: false }, { options: { trustEmail: true } })).emailVerified, false)
    await assert.rejects(enter({ sub: 'u1', nonce: 'x' }), { code: 'invalid_id_token' })
    await assert.rejects(enter({ sub: 'u1' }, { extra: { forged: true } }), { code: 'invalid_id_token' })
  } finally {
    await server.close()
  }
  assert.throws(() => oidc({ issuer: 'http://login.example.com', clientId: 'a', redirectUri: 'b' }), /https/)
})

test("Apple's form goes on as a GET with nothing but its answer", () => {
  assert.equal(formPostRedirect('/cb', 'state=a%2Bb&code=x&user=%7B%7D'), '/cb?code=x&state=a%2Bb')
  assert.equal(formPostRedirect('/cb', undefined), '/cb?')
})
