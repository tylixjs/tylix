/** Maintenance mode: "tylix off" / "tylix on". */
export interface MaintenanceState {
  /** When the site went offline (ISO time), or null in a hand-written file. */
  since: string | null
  /** The message on the page and in the JSON answer; null for the default. */
  message: string | null
  /** Seconds, sent as Retry-After. */
  retryAfter: number | null
  /** The password's hash (@tylix/auth format), or null when there is none. */
  password: string | null
  /** The bypass cookie's value; a new one each time the site goes offline. */
  token: string | null
  /** Client IPs that are let through. */
  allow: string[]
}

export interface MaintenanceOptions {
  password?: string | null
  message?: string | null
  retryAfter?: number | string | null
  allow?: string[]
}

export const MAINTENANCE_FILE: string
export const MAINTENANCE_PATH: string
export const MAINTENANCE_COOKIE: string
export const MAINTENANCE_COOKIE_SECONDS: number
export const DEFAULT_MAINTENANCE_MESSAGE: string
/** The maintenance page's inline script: goes back to the app once it answers again. */
export const MAINTENANCE_LIVE_SCRIPT: string

/** storage/framework/maintenance.json in `baseDir` (default: the current folder). */
export function maintenanceFile(baseDir?: string): string
/** The current state, or null when the site is online. */
export function readMaintenance(baseDir?: string): Promise<MaintenanceState | null>
/** Takes the site offline, or changes the settings while it is. */
export function goOffline(baseDir?: string, options?: MaintenanceOptions): Promise<MaintenanceState>
/** Brings the site back; false when it was already online. */
export function goOnline(baseDir?: string): Promise<boolean>
/** A same-site path to return to after the password, else "/". */
export function maintenanceNext(value: unknown): string
/** The page browsers get while the site is offline. */
export function renderMaintenancePage(options?: {
  message?: string | null
  passwordForm?: boolean
  next?: string
  error?: string | null
}): string
export function createMaintenanceGate(baseDir?: string): {
  file: string
  current(): Promise<MaintenanceState | null>
  /** True when the request was answered (the site is offline and this visitor isn't let through). */
  intercept(req: unknown, res: unknown, options?: { wantsHtml?: boolean }): Promise<boolean>
}
/** Whether the folder looks like an app (has tylix.config or package.json). */
export function looksLikeApp(baseDir?: string): boolean
export function plainIp(ip: unknown): string
