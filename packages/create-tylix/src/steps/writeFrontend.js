import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fillStack } from '../utils/stack.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TEMPLATES_ROOT = path.resolve(__dirname, '..', 'templates')

// Every frontend template is stored with a .template suffix: they hold both
// sides of each "@if ts" block, so editors must not parse them as live code.
const TEMPLATE_SUFFIX = '.template'

// Per framework: where its templates live, which files to write for which
// options, and how a template name becomes a file name in TS projects.
// Each template is written once and serves JavaScript and TypeScript
// projects; "@if ts" blocks hold the few TypeScript-only lines.
export const FRONTENDS = {
  react: {
    templateDir: 'react',
    entry: { js: 'main.jsx', ts: 'main.tsx' },
    rename: (file, isTs) => (isTs ? file.replace(/\.jsx$/, '.tsx').replace(/\.js$/, '.ts') : file),
    base: [
      'main.jsx',
      'entry-server.jsx',
      'App.jsx',
      'router.js',
      'providers/AppProviders.jsx',
      'components/PageLoading.jsx',
      'components/ErrorPage.jsx',
      'components/HttpErrorPage.jsx',
      'pages/_layout.jsx',
      'pages/Index.jsx',
      'pages/_not-found.jsx',
      'pages/errors/4xx.jsx',
      'pages/errors/5xx.jsx',
    ],
    auth: [
      'components/Redirects.jsx',
      'components/OAuthButtons.jsx',
      'components/PasskeyButton.jsx',
      'components/PasskeyList.jsx',
      'components/TwoFactor.jsx',
      'pages/Login.jsx',
      'pages/Register.jsx',
      'pages/forgot-password.jsx',
      'pages/reset-password.jsx',
      'pages/Dashboard.jsx',
      'pages/dev/mail.jsx',
      'providers/MailLogProvider.jsx',
      'services/mail.js',
      'services/passkeys.js',
      'services/two-factor.js',
    ],
    posts: ['pages/posts/Index.jsx', 'pages/posts/[id].jsx', 'providers/PostsProvider.jsx', 'services/posts.js'],
  },
  svelte: {
    templateDir: 'svelte',
    entry: { js: 'main.js', ts: 'main.ts' },
    // .svelte files keep their name; <script lang="ts"> comes from __LANG__.
    rename: (file, isTs) => (isTs ? file.replace(/\.js$/, '.ts') : file),
    base: [
      'main.js',
      'entry-server.js',
      'router.js',
      'App.svelte',
      'components/Navbar.svelte',
      'components/PageLoading.svelte',
      'components/ErrorPage.svelte',
      'components/HttpErrorPage.svelte',
      'pages/Index.svelte',
      'pages/_not-found.svelte',
      'pages/errors/4xx.svelte',
      'pages/errors/5xx.svelte',
    ],
    auth: [
      'components/OAuthButtons.svelte',
      'components/PasskeyButton.svelte',
      'components/PasskeyList.svelte',
      'components/TwoFactor.svelte',
      'components/MailLog.svelte',
      'pages/Login.svelte',
      'pages/Register.svelte',
      'pages/forgot-password.svelte',
      'pages/reset-password.svelte',
      'pages/Dashboard.svelte',
      'pages/dev/mail.svelte',
      'providers/mail.js',
      'services/mail.js',
      'services/passkeys.js',
      'services/two-factor.js',
    ],
    posts: ['pages/posts/Index.svelte', 'pages/posts/[id].svelte', 'providers/posts.js', 'services/posts.js'],
  },
  vue: {
    templateDir: 'vue',
    entry: { js: 'main.js', ts: 'main.ts' },
    // .vue files keep their name; <script setup lang="ts"> comes from __LANG__.
    rename: (file, isTs) => (isTs ? file.replace(/\.js$/, '.ts') : file),
    base: [
      'main.js',
      'entry-server.js',
      'router.js',
      'App.vue',
      'components/Navbar.vue',
      'components/PageLoading.vue',
      'components/ErrorPage.vue',
      'components/HttpErrorPage.vue',
      'pages/Index.vue',
      'pages/_not-found.vue',
      'pages/errors/4xx.vue',
      'pages/errors/5xx.vue',
    ],
    auth: [
      'components/OAuthButtons.vue',
      'components/PasskeyButton.vue',
      'components/PasskeyList.vue',
      'components/TwoFactor.vue',
      'components/MailLog.vue',
      'pages/Login.vue',
      'pages/Register.vue',
      'pages/forgot-password.vue',
      'pages/reset-password.vue',
      'pages/Dashboard.vue',
      'pages/dev/mail.vue',
      'providers/mail.js',
      'services/mail.js',
      'services/passkeys.js',
      'services/two-factor.js',
    ],
    posts: ['pages/posts/Index.vue', 'pages/posts/[id].vue', 'providers/posts.js', 'services/posts.js'],
  },
  angular: {
    templateDir: 'angular',
    // TypeScript only: the scaffolder never makes a JavaScript Angular app.
    entry: { js: 'main.ts', ts: 'main.ts' },
    rename: (file) => file,
    base: [
      'main.ts',
      'entry-server.ts',
      'app.config.ts',
      'router.ts',
      'app.ts',
      'components/navbar.ts',
      'components/page-loading.ts',
      'components/error-page.ts',
      'components/http-error-page.ts',
      'pages/Index.ts',
      'pages/_not-found.ts',
      'pages/errors/4xx.ts',
      'pages/errors/5xx.ts',
    ],
    auth: [
      'components/oauth-buttons.ts',
      'components/passkey-button.ts',
      'components/passkey-list.ts',
      'components/two-factor.ts',
      'components/mail-log.ts',
      'pages/login.ts',
      'pages/register.ts',
      'pages/forgot-password.ts',
      'pages/reset-password.ts',
      'pages/dashboard.ts',
      'pages/dev/mail.ts',
      'providers/mail.store.ts',
      'services/mail.ts',
      'services/passkeys.ts',
      'services/two-factor.ts',
    ],
    posts: ['pages/posts/Index.ts', 'pages/posts/[id].ts', 'providers/posts.store.ts', 'services/posts.ts'],
  },
}

