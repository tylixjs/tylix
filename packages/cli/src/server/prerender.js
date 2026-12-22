// Prerendered pages (contract/pages/README.md, "Prerendered pages"): with
// `ssr: true`, `tylix build` renders every page that is the same for every
// visitor at every time, and the servers send that document without
// rendering anything.
//
// Which pages those are is found by rendering them: a page is written when
//   - its path has no params, and it asks for no permissions and no login;
//   - its render made no load and logged no error (an error stays one the
//     server logs, per request);
//   - it read neither the clock nor random numbers;
//   - a second render, as another visitor on another host, gave the same.
// `meta prerender false` in a page turns it off. An app with translations
// gets one document per locale.

const VISITORS = [
  { origin: 'http://localhost', userAgent: '' },
  { origin: 'https://prerender.invalid', userAgent: 'Tylix/prerender' },
]

export function mayPrerender(route) {
  const { path, params, permissions, meta } = route
  if (params?.length || /[:*]/.test(path)) return false
  if (permissions?.length || meta?.auth === true) return false
  return meta?.prerender !== false
}

// The page document `html` at `path` as every visitor gets it, or null.
export async function prerenderPage({ html, path, locale, renderPageOnServer, readAsset }) {
  const renders = []
  for (const visitor of VISITORS) {
    let varies = false
    const result = await renderPageOnServer({
      html,
      url: path,
      ...visitor,
      language: locale,
      locale,
      readAsset,
      load: async () => {
        varies = true
        return { status: 503, type: 'application/json', body: '{}' }
      },
      onVarying: () => {
        varies = true
      },
      // Its other logs were for its visitors.
      logger: {
        ...SILENT,
        error: () => {
          varies = true
        },
      },
    })
    if (varies || !result.rendered) return null
    renders.push(result.html)
  }
  return renders[0] === renders[1] ? renders[0] : null
}

const SILENT = Object.fromEntries(['log', 'info', 'warn', 'debug', 'trace'].map((name) => [name, () => {}]))
