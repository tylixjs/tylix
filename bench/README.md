# HTTP benchmarks

For Tylix (Node, Rust, Go) against Laravel and AdonisJS on static files
and a JSON route, see [frameworks/](frameworks/README.md).

Tylix's server (`@tylix/core`) against plain `node:http`, Fastify, Hono and
Express, on the same three routes:

- `GET /hello`: a small JSON response
- `GET /users/:id`: a route parameter, with 50 other routes registered first
- `POST /echo`: a JSON body parsed and sent back

Each server runs in its own process; [autocannon](https://github.com/mcollina/autocannon)
sends the load. Tylix runs without its access log by default, like the
others (Fastify logs nothing unless asked).

```sh
cd bench
npm install
npm run bench                                   # all servers, 5s per scenario
node run.mjs --only tylix,fastify --duration 10
TYLIX_ACCESS_LOG=true node run.mjs --only tylix # with the access log
BENCH_WORKERS=4 node run.mjs --only tylix-workers
node run.mjs --json results.json                # save the numbers
```

Numbers depend on the machine: compare servers within one run, and run the
load generator on a separate machine when measuring workers, or it takes
CPU from the servers it measures.

This folder is not part of the workspaces; its dependencies are only for
measuring and never reach a Tylix app.

## Regression gate (CI)

`gate.mjs` runs Tylix's server and plain `node:http` in turns, three
rounds of the three scenarios above, and compares each scenario's
ratio (Tylix req/s ÷ `node:http` req/s, median round) with
`baseline.json`. Ratios, not req/s, so it works on any machine. CI fails
when one falls more than 20% below the baseline (a run moves about 5%).

```sh
cd bench
node gate.mjs             # check
node gate.mjs --update    # after a change that is meant to cost speed, or makes it faster
```

To see where the time goes, profile the server; profiles land in
`bench/prof/`, which git ignores:

```sh
node --cpu-prof --cpu-prof-dir prof servers/tylix.mjs
```

## Server-rendered pages

`pages.mjs` builds a small app with `ssr: true` and measures one page three
ways on Node, Rust and Go: rendered for each request, kept by a route rule
(`cache: { server: '1m' }`), and prerendered by `tylix build`. It takes about
a minute (the first Rust release build longer).

```bash
node pages.mjs [--duration 4] [--connections 50] [--only node,rust,go]
```

## Browser benchmark for `.tyx` pages

`client/` measures what a `.tyx` page does in the browser: the classic
table-of-rows operations (create, replace, update every 10th row, select,
swap, remove, append, clear) on a `.tyx` page, the same page with one
component per row, and a hand-written vanilla baseline, in headless
Chromium. It uses `playwright-core` from the repository root and a browser
already on the machine (`CHROMIUM_PATH` if it isn't found), so it needs no
`npm install` here.

```sh
node bench/client/run.mjs                          # all pages, 10 runs each
node bench/client/run.mjs --only tyx,vanilla --runs 20
node bench/client/run.mjs --json after.json        # save the medians
node bench/client/run.mjs --compare before.json    # % change per number
node bench/client/run.mjs --compiler ../main/packages/compiler  # another compiler
```

Each run reloads the page and waits for it to be painted; the time is one
click (the handler, the DOM updates and the layout they force), read inside
the page. Memory is the JS heap after a forced garbage collection: with
1,000 rows, and after five create/clear cycles, which should land back near
the empty page. Read the Tylix columns against vanilla on the same run.
