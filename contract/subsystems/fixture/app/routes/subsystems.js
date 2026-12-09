import { Mail } from '@tylix/mail'
import { broadcast, cache, dispatch, getStore } from '@tylix/core'
import { loadConfig } from '@tylix/shared'

// The routes the subsystems conformance module calls. The Rust app
// registers the same ones (crates/tylix/examples/subsystems_conformance.rs),
// and so does Go (go/internal/cmd/subsystems-conformance).
const config = await loadConfig(process.cwd())

export async function routes(router) {
  router.post('/api/cache/set', async (req, res) => {
    await cache.set(req.body.name, req.body.value, req.body.ttl ?? null)
    res.json({ ok: true })
  })
  router.post('/api/cache/get', async (req, res) => res.json({ value: await cache.get(req.body.name), has: await cache.has(req.body.name) }))
  router.post('/api/cache/forget', async (req, res) => res.json({ ok: await cache.forget(req.body.name) }))
  router.post('/api/cache/clear', async (req, res) => res.json({ cleared: await cache.clear(req.body.prefix ?? '') }))
  router.post('/api/cache/remember', async (req, res) => {
    const value = await cache.remember(req.body.name, req.body.ttl ?? null, async () => ({ computedBy: 'node', at: req.body.at }))
    res.json({ value })
  })
  router.post('/api/store/increment', async (req, res) => res.json({ value: await getStore().increment(req.body.key, { by: req.body.by ?? 1, ttlMs: req.body.ttlMs }) }))
  router.post('/api/dispatch', async (req, res) => {
    const job = await dispatch(req.body.job, req.body.payload ?? {}, { delay: req.body.delay ?? 0 })
    res.json({ id: job.id })
  })
  router.post('/api/mail', async (req, res) => {
    const sent = await Mail.send({ to: req.body.to, subject: req.body.subject, view: req.body.view, data: req.body.data }, config.mail)
    res.json({ status: sent.status, transport: sent.transport })
  })
  router.post('/api/broadcast', async (req, res) => {
    await broadcast(req.body.channel, req.body.data)
    res.json({ ok: true })
  })
}
