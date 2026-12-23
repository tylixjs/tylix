# create-tylix

Creates a new Tylix app.

```sh
npm create tylix@latest
# or
npx create-tylix@latest my-app
```

The installer asks for:

- **Frontend**: native Tylix (`.tyx` pages), React, Vue, Svelte or Angular
- **Backend**: Node.js, Rust or Go, with any frontend
- **Language**: JavaScript or TypeScript (Angular is TypeScript)
- **Database**: SQLite, PostgreSQL, MySQL, MariaDB, CockroachDB or MongoDB
- **Styling**: Tailwind CSS or plain CSS
- **PWA**: whether to make it an installable, offline-ready app

Every project is the full Starter App (landing page, posts, dashboard) with
authentication built in: login, registration, Google/GitHub sign-in, email
verification and password reset.

Before anything is written it shows the choices and waits on
**Create project** (Enter) or **Cancel**.

Non-interactive (`--database` takes `sqlite`, `postgres`, `mysql`,
`mariadb`, `cockroach` or `mongodb`; add `--pwa` for an installable app):

```sh
npx create-tylix@latest my-app --yes --frontend react --language ts --database sqlite --pwa
```

Every app gets the same backend layout (`app/controllers`, `models`,
`routes`, `jobs`, `observers`, `traits`, ...), tests, `tylix-icons`, and a
`.env` documenting every setting. Hosted frontends keep data in
`providers/` and API calls in `services/`, so pages only render.

React, Vue, Svelte and Angular starters include a `PageLoading` component
(the Tylix mark, lit stroke by stroke) that every page shows while its data
loads:

```jsx
<PageLoading />                                // a whole page
<PageLoading compact label="Loading posts" />  // one section of a page
```

Image uploads work out of the box: `POST /api/uploads` takes one image of up
to 2 MB (`upload()` on Node, `.upload()` on Rust and Go) and saves it to
`public/uploads`, or to a bucket with `STORAGE_DRIVER=s3` in `.env`.

## Rust and Go backends

```sh
npx create-tylix@latest my-app --backend rust
npx create-tylix@latest my-app --backend go --frontend react
```

Serves the API from Rust or Go instead of Node: writes `server/` (a Cargo
crate on the `tylix` crate, or a Go module on `go.tylix.dev`)
and sets `backend: "rust"` or `backend: "go"` in `tylix.config`. The API
lives only in `server/`: there is no `app/routes`, controllers, models or
jobs in `app/`. Pages, migrations, auth and the CLI stay the same, and
`tylix build` makes one binary with the pages inside.

Both work with every frontend: `.tyx` pages, or React, Vue, Svelte and
Angular, whose files are the same as on Node (a hosted frontend keeps
`app/validators/AuthValidator`, the form rules its auth pages share with
the API). With server rendering on (`frontend.ssr`), the binary renders
pages through Node workers, so the server needs Node next to it. They
support SQLite, PostgreSQL, MySQL, MariaDB and CockroachDB (not MongoDB),
and need `cargo` or Go 1.26+. See the [Rust backend README](../../crates/README.md).

Use `@latest`: a cached older version would create an app from older
templates.

## License

MIT
