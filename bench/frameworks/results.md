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
