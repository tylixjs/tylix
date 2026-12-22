// What Tinker never prints, and never writes to its history file.

const MASK = '••••••••'

// Names whose values are never printed: AUTH_SECRET, DATABASE_PASSWORD,
// "secret", "password", "apiKey", "STRIPE_KEY", "accessToken", ...
const SECRET_KEY = /secret|passw(or)?d|api[_-]?key|private[_-]?key|(^|_)key$|token$/i

// user:password@ inside a URL, e.g. mongodb://user:pass@host
const URL_CREDENTIALS = /(\/\/[^:@/\s]*:)[^@/\s]+@/g

export function maskValue(key, value) {
  if (typeof value !== 'string' || value === '') return value
  if (SECRET_KEY.test(key)) return MASK
  return value.replace(URL_CREDENTIALS, `$1${MASK}@`)
}

// Deep copy of a config object with every secret masked.
export function maskConfig(node, key = '') {
  if (Array.isArray(node)) return node.map((item) => maskConfig(item, key))
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, maskConfig(v, k)]))
  }
  return maskValue(key, node)
}

// password: "x", password = 'x', { "apiKey": `x` }, user.token === "x"
const ASSIGNED = /([\w$-]+)["'`]?\s*\]?\s*[:=]{1,3}\s*(["'`])(?!\2)/g
// where("token", "x"), where("token", "=", "x")
const ARGUMENT = /(["'`])([\w$.-]+)\1\s*,\s*(["'`])(?!\3)/g
// A JSON Web Token.
const JWT = /\beyJ[\w-]{8,}\.[\w-]+/

// Whether a line of code seems to hold a secret: a text value given to a
// password, token, secret or key; credentials in a URL; a token; or the
// value of a secret environment variable.
export function looksSecret(line, env = process.env) {
  for (const [, name] of line.matchAll(ASSIGNED)) if (SECRET_KEY.test(name)) return true
  for (const [, , name] of line.matchAll(ARGUMENT)) if (SECRET_KEY.test(name)) return true
  if (line.search(URL_CREDENTIALS) !== -1 || JWT.test(line)) return true
  return Object.entries(env).some(([key, value]) => value && value.length >= 8 && SECRET_KEY.test(key) && line.includes(value))
}
