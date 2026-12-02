import { abort } from '@tylix/core'

// The routes the HTTP conformance module calls. Every backend under test
// registers the same ones (the Rust ones are in
// crates/tylix-http/examples/conformance.rs).
export async function routes(router) {
  router.get('/conformance/forbidden', async () => abort(403, 'CONFORMANCE_FORBIDDEN'))
  router.get('/conformance/maintenance', async () => abort(503, undefined, { headers: { 'Retry-After': '120' } }))
  router.get('/conformance/boom', async () => {
    throw new Error('CONFORMANCE_BOOM')
  })
  router.post('/api/conformance/echo', async (req, res) => res.json({ body: req.body, raw: req.rawBody }))
  router.get('/api/conformance/big', async (req, res) => res.json({ items: Array.from({ length: 200 }, (_, i) => ({ i, text: 'conformance' })) }))
  router.get('/api/conformance/small', async (req, res) => res.json({ ok: true }))
}
