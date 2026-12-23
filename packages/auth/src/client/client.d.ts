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
/** A QR code to draw: <svg viewBox="0 0 {size} {size}"><path d="{path}" /></svg>, black on white. */
export interface QrCode {
  size: number
  path: string
}
export declare function qrCode(text: string): QrCode
export interface TwoFactorStatus {
  enabled: boolean
  confirmedAt: string | null
  recoveryCodesLeft: number
}
export interface TwoFactorSetup {
  /** For typing into the app by hand. */
  secret: string
  uri: string
  qr: QrCode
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
  twoFactor(): Promise<TwoFactorStatus>
  /** A secret for the authenticator app. Two-factor stays off until confirmTwoFactor(). */
  startTwoFactor(password: string): Promise<TwoFactorSetup>
  /** Turns two-factor on with the app's first code. Resolves the recovery codes, to show once. */
  confirmTwoFactor(code: string): Promise<string[]>
  /** Replaces the recovery codes. code: one from the app, or a recovery code. */
  newRecoveryCodes(code: string): Promise<string[]>
  disableTwoFactor(code: string): Promise<void>
  /** The second step of a sign-in that answered { twoFactor: true }. */
  finishSignIn(code: string): Promise<Record<string, unknown>>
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
