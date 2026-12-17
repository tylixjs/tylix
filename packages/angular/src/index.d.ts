// @tylix/angular: @tylix/angular/core plus what needs @angular/router.
import type { EnvironmentProviders, Signal } from '@angular/core'
import type { CanActivateFn } from '@angular/router'

export * from './core.js'

export const authGuard: CanActivateFn
export const guestGuard: CanActivateFn

/**
 * Keeps errors that reach Angular's ErrorHandler (a template that throws, a
 * failed navigation) in a signal, so the app can show an error page. A new
 * navigation clears it.
 */
export function provideAppErrorHandler(options?: { onError?: (error: unknown) => void }): EnvironmentProviders

/** The error status the server sent with this page, or null, as a signal. */
export function injectHttpError(): Signal<import('@tylix/client').HttpErrorInfo | null>
