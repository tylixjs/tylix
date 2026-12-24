// Generates every icon the extension ships from the Tylix mark
// (packages/create-tylix/assets/logo-mark.svg) and the stack logos in
// icons/logos/:
//
//   icons/tylix-mark.svg       the mark itself
//   icons/tyx.svg              .tyx file icon on dark themes (also the
//   icons/tyx-light.svg        language icon, shown by any icon theme
//                              without its own) and on light themes
//   icons/cns.svg, cns-light.svg   the same for .cns (Common Sense)
//   icons/theme/*.svg          the "Tylix Icons" file icon theme
//   icons/tylix-icon-theme.json
//
// The mark is the brand blue (#0034CA) on light themes and a lighter blue
// on dark ones, as on tylix.dev, so it stays readable on a dark sidebar.
// Black logos (Rust, Angular) turn light on dark themes for the same reason.
//
// The extension icon (icon.png) is rendered with ImageMagick:
// `node scripts/icons.mjs --png`. `--devtools` also renders the DevTools
// extension's icons from the same mark.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { FOLDER_KINDS, GLYPHS, TYLIX_FOLDERS } from './folders.mjs'

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ICONS = path.join(EXT, 'icons')
const LOGOS = path.join(ICONS, 'logos')
const THEME = path.join(ICONS, 'theme')
fs.rmSync(THEME, { recursive: true, force: true })
fs.mkdirSync(THEME, { recursive: true })

const BLUE = '#0034CA' // the brand blue, for light themes
const BLUE_DARK = '#4D7CFF' // tylix.dev's brand blue on its dark theme
const MONO_LIGHT = '#0F0F11'
const MONO_DARK = '#E6E8EC'
const GREY = '#8A94A6'

// The mark in a 552 x 366 box.
const MARK_W = 552
const MARK_H = 366
const MARK_PATHS = [
  'M0 96 74 22Q96 0 120 0H552L482 77Q462 96 436 96Z', // top bar
  'M34 366 148 151Q160 127 190 127H290L163 366Z', // stem
  'M218 339 294 192Q304 171 334 171H442L378 264Q368 277 353 283Z', // stroke
]
// The mark w wide, centred on (cx, cy).
const mark = (cx, cy, w, fill) => {
  const s = w / MARK_W
  const x = cx - w / 2
  const y = cy - (MARK_H * s) / 2
  return `<g transform="translate(${x.toFixed(3)} ${y.toFixed(3)}) scale(${s.toFixed(5)})" fill="${fill}">${MARK_PATHS.map((d) => `<path d="${d}"/>`).join('')}</g>`
}
const svg = (body, size = 16) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${body}</svg>\n`

const write = (file, text) => fs.writeFileSync(file, text)

// Icons with a light-theme twin: name -> { dark, light }. The rest are the
// same on both.
const twins = {}
const icons = {}
const icon = (name, text) => (icons[name] = text)
const twin = (name, dark, light) => {
  icons[name] = dark
  icons[`${name}-light`] = light
  twins[name] = true
}

// ------------------------------------------------------------ the mark
write(path.join(ICONS, 'tylix-mark.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${MARK_W} ${MARK_H}"><g fill="${BLUE}">${MARK_PATHS.map((d) => `<path d="${d}"/>`).join('')}</g></svg>\n`)
const tyx = (fill) => svg(mark(8, 8, 15, fill))
write(path.join(ICONS, 'tyx.svg'), tyx(BLUE_DARK))
write(path.join(ICONS, 'tyx-light.svg'), tyx(BLUE))
twin('tyx', tyx(BLUE_DARK), tyx(BLUE))

// ------------------------------------------------------- folder shapes
const folder = (color, open = false) =>
  open
    ? `<path d="M1.5 3.5A1 1 0 0 1 2.5 2.5H6l1.5 1.5h6a1 1 0 0 1 1 1V6H4.2a1 1 0 0 0-.95.68L1.5 12Z" fill="${color}" opacity=".75"/><path d="M3.3 6.7A1 1 0 0 1 4.25 6H15a.6.6 0 0 1 .57.8l-1.8 6a1 1 0 0 1-.96.7H2a.5.5 0 0 1-.48-.65Z" fill="${color}"/>`
    : `<path d="M1.5 3.5a1 1 0 0 1 1-1H6l1.5 1.5h6a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z" fill="${color}"/>`

