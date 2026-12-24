# Security of @tylix/auth

## Reporting a vulnerability

Please report it privately, not in a public issue:

- [Report it on GitHub](https://github.com/tylixjs/tylix/security/advisories/new), which only the maintainers can see, or
- write to **hello@ashmif.com** with "Security: @tylix/auth" in the subject.

Say which version, framework and session adapter you use, what an attacker controls (a header, a cookie, a token, a form field) and what happens, with the smallest code that shows it. Leave real tokens, secrets and personal data out.

What happens next, and which versions get fixes, is in the [security policy of Tylix](https://github.com/tylixjs/tylix/blob/main/SECURITY.md).

## What the package takes care of

A way around any of these is a vulnerability:

- **Tokens and sessions.** A token that was changed, has expired or was made for another purpose is refused. A refresh token used twice ends its session. "Sign out everywhere" ends every session of the account.
- **Guessing.** The login throttle holds for guesses sent one after another and for guesses sent at the same moment.
- **Redirects.** `safeRedirectPath()` returns a path on your own site, whatever it is given.
- **Requests from other sites.** Requests that change something and carry the session cookie are refused when they come from another site.
- **Secrets at rest.** Passwords and recovery codes are stored as hashes, and refresh tokens never as they are.

## What your app takes care of

- **The secret.** Keep `AUTH_SECRET` out of the code, make it long and random, and use another one per environment.
- **HTTPS.** Without it, cookies and passwords can be read on the way.
- **`trustProxy`.** Set it only behind a proxy you control, with the number of your proxies when there are several. Otherwise clients can choose the IP address that limits and the activity log see.
- **Limits.** Create one login throttle outside the request handler and call `check`, then `fail` or `succeed`, on every attempt. Each server process counts the attempts in progress on its own; with several servers, give the throttle a shared store so that failures count together.
- **Sessions on several servers.** A key-value store can't guard against two servers that change one user's sessions within the same milliseconds. Use a SQL, Prisma or model adapter if you need that.
- **Who may do what.** The package says who somebody is. Check their permissions in every route, for example with `@tylix/permissions`.
