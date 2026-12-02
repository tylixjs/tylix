# Tylix Rust backend (`tylix-rs`)

The Rust side of `backend: 'rust'` (see `rfcs/0001-rust-backend.md`). Apps
keep their `.tyx` pages, database and CLI; these crates serve the API.

| Crate | Status |
|---|---|
| `tylix-auth` | R0: password hashes, keyring, tokens, refresh hashes, cookies. Passes `contract/auth/vectors.json`. |

## Working on it

Needs Rust 1.88+ and a C toolchain for linking (`sudo dnf install gcc` /
`sudo apt install build-essential`).

```sh
cd crates
cargo test                                  # unit tests + the auth contract
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

## The contract

`contract/auth/vectors.json` is generated from `@tylix/auth` by
`node scripts/auth-vectors.mjs`, and `crates/tylix-auth/tests/contract.rs`
replays it: hashes made by Node must verify here, tokens signed by Node
must verify (or be refused with the same error text) here, and the keys,
key ids and refresh hashes must be identical. CI checks both sides
(`npm run test:contract` and `cargo test`). Change the vectors only when the
contract itself changes, and say so in the commit.
