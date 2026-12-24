# Security of @tylix/mail

## Reporting a vulnerability

Please report it privately, not in a public issue:

- [Report it on GitHub](https://github.com/tylixjs/tylix/security/advisories/new), which only the maintainers can see, or
- write to **hello@ashmif.com** with "Security: @tylix/mail" in the subject.

Say which version you use, what an attacker controls (an address, a subject, a template value, an attachment) and what happens, with the smallest code that shows it. `createFakeTransport()` runs everything up to the transport without sending mail.

What happens next, and which versions get fixes, is in the [security policy of Tylix](https://github.com/tylixjs/tylix/blob/main/SECURITY.md).

## What the package takes care of

A way around any of these is a vulnerability:

- **Header injection.** Line breaks in addresses, names, subjects and headers are refused before anything is sent.
- **HTML in templates.** `{{ value }}` is escaped.
- **Time.** An address, or a value escaped by a template, can't keep the process busy for long, whatever is in it.

## What your app takes care of

- **Who can send, and how often.** Put a rate limit on forms that send mail, such as contact and sign-up forms.
- **Input from visitors.** Check addresses and limit the length of every field before you pass it on. The package checks the form of an address, not whose it is.
- **HTML you insert as it is.** `{{{ html }}}` and the `html` option are not escaped or cleaned. Use them only with HTML you trust.
- **Attachment paths.** `path` reads any file that the process can read. Don't build it from input.
- **Credentials.** Keep SMTP passwords and API keys in the environment, not in the code.
