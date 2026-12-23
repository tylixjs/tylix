import type { StoredFile } from '../storage/index.js'

export declare const UPLOAD_MARK: unique symbol

export interface UploadOptions {
  /** Per file: bytes, or a size such as "2mb". Default 10 MB. */
  maxBytes?: number | string
  /** Files in one request. Default 10. */
  maxFiles?: number
  /** Types allowed, such as "image/png" or "image/*". Default any. */
  types?: string | string[]
}

export declare class UploadedFile {
  /** The form field it came in. */
  field: string
  /** What the client called it: to show, never to use as a path. */
  name: string
  /** What it is, by its bytes. */
  type: string
  size: number
  sha256: string
  /** Where it is until the request is done. */
  path: string
  /** Moves it to the app's storage, under a random name in `folder`. */
  store(folder?: string): Promise<StoredFile>
}

/**
 * Route middleware that takes files (multipart/form-data): req.files and
 * req.file(field) have them, req.body the text fields. Put guards before it.
 */
export declare function upload(
  options?: UploadOptions,
): (req: any, res: any, next: () => unknown) => Promise<unknown>
