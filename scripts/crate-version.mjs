// The Rust crates have the npm packages' version, in three places: the
// workspace's own version, what the crates ask of each other, and Cargo.lock.
import fs from 'node:fs'

const MANIFEST = 'crates/Cargo.toml'
const LOCK = 'crates/Cargo.lock'
const OWN = /(\[workspace\.package\][^[]*?\nversion = ")([^"]+)(")/
const BETWEEN = /^(tylix-[a-z]+ = \{ path = "[a-z-]+", version = "=)([^"]+)(")/gm
const LOCKED = /(\[\[package\]\]\nname = "(tylix(?:-[a-z]+)?)"\nversion = ")([^"]+)(")/g

// [[where, version], ...]
export function crateVersions() {
  const manifest = fs.readFileSync(MANIFEST, 'utf8')
  const found = [[`${MANIFEST}: version`, OWN.exec(manifest)?.[2]]]
  for (const m of manifest.matchAll(BETWEEN)) found.push([`${MANIFEST}: ${m[1].split(' ')[0]}`, m[2]])
  for (const m of fs.readFileSync(LOCK, 'utf8').matchAll(LOCKED)) found.push([`${LOCK}: ${m[2]}`, m[3]])
  return found
}

export function setCrateVersion(version) {
  const edit = (file, change) => fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')))
  edit(MANIFEST, (text) => text.replace(OWN, `$1${version}$3`).replace(BETWEEN, `$1${version}$3`))
  edit(LOCK, (text) => text.replace(LOCKED, `$1${version}$4`))
}
