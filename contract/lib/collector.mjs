// A fake OpenTelemetry collector that keeps every span it is sent, with its
// attributes as an object and its service's name. collectorEnv() sends a
// server's spans here.
import http from 'node:http'

export const collectorEnv = (port) => ({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}/`, OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=a%20key', OTEL_BSP_SCHEDULE_DELAY: '250' })

export function collector() {
  const spans = []
  const plain = (attributes) => Object.fromEntries((attributes ?? []).map(({ key, value }) => [key, value.intValue !== undefined ? Number(value.intValue) : Object.values(value)[0]]))
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/v1/traces' && req.headers['x-api-key'] === 'a key' && req.headers['content-type'] === 'application/json') {
        for (const { resource, scopeSpans } of JSON.parse(Buffer.concat(chunks).toString('utf8')).resourceSpans) {
          const service = plain(resource.attributes)['service.name']
          for (const span of scopeSpans.flatMap((s) => s.spans)) spans.push({ ...span, attributes: plain(span.attributes), service })
        }
      }
      res.setHeader('Content-Type', 'application/json')
      res.end('{}')
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, spans, close: () => server.close() })))
}
