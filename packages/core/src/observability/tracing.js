// Tracing: which requests, jobs, renders and statements belong together and
// how long each took, sent to an OpenTelemetry collector (Jaeger, Tempo,
// Honeycomb, Datadog, ...) over OTLP/HTTP as JSON. The Rust and Go backends
// send the same spans (tylix_core::trace, go.tylix.dev/trace).
//
//   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318   turns it on
//   OTEL_EXPORTER_OTLP_HEADERS=x-api-key=...            sent with each export
//   OTEL_SERVICE_NAME=shop                              default APP_NAME
//   OTEL_TRACES_SAMPLER_ARG=0.1                         one trace in ten
//   OTEL_BSP_SCHEDULE_DELAY=5000                        ms between exports
//
// Off, nothing is recorded and nothing is sent.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { logger } from './logger.js'

const FLUSH_MS = 5000
const BATCH = 512
const QUEUE_MAX = 4096
const EXPORT_TIMEOUT_MS = 10_000
const TRACEPARENT = /^(?!ff)[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:$|-)/

export const SPAN_KIND = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 }

const current = new AsyncLocalStorage()
let exporter = null

function parseHeaders(text) {
  const headers = {}
  for (const part of String(text ?? '').split(',')) {
    const at = part.indexOf('=')
    if (at < 1) continue
    const value = part.slice(at + 1).trim()
    try {
      headers[part.slice(0, at).trim()] = decodeURIComponent(value)
    } catch {
      headers[part.slice(0, at).trim()] = value
    }
  }
  return headers
}

/** The OTEL_* settings, or null when tracing is off. Throws on a bad one. */
export function tracingFromEnv(env = process.env) {
  if (String(env.OTEL_SDK_DISABLED).toLowerCase() === 'true') return null
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
  const url = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || (base ? `${base.replace(/\/+$/, '')}/v1/traces` : '')
  if (!url) return null
  if (!/^https?:\/\/[^/]/.test(url)) throw new Error(`OTEL_EXPORTER_OTLP_ENDPOINT must be an http:// or https:// URL, got ${JSON.stringify(url)}.`)
  const raw = env.OTEL_TRACES_SAMPLER_ARG?.trim()
  const ratio = raw ? Number(raw) : 1
  if (!(ratio >= 0 && ratio <= 1)) throw new Error(`OTEL_TRACES_SAMPLER_ARG must be a number from 0 to 1, got ${JSON.stringify(raw)}.`)
  return {
    url,
    headers: parseHeaders(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS || env.OTEL_EXPORTER_OTLP_HEADERS),
    service: env.OTEL_SERVICE_NAME?.trim() || env.APP_NAME?.trim() || 'tylix-app',
    ratio,
    everyMs: Number(env.OTEL_BSP_SCHEDULE_DELAY) || FLUSH_MS,
  }
}

const attribute = ([key, value]) => ({
  key,
  value: typeof value === 'number' && Number.isInteger(value) ? { intValue: String(value) } : typeof value === 'number' ? { doubleValue: value } : typeof value === 'boolean' ? { boolValue: value } : { stringValue: String(value) },
})
const attributes = (values) => Object.entries(values).filter(([, value]) => value !== undefined && value !== null).map(attribute)
const nanos = (ms) => String(BigInt(Math.round(ms * 1000)) * 1000n)

function createExporter({ url, headers = {}, service, ratio = 1, everyMs = FLUSH_MS }) {
  let queue = []
  let dropped = 0
  let failing = false
  let sending = Promise.resolve()

  async function send(spans) {
    const body = JSON.stringify({
      resourceSpans: [{ resource: { attributes: attributes({ 'service.name': service, 'telemetry.sdk.language': 'nodejs', 'process.pid': process.pid }) }, scopeSpans: [{ scope: { name: 'tylix' }, spans }] }],
    })
    try {
      const res = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS) })
      await res.arrayBuffer()
      if (!res.ok) throw new Error(`it answered ${res.status}`)
      failing = false
    } catch (err) {
      // Said once, not every five seconds.
      if (!failing) logger.warn(`Traces can't be sent to ${new URL(url).origin}: ${err.cause?.message || err.message}`)
      failing = true
    }
  }
  function flush() {
    const spans = queue
    queue = []
    if (dropped) logger.warn(`${dropped} trace span(s) dropped: more came in than could be sent.`)
    dropped = 0
    for (let i = 0; i < spans.length; i += BATCH) {
      const batch = spans.slice(i, i + BATCH)
      sending = sending.then(() => send(batch))
    }
    return sending
  }
  const timer = setInterval(flush, everyMs)
  timer.unref()
  return {
    ratio,
    add(span) {
      if (queue.length >= QUEUE_MAX) dropped++
      else if (queue.push(span) === BATCH) setImmediate(flush)
    },
    flush,
    stop() {
      clearInterval(timer)
      return flush()
    },
  }
}

