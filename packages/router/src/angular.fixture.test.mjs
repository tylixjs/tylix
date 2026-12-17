// Test helper, not a test: JIT Angular components for angular.test.js and
// angular.browser.test.js (plain JavaScript, no decorators to compile).
export async function fixture() {
  await import('@angular/compiler')
  const { Component, signal } = await import('@angular/core')
  const { NgComponentOutlet } = await import('@angular/common')
  const r = await import('./angular.js')

  class AppImpl {
    page = r.injectPage()
    location = r.injectLocation()
    router = r.injectRouter()
    postsActive = r.injectIsActive('/posts')
  }
  const App = Component({
    selector: 'app-root',
    imports: [NgComponentOutlet],
    template: `<div id="layout" [attr.data-path]="location().pathname">
  <nav><a href="/">Home</a><a href="/posts" [class]="postsActive() ? 'on' : 'off'">Posts</a><a id="to-5" [href]="router.href('posts.$id', { id: 5 })">Post 5</a></nav>
  <main><ng-container *ngComponentOutlet="page()" /></main>
</div>`,
  })(AppImpl)
  const Home = Component({ selector: 'app-home', template: '<h1>Home</h1>' })(class {})
  class PostsImpl {
    search = r.injectSearch()[0]
    nav = r.injectNavigation()
  }
  const Posts = Component({ selector: 'app-posts', template: `<h1 [attr.data-nav]="nav().status">Posts page {{ search()['page'] ?? 1 }}</h1>` })(PostsImpl)
  class PostImpl {
    params = r.injectParams()
    data = r.injectRouteData()
  }
  const Post = Component({ selector: 'app-post', template: `<h1>Post {{ params()['id'] }}: {{ data().post.data.title }}</h1>` })(PostImpl)
  class EditorImpl {
    dirty = signal(true)
    blocker = r.injectBlocker(this.dirty)
  }
  const Editor = Component({
    selector: 'app-editor',
    template: `<h1>Editor</h1>@if (blocker.state() === 'blocked') {<p id="held">Leave for {{ blocker.location() }}?</p>}`,
  })(EditorImpl)

  const source = () =>
    r.pages({
      './pages/Index.ts': { default: Home },
      './pages/posts/Index.ts': { default: Posts },
      './pages/posts/[id].ts': { default: Post, needs: ({ params }) => ({ post: `/api/posts/${params.id}` }) },
      './pages/Editor.ts': { default: Editor },
    })
  const load = async (url) => ({ status: 200, data: { title: `Title ${url.split('/').pop()}` } })
  return { App, source, load, r }
}
