import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BUILTIN_ADAPTERS } from './adapters.js'

const ctx = (backend, driver = 'sqlite') => ({
  baseDir: '/app',
  config: { backend, database: { driver } },
  language: 'typescript',
  packageManager: 'npm',
  appName: 'shop',
  static: false,
})

test('docker: a Go backend gets the Go toolchain in the build stage only', () => {
  const go = BUILTIN_ADAPTERS.docker.files(ctx('go'))
  assert.match(go.Dockerfile, /COPY --from=golang:1\.26 \/usr\/local\/go \/usr\/local\/go/)
  assert.match(go.Dockerfile, /RUN cd server && go mod download/)
  // Runtime: Node runs migrate, then tylix start runs the binary.
  assert.match(go.Dockerfile, /CMD \["sh", "-c", "npx tylix migrate && npx tylix start"\]/)
  assert.equal(go.Dockerfile.split('/usr/local/go /usr/local/go').length, 2)
  assert.match(go['.dockerignore'], /^server\/bin$/m)

  const node = BUILTIN_ADAPTERS.docker.files(ctx(undefined))
  assert.doesNotMatch(node.Dockerfile, /golang|go mod/)
})

test('render and railway build a Go backend from the Dockerfile', () => {
  const render = BUILTIN_ADAPTERS.render.files(ctx('go'))
  assert.ok(render.Dockerfile)
  assert.match(render['render.yaml'], /runtime: docker/)
  assert.match(render['render.yaml'], /dockerCommand: npx tylix queue:work/)
  assert.match(render['render.yaml'], /mountPath: \/data/)
  assert.doesNotMatch(BUILTIN_ADAPTERS.render.files(ctx('go', 'postgres'))['render.yaml'], /disk:/)
  assert.match(BUILTIN_ADAPTERS.render.files(ctx(undefined))['render.yaml'], /runtime: node/)

  const railway = BUILTIN_ADAPTERS.railway.files(ctx('go'))
  assert.equal(JSON.parse(railway['railway.json']).build.builder, 'DOCKERFILE')
  assert.ok(railway.Dockerfile)
  assert.equal(JSON.parse(BUILTIN_ADAPTERS.railway.files(ctx(undefined))['railway.json']).build.builder, 'NIXPACKS')
  assert.equal(BUILTIN_ADAPTERS.railway.files(ctx(undefined)).Dockerfile, undefined)
})

test('pm2 says the server needs Go for a Go backend', () => {
  assert.match(BUILTIN_ADAPTERS.pm2.nextSteps(ctx('go')).join('\n'), /needs Go 1\.26/)
  assert.doesNotMatch(BUILTIN_ADAPTERS.pm2.nextSteps(ctx(undefined)).join('\n'), /Go/)
})
