import { requireAuth, upload } from '@tylix/core'
import { permissions } from '../permissions.js'

// Routes behind permissions (contract/auth: auth.permissions). Rust and Go
// register the same ones (crates/tylix/examples/auth_conformance.rs,
// go/internal/cmd/auth-conformance).
const ok = async (req, res) => res.json({ ok: true })
const signedIn = (handler) => requireAuth(handler, process.env.AUTH_SECRET)

export async function routes(router) {
  router.post('/api/conformance/posts', signedIn(permissions.guard(ok, 'posts.create')))
  router.delete('/api/conformance/posts/:id', signedIn(permissions.guard(ok, 'posts.delete')))
  router.get('/api/conformance/users', signedIn(permissions.guard(ok, 'users.view')))
  // Read only once the guard let the request in.
  router.post('/api/conformance/covers', signedIn(permissions.require('posts.create')), signedIn(upload({ types: ['image/*'] })), async (req, res) => res.json({ files: req.files.length }))
  router.get('/api/conformance/teams/:team/users', signedIn(permissions.guard(ok, 'users.view', { team: (req) => req.params.team })))
}
