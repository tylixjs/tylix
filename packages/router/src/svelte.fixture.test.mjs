// Test helper, not a test: Svelte components for svelte.test.js and
// svelte.browser.test.mjs, compiled on the fly into a temporary folder (so
// their imports of svelte resolve).
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compile } from 'svelte/compiler'

const here = path.dirname(fileURLToPath(import.meta.url))

export const SOURCES = {
  App: `<script>
  import { setRouter, useView } from '../svelte.js'
  let { router } = $props()
  setRouter(router)
  const view = useView()
</script>
{#if $view.layout}
  {@const Layout = $view.layout}
  {@const Page = $view.page}
  <Layout><Page /></Layout>
{:else if $view.page}
  {@const Page = $view.page}
  <Page />
{/if}`,
  Layout: `<script>
  import { useLocation, useIsActive, useRouter } from '../svelte.js'
  let { children } = $props()
  const location = useLocation()
  const router = useRouter()
  const postsActive = useIsActive('/posts')
</script>
<div id="layout" data-path={$location.pathname}>
  <nav><a href="/" >Home</a><a href="/posts" class={$postsActive ? 'on' : 'off'}>Posts</a><a id="to-5" href={router.href('posts.$id', { id: 5 })}>Post 5</a></nav>
  <main>{@render children()}</main>
</div>`,
  Home: `<h1>Home</h1>`,
  Posts: `<script>
  import { useSearch, useNavigation } from '../svelte.js'
  const [search] = useSearch()
  const nav = useNavigation()
</script>
<h1 data-nav={$nav.status}>Posts page {$search.page ?? 1}</h1>`,
  Post: `<script>
  import { useParams, useRouteData } from '../svelte.js'
  const params = useParams()
  const data = useRouteData()
</script>
<h1>Post {$params.id}: {$data.post.data.title}</h1>`,
  Editor: `<script>
  import { useBlocker } from '../svelte.js'
  const blocker = useBlocker(true)
</script>
<h1>Editor</h1>{#if $blocker.state === 'blocked'}<p id="held">Leave for {$blocker.location}?</p>{/if}`,
}

export async function build(generate) {
  const dir = path.join(here, `.tmp-svelte-${generate}`)
  await fs.mkdir(dir, { recursive: true })
  const out = {}
  for (const [name, source] of Object.entries(SOURCES)) {
    const { js } = compile(source, { generate, filename: `${name}.svelte` })
    await fs.writeFile(path.join(dir, `${name}.js`), js.code)
  }
  for (const name of Object.keys(SOURCES)) out[name] = (await import(pathToFileURL(path.join(dir, `${name}.js`)).href)).default
  return { dir, components: out }
}

export function source(pages, c) {
  return pages({
    './pages/_layout.svelte': { default: c.Layout },
    './pages/Index.svelte': { default: c.Home },
    './pages/posts/Index.svelte': { default: c.Posts },
    './pages/posts/[id].svelte': { default: c.Post, needs: ({ params }) => ({ post: `/api/posts/${params.id}` }) },
    './pages/Editor.svelte': { default: c.Editor },
  })
}
export const load = async (url) => ({ status: 200, data: { title: `Title ${url.split('/').pop()}` } })

