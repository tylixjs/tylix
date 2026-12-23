import { abort, createStorage, upload } from '@tylix/core'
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
  // Files (contract/http/uploads.md).
  const listed = (req) => ({ body: req.body, files: req.files.map(({ field, name, type, size, sha256 }) => ({ field, name, type, size, sha256 })) })
  router.post('/api/conformance/files', upload({ maxBytes: 4096, maxFiles: 2, types: ['image/*', 'text/csv', 'application/vnd.oasis.opendocument.text'] }), async (req, res) => res.json(listed(req)))
  router.post('/api/conformance/files/any', upload({ maxFiles: 1 }), async (req, res) => res.json(listed(req)))
  router.post('/api/conformance/files/store', upload(), async (req, res) => res.status(201).json(await req.file('file').store('kept')))
  // A guard that lets nobody in: nothing may be read or written.
  router.post('/api/conformance/files/guarded', (req, res) => res.status(401).json({ error: 'Not authenticated.' }), upload(), async (req, res) => res.json({}))
  router.post('/api/conformance/files/s3', upload(), async (req, res) => {
    const s3 = createStorage({ ...process.env, STORAGE_DRIVER: 's3' })
    const file = req.file('file')
    const url = await s3.put(req.body.key, file.path, { type: file.type })
    const signed = s3.signedUrl(req.body.key, 60)
    const small = await s3.put('b.txt', Buffer.from('bytes'), { type: 'text/plain' })
    await s3.delete('b.txt')
    await s3.delete('b.txt')
    res.json({ url: url.url, signed, small: small.url })
  })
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
