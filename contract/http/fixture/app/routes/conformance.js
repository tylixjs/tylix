import { abort } from '@tylix/core'
import { validate, required, isString, isInteger, isEmail, minLength, maxLength, min, max, oneOf, confirmed, withMessage } from '@tylix/shared/validation'

// Rust's #[derive(Validate)] and Go's validate tags give the same schema:
// required for non-optional fields, a type rule from the field's type.
const signupSchema = {
  name: [withMessage(required, 'Tell us your name.'), isString, maxLength(20)],
  email: [required, isString, isEmail],
  age: [isInteger, min(13), max(120)],
  role: [isString, oneOf(['admin', 'member'])],
  password: [required, isString, minLength(8), confirmed()],
}

// The routes the HTTP conformance module calls. Every backend under test
// registers the same ones (the Rust ones are in
// crates/tylix/examples/http_conformance.rs, the Go ones in
// go/internal/cmd/http-conformance).
export async function routes(router) {
  router.get('/conformance/forbidden', async () => abort(403, 'CONFORMANCE_FORBIDDEN'))
  router.get('/conformance/maintenance', async () => abort(503, undefined, { headers: { 'Retry-After': '120' } }))
  router.get('/conformance/boom', async () => {
    throw new Error('CONFORMANCE_BOOM')
  })
  router.post('/api/conformance/echo', async (req, res) => res.json({ body: req.body, raw: req.rawBody }))
  // router.rules gives it a bodyLimit above MAX_BODY_BYTES (http.rules.*).
  router.post('/api/conformance/upload', async (req, res) => res.json({ bytes: Buffer.byteLength(req.rawBody) }))
  router.post('/api/conformance/signup', async (req, res) => {
    const result = validate(req.body, signupSchema)
    if (!result.valid) return res.status(422).json({ errors: result.errors })
    return res.json(result.data)
  })
  router.get('/api/conformance/big', async (req, res) => res.json({ items: Array.from({ length: 200 }, (_, i) => ({ i, text: 'conformance' })) }))
  router.get('/api/conformance/small', async (req, res) => res.json({ ok: true }))
  // For streamed server renders: the page waits on it.
  router.get('/api/conformance/slow', async (req, res) => {
    await new Promise((resolve) => setTimeout(resolve, 400))
    return res.json({ ok: true })
  })
  // Longer than the server render may take (TYLIX_RENDER_TIMEOUT_MS=1000).
  router.get('/api/conformance/stuck', async (req, res) => {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    return res.json({ ok: true })
  })
}
