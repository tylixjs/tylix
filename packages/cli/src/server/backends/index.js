// The backends an app can pick with `backend` in tylix.config
// (rfcs/0002-go-and-java-backends.md, step B0).
//
// Node is the CLI itself. Every other backend is a compiled binary in the
// app's server/ folder, described to the CLI by a driver:
//
//   name, label             'rust', 'Rust'
//   toolchainName           what `tylix doctor` checks ('cargo')
//   buildCommand            shown while building ('cargo build')
//   releaseBuildCommand     shown while tylix build builds ('cargo build --release')
//   firstBuildNote          shown before the first dev build
//   dir(baseDir)            the backend's folder, relative ('server')
//   manifest(baseDir)       the file that marks it (server/Cargo.toml)
//   present(baseDir)        whether that file exists
//   toolchain()             the compiler command; throws with an install hint
//   toolchainVersion()      its version, for `tylix doctor`
//   build(baseDir, { release, onLine, env })
//                           resolves { ok, output, diagnostics }
//   compileErrors(output)   the errors in output, without progress lines
//   binary(baseDir, { release })
//                           the path of the built binary
//   versionProblem(baseDir, version)
//                           optional: how the backend's tylix library differs
//                           from this CLI's version, or null (`tylix doctor`)
//   testCommand(baseDir, args)
//                           { cmd, args } that runs the backend's tests
//   watches(rel)            whether a change to a file in dir() needs a rebuild
//   hints                   { jobs, schedule, seeders }: where to register them
//
// What the binary itself must do (serve, TYLIX_DESCRIBE=1, db:seed,
// queue:work, schedule:work, channels:work) is pinned in contract/describe.
// Running it, proxying to it and those commands are compiled.js, shared by
// every driver.

import go from './go.js'
import rust from './rust.js'

const DRIVERS = { rust, go }

// Every value `backend` accepts.
export const BACKENDS = ['node', ...Object.keys(DRIVERS)]

// The driver for a `backend` value; null for Node.
export function backendDriver(name) {
  if (name == null || name === 'node') return null
  const driver = DRIVERS[name]
  if (!driver) throw new Error(`Unknown backend "${name}": use ${BACKENDS.join(', ')}.`)
  return driver
}

// Every compiled backend's driver.
export function compiledDrivers() {
  return Object.values(DRIVERS)
}
