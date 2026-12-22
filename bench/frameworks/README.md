# Tylix against Laravel and AdonisJS

How Tylix's three servers (Node, Rust and Go) compare with Laravel's three
(PHP, and the Go and Rust frameworks Laravel released as betas in December
2026) and AdonisJS when they serve files from `public/`, and on one small
JSON route for reference. Each server is set up the way its own docs set it
up for production, gets one CPU core, and serves the same files.

```sh
node bench/frameworks/setup.mjs     # once; again after changing Tylix
node bench/frameworks/run.mjs       # about 26 minutes; leave the machine alone
node bench/frameworks/run.mjs --only tylix-node,laravel-php --duration 5 --rounds 1
node bench/frameworks/run.mjs --json results.json --md results.md
```

`setup.mjs` needs PHP 8.3+ with Composer, Apache httpd with `mod_brotli`
and PHP-FPM (for Laravel PHP), Rust 1.99+ and Go 1.27+ (for Laravel's and
Tylix's binaries and the load generator), and Node 22. The first Laravel
Rust build takes about 12 minutes. Everything it creates goes in `apps/`
and `bin/`, which are not in git.

## What is measured

| Scenario | Request |
|---|---|
| json | `GET /api/conformance/small` → `{"ok":true}` (the framework's router, no database) |
| css | `GET /app.css`, 32 KB, no `Accept-Encoding` |
| css-br | the same with `Accept-Encoding: gzip, deflate, br`, as a browser sends it |
| css-304 | the same file revalidated as a browser does it: `If-None-Match` and `If-Modified-Since` with whichever of ETag and Last-Modified the server gave |
| photo | `GET /photo.jpg`, 512 KB |
| range | `GET /video.mp4` (8 MB) with `Range: bytes=0-1048575`, as a video player seeks |

The servers:

| Name | Setup |
|---|---|
| tylix-node | `tylix start`, `NODE_ENV=production`, one process |
| tylix-rust | the Rust server, release build (the `contract/http` fixture app) |
| tylix-go | the Go server (the same fixture app) |
| adonis | AdonisJS 6, slim starter kit, `node ace build`, `@adonisjs/static` |
| laravel-rust | Laravel for Rust (beta): the `laravel/rust` application skeleton, `cargo build --release`, serving `public/` itself |
| laravel-go | Laravel for Go (beta): the `laravel/go` application skeleton, `go build`, serving `public/` itself |
| laravel-php | Laravel 13, config and routes cached (`php artisan optimize`), OPcache on. Apache httpd 2.4 (event MPM) serves `public/` and passes PHP to PHP-FPM (8 workers), with the `.htaccess` rules inline and `mod_brotli`/`mod_deflate` on for text |

The two skeletons are checked out at fixed commits (`setup.mjs`), with
SQLite as their database driver, as the PHP app has; no route measured here
uses a database.

Laravel PHP never touches a static file: Apache serves it, written in C,
with `sendfile`. That is how Laravel is deployed, so it is what a Laravel
app's visitors get. Laravel Octane (FrankenPHP, Swoole or RoadRunner) would
make its JSON route much faster; it is not included here. AdonisJS is
version 6: version 7 needs Node 24.

## Method

- **One core per server.** Each server runs pinned to CPU 0 with `taskset`,
  whatever its process model (Apache's and PHP-FPM's workers included).
  CPU 0's hyperthread sibling is left idle, since it shares the core.
- **The load generator** is `load/` (Go, no dependencies), run on the
  other cores: 50 HTTP/1.1 keep-alive connections, one request at a time
  on each, as browsers use a connection. It reads every response in full.
  At 36,000 requests a second it uses about a quarter of its cores, so the
  server is always what limits the numbers. ApacheBench was not used
  because it speaks HTTP/1.0, where Node closes the connection after every
  304. Autocannon was not used either: it parses each body in JavaScript
  and tops out at about 125 MB/s.
- **10 seconds** per scenario after a 2-second warm-up, **3 rounds**, each
  round going through every server in turn and starting with a different
  one. The tables show the median round, with all three alongside. (A laptop's clock follows its
  temperature, which would otherwise favour whichever server runs first.)
- **No access logs**, debug off, production mode everywhere.
- **Memory** is the resident memory of the server's processes, children
  included, at its highest after a round.

## Results

Measured on 2026-12-22 (`results.md`, every round in `results.json`).

Machine: Intel(R) Core(TM) i7-7600U CPU @ 2.80GHz, 4 CPUs. Each server pinned to CPU 0 (CPU 2 left idle), the load generator on CPU 1, 3. 10 s per scenario after a 2 s warm-up, 50 keep-alive connections, the median of 3 rounds.

### GET /api/conformance/small (JSON route)

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| tylix-rust | 38,605 | 1.3 | 2.1 | 1,087 | 29,666 · 38,759 · 38,605 |  |
| laravel-rust | 32,476 | 1.6 | 2.2 | 330 | 32,711 · 32,476 · 32,141 |  |
| tylix-go | 22,792 | 2.1 | 5.5 | 1,087 | 22,080 · 23,518 · 22,792 |  |
| laravel-go | 18,456 | 2.3 | 6.1 | 243 | 17,762 · 18,456 · 18,817 |  |
| tylix-node | 11,411 | 4.1 | 9.6 | 1,135 | 10,988 · 11,506 · 11,411 |  |
| adonis | 4,989 | 9.3 | 19.0 | 221 | 5,068 · 4,971 · 4,989 |  |
| laravel-php | 363 | 137.5 | 156.4 | 290 | 363 · 362 · 363 |  |

### GET /app.css (32 KB, no Accept-Encoding)

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| tylix-rust | 24,019 | 2.0 | 4.0 | 33,970 | 24,019 · 24,453 · 23,600 |  |
| tylix-go | 15,473 | 3.2 | 7.5 | 33,970 | 13,966 · 15,707 · 15,473 |  |
| laravel-php | 12,918 | 1.5 | 41.3 | 33,076 | 12,721 · 12,973 · 12,918 | 3 connection errors |
| laravel-go | 9,963 | 4.8 | 13.3 | 33,112 | 9,963 · 9,930 · 9,994 |  |
| tylix-node | 8,944 | 5.3 | 10.4 | 34,018 | 6,760 · 9,069 · 8,944 |  |
| laravel-rust | 7,823 | 6.3 | 12.0 | 33,129 | 7,823 · 7,728 · 7,893 |  |
| adonis | 3,068 | 15.4 | 36.0 | 33,111 | 3,003 · 3,100 · 3,068 |  |

### GET /app.css (browser Accept-Encoding)

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| tylix-rust | 28,755 | 1.7 | 2.7 | 3,903 | 28,755 · 29,324 · 27,899 |  |
| tylix-go | 17,429 | 2.8 | 6.7 | 3,903 | 15,658 · 17,639 · 17,429 |  |
| laravel-go | 9,927 | 4.8 | 13.4 | 33,112 | 9,927 · 9,973 · 9,600 |  |
| tylix-node | 8,618 | 5.5 | 10.7 | 3,951 | 2,951 · 9,340 · 8,618 |  |
| laravel-rust | 7,931 | 6.3 | 11.9 | 33,129 | 8,078 · 7,857 · 7,931 |  |
| adonis | 3,072 | 15.3 | 32.5 | 33,111 | 3,072 · 3,110 · 3,042 |  |
| laravel-php | 1,408 | 7.0 | 323.7 | 2,995 | 1,393 · 1,418 · 1,408 | 5 connection errors |

### GET /app.css revalidated (If-None-Match, If-Modified-Since)

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| tylix-rust | 29,510 | 1.7 | 2.7 | 1,095 | 29,268 · 31,243 · 29,510 |  |
| tylix-go | 19,700 | 2.5 | 6.2 | 1,095 | 18,483 · 20,297 · 19,700 |  |
| laravel-php | 14,443 | 2.0 | 32.6 | 200 | 14,443 · 14,898 · 12,984 |  |
| laravel-go | 13,890 | 3.4 | 9.7 | 222 | 13,719 · 13,890 · 14,017 |  |
| laravel-rust | 11,317 | 4.4 | 8.1 | 254 | 11,349 · 11,317 · 11,262 |  |
| tylix-node | 10,032 | 4.6 | 9.8 | 1,143 | 9,123 · 10,720 · 10,032 |  |
| adonis | 5,082 | 9.3 | 17.3 | 243 | 5,185 · 5,043 · 5,082 |  |

### GET /photo.jpg (512 KB)

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| laravel-php | 7,480 | 2.6 | 63.6 | 524,529 | 7,434 · 7,483 · 7,480 |  |
| tylix-rust | 7,210 | 6.9 | 11.6 | 525,422 | 7,187 · 7,402 · 7,210 |  |
| tylix-go | 6,304 | 7.9 | 18.9 | 525,422 | 6,380 · 6,304 · 6,293 |  |
| tylix-node | 4,196 | 11.0 | 26.8 | 525,470 | 2,511 · 4,323 · 4,196 |  |
| laravel-go | 3,341 | 15.9 | 35.2 | 524,572 | 3,346 · 3,319 · 3,341 |  |
| laravel-rust | 2,181 | 21.6 | 51.0 | 524,605 | 2,175 · 2,181 · 2,190 |  |
| adonis | 1,115 | 43.5 | 74.0 | 524,572 | 1,115 · 1,117 · 1,098 |  |

### GET /video.mp4, Range: 1 MB of 8 MB

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| laravel-php | 5,000 | 4.0 | 127.7 | 1,048,871 | 5,005 · 5,000 · 4,960 | 8 connection errors |
| tylix-rust | 1,895 | 24.3 | 57.1 | 1,049,763 | 1,942 · 1,869 · 1,895 |  |
| tylix-go | 1,848 | 28.9 | 49.6 | 1,049,763 | 1,848 · 1,898 · 1,824 |  |
| laravel-go | 1,848 | 30.8 | 54.2 | 1,048,913 | 1,826 · 1,848 · 1,856 |  |
| laravel-rust | 1,172 | 39.6 | 101.2 | 1,048,947 | 1,174 · 1,172 · 1,164 |  |
| tylix-node | 1,131 | 41.4 | 79.2 | 1,049,811 | 636 · 1,177 · 1,131 |  |
| adonis | 610 | 76.8 | 135.6 | 1,048,914 | 610 · 618 · 590 |  |

### What each server does with a static file

| | ETag | 304 | 304 when compressed | Range | compressed | app.css on the wire (br) | Cache-Control | memory after load |
|---|---|---|---|---|---|---:|---|---:|
| tylix-node | `"5ab4f4db1b256a5a"` | yes | yes | yes | br | 2,726 B | public, max-age=3600 | 227 MB |
| tylix-rust | `"5ab4f4db1b256a5a"` | yes | yes | yes | br | 2,726 B | public, max-age=3600 | 51 MB |
| tylix-go | `"5ab4f4db1b256a5a"` | yes | yes | yes | br | 2,726 B | public, max-age=3600 | 26 MB |
| adonis | `W/"8030-1a29871b63d"` | yes | yes | yes | no | 32,816 B | public, max-age=0 | 215 MB |
| laravel-go | no (Last-Modified) | yes | yes | yes | no | 32,816 B | none | 31 MB |
| laravel-rust | `"6b2a4ced.2169a643-8030"` | yes | yes | yes | no | 32,816 B | none | 109 MB |
| laravel-php | `"8030-6633633fec20f"` | yes | no | yes | br | 2,711 B | none | 527 MB |

Versions:

- tylix-node: Tylix 3.2.0, Node v22.23.4
- tylix-rust: Tylix 3.2.0, rustc 1.100.1 (20ddd0171 2026-11-25)
- tylix-go: Tylix 3.2.0, go1.27.4-X:nodwarf5
- adonis: @adonisjs/core 6.21.0, @adonisjs/static 1.1.1, Node v22.23.4
- laravel-go: Laravel for Go v0.4.0 (beta), go1.27.4-X:nodwarf5
- laravel-rust: Laravel for Rust 0.4.0 (beta), rustc 1.100.1 (20ddd0171 2026-11-25)
- laravel-php: Laravel Framework 13.48.0, PHP 8.4.28-FPM, Apache/2.4.71 (Fedora Linux)

## What the numbers say

Requests a second, the median of 3 rounds, one core each:

| | tylix-rust | tylix-go | tylix-node | laravel-rust | laravel-go | laravel-php | adonis |
|---|---:|---:|---:|---:|---:|---:|---:|
| JSON route | **38,605** | 22,792 | 11,411 | 32,476 | 18,456 | 363 | 4,989 |
| app.css | **24,019** | 15,473 | 8,944 | 7,823 | 9,963 | 12,918 | 3,068 |
| app.css, as a browser asks | **28,755** | 17,429 | 8,618 | 7,931 | 9,927 | 1,408 | 3,072 |
| app.css, 304 | **29,510** | 19,700 | 10,032 | 11,317 | 13,890 | 14,443 | 5,082 |
| photo, 512 KB | 7,210 | 6,304 | 4,196 | 2,181 | 3,341 | **7,480** | 1,115 |
| video, 1 MB range | 1,895 | 1,848 | 1,131 | 1,172 | 1,848 | **5,000** | 610 |

- **The same language on both sides.** On the JSON route Tylix is ahead of
  Laravel by a fifth: 1.2 times in Rust and 1.2 times in Go, and 2.3 times
  AdonisJS on Node. With this little to do, the language decides more than
  the framework: Laravel Rust is well ahead of Tylix Go.
- **Files are where the frameworks differ.** Tylix Rust sends the
  stylesheet 3 times as fast as Laravel Rust, 3.6 times when a browser
  asks for it compressed, and the photo 3.3 times. Tylix Go is 1.5 to 1.9
  times Laravel Go on those, and Tylix Node 2.8 to 3.8 times AdonisJS.
- **On the wire** the stylesheet is 2.7 KB from Tylix and Apache, and
  32 KB from Laravel Go, Laravel Rust and AdonisJS, which don't compress
  files themselves (a proxy or CDN in front of them can). Apache's
  `mod_brotli` compresses it again on every request: 1,408 a second.
- **Big files go to Apache.** It serves 1 MB ranges 2.6 times as fast as
  Tylix Rust, the next one, and the 512 KB photo 4% faster. Tylix Go and
  Laravel Go are level on ranges.
- **Tylix Node is behind on plain files:** Apache and Laravel Go send the
  uncompressed stylesheet faster, and Apache, Laravel Go and Laravel Rust
  answer 304s faster. Apps with many visitors run `WORKERS`, or Rust or Go.
- **Laravel PHP on PHP-FPM** answers 363 JSON requests a second, since each
  one boots the framework.
- **Memory:** Tylix Go 26 MB, Laravel Go 31 MB, Tylix Rust 51 MB, Laravel
  Rust 109 MB, AdonisJS 215 MB, Tylix Node 227 MB, Laravel PHP (Apache, 8
  PHP-FPM workers) 527 MB.
- Every Tylix server gives the same ETag for the same file (from its
  contents, not its date), so a request that reaches another backend or
  another machine after a deploy still gets a 304.

## Caveats

- One machine, a 2-core laptop CPU. Compare servers within a run, not
  with numbers from somewhere else, or from an earlier run here.
- tylix-node's first round was slow in most scenarios (2,951 a second
  against 9,340 and 8,618 for the compressed stylesheet), for a reason we
  don't know. The median leaves it out.
- Loopback networking: there is no network latency, and the kernel
  copying bytes between sockets is part of every big-file number.
- One core each. Tylix Node scales across cores with `WORKERS`, Rust and
  Go use every core by default, PHP-FPM and Apache add workers, and
  AdonisJS runs in a cluster. That multiplies everyone's numbers.
- Each Rust server has the release profile of its own project: Tylix's
  uses thin LTO and one codegen unit, Laravel's skeleton Cargo's defaults
  (and the mimalloc allocator).
- Laravel for Go and for Rust are at 0.4 and may change quickly.
- Tylix sends its security headers (CSP, `X-Frame-Options`, ...) on every
  response, about 850 bytes, most of which the others leave out. They are
  counted in `bytes/response`.
- No route uses a database or renders a page. In a real app those usually
  take longer than anything measured here.
- Big files in production usually come from a CDN, whatever the framework.

## The video

`node bench/frameworks/video/render.mjs` draws the results as a video
(`video/tylix-laravel-adonis.mp4`, not in git). It reads every number from
`results.json`.
