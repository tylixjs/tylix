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

test('docker: a Rust backend gets cargo and a C compiler to build, and only the release binary', () => {
  const { Dockerfile, '.dockerignore': ignore } = BUILTIN_ADAPTERS.docker.files(ctx('rust'))
  assert.match(Dockerfile, /COPY --from=rust:1-slim-bookworm \/usr\/local\/cargo \/usr\/local\/cargo/)
  assert.match(Dockerfile, /COPY --from=rust:1-slim-bookworm \/usr\/local\/rustup \/usr\/local\/rustup/)
  assert.match(Dockerfile, /apt-get install -y --no-install-recommends gcc libc6-dev/)
  // Built, then pruned to server/target/release's files before the runtime stage.
  assert.match(Dockerfile, /RUN npx tylix build\nRUN find server\/target -mindepth 1 -maxdepth 1 ! -name release -exec rm -rf \{\} \+ \\\n && find server\/target\/release -mindepth 1 -maxdepth 1 ! -type f -exec rm -rf \{\} \+\n\nFROM node:22-slim\n/)
  assert.match(Dockerfile, /CMD \["sh", "-c", "npx tylix migrate && npx tylix start"\]/)
  assert.doesNotMatch(Dockerfile, /golang/)
  assert.match(ignore, /^server\/target$/m)
  assert.doesNotMatch(BUILTIN_ADAPTERS.docker.files(ctx('go')).Dockerfile, /cargo|server\/target/)
})

test('render, railway and pm2 with a Rust backend', () => {
  const render = BUILTIN_ADAPTERS.render.files(ctx('rust'))
  assert.match(render.Dockerfile, /rustup/)
  assert.match(render['render.yaml'], /runtime: docker/)
  assert.equal(JSON.parse(BUILTIN_ADAPTERS.railway.files(ctx('rust'))['railway.json']).build.builder, 'DOCKERFILE')
  assert.match(BUILTIN_ADAPTERS.fly.files(ctx('rust')).Dockerfile, /rustup/)
  assert.match(BUILTIN_ADAPTERS.pm2.nextSteps(ctx('rust')).join('\n'), /needs Rust/)
})

test('docker: SSR on a compiled backend keeps Node in the image for the render workers', () => {
  for (const backend of ['go', 'rust']) {
    const c = ctx(backend)
    c.config.frontend = { driver: 'react', ssr: true }
    const { Dockerfile } = BUILTIN_ADAPTERS.docker.files(c)
    const runtime = Dockerfile.slice(Dockerfile.lastIndexOf('FROM '))
    assert.match(runtime, /^FROM node:22-slim\n# Server rendering: the binary starts Node render workers/)
    assert.match(runtime, /COPY --from=build \/app \/app/)
    assert.match(runtime, /npx tylix start/)
  }
  const plain = ctx('go')
  plain.config.frontend = { driver: 'react', ssr: false }
  assert.doesNotMatch(BUILTIN_ADAPTERS.docker.files(plain).Dockerfile, /render workers/)
  assert.doesNotMatch(BUILTIN_ADAPTERS.docker.files(ctx('node')).Dockerfile, /render workers/)
})
