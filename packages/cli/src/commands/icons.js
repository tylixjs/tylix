// tylix icons delete                       icons for "delete", best first
// tylix icons user --all                   all of them, not the first 20
// tylix icons bell --json                  for editors and scripts
// tylix icons --sprite Bell,TrashSolid     public/icons.svg with those icons:
//                                          <svg><use href="/icons.svg#Bell"/></svg>
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { projectFrontend } from './makePage.js'

const SHOWN = 20

async function load(baseDir, entry) {
  const require = createRequire(path.join(baseDir, 'package.json'))
  try {
    return await import(pathToFileURL(require.resolve(`tylix-icons/${entry}`)).href)
  } catch (error) {
    if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) throw error
    throw new Error(
      error.code === 'MODULE_NOT_FOUND'
        ? 'tylix-icons is not installed. Run: npm install tylix-icons'
        : 'This version of tylix-icons has no search. Run: npm install tylix-icons@latest',
    )
  }
}

export function spriteOf(names, { icons, solidIcons }) {
  const symbols = names.map((given) => {
    const name = given.trim().replace(/^Icon(?=[A-Z])/, '')
    const markup = icons[name] ?? (name.endsWith('Solid') ? solidIcons[name.slice(0, -5)] : undefined)
    if (!markup) throw new Error(`No icon called "${name}". Look for one with: tylix icons <word>`)
    const look = icons[name]
      ? 'fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"'
      : 'fill="currentColor"'
    return `<symbol id="${name}" viewBox="0 0 24 24" ${look}>${markup}</symbol>`
  })
  return `<svg xmlns="http://www.w3.org/2000/svg">\n${symbols.join('\n')}\n</svg>\n`
}

export async function icons(args, { baseDir = process.cwd(), log = console.log } = {}) {
  const flags = new Set()
  const words = []
  let sprite, out
  for (let i = 0; i < args.length; i++) {
    const [name, inline] = args[i].split(/=(.*)/s)
    if (name === '--sprite') sprite = inline ?? args[++i] ?? ''
    else if (name === '--out') out = inline ?? args[++i]
    else if (name === '--all' || name === '--json') flags.add(name)
    else if (name.startsWith('--')) throw new Error(`Unknown option ${name}. Use --all, --json, --sprite <names> or --out <file>.`)
    else words.push(args[i])
  }

  if (sprite !== undefined) {
    const names = sprite.split(',').filter((name) => name.trim())
    if (!names.length) throw new Error('Usage: tylix icons --sprite Bell,TrashSolid [--out public/icons.svg]')
    const file = path.resolve(baseDir, out ?? 'public/icons.svg')
    const svg = spriteOf([...new Set(names)], await load(baseDir, 'data'))
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, svg)
    log(`✔ ${path.relative(baseDir, file)}: ${names.length} icon${names.length === 1 ? '' : 's'}`)
    log(`  <svg class="w-5 h-5"><use href="/${path.basename(file)}#${names[0].trim().replace(/^Icon(?=[A-Z])/, '')}"/></svg>`)
    return
  }

  const query = words.join(' ')
  if (!query && !flags.has('--all') && !flags.has('--json')) {
    log('Usage: tylix icons <word>   for example: tylix icons delete')
    log('       tylix icons --all    every icon')
    return
  }
  const { searchIcons } = await load(baseDir, 'data/search')
  const found = searchIcons(query).map((name) => `Icon${name}`)
  if (flags.has('--json')) return log(JSON.stringify(found))
  if (!found.length) {
    log(`No icon for "${query}". Try a simpler word, or see them all: tylix icons --all`)
    return
  }
  const shown = flags.has('--all') ? found : found.slice(0, SHOWN)
  for (const name of shown) log(`  ${name}`)
  if (shown.length < found.length) log(`  … ${found.length - shown.length} more (--all)`)
  const { driver } = await projectFrontend(baseDir)
  const from = ['react', 'vue', 'svelte', 'angular'].includes(driver) ? `tylix-icons/${driver}` : 'tylix-icons'
  log(`\nimport { ${shown[0]} } from '${from}'   (filled: ${shown[0]}Solid)`)
}
