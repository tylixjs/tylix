import type { PublicSession } from '../web.js'
export interface PasskeyInfo {
  id: number | string
  name: string
  createdAt: string | null
  lastUsedAt: string | null
}
export interface ActivityEvent {
  type: string
  method: string | null
  ip: string | null
  userAgent: string | null
  at: string
}
/** Whether this browser has passkeys at all. */
export declare function passkeysSupported(): boolean
export interface AuthClient {
  /** fetch() with credentials that refreshes once on 401 and replays the request. */
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  refresh(): Promise<boolean>
  session(): Promise<{ userId: string | number; session: PublicSession | null; user?: unknown } | null>
  sessions(): Promise<PublicSession[]>
  revokeSession(id: string): Promise<boolean>
  /** Signs in with a passkey this device has. Rejects when the person closes the dialog or the server refuses. */
  signInWithPasskey(options?: { remember?: boolean }): Promise<Record<string, unknown>>
  /** Adds a passkey to the signed-in account. */
  addPasskey(name?: string): Promise<PasskeyInfo>
  passkeys(): Promise<PasskeyInfo[]>
  removePasskey(id: number | string): Promise<boolean>
  /** Mails a link that signs in once; says nothing about whether the address is registered. */
  sendSignInLink(email: string, options?: { returnTo?: string }): Promise<void>
  /** The account's latest sign-ins and changes, newest first. */
  activity(): Promise<ActivityEvent[]>
  signOut(options?: { everywhere?: boolean }): Promise<void>
  /** Fires in every tab when any tab signs out or a refresh fails. */
  onSignOut(listener: () => void): () => void
  close(): void
}
export declare function createAuthClient(options?: { baseUrl?: string; basePath?: string; fetch?: typeof fetch; onSignOut?: () => void }): AuthClient
