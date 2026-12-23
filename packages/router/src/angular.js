// @tylix/router/angular: Angular bindings for the Tylix router, in place
// of @angular/router (gate RG8: replace, don't wrap, so the one matcher
// decides every URL). The routing itself is ./client.js, shared by every
// adapter; this maps it to signals, inject* functions and a provider.
// Plain JavaScript with no decorators, so it needs no Angular compilation.
//
//   // main.ts
//   const router = createRouter({ pages: pages(import.meta.glob('./pages/**/*.ts')) })
//   bootstrapApplication(App, { providers: [provideTylixRouter(router), ...] })
//
//   // app.ts: the page, through Angular's own NgComponentOutlet
//   @Component({ imports: [NgComponentOutlet], template: `<ng-container *ngComponentOutlet="page()" />` })
//   export class App { page = injectPage() }
//
// Links are plain <a href> (the router takes plain clicks on any link);
// for a route ID, [href]="router.href('posts.$id', { id })".
import {
  ApplicationRef,
  DestroyRef,
  InjectionToken,
  Injector,
  afterNextRender,
  computed,
  inject,
  makeEnvironmentProviders,
  provideAppInitializer,
  provideEnvironmentInitializer,
  signal,
} from '@angular/core'
import { createRouter as createCoreRouter, pages } from './client.js'
import { keepTypedOnce } from './typed.js'

export { pages }

export const TYLIX_ROUTER = new InjectionToken('tylix:router')

// The router, plus `current` (a signal of its state). provideTylixRouter()
// connects it to the app.
export function createRouter(options = {}) {
  let app = null
  const router = createCoreRouter({
    // Angular renders signal changes on its next tick: run it now, so a
    // View Transition sees the new page and focus lands on it.
    flush: (update) => {
      update()
      if (app) app.tick()
    },
    ...options,
  })
  const current = signal(router.getState())
  router.subscribe((state) => current.set(state))
  router.current = current.asReadonly()
  router.attach = (appRef) => {
    app = appRef
  }
  return router
}

// The app's router: bootstrap waits for its first page (so the first
// render, server rendering and hydration all have it).
export function provideTylixRouter(router) {
  if (!router) throw new Error('provideTylixRouter(router) needs the router from createRouter() in @tylix/router/angular')
  return makeEnvironmentProviders([
    { provide: TYLIX_ROUTER, useValue: router },
    provideAppInitializer(() => router.ready()),
    provideEnvironmentInitializer(() => {
      const appRef = inject(ApplicationRef)
      router.attach(appRef)
      // Hydration empties the fields that were filled in before it. ngModel
      // writes its first value in a microtask, so after those.
      const restoreTyped = keepTypedOnce()
      afterNextRender(() => setTimeout(restoreTyped))
    }),
  ])
}

export function injectRouter() {
  const router = inject(TYLIX_ROUTER, { optional: true })
  if (!router) throw new Error('No Tylix router: add provideTylixRouter(router) to the app providers.')
  return router
}

const stateOf = (router) => router.current

// The page component to render now (for *ngComponentOutlet).
export function injectPage() {
  const state = stateOf(injectRouter())
  return computed(() => state()?.page ?? null)
}

// { layout, page }: with a pages/_layout, render the layout and let it
// render injectPage() itself.
export function injectView() {
  const state = stateOf(injectRouter())
  return computed(() => ({ layout: state()?.layout ?? null, layouts: state()?.layouts ?? [], page: state()?.page ?? null, notFound: Boolean(state()?.notFound) }))
}

// The view at this depth: the outermost layout in the app component, the
// next layout inside it, and so on, then the page. Each level renders it
// with the injector, which tells the next level its depth:
//   protected readonly outlet = injectOutlet()
//   <ng-container *ngComponentOutlet="outlet.component(); injector: outlet.injector" />
const OUTLET_DEPTH = new InjectionToken('tylix router outlet depth')
export function injectOutlet() {
  const state = stateOf(injectRouter())
  const depth = inject(OUTLET_DEPTH, { optional: true }) ?? 0
  const injector = Injector.create({ providers: [{ provide: OUTLET_DEPTH, useValue: depth + 1 }], parent: inject(Injector) })
  const component = computed(() => {
    const s = state()
    return s ? [...(s.layouts ?? []), s.page].filter(Boolean)[depth] ?? null : null
  })
  return { component, injector }
}

export function injectNavigate() {
  return injectRouter().navigate
}

// Signal<{ id: string, ... }>
export function injectParams() {
  const state = stateOf(injectRouter())
  return computed(() => state()?.params ?? {})
}

// Signal<{ pathname, search, hash, href }>
export function injectLocation() {
  const state = stateOf(injectRouter())
  return computed(() => state()?.location ?? { pathname: '/', search: '', hash: '', href: '/' })
}

// [search, setSearch]: search is a signal, setSearch({ page: 2 }) merges.
export function injectSearch() {
  const router = injectRouter()
  const state = stateOf(router)
  return [computed(() => state()?.search ?? {}), router.setSearch]
}

export function injectMatches() {
  const state = stateOf(injectRouter())
  return computed(() => state()?.matches ?? [])
}

// Signal of the page's `needs` results, in the shape needs() returned.
export function injectRouteData() {
  const state = stateOf(injectRouter())
  return computed(() => state()?.data ?? null)
}

// Signal<{ status: 'idle' | 'loading', to, from }>
export function injectNavigation() {
  const state = stateOf(injectRouter())
  return computed(() => state()?.navigation ?? { status: 'idle', to: null, from: null })
}

// Holds navigations while `when` (a signal, a function or a boolean) is true:
//   blocker = injectBlocker(this.dirty)
//   @if (blocker.state() === 'blocked') { <button (click)="blocker.proceed()">Leave</button> }
export function injectBlocker(when) {
  const router = injectRouter()
  const state = stateOf(router)
  const remove = router.block((info) => (typeof when === 'function' ? Boolean(when.length ? when(info) : when()) : Boolean(when)))
  inject(DestroyRef).onDestroy(remove)
  return {
    state: computed(() => (state()?.blocked ? 'blocked' : 'unblocked')),
    location: computed(() => state()?.blocked?.url ?? null),
    proceed: () => router.proceed(),
    reset: () => router.reset(),
  }
}

export function injectPrefetch() {
  return injectRouter().prefetch
}

// Signal: is `path` the current page (end: exactly) or one above it?
// For a link's active class: [class.active]="postsActive()"
export function injectIsActive(path, { end = false } = {}) {
  const router = injectRouter()
  const state = stateOf(router)
  return computed(() => {
    state()
    return router.isActive(path, { end })
  })
}
