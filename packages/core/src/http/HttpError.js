// An error that already knows its HTTP status. Throw it (or call abort())
// anywhere a request runs: the server answers with that status instead of
// a 500, as JSON for API calls and as the app's error page
// (app/pages/errors/<status>.tyx) for browser navigations.
//
//   import { abort } from '@tylix/core'
//   if (!post) abort(404)
//   if (post.ownerId !== req.user.userId) abort(403, "This post isn't yours.")
//
// 4xx errors are the client's doing and are not logged as failures. Their
// message is shown to the visitor, so keep secrets out of it. A 5xx
// message is only shown when `expose: true` is passed.

export const STATUS_TEXT = {
  400: 'Bad request',
  401: 'Sign in required',
  402: 'Payment required',
  403: 'Access denied',
  404: 'Page not found',
  405: 'Method not allowed',
  408: 'Request timed out',
  409: 'Conflict',
  410: 'Gone',
  413: 'Upload too large',
  419: 'Page expired',
  422: 'Unprocessable request',
  429: 'Too many requests',
  500: 'Something went wrong',
  501: 'Not implemented',
  502: 'Bad gateway',
  503: 'Service unavailable',
  504: 'Gateway timeout',
}

export const STATUS_MESSAGE = {
  400: "The request couldn't be understood. Check the link and try again.",
  401: 'Sign in to see this page.',
  402: 'This needs an active plan.',
  403: "You don't have permission to see this page.",
  404: "The page you're looking for doesn't exist or has been moved.",
  405: "This address doesn't accept that kind of request.",
  408: 'The request took too long. Please try again.',
  409: 'Something changed while you were working. Reload and try again.',
  410: 'This page has been removed.',
  413: 'What you sent is too large.',
  419: 'This page expired. Reload it and try again.',
  422: "Some of what you sent isn't valid.",
  429: "You're going a little fast. Wait a moment and try again.",
  500: 'The server hit an unexpected error. Please try again in a moment.',
  501: "This isn't available yet.",
  502: 'A service this page depends on did not answer properly.',
  503: "We're down for maintenance or overloaded. Please try again shortly.",
  504: 'A service this page depends on took too long to answer.',
}

export class HttpError extends Error {
  constructor(status = 500, message, { expose, headers, cause } = {}) {
    const code = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
    super(message ?? STATUS_TEXT[code] ?? 'Error', cause ? { cause } : undefined)
    this.name = 'HttpError'
    this.status = code
    this.statusCode = code
    // Whether `message` may be shown to the visitor.
    this.expose = expose ?? code < 500
    this.headers = headers ?? {}
    this.hasCustomMessage = message !== undefined
  }
}

export function isHttpError(err) {
  return err instanceof HttpError || err?.name === 'HttpError'
}

// Stops the request with `status`. Never returns.
export function abort(status, message, options) {
  throw new HttpError(status, message, options)
}

// The title and message for an error page, for any status.
export function describeStatus(status, message) {
  const family = status >= 500 ? 500 : 400
  return {
    title: STATUS_TEXT[status] ?? STATUS_TEXT[family],
    message: message ?? STATUS_MESSAGE[status] ?? STATUS_MESSAGE[family],
  }
}
