# @tylix/angular

Angular (20 and later) for Tylix apps: signals for the session, API data
and live channels, functional route guards, an HttpClient interceptor,
server-side rendering, and the Vite adapter the Tylix CLI loads. Create an
app with it:

```sh
npm create tylix@latest my-app -- --frontend angular
```

## Signals

Call these in an injection context (a field initializer):

```ts
import { injectAuth, injectApi, injectChannel, injectHydrated } from '@tylix/angular'

export class Dashboard {
  protected readonly auth = injectAuth()                  // auth.user(), auth.isAuthenticated()
  protected readonly posts = injectApi<Post[]>('/api/posts') // posts.data(), posts.loading(), posts.reload()
  protected readonly chat = injectChannel<Message>('chat', (message) => console.log(message))
  protected readonly hydrated = injectHydrated()
}
```

With SSR, `injectApi` GET requests are loaded on the server and reused in
the browser.

## Apps on the Tylix router

New apps route with `@tylix/router/angular` (`frontend.router: "tylix"`)
instead of `@angular/router`, and import from `@tylix/angular/core`: the
same signals, interceptor and server context, without anything that needs
`@angular/router`. There, `injectHttpError(injectLocation())` and
`provideAppErrorHandler({ router })` follow the Tylix router.

## Guards and HttpClient (apps on `@angular/router`)

```ts
import { authGuard, guestGuard, tylixInterceptor } from '@tylix/angular'

{ path: 'dashboard', component: Dashboard, canActivate: [authGuard] }
{ path: 'login', component: Login, canActivate: [guestGuard] }

provideHttpClient(withFetch(), withInterceptors([tylixInterceptor]))
```

The interceptor sends the session cookies and, after a 401, renews the
session once and retries.

## The starter's layout

```
app/views/
  router.ts        the router: pages/ and who may see them (page meta)
  pages/           every file is a page, its path its URL (pages/posts/[id].ts
                   is /posts/:id); the component is the default export
  providers/       injectable stores with data and actions (PublicPostsStore,
                   MyPostsStore), provided per page component
  services/        the API URLs and calls; only stores use them
```

## License

MIT
