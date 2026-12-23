export interface StoredFile {
  key: string
  url: string
  size: number
  type: string
}

export interface PutOptions {
  type?: string
  /** For a file on disk: move it instead of copying it (local storage). */
  move?: boolean
  size?: number
  sha256?: string
}

export interface Storage {
  readonly driver: string
  /** Stores bytes, or the file at a path, under `key`. */
  put(key: string, source: string | Uint8Array, options?: PutOptions): Promise<{ key: string; url: string }>
  /** A missing file is fine. */
  delete(key: string): Promise<void>
  url(key: string): string
  /** S3: a link that works for `seconds` (default 3600). Local: url(key). */
  signedUrl(key: string, seconds?: number): string
}

/** The app's storage (STORAGE_DRIVER). */
export declare const storage: Storage
export declare function createStorage(env?: Record<string, string | undefined>, options?: { fetch?: typeof fetch }): Storage
export declare function getStorage(): Storage
export declare function setStorage(storage: Storage | null): void
