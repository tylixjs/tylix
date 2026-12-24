# Security of @tylix/excel

## Reporting a vulnerability

Please report it privately, not in a public issue:

- [Report it on GitHub](https://github.com/tylixjs/tylix/security/advisories/new), which only the maintainers can see, or
- write to **hello@ashmif.com** with "Security: @tylix/excel" in the subject.

Say which version and runtime you use, which function reads or writes the file, and what happens. Attach the file, or better the few lines that make it, without real data in it.

What happens next, and which versions get fixes, is in the [security policy of Tylix](https://github.com/tylixjs/tylix/blob/main/SECURITY.md).

## What the package takes care of

A way around any of these is a vulnerability:

- **Memory.** Within the default limits, a small file can't fill the memory: not by what it unzips to, and not by rows that are far wider than what they hold.
- **Time.** Reading takes time in proportion to the size of the file once unzipped, whatever is in it.
- **URLs.** Workbooks and images are loaded from public addresses only, and every redirect is checked too.
- **Formulas in CSV.** `toCsv()` writes text that starts like a formula so that spreadsheet programs show it instead of running it.

## What your app takes care of

- **Uploads.** Limit the size of a file before you read it, how often somebody may upload, and who may.
- **The limits.** Raise `maxBytes`, `maxCells` and the others only for files you trust. For large files from users, set lower ones that fit your server's memory, or use `readRows()`.
- **What is in the cells.** Values come out as they are in the file. Check them like any other input, and escape them when you put them in a page.
- **Paths.** A source that is a file path reads any file that the process can read. Don't build it from input; pass the bytes.
- **Addresses from users.** Set `remote: false`, or list the hosts in `remote: { hosts: [...] }`, when the address of a workbook or image comes from a user.
- **Protected sheets.** Protection stops accidental edits. The file isn't encrypted.
