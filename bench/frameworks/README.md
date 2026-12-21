# Tylix against Laravel and AdonisJS

How Tylix's three servers (Node, Rust and Go) compare with Laravel and
AdonisJS when they serve files from `public/`, and on one small JSON route
for reference. Each server is set up the way its own docs set it up for
production, gets one CPU core, and serves the same files.

```sh
node bench/frameworks/setup.mjs     # once; again after changing Tylix
node bench/frameworks/run.mjs       # about 20 minutes
node bench/frameworks/run.mjs --only tylix-node,laravel --duration 5 --rounds 1
node bench/frameworks/run.mjs --json results.json --md results.md
```

`setup.mjs` needs PHP 8.2+ with Composer, Apache httpd with `mod_brotli`
and PHP-FPM (for Laravel), Rust and Go (for Tylix's binaries and the load
generator), and Node 22. Everything it creates goes in `apps/` and `bin/`,
which are not in git.

## What is measured

| Scenario | Request |
|---|---|
| json | `GET /api/conformance/small` → `{"ok":true}` (the framework's router, no database) |
| css | `GET /app.css`, 32 KB, no `Accept-Encoding` |
| css-br | the same with `Accept-Encoding: gzip, deflate, br`, as a browser sends it |
| css-304 | the same file revalidated: `If-None-Match` with the server's own ETag |
| photo | `GET /photo.jpg`, 512 KB |
| range | `GET /video.mp4` (8 MB) with `Range: bytes=0-1048575`, as a video player seeks |

The servers:

| Name | Setup |
|---|---|
| tylix-node | `tylix start`, `NODE_ENV=production`, one process |
| tylix-rust | the Rust server, release build (the `contract/http` fixture app) |
| tylix-go | the Go server (the same fixture app) |
| adonis | AdonisJS 6, slim starter kit, `node ace build`, `@adonisjs/static` |
| laravel | Laravel 12, config and routes cached (`php artisan optimize`), OPcache on. Apache httpd 2.4 (event MPM) serves `public/` and passes PHP to PHP-FPM (8 workers), with the `.htaccess` rules inline and `mod_brotli`/`mod_deflate` on for text |

Laravel never touches a static file: Apache serves it, written in C, with
`sendfile`. That is how Laravel is deployed, so it is what a Laravel app's
visitors get. Laravel Octane (FrankenPHP, Swoole or RoadRunner) would make
its JSON route much faster; it is not included here.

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
  round going through every server in turn. The tables show the median
  round, with all three alongside. (A laptop's clock follows its
  temperature, which would otherwise favour whichever server runs first.)
- **No access logs**, debug off, production mode everywhere.
- **Memory** is the resident memory of the server's processes, children
  included, at its highest after a round.

## Results

Measured on 2026-12-21 (`results.md`, every round in `results.json`).

Machine: Intel(R) Core(TM) i7-7600U CPU @ 2.80GHz, 4 CPUs. Each server pinned to CPU 0 (CPU 2 left idle), the load generator on CPU 1, 3. 10 s per scenario after a 2 s warm-up, 50 keep-alive connections, the median of 3 rounds.

### GET /api/conformance/small (JSON route)

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| tylix-rust | 25,728 | 1.7 | 6.5 | 790 | 25,728 · 26,171 · 25,661 |  |
| tylix-go | 14,425 | 3.2 | 10.1 | 790 | 14,425 · 14,603 · 14,318 |  |
| tylix-node | 7,150 | 6.5 | 15.4 | 838 | 5,696 · 7,150 · 7,224 |  |
| adonis | 2,754 | 16.7 | 60.6 | 221 | 2,732 · 2,796 · 2,754 |  |
| laravel | 213 | 231.5 | 289.5 | 290 | 212 · 213 · 215 |  |

### GET /app.css (32 KB, no Accept-Encoding)

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| tylix-rust | 17,519 | 2.6 | 7.9 | 33,673 | 18,056 · 16,619 · 17,519 |  |
| tylix-go | 10,316 | 4.6 | 13.0 | 33,673 | 10,316 · 10,358 · 10,264 |  |
| laravel | 7,962 | 5.1 | 29.0 | 33,076 | 7,962 · 7,972 · 7,943 | 2 connection errors |
| tylix-node | 5,446 | 8.8 | 19.7 | 33,721 | 4,548 · 5,446 · 5,528 |  |
| adonis | 1,785 | 25.9 | 82.5 | 33,111 | 1,864 · 1,689 · 1,785 |  |

### GET /app.css (browser Accept-Encoding)

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| tylix-rust | 19,359 | 2.4 | 7.5 | 3,606 | 18,726 · 19,712 · 19,359 |  |
| tylix-go | 12,025 | 3.9 | 11.2 | 3,606 | 12,025 · 12,124 · 11,930 |  |
| tylix-node | 5,623 | 8.5 | 19.5 | 3,654 | 5,002 · 5,623 · 5,819 |  |
| adonis | 1,879 | 25.9 | 67.4 | 33,111 | 1,864 · 1,988 · 1,879 |  |
| laravel | 823 | 28.8 | 437.5 | 2,995 | 820 · 827 · 823 | 2 connection errors |

### GET /app.css revalidated (If-None-Match)

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| tylix-rust | 20,402 | 2.2 | 7.3 | 798 | 20,048 · 20,402 · 20,553 |  |
| tylix-go | 12,979 | 3.6 | 10.4 | 798 | 12,979 · 13,068 · 12,827 |  |
| laravel | 8,829 | 4.6 | 24.1 | 200 | 8,829 · 8,823 · 9,047 | 5 connection errors |
| tylix-node | 6,472 | 7.3 | 17.2 | 846 | 5,692 · 6,472 · 6,570 |  |
| adonis | 3,141 | 15.6 | 31.0 | 243 | 3,152 · 3,141 · 2,923 |  |

### GET /photo.jpg (512 KB)

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| laravel | 4,975 | 5.5 | 74.2 | 524,529 | 5,087 · 4,975 · 4,743 | 9 connection errors |
| tylix-rust | 4,745 | 10.4 | 21.2 | 525,125 | 4,745 · 4,786 · 4,642 |  |
| tylix-go | 3,941 | 12.6 | 29.2 | 525,125 | 4,091 · 3,941 · 3,900 |  |
| tylix-node | 2,387 | 20.6 | 43.4 | 525,173 | 2,137 · 2,387 · 2,406 |  |
| adonis | 683 | 72.8 | 88.7 | 524,572 | 689 · 683 · 670 |  |

### GET /video.mp4, Range: 1 MB of 8 MB

| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |
|---|---:|---:|---:|---:|---|---|
| laravel | 3,464 | 8.9 | 102.1 | 1,048,871 | 3,464 · 3,359 · 3,493 | 14 connection errors |
| tylix-rust | 1,217 | 39.6 | 80.2 | 1,049,466 | 1,214 · 1,229 · 1,217 |  |
| tylix-go | 1,209 | 46.9 | 72.4 | 1,049,466 | 1,209 · 1,214 · 1,209 |  |
| tylix-node | 696 | 68.8 | 164.8 | 1,049,514 | 608 · 701 · 696 |  |
| adonis | 357 | 133.4 | 257.6 | 1,048,914 | 357 · 357 · 337 |  |

### What each server does with a static file

| | ETag | 304 | 304 when compressed | Range | compressed | app.css on the wire (br) | Cache-Control | memory after load |
|---|---|---|---|---|---|---:|---|---:|
| tylix-node | `"5ab4f4db1b256a5a"` | yes | yes | yes | br | 2,726 B | public, max-age=3600 | 204 MB |
| tylix-rust | `"5ab4f4db1b256a5a"` | yes | yes | yes | br | 2,726 B | public, max-age=3600 | 45 MB |
| tylix-go | `"5ab4f4db1b256a5a"` | yes | yes | yes | br | 2,726 B | public, max-age=3600 | 26 MB |
| adonis | `W/"8030-1a29871b63d"` | yes | yes | yes | no | 32,816 B | public, max-age=0 | 236 MB |
| laravel | `"8030-663237d1df7dc"` | yes | no | yes | br | 2,711 B | none | 527 MB |

Versions:

- tylix-node: Tylix 3.1.0, Node v22.23.4
- tylix-rust: Tylix 3.1.0, rustc 1.100.1 (20ddd0171 2026-11-25)
- tylix-go: Tylix 3.1.0, go1.27.4-X:nodwarf5
- adonis: @adonisjs/core 6.21.0, @adonisjs/static 1.1.1, Node v22.23.4
- laravel: Laravel Framework 12.77.0, PHP 8.4.28-FPM, Apache/2.4.71 (Fedora Linux)

## What the numbers say

Requests a second, the median of 3 rounds, one core each:

| | tylix-rust | tylix-go | tylix-node | adonis | laravel |
|---|---:|---:|---:|---:|---:|
| JSON route | **25,728** | 14,425 | 7,150 | 2,754 | 213 |
| app.css | **17,519** | 10,316 | 5,446 | 1,785 | 7,962 |
| app.css, compressed | **19,359** | 12,025 | 5,623 | 1,879 (not compressed) | 823 |
| app.css, 304 | **20,402** | 12,979 | 6,472 | 3,141 | 8,829 |
| photo, 512 KB | 4,745 | 3,941 | 2,387 | 683 | **4,975** |
| video, 1 MB range | 1,217 | 1,209 | 696 | 357 | **3,464** |

- **Framework against framework** (the JSON route), every Tylix server is
  ahead: Node 2.6 times AdonisJS, which also runs on Node, and 34 times
  Laravel on PHP-FPM. Rust 9 times AdonisJS and 120 times Laravel.
- **Against AdonisJS on files**, Tylix Node is 3 times faster on the CSS
  and photo, twice as fast on 304s and ranges, and sends the CSS
  compressed: 2.7 KB where AdonisJS sends 32 KB on every visit, with
  `max-age=0` so browsers revalidate each time.
- **Against Apache** (Laravel's static files), Tylix Rust and Go are faster
  on small files, and much faster on what browsers actually ask for:
  Apache's `mod_brotli` compresses the file again on every request (823 a
  second, against 19,359 for Rust, which compresses once and keeps the
  copy), and Apache answers a compressed file's revalidation with the
  whole file again: its ETag changes with the encoding, so it never
  matches. Apache sends no `Cache-Control` by default, so browsers guess
  how long to keep a file.
- **Big files go to Apache.** It hands them to the kernel (`sendfile`) and
  serves 1 MB ranges about 3 times as fast as Tylix Rust and Go, and 5
  times Node. Tylix Rust serves the 512 KB photo within 5% of it.
- **Tylix Node** is slower than Apache on plain files (5,446 against 7,962
  for the CSS), and beats it on compressed files and the JSON route.
  Production apps with many visitors run `WORKERS`, or Rust or Go.
- **Memory:** Tylix Go 26 MB, Rust 45 MB, Node 204 MB, AdonisJS 236 MB,
  Laravel (Apache, 8 PHP-FPM workers) 527 MB.
- Every Tylix server gives the same ETag for the same file (from its
  contents, not its date), so a request that reaches another backend or
  another machine after a deploy still gets a 304.

## Caveats

- One machine, a 2-core laptop CPU. Compare servers within a run, not
  with numbers from somewhere else.
- Loopback networking: there is no network latency, and the kernel
  copying bytes between sockets is part of every big-file number.
- One core each. Tylix Node scales across cores with `WORKERS`, Rust and
  Go use every core by default, PHP-FPM and Apache add workers, and
  AdonisJS runs in a cluster. That multiplies everyone's numbers; it does
  not change their order much.
- Tylix sends its security headers (CSP, `X-Frame-Options`, ...) on every
  response, about 600 bytes that Laravel and AdonisJS leave out. They are
  counted in `bytes/response`.
- Big files in production usually come from a CDN, whatever the framework.
