# File uploads: `multipart/form-data` on every backend

A route says what it accepts, and gets the files after its guards passed:

```js
router.post('/api/uploads', upload({ maxBytes: '2mb', types: ['image/png', 'image/jpeg'] }), store)
```
```rust
r.post("/api/uploads", store).auth().upload(UploadRules::new().max_bytes(2 << 20).types(["image/png", "image/jpeg"]));
```
```go
tylix.Post(r, "/api/uploads", store).Auth().Upload(tylix.UploadRules{MaxBytes: 2 << 20, Types: []string{"image/png", "image/jpeg"}})
```

A route without it reads a multipart body as any other one: up to
`MAX_BODY_BYTES`, in `rawBody`. A request with another content type to an
upload route is read as usual too, and has no files.

## Rules

| Rule | Default | |
| --- | --- | --- |
| `maxBytes` | 10 MB | per file |
| `maxFiles` | 10 | per request |
| `types` | any | exact types, or `image/*` |

The whole body may have `maxFiles * maxBytes + MAX_BODY_BYTES` bytes, or a
matching `router.rules` `bodyLimit` when there is one.

## Reading

1. The route's guards (`auth`, `permission`, middleware before `upload()`)
   run first. When one answers, the body is not read and the connection is
   closed. On Node a guard after `upload()` is an error at startup:
   `protectedRoutes` puts its own first, elsewhere `requireAuth(upload(...),
   secret)` does.
2. Files are written to `storage/tmp/` in the app folder as they arrive,
   never held in memory, and hashed (SHA-256) on the way. They are deleted
   when the request is done, stored or not. A crash can leave some behind:
   ones older than a day are deleted at the first upload after a start.
3. Text fields become the body: `{ title: "..." }`, the last of a repeated
   name wins, always strings. Together they may have `MAX_BODY_BYTES` bytes.
4. A file input left empty (no name, no bytes) is no file.
5. Every megabyte has `BODY_TIMEOUT_MS` to arrive, in place of the whole body.

A file has: `field`, `name` (what the client called it, without folders and
control characters, at most 255 characters: to show, never to use as a path),
`type`, `size`, `sha256` and the `path` it is at.

## The type of a file

It comes from the file's first 512 bytes, not from the client:

- A file with a signature the table knows has that type: PNG, JPEG, GIF,
  WebP, AVIF, HEIC, BMP, TIFF, ICO, PDF, ZIP, gzip, MP4, QuickTime, WebM,
  MP3, WAV, Ogg, FLAC; `text/html` and `image/svg+xml` by their first tag.
- A ZIP the client calls an Office, OpenDocument or EPUB file keeps that type.
- Any other file has the type the client gave, unless that is one of the
  types above (its bytes say it isn't) or no type at all:
  `application/octet-stream`.

## Answers

| Status | Body | When |
| --- | --- | --- |
| 422 | `{"errors":{"<field>":["The file must be 2 MB or smaller."]}}` | over `maxBytes` |
| 422 | `{"errors":{"<field>":["This type of file isn't allowed."]}}` | not one of `types` |
| 422 | `{"errors":{"<field>":["At most 10 files can be uploaded."]}}` | over `maxFiles` (`Only one file can be uploaded.` for 1) |
| 413 | `{"error":"Request body too large"}` | over the whole body's limit, or the fields' |
| 408 | `{"error":"Request body took too long"}` | too slow |
| 400 | `{"error":"Invalid form data"}` | no boundary, a part without a name, a body that ends early, headers over 16 KB, over 1000 parts |

For a 422 the rest of the body is read first and thrown away, so a browser
gets the answer instead of a broken connection. Sizes are written with at
most one decimal, rounded down: `2 MB`, `1.5 MB`, `512 KB`, `100 bytes`.

## Storing

`file.store(folder)` moves the file to the app's storage under a random name,
`<folder>/<32 hex><extension>`, and gives `{ key, url, size, type }`. The
extension comes from the type. HTML, SVG and types the table doesn't know get
`.bin`, so a stored file can't run as a page of the site.

| Setting | Default | |
| --- | --- | --- |
| `STORAGE_DRIVER` | `local` | `local` or `s3` |
| `STORAGE_PATH` | `public/uploads` | local: the folder, relative to the app folder |
| `STORAGE_URL` | `/uploads`, or the bucket's URL | where stored files are served |
| `S3_BUCKET` | | |
| `S3_REGION` | `us-east-1` | or `AWS_REGION` |
| `S3_ENDPOINT` | AWS | for R2, MinIO, Spaces, ... |
| `S3_PATH_STYLE` | `true` with `S3_ENDPOINT` | bucket in the path instead of the host |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_SESSION_TOKEN` | | or `AWS_*` |

The storage itself has `put(key, path or bytes, type)`, `delete(key)` (a
missing file is fine), `url(key)` and `signedUrl(key, seconds)` (S3: a link
that works for that long, 1 to 604800 s; local: `url(key)`). A key is
`/`-separated names without `.`, `..`, empty parts, backslashes or control
characters. S3 requests are signed with Signature Version 4, the payload's
hash included, and one that fails with a 5xx or a broken connection is sent
once more.
