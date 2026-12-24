export interface CookieOptions {
  maxAge?: number
  expires?: Date
  path?: string
  domain?: string
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Lax' | 'Strict' | 'None'
}

export declare function enhanceResponse<T extends import('node:http').ServerResponse>(
  res: T,
): T & {
  status(code: number): T
  json(data: unknown): T
  /** An HTML document, compressed like json() when it is big enough and the client accepts it. */
  html(text: string): T
  send(data?: unknown): T
  cookie(name: string, value: string, options?: CookieOptions): T
  clearCookie(name: string, options?: CookieOptions): T
  /** Send bytes, a string or a document with toBuffer() (PDF, workbook) as a download. */
  download(
    data: Uint8Array | ArrayBuffer | string | { toBuffer(): Promise<Uint8Array> },
    filename?: string,
    options?: { inline?: boolean; type?: string },
  ): Promise<T>
}
/** 'br' or 'gzip' to send this response with, or null (compression off, not accepted, or already encoded). Adds to Vary. */
export declare function responseEncoding(res: import('node:http').ServerResponse): 'br' | 'gzip' | null

/** A compressing stream for a response sent in pieces; flushPiece() sends what was written so far. */
export declare function createResponseEncoder(
  encoding: 'br' | 'gzip',
): import('node:zlib').BrotliCompress & import('node:zlib').Gzip & { flushPiece(): void }

/** Adds a request header to Vary, next to the ones already in it. */
export declare function addVary(res: import('node:http').ServerResponse, name: string): void
