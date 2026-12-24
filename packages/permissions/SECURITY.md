# Security of @tylix/permissions

## Reporting a vulnerability

Please report it privately, not in a public issue:

- [Report it on GitHub](https://github.com/tylixjs/tylix/security/advisories/new), which only the maintainers can see, or
- write to **hello@ashmif.com** with "Security: @tylix/permissions" in the subject.

Say which version, store and cache you use, the roles and grants involved, the check you made, and the answer you got and expected, with the smallest code that shows it.

What happens next, and which versions get fixes, is in the [security policy of Tylix](https://github.com/tylixjs/tylix/blob/main/SECURITY.md).

## What the package takes care of

A way around any of these is a vulnerability:

- **No means no.** A guest, an unknown user, an unknown role and an empty list of permissions are refused, and so is everything when a check fails with an error.
- **Denies win.** A permission that is denied stays denied, whatever the user's roles allow. Only a super admin passes.
- **Teams.** A role given in one team counts in that team only.
- **Changes.** Once a change made through the package is done, the next check in that process follows it. With a shared `cache`, so does every other process.
- **Requirements.** A route whose requirement asks for nothing is an error when it is defined, not a route that is open to everyone.

## What your app takes care of

- **Checks on the server.** `can()` in the browser only decides what a page shows. Check again in the route.
- **Which user, which team.** The package trusts the user and team you pass. Take the user from the session. A role given without a team counts in every team, so a team name from the request says nothing about whether the user belongs to it.
- **Which record.** `can(user, 'posts.update')` says whether they may update posts. For "only their own", pass the post and define a rule.
- **Several processes.** Without a shared `cache`, another process follows a change within `ttl` seconds (30 by default).
- **Wide checks.** A check for a pattern such as `posts.*` doesn't look at denies for single permissions in it. Check the permission you need.
