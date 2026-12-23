// Rust and Go apps start the render workers under Node's permission model
// (contract/frontend/render.md, "Permissions"): no writes, processes,
// threads or native addons, and reads only of page code and packages.
const DENIED = /Access to this API has been restricted|loading addons is disabled/

// A render error as the text the app logs. One that a permission caused
// says so on its first line, with the settings that change it.
export function errorText(err) {
  const text = String(err?.stack ?? err)
  const denied = err?.code === 'ERR_ACCESS_DENIED' || err?.code === 'ERR_DLOPEN_DISABLED' || DENIED.test(text)
  if (!denied) return text
  const what = err?.permission === 'FileSystemRead' && err.resource ? `reading ${err.resource}` : 'this'
  const hint =
    err?.permission === 'FileSystemRead'
      ? 'add the path to TYLIX_RENDER_ALLOW_READ, or load the data from your API'
      : 'move it to your API, or set TYLIX_RENDER_PERMISSIONS=off'
  const [first, ...rest] = text.split('\n')
  return [`${first} [Tylix runs page code in a sandbox that doesn't allow ${what}: ${hint}]`, ...rest].join('\n')
}

// Node's flags for a trial start (`tylix doctor`): what page code can't do
// at all fails there too. Which files it reads is only known to the binary.
export function trialFlags(version, env = process.env) {
  const [major, minor] = String(version).trim().replace(/^v/, '').split('.').map(Number)
  if (/^(off|false|0)$/i.test((env.TYLIX_RENDER_PERMISSIONS ?? '').trim())) return []
  if (!(major > 22 || (major === 22 && minor >= 13))) return []
  return ['--permission', '--allow-fs-read=*', ...(major >= 25 ? ['--allow-net'] : [])]
}