// A Tylix folder: a blue folder with a white mark.
const tylixFolder = (color, open) => svg(folder(color, open) + (open ? mark(9.4, 9.9, 7, '#fff') : mark(8, 8.6, 7.5, '#fff')))
twin('folder-tylix', tylixFolder(BLUE_DARK, false), tylixFolder(BLUE, false))
twin('folder-tylix-open', tylixFolder(BLUE_DARK, true), tylixFolder(BLUE, true))
icon('folder', svg(folder(GREY)))
icon('folder-open', svg(folder(GREY, true)))

// Folder kinds (scripts/folders.mjs): a coloured folder with its glyph,
// white on dark colours and near-black on light ones. The glyph's 10 x 10
// box sits on the folder's front: 7 px wide closed, 6 px open.
const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const inkOn = (color) => (luminance(color) > 0.45 ? '#2B2B2B' : '#FFFFFF')
const glyphOn = (color, glyph, open) => {
  const ink = inkOn(color)
  const body = GLYPHS[glyph].replaceAll('currentColor', ink)
  return open
    ? `<g transform="translate(6.3 7) scale(0.6)">${body}</g>`
    : `<g transform="translate(4.5 5.3) scale(0.7)">${body}</g>`
}
for (const [kind, { color, glyph }] of Object.entries(FOLDER_KINDS)) {
  if (!GLYPHS[glyph]) throw new Error(`folder kind ${kind}: no glyph "${glyph}"`)
  icon(`folder-${kind}`, svg(folder(color) + glyphOn(color, glyph, false)))
  icon(`folder-${kind}-open`, svg(folder(color, true) + glyphOn(color, glyph, true)))
}

// ---------------------------------------------------------- file icons
// A labelled badge: short text on a coloured rounded square.
const badge = (label, color, fg = '#fff') =>
  svg(
    `<rect x="1" y="2" width="14" height="12" rx="2" fill="${color}"/>` +
      `<text x="8" y="10.8" text-anchor="middle" font-family="Segoe UI,Helvetica,Arial,sans-serif" font-weight="700" font-size="${label.length > 2 ? 5.2 : 6.6}" fill="${fg}">${label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</text>`,
  )
const doc = (color) =>
  svg(`<path d="M3.5 1.5h6l3 3v10h-9Z" fill="none" stroke="${color}" stroke-width="1.2" stroke-linejoin="round"/><path d="M9.5 1.5v3h3" fill="none" stroke="${color}" stroke-width="1.2"/>`)

icon('file', doc(GREY))
const config = (color) => svg(`<rect x="1" y="1" width="14" height="14" rx="3.5" fill="${color}"/>` + mark(8, 8.2, 10, '#fff'))
twin('tylix-config', config(BLUE_DARK), config(BLUE))
icon('js', badge('JS', '#F0DB4F', '#323330'))
icon('ts', badge('TS', '#3178C6'))
icon('json', badge('{ }', '#CBA200'))
icon('css', badge('#', '#2965F1'))
icon('html', badge('<>', '#E44D26'))
icon('md', badge('M↓', '#4C6EF5'))
icon('env', badge('ENV', '#5B8C3A'))
icon('image', svg('<rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="#26A69A" stroke-width="1.2"/><circle cx="5.5" cy="6" r="1.3" fill="#26A69A"/><path d="M2.5 12.5 6.5 8.5l2.5 2.5 2-2 3 3" fill="none" stroke="#26A69A" stroke-width="1.2" stroke-linejoin="round"/>'))
icon('db', svg('<ellipse cx="8" cy="4" rx="5.5" ry="2" fill="#9C6ADE"/><path d="M2.5 4v8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2V4c0 1.1-2.5 2-5.5 2S2.5 5.1 2.5 4Z" fill="#7B4FC4"/>'))
icon('lock', svg(`<rect x="3" y="7" width="10" height="7.5" rx="1.5" fill="${GREY}"/><path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="${GREY}" stroke-width="1.4"/>`))
icon('git', svg('<path d="m8 1 7 7-7 7-7-7Z" fill="#F05033"/><circle cx="8" cy="8" r="1.6" fill="#fff"/>'))

