import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..')

// Every page except Home resolves to exactly one template regardless
// of config -- Home is the exception, see resolveTemplateName below.
const STATIC_TEMPLATE_BY_PAGE = {
  Login: 'login-page.tyx.template',
  Register: 'register-page.tyx.template',
  // Lower-case file names: the file name is the URL (/forgot-password),
  // matching the link on the login page and the one in the reset email.
  'forgot-password': 'forgot-password-page.tyx.template',
  'reset-password': 'reset-password-page.tyx.template',
  Dashboard: 'dashboard-page.tyx.template',
  'dashboard/Mail': 'mail-page.tyx.template',
  'posts/Index': 'posts-index-page.tyx.template',
  'posts/[id]': 'posts-detail-page.tyx.template',
  _not_found: 'not-found-page.tyx.template',
  // app/pages/errors/: the page for every 4xx / 5xx status a browser
  // request ends in (abort(403), a production crash, ...).
  'errors/4xx': 'error-page.tyx.template',
  'errors/5xx': 'error-page.tyx.template',
}

const ERROR_PAGE_TITLES = {
  'errors/4xx': 'Something is wrong with this request',
  'errors/5xx': 'Something went wrong',
}

// Page keys whose file name differs from the key.
const FILE_NAME_BY_PAGE = { _not_found: '_not-found' }

// Home: the auth variant does `uses Auth` and reads `Auth.user`, and
// that capability only exists when config.authEnabled is true (see
// writeCapabilities.js).
function resolveTemplateName(config, pageName) {
  if (pageName === 'Home') {
    return config.authEnabled
      ? 'home-page.tyx.template'
      : 'home-page-noauth.tyx.template'
  }
  return STATIC_TEMPLATE_BY_PAGE[pageName]
}

export async function writePage(config, pageName) {
  const targetDir = path.join(process.cwd(), config.projectName)
  const templateName = resolveTemplateName(config, pageName)
  if (!templateName) {
    throw new Error(`No template registered for page "${pageName}"`)
  }

  let content = await fs.readFile(
    path.join(PACKAGE_ROOT, 'src', 'templates', templateName),
    'utf-8',
  )
  if (ERROR_PAGE_TITLES[pageName]) {
    content = content
      .replace('__TITLE__', ERROR_PAGE_TITLES[pageName])
      .replace('page ErrorPage', `page Error${pageName.slice(-3).toUpperCase()}`)
  }

  const outputPath = path.join(
    targetDir,
    'app',
    'pages',
    `${FILE_NAME_BY_PAGE[pageName] ?? pageName}.tyx`,
  )

  await fs.mkdir(path.dirname(outputPath), { recursive: true })
  await fs.writeFile(outputPath, content)
}

export async function writeLayout(config) {
  const targetDir = path.join(process.cwd(), config.projectName)
  const templateName = config.authEnabled
    ? 'layout.tyx.template'
    : 'layout-noauth.tyx.template'
  const raw = await fs.readFile(
    path.join(PACKAGE_ROOT, 'src', 'templates', templateName),
    'utf-8',
  )

  // The Posts link only makes sense when the public posts pages exist.
  const showPosts = config.authEnabled
  const content = raw.replaceAll('__SHOW_POSTS__', String(showPosts))

  await fs.writeFile(
    path.join(targetDir, 'app', 'pages', '_layout.tyx'),
    content,
  )
}