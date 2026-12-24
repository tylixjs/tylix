# Security of @tylix/core

## Reporting a vulnerability

Please report it privately, not in a public issue:

- [Report it on GitHub](https://github.com/tylixjs/tylix/security/advisories/new), which only the maintainers can see, or
- write to **hello@ashmif.com** with "Security: @tylix/core" in the subject.

Say which version and runtime you use, what you send, and what happens. The smallest server and request that show it help most.

What happens next, and which versions get fixes, is in the [security policy of Tylix](https://github.com/tylixjs/tylix/blob/main/SECURITY.md).

## What the package takes care of

A way around any of these is a vulnerability:

- **Requests.** No single request, however malformed, stops the server or keeps it busy: not its URL, headers, cookies, body, uploads or `Accept-Encoding`.
- **Writes from other sites.** A `POST`, `PUT`, `PATCH` or `DELETE` that another site makes a browser send is refused.
- **Files.** A path in a URL never leaves the folder that is served, and an uploaded file's name never decides where it goes.
- **Channels.** A browser that sends a bad handshake, too much, or something that makes a handler fail loses its own connection. Everybody else stays connected.
- **Logs.** What a visitor sends stays inside its own log entry, and can't send control codes to your terminal.
- **Errors.** In production the answer says that something went wrong, not what or where.

## What your app takes care of

- **Who may do what.** Put `auth` on every route that needs it, and check that the record belongs to the user.
- **The types in a body.** `req.body.email` can be an object, a list, a number or missing. Check it with `validated()` before you use it.
- **Channels.** Without `authorize`, anybody can connect to a channel, from any website. Browsers send cookies with a WebSocket, so compare `req.headers.origin` with your own address in `authorize`.
- **HTML you write yourself.** `res.html()` sends what you give it. Escape what came from users.
- **Proxies.** Turn `trustProxy` on only behind a proxy of your own. Otherwise a client can make up the address that rate limits and logs use.
- **Rate limits.** With several processes, give the limiter a `store`, or each one counts for itself.
- **Secrets.** Don't log them. `Log` writes the fields you pass as they are.
