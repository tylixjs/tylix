/** One entry of `router.routes` in tylix.config (contract/router/README.md, "Route table"). */
export interface RouteTableEntry {
  id?: string
  path?: string
  page?: string
  /** A layout file, nested layouts outermost first, or null for none. Absent: from the folders. */
  layout?: string | string[] | null
  meta?: Record<string, unknown>
  permissions?: string[]
  /** Nesting without a path segment. */
  group?: string
  children?: RouteTableEntry[]
}

export interface TableRoute {
  id: string
  path: string
  page: string
  /** null: the folders decide. */
  layouts: string[] | null
  meta: Record<string, unknown>
  permissions: string[]
  idFrom: 'file' | 'table'
}

export interface TableProblem {
  code: string
  severity: 'error' | 'warning'
  message: string
}

export function normalizeRouteTable(routes: RouteTableEntry[], options?: { files?: Iterable<string> | null }): { routes: TableRoute[]; problems: TableProblem[] }
export function tableFromPages(pages: Array<{ id: string; path: string; page?: string; file?: string; alias?: unknown }>): Array<{ id: string; path: string; page: string }>
