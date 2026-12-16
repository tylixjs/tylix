# Page guards on client navigation

A page's `permissions` block is checked by the server when client
navigation asks for the page, so the router engine can send a visitor to
the login page, or show the forbidden screen, without a full load. Every
backend that serves the page bundle answers the same way. The auth contract
checks it on all of them (`contract/auth/run.mjs`, `auth.pages`).

Writers: `packages/cli/src/server/pageGuard.js` (Node),
`crates/tylix-pages/src/guard.rs` with `crates/tylix-http` (Rust),
`go/pages/guard.go` with `go/tylix` (Go). Reader: the router engine,
`packages/compiler/src/runtime/navigationRouter.js`.

## When the server checks

All of these must hold:

1. The request is a navigation fetch: it has an `X-Tylix-Navigation` header.
   A plain document load is not checked here: the page checks in the
   browser as it mounts, as before.
2. The matched page's bundle entry has a non-empty `permissions` list.
3. The manifest has `"permissionsEnforced": true`. The app has roles and
   permissions (`app/permissions`).

Redirects (`router.redirects`) are answered first; the guard runs on the
page that matched.

## How

The server runs the app's own `GET /api/me` in-process, with the request's
`Cookie` and `Authorization` headers. Then:

| `/api/me` answers | The server answers |
|---|---|
| 200, a user with every required permission in `access` | the page, as without the guard |
| 200, a user without one of them | 403 (below) |
| 401 | 401 (below) |
| anything else | 500 `{"error":"Couldn't check your access."}` |

`access` is the snapshot `/api/me` carries with roles and permissions. A
permission `p` is allowed when:
- `access.superAdmin` is `true`; or
- no entry of `access.denied` covers `p`, and an entry of
  `access.permissions` does.

"Covers" is `@tylix/permissions`' `matches`:
- `*` covers everything;
- a trailing `*` covers one or more segments, a `*` elsewhere exactly one;
- `a,b` in a segment is either.

These are the rules `can()` uses in the browser.

## The answers

Both answers have `Content-Type: application/json` and
`Cache-Control: no-store`. The key order is as shown.

Not signed in, or the access token expired:

```
401
{"error":"Not authenticated.","guard":"login","redirect":"/login?next=%2Fadmin%3Ftab%3D2"}
```

`next` is the request's path and query, encoded as JavaScript's
`encodeURIComponent` does.

Signed in, without every permission:

```
403
{"error":"You don't have access to this page.","guard":"forbidden","required":["posts.delete"]}
```

`required` is the page's whole `permissions` list, in order.

## What the browser does

The router engine (`navigation.engine: "router"`) reads a 401 or 403 JSON
answer with a `guard` field:
- **`login`:** it calls `POST /api/auth/refresh` once, because an expired
  access token answers 401 too.
  - If that succeeds, it asks for the page again.
  - Otherwise it navigates to `redirect` in place of the page. The
    navigation's status is `redirected`.
- **`forbidden`:** it shows the forbidden screen at the page's address, and
  the old page is destroyed. The status is `blocked`.

The classic engine treats either answer as "not a page" and loads the URL
normally, as it did before.

Client checks are a convenience. The data a page loads stays protected by
its API routes on every backend.
