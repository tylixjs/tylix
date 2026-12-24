# Security of @tylix/orm

## Reporting a vulnerability

Please report it privately, not in a public issue:

- [Report it on GitHub](https://github.com/tylixjs/tylix/security/advisories/new), which only the maintainers can see, or
- write to **hello@ashmif.com** with "Security: @tylix/orm" in the subject.

Say which version, runtime and database you use, which call it is, and what happens. The smallest table and call that show it help most.

What happens next, and which versions get fixes, is in the [security policy of Tylix](https://github.com/tylixjs/tylix/blob/main/SECURITY.md).

## What the package takes care of

A way around any of these is a vulnerability:

- **Values are data.** A value in `where()`, `create()`, `update()` and the others never becomes part of a statement, whatever its type: not in SQL, and not as a MongoDB operator such as `{ "$ne": null }`.
- **Names are checked.** A table, column, operator or sort direction that isn't one is refused.
- **`fillable`.** `create()` and `update()` leave out fields that aren't in the model's `fillable`.
- **`delete()` without a condition is refused.**

## What your app takes care of

- **SQL you write yourself.** `raw()` and an adapter's `run()`, `get()` and `all()` run what you give them. Pass values as parameters, never inside the text.
- **The types of values.** `where('token', null)` finds the rows without a token, and MySQL finds the text `abc` when it is compared with the number `0`. Check that a value from a request is the text or number you expect.
- **Columns from users.** Sorting or filtering by a column that the user names can reveal what is in it, even if you never show it. Choose from a list of your own.
- **`LIKE`.** `%` and `_` in a search text are wildcards. Limit how long the text can be.
- **Limits.** Cap `limit` when it comes from a request.