/** Starts sending traces with these settings (tracingFromEnv()); null stops it. */
export function configureTracing(settings) {
  exporter?.stop()
  exporter = settings ? createExporter(settings) : null
}

export function tracingEnabled() {
  return exporter !== null
}

/** Sends what is waiting: before the process exits. */
export async function flushTraces() {
  await exporter?.flush()
}

function parseTraceparent(header) {
  const match = TRACEPARENT.exec(typeof header === 'string' ? header : '')
  if (!match || /^0+$/.test(match[1]) || /^0+$/.test(match[2])) return null
  return { traceId: match[1], spanId: match[2], sampled: (parseInt(match[3], 16) & 1) === 1 }
}

class Span {
  constructor(name, { kind = SPAN_KIND.internal, attributes: values = {}, parent = null, startTime } = {}) {
    this.name = name
    this.kind = kind
    this.attributes = values
    this.traceId = parent?.traceId ?? randomBytes(16).toString('hex')
    this.spanId = randomBytes(8).toString('hex')
    this.parentSpanId = parent?.spanId
    this.sampled = parent ? parent.sampled : Math.random() < exporter.ratio
    this.startTime = startTime ?? performance.timeOrigin + performance.now()
    this.error = null
    this.ended = false
  }
  get traceparent() {
    return `00-${this.traceId}-${this.spanId}-${this.sampled ? '01' : '00'}`
  }
  end() {
    if (this.ended) return
    this.ended = true
    if (!this.sampled || !exporter) return
    exporter.add({
      traceId: this.traceId,
      spanId: this.spanId,
      ...(this.parentSpanId ? { parentSpanId: this.parentSpanId } : {}),
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: nanos(this.startTime),
      endTimeUnixNano: nanos(performance.timeOrigin + performance.now()),
      attributes: attributes(this.attributes),
      ...(this.error ? { status: { code: 2, message: this.error } } : {}),
    })
  }
}

/**
 * A span, or null when tracing is off. Its parent is `parent` (a traceparent
 * header), else the span the current code runs in. end() it.
 */
export function startSpan(name, { parent, ...options } = {}) {
  if (!exporter) return null
  return new Span(name, { ...options, parent: parseTraceparent(parent) ?? current.getStore() ?? null })
}

/** Runs fn inside the span, so that spans started below it belong to it. */
export function withSpan(span, fn, ...args) {
  return span ? current.run(span, fn, ...args) : fn(...args)
}

/**
 * Times fn as a span of the current trace:
 *
 *   const rates = await trace('fetch rates', () => fetchRates(), { currency })
 */
export async function trace(name, fn, values = {}, options = {}) {
  const span = startSpan(name, { ...options, attributes: values })
  if (!span) return fn()
  try {
    return await current.run(span, fn)
  } catch (err) {
    span.error = String(err?.message ?? err)
    throw err
  } finally {
    span.end()
  }
}

export function currentSpan() {
  return current.getStore() ?? null
}

/** The current span as a `traceparent` header, for calls to other services. */
export function traceparent() {
  return current.getStore()?.traceparent ?? null
}

const SYSTEMS = { postgres: 'postgresql', cockroach: 'cockroachdb' }

/** A statement that just ran, as a span. Only inside a trace: a worker's polling isn't one. */
export function recordQuery({ driver, sql, durationMs, error }) {
  const parent = current.getStore()
  if (!exporter || !parent?.sampled) return
  const now = performance.timeOrigin + performance.now()
  const text = String(sql).trim()
  const span = new Span(/^\w+/.exec(text)?.[0].toUpperCase() ?? 'QUERY', {
    kind: SPAN_KIND.client,
    parent,
    startTime: now - durationMs,
    // The statement with its placeholders; its values stay out.
    attributes: { 'db.system.name': SYSTEMS[driver] ?? driver, 'db.query.text': text.length > 2000 ? `${text.slice(0, 2000)}…` : text },
  })
  if (error) span.error = String(error.message ?? error)
  span.end()
}
