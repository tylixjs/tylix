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
