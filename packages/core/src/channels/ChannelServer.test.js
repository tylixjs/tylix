import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocket } from 'ws'
import { ChannelServer, maxPayloadFromEnv } from './ChannelServer.js'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(check, ms = 3000) {
  for (let waited = 0; waited < ms && !check(); waited += 10) await wait(10)
}

async function serve(server) {
  const wss = server.listen(0)
  await new Promise((r) => wss.once('listening', r))
  return { port: wss.address().port, close: () => new Promise((r) => wss.close(r)) }
}

function connect(port, path, headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers })
  ws.messages = []
  ws.closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })))
  ws.on('message', (raw) => ws.messages.push(JSON.parse(raw.toString())))
  ws.on('error', () => {})
  return ws
}

test('authorize() decides who joins; handlers see the request', async () => {
  const joined = []
  const server = new ChannelServer().channel('team', {
    authorize: async (req) => req.headers.cookie === 'session=ok',
    onConnect: (ws, req) => joined.push(ws.request === req && req.url),
    onMessage: (ws, data) => server.broadcast('team', data),
  })
  const { port, close } = await serve(server)
  try {
    const refused = connect(port, '/team', { cookie: 'session=bad' })
    assert.deepEqual(await refused.closed, { code: 1008, reason: 'Not allowed' })
    assert.equal(server.count('team'), 0)

    const member = connect(port, '/team?room=1', { cookie: 'session=ok' })
    await new Promise((r) => member.once('open', r))
    await until(() => server.count('team') === 1)
    member.send(JSON.stringify({ text: 'hi' }))
    await until(() => member.messages.length === 1)
    assert.deepEqual(member.messages, [{ text: 'hi' }])
    assert.deepEqual(joined, ['/team?room=1'])
    member.close()
  } finally {
    await close()
  }
})

test('a message over maxPayload closes the connection with 1009', async () => {
  const server = new ChannelServer({ maxPayload: 1024 }).channel('chat', {})
  const { port, close } = await serve(server)
  try {
    const ws = connect(port, '/chat')
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ text: 'x'.repeat(2000) }))
    assert.equal((await ws.closed).code, 1009)
    await until(() => server.count('chat') === 0)
    assert.equal(server.count('chat'), 0)
  } finally {
    await close()
  }
})

test('a connection that stops answering pings is dropped', async () => {
  const server = new ChannelServer({ heartbeatMs: 50 }).channel('chat', {})
  const { port, close } = await serve(server)
  try {
    const ws = connect(port, '/chat')
    await new Promise((r) => ws.once('open', r))
    await until(() => server.count('chat') === 1)
    // Still answering: kept across several pings.
    await wait(200)
    assert.equal(server.count('chat'), 1)
    // Stop answering (as a sleeping laptop would): no more pongs.
    ws.pong = () => {}
    ws._receiver.removeAllListeners('ping')
    await until(() => server.count('chat') === 0)
    assert.equal(server.count('chat'), 0)
  } finally {
    await close()
  }
})

test('a client too far behind misses messages; the others still get them', () => {
  const server = new ChannelServer({ maxBuffered: 100 }).channel('chat', {})
  const got = { slow: [], fast: [] }
  const client = (name, bufferedAmount) => ({ OPEN: 1, readyState: 1, bufferedAmount, send: (t) => got[name].push(t) })
  server.channels.get('chat').clients.add(client('slow', 5000)).add(client('fast', 0))
  server.deliver('chat', { n: 1 })
  assert.deepEqual(got, { slow: [], fast: ['{"n":1}'] })
})

test('CHANNELS_MAX_PAYLOAD sets the limit', () => {
  assert.equal(maxPayloadFromEnv({}), 64 * 1024)
  assert.equal(maxPayloadFromEnv({ CHANNELS_MAX_PAYLOAD: '1048576' }), 1048576)
  assert.throws(() => maxPayloadFromEnv({ CHANNELS_MAX_PAYLOAD: 'lots' }), /CHANNELS_MAX_PAYLOAD must be a whole number/)
})
