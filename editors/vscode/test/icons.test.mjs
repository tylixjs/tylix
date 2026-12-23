// The "Tylix Icons" theme (icons/tylix-icon-theme.json, written by
// scripts/icons.mjs): every icon it names exists, and common folders get
// their kind's icon.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FOLDER_KINDS, GLYPHS } from '../scripts/folders.mjs'

const ICONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'icons')
const theme = JSON.parse(fs.readFileSync(path.join(ICONS, 'tylix-icon-theme.json'), 'utf8'))

test('every icon the theme uses is defined, and every definition has its file', () => {
  for (const [id, def] of Object.entries(theme.iconDefinitions)) {
    assert.ok(fs.existsSync(path.join(ICONS, def.iconPath)), `${id}: ${def.iconPath}`)
  }
  const maps = [theme, theme.light]
  for (const map of maps) {
    for (const key of ['folderNames', 'folderNamesExpanded', 'fileExtensions', 'fileNames', 'languageIds']) {
      for (const [name, id] of Object.entries(map[key] ?? {})) assert.ok(theme.iconDefinitions[id], `${key}.${name} → ${id}`)
    }
  }
})

test('folder names are lowercase, and each closed icon has its open twin', () => {
  for (const [name, id] of Object.entries(theme.folderNames)) {
    assert.equal(name, name.toLowerCase(), name)
    assert.equal(theme.folderNamesExpanded[name], `${id}-open`, name)
  }
})

test('common folders get their kind, with the dot and __name__ forms', () => {
  const expect = {
    pages: 'pages', components: 'components', controllers: 'controllers', models: 'models',
    migrations: 'migrations', tests: 'tests', __tests__: 'tests', '.github': 'ci', node_modules: 'node',
    '.git': 'git', src: 'source', '.vscode': 'source', dist: 'build', docs: 'docs', '.docs': 'docs',
    __mocks__: 'mocks', i18n: 'i18n', styles: 'styles', hooks: 'hooks', types: 'types', '@types': 'types',
    public: 'public', assets: 'assets', utils: 'utils', config: 'config', '.config': 'config',
    docker: 'docker', '.husky': 'hooks', __generated__: 'generated', '.cache': 'temp',
  }
  for (const [name, kind] of Object.entries(expect)) assert.equal(theme.folderNames[name], `folder-${kind}`, name)
  assert.equal(theme.folderNames.app, 'folder-tylix')
  assert.equal(theme.light.folderNames.app, 'folder-tylix-light')
  // A `_name` folder is a route group: it keeps the plain folder.
  assert.equal(theme.folderNames._components, undefined)
})

test('folders of other languages: their own mark, or the kind they are', () => {
  const expect = {
    go: 'go', rust: 'rust', 'src-tauri': 'rust', '.cargo': 'rust', python: 'python', '.venv': 'python', venv: 'python',
    java: 'java', '.gradle': 'java', kotlin: 'kotlin', php: 'php', laravel: 'php', ruby: 'ruby', csharp: 'dotnet', swift: 'swift',
    dart: 'dart', elixir: 'elixir', c: 'c', cpp: 'cpp', zig: 'zig', haskell: 'functional', lua: 'lua', react: 'react', angular: 'angular',
    // What tools make or keep.
    __pycache__: 'temp', '.pytest_cache': 'temp', '.dart_tool': 'temp', obj: 'build', _build: 'build', '.angular': 'build', target: 'build',
    'meta-inf': 'config', properties: 'config', initializers: 'config', drawable: 'assets', mipmap: 'icons', androidtest: 'tests',
    include: 'types', carthage: 'packages', viewmodels: 'models', testresults: 'tests', macos: 'frontend',
    // Polish and Czech, not Perl and C#.
    pl: undefined, cs: undefined,
  }
  for (const [name, kind] of Object.entries(expect)) assert.equal(theme.folderNames[name], kind && `folder-${kind}`, name)
})

test('files of other languages have their language’s icon', () => {
  const extensions = { py: 'python', java: 'java', gradle: 'java', kt: 'kotlin', php: 'php', rb: 'ruby', cs: 'dotnet', swift: 'swift', dart: 'dart', exs: 'elixir', c: 'c', h: 'c', cpp: 'cpp', hs: 'functional', scala: 'functional', lua: 'lua', jl: 'julia', r: 'rlang', zig: 'zig', sol: 'solidity', wasm: 'wasm' }
  for (const [ext, kind] of Object.entries(extensions)) assert.equal(theme.fileExtensions[ext], `lang-${kind}`, ext)
  const names = { 'pyproject.toml': 'python', 'pom.xml': 'java', 'composer.json': 'php', Gemfile: 'ruby', 'pubspec.yaml': 'dart', 'CMakeLists.txt': 'cpp' }
  for (const [name, kind] of Object.entries(names)) assert.equal(theme.fileNames[name], `lang-${kind}`, name)
  // The stacks Tylix runs on keep their logos.
  assert.deepEqual(['go', 'rs', 'vue', 'svelte', 'jsx', 'ts'].map((e) => theme.fileExtensions[e]), ['go', 'rust', 'vue', 'svelte', 'react', 'ts'])
})

test('every kind has a glyph and a colour of its own', () => {
  const colors = new Map()
  for (const [kind, { color, glyph, names }] of Object.entries(FOLDER_KINDS)) {
    assert.ok(GLYPHS[glyph], `${kind}: glyph ${glyph}`)
    assert.match(color, /^#[0-9A-F]{6}$/, kind)
    assert.ok(!colors.has(color), `${kind} and ${colors.get(color)} share ${color}`)
    colors.set(color, kind)
    assert.ok(names.length > 0, kind)
  }
  assert.ok(Object.keys(theme.folderNames).length > 2000)
})
