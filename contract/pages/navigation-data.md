# Route data for client navigation (`/_tylix/nav`)

When an app server-renders its pages (`ssr: true`), a client navigation
asks for the next page's data alongside the page itself. The server renders
the page for the visitor, in-process, exactly as for a document load. It
answers with the data the page loaded, so the browser doesn't make those API
calls again. This reuses the SSR payload (`render.md`), keeping only what a
navigation needs. Every backend that serves the page bundle with `ssr`
answers the same way (`contract/http/run.mjs`, the `ssr.nav-data*` cases).

Writers: `sendNavigationData` in `packages/cli/src/server/createApp.js`
(Node), `navigation_data` in `crates/tylix-http/src/server.rs` (Rust),
`navigationData` in `go/tylix/server.go` (Go). Reader: the router engine,
`packages/compiler/src/runtime/navigationRouter.js`.

## Request

```
GET /_tylix/nav?url=%2Fposts%2F7%3Ftab%3D2
```

`url` is the page's path and query, form-decoded from the query string.
The request carries the visitor's cookies; the server forwards them to the
API calls the page makes, as a server render does.

The endpoint exists only when the bundle has `ssr`. Without it, the path is
an ordinary URL: usually a 404.

## Answers

Every answer has `Cache-Control: private, no-cache`. The data is the
visitor's own.

| Case | Status | Body |
|---|---|---|
| `url` is missing, doesn't start with `/`, starts with `//`, or holds `\` or whitespace | 400 | `{"error":"url must be a path on this site."}` |
| no page answers `url` (a redirect does, or nothing matches) | 404 | `{"error":"Not found"}` |
| the render gave no payload (it failed or timed out, or a `required` load answered an error) | 204 | empty |
| otherwise | 200 | `{"page":"PostShow","loads":[…]}` |

A 200 or 204 answer also has `Server-Timing: page;dur=<ms>, render;dur=<ms>`,
with one decimal place: `page` is building the page's document, and `render`
is running it with its loads. Browser devtools show these in the request's
Timing tab. Servers send them in production too. They show only how long
the work took.

`page` is the page's name and `loads` is the payload's `loads`. Each entry
is `[key, status, contentType, body, count]` (`render.md`). The keys are in
this order.

The server applies no page guard here. The loads are the answers the
visitor's own requests would get, and the API routes enforce access.

## What the browser does

The router engine asks for `/_tylix/nav` only when the first page it loaded
was server-rendered, and only for a navigation (not a hover prefetch). It
fetches it in parallel with the page. When `page` names the page that
arrived, its GET calls for those keys are answered from `loads`, as after a
server render. Any other answer is ignored, and the page loads its own
data.

Capability states are left out on purpose. Capabilities keep their state
across client navigation.
