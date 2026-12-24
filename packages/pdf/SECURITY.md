# Security of @tylix/pdf

## Reporting a vulnerability

Please report it privately, not in a public issue:

- [Report it on GitHub](https://github.com/tylixjs/tylix/security/advisories/new), which only the maintainers can see, or
- write to **hello@ashmif.com** with "Security: @tylix/pdf" in the subject.

Say which version and runtime you use, what you pass in (HTML, an SVG, an image or a PDF), and what happens. Attach the smallest input that shows it, without real data in it.

What happens next, and which versions get fixes, is in the [security policy of Tylix](https://github.com/tylixjs/tylix/blob/main/SECURITY.md).

## What the package takes care of

A way around any of these is a vulnerability:

- **Text stays text.** A value in `text`, a table or `html` can't add instructions, links or scripts to the PDF.
- **URLs.** Fonts and images load from public addresses only, and every redirect is checked too. `<img src>` in `html` doesn't read files on the server.
- **Broken and hostile input.** An SVG, an image or a PDF made to never end, or to unpack into far more than it holds, is refused with an error. HTML with impossible tables or lists is drawn within limits.
- **Images.** One that claims more than 50 megapixels is refused before it is decoded.

## What your app takes care of

- **Size.** Work and memory grow with the input: a 10 MB HTML document is a long one, whatever is in it. Limit the size of what users send, how often they may, and who may.
- **Large documents.** Make them in a queue job, not in the request.
- **Addresses from users.** Set `remote: false`, or list the hosts in `remote: { hosts: [...] }`, when HTML or an image's address comes from a user.
- **Files.** `htmlFiles: true` lets `<img src>` read any file that the process can read. Keep it off for HTML from users. The same goes for a path you pass yourself: don't build it from input.
- **Passwords.** `allow` is a request to the viewer. Only `password` keeps the contents private.
- **PDFs from users.** Pages copied from one keep their contents and their links to websites, but no scripts. Whether to pass them on to others is up to your app.