// ------------------------------------------------------- stack logos
// The frontends and backends Tylix runs on, from icons/logos/ (24 x 24
// Simple Icons paths). Black ones get a light twin for dark themes.
const LOGO_FILES = { react: 'react', vue: 'vue', svelte: 'svelte', angular: 'angular', go: 'go', rust: 'rust', node: 'nodejs', docker: 'docker' }
const MONO = new Set(['angular', 'rust'])
for (const [name, file] of Object.entries(LOGO_FILES)) {
  const source = fs.readFileSync(path.join(LOGOS, `${file}.svg`), 'utf8')
  const inner = source.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '')
  // A little padding, so a logo sits in its 16 px cell like the badges.
  const logo = (body) => `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="-1.5 -1.5 27 27">${body}</svg>\n`
  if (MONO.has(name)) {
    const recolor = (color) => inner.replace(/fill="#(?:000000|000|0F0F11)"/gi, `fill="${color}"`)
    twin(name, logo(recolor(MONO_DARK)), logo(recolor(MONO_LIGHT)))
  } else {
    icon(name, logo(inner))
  }
}

// Common Sense (.cns), a language this extension highlights. Its logo is a
// navy brain with CS cut out and cyan circuits, which blur at 16 px: the icon
// is the brain, in the navy on light themes and the cyan on dark ones.
const CNS_NAVY = '#001845'
const CNS_CYAN = '#01CBFB'
const cnsLogo = fs.readFileSync(path.join(LOGOS, 'common-sense.svg'), 'utf8').replace(/^<svg[^>]*>|<\/svg>\s*$/g, '')
const cns = (color) => `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="-1 -1 26 26">${cnsLogo.replace(CNS_NAVY, color)}</svg>\n`
write(path.join(ICONS, 'cns.svg'), cns(CNS_CYAN))
write(path.join(ICONS, 'cns-light.svg'), cns(CNS_NAVY))
twin('cns', cns(CNS_CYAN), cns(CNS_NAVY))

