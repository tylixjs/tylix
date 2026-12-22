export interface SanitizeHtmlOptions {
  /** Tags to allow besides the default ones, e.g. ['video']. Tags that run code can't be. */
  tags?: string[]
  /** Attributes to allow besides the default ones, by tag ('*' for every tag), e.g. { a: ['target'], '*': ['class'] }. */
  attributes?: Record<string, string[]>
}
/** HTML from somebody else, made safe to show: only the allowed tags and attributes come out. */
export function sanitizeHtml(html: unknown, options?: SanitizeHtmlOptions): string
/** Marks HTML as the app's own, for `{{@html}}`. Changes nothing in it. */
export function trusted(html: unknown): string
