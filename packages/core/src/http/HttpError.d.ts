export declare const STATUS_TEXT: Record<number, string>
export declare const STATUS_MESSAGE: Record<number, string>

export interface HttpErrorOptions {
  /** Show `message` to the visitor. Default: true for 4xx, false for 5xx. */
  expose?: boolean
  /** Extra response headers, e.g. { 'Retry-After': '60' }. */
  headers?: Record<string, string>
  cause?: unknown
}

/** An error with an HTTP status. The server answers with that status. */
export declare class HttpError extends Error {
  constructor(status?: number, message?: string, options?: HttpErrorOptions)
  readonly name: 'HttpError'
  readonly status: number
  readonly statusCode: number
  readonly expose: boolean
  readonly headers: Record<string, string>
  readonly hasCustomMessage: boolean
}

export declare function isHttpError(err: unknown): err is HttpError

/**
 * Stops the request with `status`: JSON for API calls, the app's
 * app/pages/errors/<status>.tyx page (or the built-in one) for browsers.
 */
export declare function abort(status: number, message?: string, options?: HttpErrorOptions): never

export declare function describeStatus(status: number, message?: string): { title: string; message: string }
