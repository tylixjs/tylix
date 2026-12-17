# Router benchmarks

The numbers behind the Tylix router (docs/roadmap/ROUTER.md, section 10). The router's matcher is
measured in JavaScript, Rust and Go against other routers. Client navigation is measured with the
classic engine, the router engine and plain document loads.

This folder isn't part of the workspaces, the release or the dependency check. Nothing shipped
imports it. Its two optional dependencies (`find-my-way`, `path-to-regexp`) are only for
comparison.

## Run them

```sh
cd bench/router && npm install && cd ../..      # adds find-my-way and path-to-regexp
node --expose-gc bench/router/run.mjs            # JS matchers (--sizes, --runs, --json, --app <dir>)
node bench/router/navigation.mjs                 # client navigation in Chromium (--navs, --runs, --json)
cd go && go test ./router -run '^$' -bench . -benchmem -count 5
cargo run --release -p tylix-router --example bench 7    # from crates/
```

`navigation.mjs` uses `playwright-core` from the repository root and a Chromium already on the
machine (set `CHROMIUM_PATH` otherwise).

## Method

- **Route tables.** N routes, a quarter of each shape: `/rI/about`, `/rI/posts/:id`,
  `/api/v1/rI/:team/members/:id`, `/rI/posts/:id/edit`. The lookups target the route an eighth of
  the way into the table:
  - **static**: no params;
  - **param**: one param;
  - **deep**: six segments, two params;
  - **miss**: nothing matches.
  All three languages use the same tables and paths.
- **JS.** Each figure is the median of 7 runs. Each run does 2,000 warm-up lookups, then doubles the
  count until one timing takes over 200 ms. Build time is one build. Heap is the median of three
  extra tables kept alive, measured after a forced garbage collection.
- **Go.** `testing.B`, 5 counts, and the median of them is reported. ServeMux gets the same table
  in Go 1.22 pattern syntax (`GET /rI/posts/{id}`). Its lookup is `mux.Handler(req)` on a
  pre-built request.
- **Rust.** A standard-library harness (`examples/bench.rs`) with the same warm-up and doubling as
  JS, median of 7.
- **Navigation.** One app with a layout and 20 pages, each a 100-row keyed list and a link to the
  next page. It is built three ways:
  - the classic engine;
  - the router engine;
  - no client navigation, so every link loads a new document.
  Each run has a warm-up lap round the pages, then 100 timed navigations. A navigation is timed
  from Node, from the click until the next page's rows are in the DOM, so every mode pays the
  same DevTools-protocol round trip. The modes alternate within each run. The medians of 7 runs
  are reported with their range. Heap growth is the page's JS heap after a forced collection,
  after the navigations minus before them.
- **Competitors** run with their defaults: `find-my-way` as Fastify configures it, and
  `path-to-regexp`'s `match()` tried in order (how Express-style routers use it).
- **Noise.** The machine is a laptop with the `powersave` governor. Runs of the same build differ
  by about 10%, and a throttled patch can halve one size's numbers for every implementation
  (seen once and rerun). Compare implementations within one table, not across machines.

**Machine (2026-12-17):**
- Intel Core i7-7600U (2 cores, 4 threads), 7.6 GiB RAM, Linux 7.3 (Fedora 45).
- Node 22.23.4, Go 1.27.4, rustc 1.100.1, Chromium 158.0.8127.107.
- find-my-way 9.3.0, path-to-regexp 8.2.0.

## Results

### JavaScript: lookups per second (higher is better)

| Routes | Implementation | static | param | deep | miss | build | heap |
|---|---|---|---|---|---|---|---|
| 100 | **Tylix `createMatcher`** | 24.0M | 1.59M | 1.07M | 2.74M | 3.7 ms | 80 KB |
| 100 | Tylix core `Router` | 1.63M | 1.21M | 0.80M | 1.77M | 0.9 ms | 83 KB |
| 100 | find-my-way | 5.02M | 2.33M | 1.89M | 4.26M | 10.7 ms | 205 KB |
| 100 | path-to-regexp, in order | 0.54M | 0.31M | 0.42M | 0.24M | 3.9 ms | 67 KB |
| 100 | in-order scan (Rust/Go pages before RT3) | 1.35M | 1.20M | 0.72M | 0.67M | 0.2 ms | 17 KB |
| 1,000 | **Tylix `createMatcher`** | 20.0M | 1.52M | 1.03M | 2.41M | 7.1 ms | 780 KB |
| 1,000 | Tylix core `Router` | 1.50M | 1.28M | 0.91M | 1.85M | 2.9 ms | 811 KB |
| 1,000 | find-my-way | 4.38M | 2.55M | 1.69M | 4.11M | 84 ms | 2.0 MB |
| 1,000 | path-to-regexp, in order | 25k | 23k | 24k | 11k | 12.5 ms | 641 KB |
| 1,000 | in-order scan | 194k | 189k | 110k | 92k | 0.3 ms | 173 KB |
| 10,000 | **Tylix `createMatcher`** | 35.7M | 1.59M | 1.09M | 2.48M | 87 ms | 7.7 MB |
| 10,000 | Tylix core `Router` | 1.61M | 1.19M | 0.84M | 1.75M | 22 ms | 8.0 MB |
| 10,000 | find-my-way | 4.17M | 2.40M | 1.68M | 3.12M | 1,583 ms | 19.7 MB |
| 10,000 | path-to-regexp, in order | 1k | 1k | 1k | <1k | 116 ms | 6.1 MB |
| 10,000 | in-order scan | 19k | 19k | 11k | 9k | 4.1 ms | 1.7 MB |

