
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CookieOptions } from './enhanceResponse.js'

export interface TylixRequest extends IncomingMessage {
  params: Record<string, string>
  query: Record<string, string>
  cookies: Record<string, string>
  body: Record<string, unknown>
  /** The body exactly as sent, as text ("" without one). */
  rawBody: string
  user?: Record<string, unknown>
  /** The files of a route with upload(). */
  files: UploadedFile[]
  /** The first file of a form field, or null. */
  file(field: string): UploadedFile | null
}

export interface TylixResponse extends ServerResponse {
  status(code: number): TylixResponse
  json(data: unknown): TylixResponse
  send(data?: unknown): TylixResponse
  cookie(name: string, value: string, options?: CookieOptions): TylixResponse
  clearCookie(name: string, options?: CookieOptions): TylixResponse
  /**
   * Send bytes, a string, a document with toBuffer() (PDF, workbook) or a
   * stream or async iterable of bytes (xlsxStream()) as a download.
   */
  download(
    data: Uint8Array | ArrayBuffer | string | { toBuffer(): Promise<Uint8Array> } | AsyncIterable<Uint8Array | string> | ReadableStream<Uint8Array>,
    filename?: string,
    options?: { inline?: boolean; type?: string },
  ): Promise<TylixResponse>
}