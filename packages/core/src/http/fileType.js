// What an uploaded file is, from its first bytes (contract/http/uploads.md,
// "The type of a file"). The Rust and Go servers have the same table.

// type -> the extension a stored file gets.
const EXTENSIONS = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/x-icon': '.ico',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/gzip': '.gz',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'text/markdown': '.md',
  'application/json': '.json',
  'application/epub+zip': '.epub',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.oasis.opendocument.text': '.odt',
  'application/vnd.oasis.opendocument.spreadsheet': '.ods',
  'application/vnd.oasis.opendocument.presentation': '.odp',
}

// Types known by their bytes: a file that claims one without having them
// isn't one.
const SIGNED = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/heic', 'image/bmp', 'image/tiff', 'image/x-icon',
  'application/pdf', 'application/zip', 'application/gzip', 'video/mp4', 'video/quicktime', 'video/webm',
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/flac', 'text/html', 'image/svg+xml',
])
const ZIPPED = /^application\/(?:vnd\.openxmlformats-officedocument\.|vnd\.oasis\.opendocument\.|epub\+zip$)/
const MIME = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/
export const SNIFF_BYTES = 512
const UNKNOWN = 'application/octet-stream'

function signature(head) {
  const at = (offset, text) => head.length >= offset + text.length && head.toString('latin1', offset, offset + text.length) === text
  if (at(0, '\x89PNG\r\n\x1a\n')) return 'image/png'
  if (at(0, '\xff\xd8\xff')) return 'image/jpeg'
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'image/gif'
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp'
  if (at(0, 'RIFF') && at(8, 'WAVE')) return 'audio/wav'
  if (at(4, 'ftyp')) {
    const brand = head.toString('latin1', 8, 12)
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
    if (['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'image/heic'
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4'
  }
  if (at(0, 'BM') && at(6, '\0\0\0\0')) return 'image/bmp'
  if (at(0, 'II*\0') || at(0, 'MM\0*')) return 'image/tiff'
  if (at(0, '\0\0\x01\0')) return 'image/x-icon'
  if (at(0, '%PDF-')) return 'application/pdf'
  if (at(0, 'PK\x03\x04') || at(0, 'PK\x05\x06')) return 'application/zip'
  if (at(0, '\x1f\x8b')) return 'application/gzip'
  if (at(0, '\x1aE\xdf\xa3')) return 'video/webm'
  if (at(0, 'ID3') || at(0, '\xff\xfb') || at(0, '\xff\xf3') || at(0, '\xff\xf2')) return 'audio/mpeg'
  if (at(0, 'OggS')) return 'audio/ogg'
  if (at(0, 'fLaC')) return 'audio/flac'
  // Markup, by its first tag: past a byte order mark, spaces, comments and
  // an XML declaration.
  let text = head.toString('latin1').toLowerCase().replace(/^\xef\xbb\xbf/, '').replace(/^[ \t\r\n]+/, '')
  for (;;) {
    const skipped = /^(?:<\?xml[^>]*>|<!--[^]*?-->|<!doctype svg[^>]*>)[ \t\r\n]*/.exec(text)
    if (!skipped) break
    text = text.slice(skipped[0].length)
  }
  if (/^<svg[ \t\r\n>/]/.test(text)) return 'image/svg+xml'
  if (/^<(?:!doctype html|html|head|body|script|iframe|style|title)[ \t\r\n>/]/.test(text)) return 'text/html'
  return null
}

export function fileType(head, claimed) {
  const said = String(claimed ?? '').split(';')[0].trim().toLowerCase()
  const found = signature(head)
  if (found === 'application/zip' && ZIPPED.test(said)) return said
  if (found) return found
  return MIME.test(said) && !SIGNED.has(said) && !ZIPPED.test(said) ? said : UNKNOWN
}

export function typeAllowed(type, types) {
  return !types.length || types.some((t) => t === type || t === '*/*' || (t.endsWith('/*') && type.startsWith(t.slice(0, -1))))
}

export function extensionOf(type) {
  return Object.hasOwn(EXTENSIONS, type) ? EXTENSIONS[type] : '.bin'
}