// Keeps or drops the lines between "@if flag" and "@endif" markers. A
// marker can sit in any comment style (// @if auth, {/* @if auth */}),
// and "@if !flag" inverts. Blocks nest: a line is kept only when every
// enclosing block is on. Marker lines themselves are always removed.
export function renderTemplate(source, flags) {
  const out = []
  const stack = []
  for (const line of source.split('\n')) {
    const start = line.match(/@if\s+(!?)(\w+)/)
    if (start) {
      const value = Boolean(flags[start[2]])
      stack.push(start[1] === '!' ? !value : value)
      continue
    }
    if (/@endif\b/.test(line)) {
      if (stack.length === 0) throw new Error('@endif without @if in template')
      stack.pop()
      continue
    }
    if (stack.every(Boolean)) out.push(line)
  }
  if (stack.length > 0) throw new Error('Template has an @if without @endif')
  return out.join('\n')
}

function displayName(projectName) {
  return projectName
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ')
}

const FRAMEWORK_NAMES = { react: 'React', vue: 'Vue', svelte: 'Svelte', angular: 'Angular' }

// What the starter's home page and footer say about the API: on Node it is
// app/controllers and models, on Rust or Go it is server/.
export function apiWording(config, frontendLabel) {
  const backend = { rust: 'Rust', go: 'Go' }[config.backend]
  if (!backend) {
    return {
      name: 'Tylix API',
      dir: 'app/controllers, models',
      text: 'The backend. Generate more with tylix make:feature.',
      stack: `Tylix and ${frontendLabel}`,
    }
  }
  return {
    name: `${backend} API`,
    dir: 'server/',
    text: `The API, in ${backend}. Generate more with tylix make:feature.`,
    stack: `Tylix, ${frontendLabel} and ${backend}`,
  }
}

export async function writeFrontend(config) {
  const frontend = FRONTENDS[config.frontend]
  if (!frontend) throw new Error(`No starter templates for frontend "${config.frontend}"`)
  const templateDir = path.join(TEMPLATES_ROOT, frontend.templateDir)

  const targetDir = path.join(process.cwd(), config.projectName)
  const frontendDir = path.join(targetDir, 'app', 'views')
  const isTs = config.language === 'typescript'
  const flags = {
    auth: config.authEnabled,
    posts: config.authEnabled,
    tailwind: config.styling === 'tailwind',
    ts: isTs,
  }
  const appName = displayName(config.projectName)
  const api = apiWording(config, FRAMEWORK_NAMES[frontend.templateDir])
  const fill = (text) =>
    fillStack(text, config, { jsx: frontend.templateDir === 'react' })
      .replaceAll('__APP_NAME__', appName)
      .replaceAll('__API_NAME__', api.name)
      .replaceAll('__API_DIR__', api.dir)
      .replaceAll('__API_TEXT__', api.text)
      .replaceAll('__STACK_NAMES__', api.stack)
      .replaceAll('__ENTRY__', isTs ? frontend.entry.ts : frontend.entry.js)
      .replaceAll('<script__LANG__>', isTs ? '<script lang="ts">' : '<script>')
      .replaceAll('<script module__LANG__>', isTs ? '<script module lang="ts">' : '<script module>')
      .replaceAll('<script setup__LANG__>', isTs ? '<script setup lang="ts">' : '<script setup>')

  const files = [
    ...frontend.base,
    ...(flags.auth ? frontend.auth : []),
    ...(flags.posts ? frontend.posts : []),
  ]
  for (const file of files) {
    const source = await fs.readFile(path.join(templateDir, file + TEMPLATE_SUFFIX), 'utf-8')
    const outPath = path.join(frontendDir, frontend.rename(file, isTs))
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    await fs.writeFile(outPath, fill(renderTemplate(source, flags)))
  }

  const html = await fs.readFile(path.join(templateDir, 'index.html' + TEMPLATE_SUFFIX), 'utf-8')
  await fs.writeFile(path.join(frontendDir, 'index.html'), fill(html))

  if (isTs) {
    for (const file of ['tsconfig.json', 'vite-env.d.ts']) {
      await fs.copyFile(path.join(templateDir, file + TEMPLATE_SUFFIX), path.join(frontendDir, file))
    }
  }
}
