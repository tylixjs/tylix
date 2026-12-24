# Security policy

This policy covers everything in this repository: the `@tylix/*` npm packages, the Rust crates, the Go and Java modules, and the editor and browser extensions.

## Reporting a vulnerability

Please report it privately, not in a public issue, discussion or pull request:

- [Report it on GitHub](https://github.com/tylixjs/tylix/security/advisories/new), which only the maintainers can see, or
- write to **hello@ashmif.com** with "Security" and the package's name in the subject.

It helps to include:

- the package and version, and the runtime (Node.js, Rust, Go or Java) with its version
- what an attacker can do, and what an app has to do to be affected
- the smallest code or request that shows it
- a fix, if you have one in mind

Please test only against apps and servers of your own.

## What happens next

1. A maintainer confirms that the report arrived, then checks it and tells you the result.
2. We prepare a fix with a test, in private, and can share it with you to check.
3. We release the fix and publish a [security advisory](https://github.com/tylixjs/tylix/security/advisories) that names the affected versions, with a CVE where one applies. It credits you, unless you would rather not be named.

Please keep the details private until the fix is released.

## Supported versions

Security fixes go into the latest release. All Tylix packages share one version number, so upgrade them together.