// ------------------------------------------------- other languages
// The files of a language, with the colour and mark of its folder
// (FOLDER_KINDS): on a tile like the badges above.
const LANGUAGE_FILES = {
  python: { extensions: ['py', 'pyi', 'pyw', 'pyx', 'ipynb'], names: ['requirements.txt', 'pyproject.toml', 'Pipfile', 'Pipfile.lock', 'poetry.lock', 'uv.lock', 'setup.py', 'setup.cfg', 'tox.ini', 'pytest.ini', '.python-version'] },
  java: { extensions: ['java', 'class', 'jar', 'war', 'jsp', 'groovy', 'gradle'], names: ['pom.xml', 'gradlew', 'gradlew.bat', 'gradle.properties', 'build.gradle.kts', 'settings.gradle.kts', 'mvnw', 'mvnw.cmd', 'AndroidManifest.xml'] },
  kotlin: { extensions: ['kt', 'kts'], names: [] },
  php: { extensions: ['php', 'phtml', 'phar'], names: ['composer.json', 'composer.lock', 'artisan', 'phpunit.xml', 'phpunit.xml.dist', 'phpstan.neon', 'php.ini'] },
  ruby: { extensions: ['rb', 'erb', 'rake', 'gemspec', 'ru'], names: ['Gemfile', 'Gemfile.lock', 'Rakefile', 'Podfile', 'Podfile.lock', '.ruby-version', '.rubocop.yml'] },
  dotnet: { extensions: ['cs', 'csx', 'csproj', 'sln', 'slnx', 'cshtml', 'razor', 'vb', 'vbproj', 'nupkg'], names: ['global.json', 'nuget.config', 'appsettings.json', 'appsettings.Development.json', 'Directory.Build.props'] },
  swift: { extensions: ['swift', 'xib', 'storyboard'], names: ['Package.swift', 'Package.resolved'] },
  dart: { extensions: ['dart'], names: ['pubspec.yaml', 'pubspec.lock', 'analysis_options.yaml'] },
  elixir: { extensions: ['ex', 'exs', 'eex', 'heex', 'leex', 'erl', 'hrl', 'gleam'], names: ['mix.lock', 'rebar.config', 'gleam.toml'] },
  c: { extensions: ['c', 'h', 'm', 'mm'], names: [] },
  cpp: { extensions: ['cpp', 'cc', 'cxx', 'c++', 'hpp', 'hh', 'hxx', 'h++', 'ino', 'cu', 'cmake'], names: ['CMakeLists.txt', 'conanfile.txt', 'vcpkg.json', '.clang-format', '.clang-tidy'] },
  functional: { extensions: ['hs', 'lhs', 'cabal', 'scala', 'sc', 'sbt', 'clj', 'cljs', 'cljc', 'edn', 'ml', 'mli', 'fs', 'fsi', 'fsx', 'fsproj', 'elm', 'purs', 'lisp', 'scm', 'rkt'], names: ['stack.yaml', 'elm.json'] },
  lua: { extensions: ['lua', 'luau', 'rockspec'], names: ['.luarc.json'] },
  julia: { extensions: ['jl'], names: [] },
  rlang: { extensions: ['r', 'rmd', 'rproj', 'rds'], names: ['.Rprofile', 'renv.lock'] },
  zig: { extensions: ['zig', 'zon'], names: [] },
  solidity: { extensions: ['sol', 'vy'], names: ['foundry.toml'] },
  wasm: { extensions: ['wasm', 'wat'], names: [] },
}
for (const kind of Object.keys(LANGUAGE_FILES)) {
  const { color, glyph } = FOLDER_KINDS[kind]
  icon(`lang-${kind}`, svg(`<rect x="1" y="1.5" width="14" height="13" rx="2.5" fill="${color}"/><g transform="translate(3.4 3.4) scale(0.92)">${GLYPHS[glyph].replaceAll('currentColor', inkOn(color))}</g>`))
}

for (const [name, text] of Object.entries(icons)) write(path.join(THEME, `${name}.svg`), text)

// ---------------------------------------------------------- the theme
const defs = {}
for (const name of Object.keys(icons)) defs[name] = { iconPath: `./theme/${name}.svg` }

// Each name, its `.name` and `__name__` forms. A `_name` folder is a
// route group in Tylix pages, so that form keeps the plain folder.
const folderNames = {}
const folderNamesExpanded = {}
const owner = {}
const assign = (name, id) => {
  const key = name.toLowerCase()
  folderNames[key] = id
  folderNamesExpanded[key] = `${id}-open`
}
for (const [kind, { names }] of Object.entries(FOLDER_KINDS)) {
  for (const name of names) {
    if (owner[name]) console.warn(`folder "${name}" is listed in ${owner[name]} and ${kind}; ${kind} wins`)
    owner[name] = kind
    const bare = name.replace(/^\.|^__(.+)__$/, '$1')
    for (const form of new Set([name, bare, `.${bare}`, `__${bare}__`])) {
      // Forms of another kind's own name stay with that kind.
      if (form !== name && owner[form]) continue
      assign(form, `folder-${kind}`)
    }
  }
}
for (const name of TYLIX_FOLDERS) assign(name, 'folder-tylix')

