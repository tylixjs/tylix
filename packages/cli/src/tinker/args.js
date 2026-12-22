export const TINKER_USAGE = `Usage: tylix tinker [--eval "code" | --file script.js] [options]
  --file <path>        run a file with Tinker's names in scope
  --read-only          the database refuses every write
  --production         open the production database (read-only unless --write)
  --write              with --production: allow changes; deletes ask first
  --safe               ask before deletes and bulk updates
  --yes                with --eval or --file: delete without a question
  --connection <url>   use this database instead of the app's (TINKER_DATABASE_URL)
  --verbose            with --eval or --file: print an error's stack
  --build              Rust and Go: build the backend first, not when it is needed
  --history            save the history (production sessions don't by default)
  --no-history         don't save it (TINKER_HISTORY=0)`

const FLAGS = {
  '--production': ['production', true],
  '--write': ['write', true],
  '--read-only': ['readOnly', true],
  '--safe': ['safe', true],
  '--yes': ['yes', true],
  '--verbose': ['verbose', true],
  '--build': ['build', true],
  '--history': ['history', true],
  '--no-history': ['history', false],
}
const VALUES = { '--file': 'file', '--eval': 'evalCode', '-e': 'evalCode', '--connection': 'connection' }

// The options of `tylix tinker`, or { problem } for one it doesn't know: a
// mistyped --read-only must not open a session that writes.
export function parseTinkerArgs(args) {
  const options = {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (Object.hasOwn(FLAGS, arg)) {
      const [name, value] = FLAGS[arg]
      options[name] = value
      continue
    }
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1
    const name = equals === -1 ? arg : arg.slice(0, equals)
    if (!Object.hasOwn(VALUES, name)) return { problem: `Unknown option: ${name}` }
    const value = equals === -1 ? args[++i] : arg.slice(equals + 1)
    if (value === undefined) return { problem: `${name} needs a value.` }
    options[VALUES[name]] = value
  }
  if (options.file !== undefined && options.evalCode !== undefined) return { problem: 'Choose one: --eval or --file.' }
  return options
}
