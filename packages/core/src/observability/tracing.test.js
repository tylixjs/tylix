import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { configureTracing, flushTraces, recordQuery, startSpan, trace, traceparent, tracingEnabled, tracingFromEnv, withSpan } from './tracing.js'

test('the OTEL_* settings', () => {
  assert.equal(tracingFromEnv({}), null)
  assert.equal(tracingFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318', OTEL_SDK_DISABLED: 'true' }), null)
  assert.deepEqual(tracingFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318/', OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=a%20b, x=1', APP_NAME: 'Shop', OTEL_TRACES_SAMPLER_ARG: '0.25' }), {
    url: 'http://c:4318/v1/traces',
    headers: { 'x-api-key': 'a b', x: '1' },
    service: 'Shop',
    ratio: 0.25,
    everyMs: 5000,
  })
  assert.throws(() => tracingFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'localhost:4318' }), /must be an http:\/\/ or https:\/\/ URL/)
  assert.throws(() => tracingFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c', OTEL_TRACES_SAMPLER_ARG: '2' }), /a number from 0 to 1/)
})

test('spans nest, carry the caller\'s trace and are sent', async () => {
  // Off: the work runs, and nothing else happens.
  assert.equal(tracingEnabled(), false)
  assert.equal(await trace('off', () => traceparent() ?? 'none'), 'none')

  const spans = []
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    spans.push(...JSON.parse(body).resourceSpans[0].scopeSpans[0].spans)
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  configureTracing({ url: `http://127.0.0.1:${server.address().port}/v1/traces`, service: 't' })
  try {
    const caller = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7'
    const outer = startSpan('outer', { parent: `${caller}-01` })
    await withSpan(outer, async () => {
      recordQuery({ driver: 'postgres', sql: 'select * from t where id = ?', durationMs: 2 })
      await assert.rejects(trace('fails', async () => { throw new Error('boom') }), /boom/)
    })
    outer.end()
    outer.end()
    recordQuery({ driver: 'postgres', sql: 'DELETE FROM t', durationMs: 1 })
    startSpan('ignored', { parent: `${caller}-00` }).end()
    for (const bad of ['', `${caller}`, `ff${caller.slice(2)}-01`, `${caller.toUpperCase()}-01`, `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`]) {
      assert.equal(startSpan('x', { parent: bad }).parentSpanId, undefined, bad)
    }
    await flushTraces()
    assert.deepEqual(spans.map((s) => s.name), ['SELECT', 'fails', 'outer'])
    const [select, fails, sent] = spans
    assert.equal(sent.traceId, '4bf92f3577b34da6a3ce929d0e0e4736')
    assert.equal(sent.parentSpanId, '00f067aa0ba902b7')
    assert.equal(select.parentSpanId, sent.spanId)
    assert.deepEqual(fails.status, { code: 2, message: 'boom' })
    assert.ok(BigInt(select.endTimeUnixNano) - BigInt(select.startTimeUnixNano) >= 1_900_000n)
  } finally {
    configureTracing(null)
    server.closeAllConnections()
    server.close()
  }
})