- **Static paths:** Tylix is the fastest, 4.6 to 8.6 times find-my-way. A path without params that the
  tree itself answers with that route is kept in a map, checked when the table is built (RT11).
- **Params:** find-my-way is 1.5 to 1.8 times faster on param and deep lookups, and 1.3 to 1.7
  times on misses.
- **Build and memory:** Tylix builds 10,000 routes 18 times faster than find-my-way and holds 40%
  of its heap.
- Core's `Router` (the Node server's API router) is unchanged by RT11.

### Go: nanoseconds per lookup (lower is better)

| Routes | Implementation | static | param | deep | miss | build |
|---|---|---|---|---|---|---|
| 100 | **Tylix `router.Find`** | 59 | 312 | 467 | 153 | 0.17 ms |
| 100 | `net/http` ServeMux | 181 | 250 | 429 | 1,003 | 0.29 ms |
| 100 | in-order scan | 212 | 221 | 414 | 383 | |
| 1,000 | **Tylix** | 67 | 383 | 579 | 178 | 1.8 ms |
| 1,000 | ServeMux | 178 | 264 | 414 | 1,034 | 4.3 ms |
| 1,000 | in-order scan | 1,231 | 1,349 | 2,816 | 2,956 | |
| 10,000 | **Tylix** | 68 | 411 | 549 | 178 | 24 ms |
| 10,000 | ServeMux | 164 | 261 | 438 | 1,143 | 189 ms |
| 10,000 | in-order scan | 12,342 | 11,748 | 26,828 | 27,477 | |

- **Static and misses:** Tylix is 2.4 to 3 times faster than ServeMux on static paths and about 6
  times on misses.
- **Params:** ServeMux is 1.25 to 1.6 times faster on param lookups and 1.1 to 1.4 times on deep
  ones.
- **Build:** Tylix builds 10,000 routes 8 times faster.

### Rust: nanoseconds per lookup (lower is better)

| Routes | Implementation | static | param | deep | miss | build |
|---|---|---|---|---|---|---|
| 100 | **Tylix `Router::find`** | 36 | 220 | 407 | 121 | 0.17 ms |
| 100 | in-order scan | 177 | 207 | 405 | 391 | |
| 1,000 | **Tylix** | 37 | 206 | 438 | 119 | 1.3 ms |
| 1,000 | in-order scan | 1,217 | 1,244 | 2,389 | 3,156 | |
| 10,000 | **Tylix** | 34 | 204 | 397 | 118 | 13 ms |
| 10,000 | in-order scan | 16,761 | 16,022 | 25,718 | 36,016 | |

- `matchit`, the Rust router axum uses, isn't measured. The crate has no dependencies, and adding
  one only for a benchmark needs its own bench crate. That is left for later.
- RT11 moved the tree's segment maps to a fixed hash (only the app's own patterns are inserted, so
  request paths can't flood a bucket). That made param lookups about 15% faster and deep lookups
  about 30%.

### Client navigation: milliseconds per navigation (lower is better)

| Mode | Median | Range of the 7 run medians | p90 | Heap growth after 100 navigations | Runtime (gzip) |
|---|---|---|---|---|---|
| Classic engine | 25.4 | 24.2 to 30.8 | 34.9 | 0.28 MB | 58.7 KB |
| Router engine | 27.4 | 25.8 to 30.2 | 46.1 | 0.28 MB | 63.9 KB |
| Document loads | 92.7 | 88.9 to 103.7 | 134.4 | (new document) | |

- **Client navigation vs document loads:** both engines are 3.4 to 3.6 times faster than loading
  each page as a new document.
- **Router vs classic:** the router engine is about 2 ms (8%) slower than classic at the median,
  and its p90 is higher. The ranges overlap, but the gap appeared in every run so far, so it's
  treated as real. It has to be closed before the router engine becomes the default in 3.0 (RG7).
- **Memory:** neither engine leaks. The heap grows the same 0.28 MB over 100 navigations.
- **Not measured yet:** React Router, TanStack Router, Vue Router and Angular's router. That needs
  the same app written in each framework.