const fileExtensions = {
  tyx: 'tyx',
  js: 'js', mjs: 'js', cjs: 'js',
  ts: 'ts', mts: 'ts', cts: 'ts',
  jsx: 'react', tsx: 'react',
  vue: 'vue',
  svelte: 'svelte',
  'component.ts': 'angular', 'component.html': 'angular',
  go: 'go',
  rs: 'rust',
  cns: 'cns', csbc: 'cns',
  json: 'json', jsonc: 'json',
  css: 'css', scss: 'css',
  html: 'html', htm: 'html',
  md: 'md', markdown: 'md',
  env: 'env',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', ico: 'image',
  sqlite: 'db', db: 'db', sql: 'db',
}
const fileNames = {
  'tylix.config.js': 'tylix-config',
  'tylix.config.ts': 'tylix-config',
  'tylix.config.mjs': 'tylix-config',
  '.env': 'env',
  '.env.example': 'env',
  '.env.local': 'env',
  'package.json': 'node',
  '.nvmrc': 'node',
  '.node-version': 'node',
  'package-lock.json': 'lock',
  'angular.json': 'angular',
  'go.mod': 'go',
  'go.sum': 'go',
  'go.work': 'go',
  'Cargo.toml': 'rust',
  'Cargo.lock': 'rust',
  'common.toml': 'cns',
  Dockerfile: 'docker',
  Containerfile: 'docker',
  '.dockerignore': 'docker',
  'docker-compose.yml': 'docker',
  'docker-compose.yaml': 'docker',
  'compose.yml': 'docker',
  'compose.yaml': 'docker',
  '.gitignore': 'git',
  '.gitattributes': 'git',
}

for (const [kind, { extensions, names }] of Object.entries(LANGUAGE_FILES)) {
  for (const [map, keys] of [[fileExtensions, extensions], [fileNames, names]]) {
    for (const key of keys) {
      if (map[key]) throw new Error(`"${key}" is ${map[key]} already, not lang-${kind}`)
      map[key] = `lang-${kind}`
    }
  }
}

// Light themes: every association whose icon has a light twin.
const lighten = (map) => Object.fromEntries(Object.entries(map).filter(([, id]) => twins[id]).map(([k, id]) => [k, `${id}-light`]))

const theme = {
  hidesExplorerArrows: false,
  iconDefinitions: defs,
  file: 'file',
  folder: 'folder',
  folderExpanded: 'folder-open',
  rootFolder: 'folder',
  rootFolderExpanded: 'folder-open',
  folderNames,
  folderNamesExpanded,
  fileExtensions,
  fileNames,
  languageIds: { tyx: 'tyx', cns: 'cns' },
  light: {
    folderNames: lighten(folderNames),
    folderNamesExpanded: lighten(folderNamesExpanded),
    fileExtensions: lighten(fileExtensions),
    fileNames: lighten(fileNames),
    languageIds: { tyx: 'tyx-light', cns: 'cns-light' },
  },
}
write(path.join(ICONS, 'tylix-icon-theme.json'), `${JSON.stringify(theme, null, 2)}\n`)
console.log(`wrote ${Object.keys(defs).length} icons (${Object.keys(twins).length} with a light twin), ${Object.keys(FOLDER_KINDS).length} folder kinds for ${Object.keys(folderNames).length} folder names`)

// --------------------------------------------------------------- PNGs
if (process.argv.includes('--png') || process.argv.includes('--devtools')) {
  const tmp = path.join(ICONS, '.icon-src.svg')
  // The blue mark on a white rounded tile, like the tylix.dev app icon,
  // with a hairline so the tile shows on the Marketplace's light pages.
  write(tmp, `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect x="1" y="1" width="254" height="254" rx="56" fill="#fff" stroke="#E6E8EC" stroke-width="2"/>${mark(128, 128, 176, BLUE)}</svg>`)
  if (process.argv.includes('--png')) {
    execFileSync('magick', ['-background', 'none', '-density', '300', tmp, '-resize', '256x256', path.join(EXT, 'icon.png')])
    console.log('wrote icon.png')
  }
  if (process.argv.includes('--devtools')) {
    const devtools = path.resolve(EXT, '..', '..', 'devtools', 'extension', 'icons')
    for (const size of [16, 32, 48, 128]) {
      execFileSync('magick', ['-background', 'none', '-density', '600', tmp, '-resize', `${size}x${size}`, path.join(devtools, `icon-${size}.png`)])
    }
    console.log('wrote devtools/extension/icons/*.png')
  }
  fs.rmSync(tmp)
}
