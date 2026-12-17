// Angular bindings for the Tylix client: signals, functional guards and an
// HttpClient interceptor, for apps on @angular/router. Everything that
// doesn't need @angular/router is ./core.js (@tylix/angular/core, what apps
// on the Tylix router import); this adds the route guards, and errors that
// follow @angular/router's navigation. Plain JavaScript with no
// decorators, so it needs no Angular compilation.
import { DestroyRef, inject, makeEnvironmentProviders, provideEnvironmentInitializer, signal } from '@angular/core'
import { NavigationEnd, NavigationError, NavigationStart, Router } from '@angular/router'
import { auth, httpError } from '@tylix/client'
import { decideAccess } from './access.js'
import { APP_ERROR, provideAppErrorHandler as provideCoreErrorHandler, sessionReady, useServerContext } from './core.js'

export * from './core.js'

// The error status the server sent with this page (abort(403), a crash,
// maintenance), or null: { status, code, title, message, requestId, path }.
// Show the page for it from pages/errors/ with pickErrorPage(). It belongs
// to the URL it came with, so after navigating away it is null again.
// A signal; call in an injection context (a component's field or
// constructor). Updates as the router navigates.
export function injectHttpError() {
  const server = useServerContext()
  if (server) return signal(server.error ?? null).asReadonly()
  const state = signal(httpError())
  const router = inject(Router, { optional: true })
  if (router) {
    const sub = router.events.subscribe((event) => {
      if (event instanceof NavigationEnd) state.set(httpError())
    })
    inject(DestroyRef).onDestroy(() => sub.unsubscribe())
  }
  return state.asReadonly()
}

function guard(access) {
  return async (route, state) => {
    const router = inject(Router)
    const server = useServerContext()
    const status = server ? server.authState.status : (await sessionReady(), auth.getState().status)
    const decision = decideAccess(access, status, state.url, route.queryParamMap.get('next'))
    if (!decision) return true

    const target = decision.login ? `/login?next=${encodeURIComponent(decision.login)}` : decision.to
    if (server) {
      // Answered with a 302 by the Tylix host; nothing is rendered.
      server.redirect = target
      return false
    }
    return router.parseUrl(target)
  }
}

// canActivate: [authGuard] for pages that need a logged-in user. Waits for
// the first session check, then sends guests to /login?next=<this page>
// (a 302 when rendering on the server). Hides pages only; the API's
// requireAuth protects the data.
export const authGuard = guard('auth')

// canActivate: [guestGuard] for login/register: a logged-in user goes to
// ?next= or the dashboard.
export const guestGuard = guard('guest')

// Angular has no error boundaries: an error in a template or a failed
// navigation reaches the ErrorHandler and leaves a half-rendered view. With
// this provider such errors are kept in a signal, so the app shell can show
// an error page instead (see injectAppError). A new navigation clears it.
//
//   providers: [provideAppErrorHandler()]
//
// Errors are still logged to the console, and passed to `onError` if given
// (to report them somewhere).
export function provideAppErrorHandler(options = {}) {
  return makeEnvironmentProviders([
    provideCoreErrorHandler(options),
    provideEnvironmentInitializer(() => {
      const state = inject(APP_ERROR)
      const router = inject(Router, { optional: true })
      router?.events.subscribe((event) => {
        if (event instanceof NavigationStart) state.set(null)
        else if (event instanceof NavigationError) state.set(event.error ?? new Error('Navigation failed'))
      })
    }),
  ])
}
