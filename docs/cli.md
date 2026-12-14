# CLI

The `spark` command comes with `@jaldis/spark`.

Every command first reads the project's `.env`, `.env.local`,
`.env.<mode>` and `.env.<mode>.local` files (mode `development` for
`spark dev`, `production` otherwise) into its environment. Variables already
set are kept, so a deployment's own environment always wins. The server
binary started directly reads no files.

## `spark dev`

```sh
spark dev [--port 3000]
```

Develops the application. Vite answers on the port and serves the browser's
modules with hot replacement; pages, navigations, actions and route handlers go
to a Spark server running behind it, which loads the application's modules
from Vite.

- Editing a server component updates the open page in place; client state
  stays.
- Editing a client component replaces it with Fast Refresh.
- Adding or removing a route or middleware file restarts the server.
- Changing `spark.config.ts` restarts both.
- With a `Cargo.toml`, changing a `.rs` file runs `cargo build` and restarts
  the server; while the code does not compile, the previous server keeps
  running.
- Files the server reads only when it starts, such as translations, are listed
  in `spark.config.ts` as `dev: { restartOn: ['../translations'] }` (files or
  directories, relative to the project). Changing one restarts the server and
  reloads the open pages.
- Errors appear in the [development overlay](errors.md#the-development-overlay).
- The data cache is off.
- It shows where it answers (`Local`, and `Network` when Vite listens beyond
  the loopback) and which `.env` files it read, then logs each page load,
  navigation and action with its status and time; other requests only when
  they fail.
- The server's own logs show warnings and errors only; set `RUST_LOG` (for
  example `RUST_LOG=info`) to see more.

## `spark build`

```sh
spark build [--verbose]
```

Builds a release into `.build/releases/<id>/`:

|                |                                                                  |
| -------------- | ---------------------------------------------------------------- |
| `client/`      | the browser's files, with `.br` and `.gz` versions of text files |
| `rsc/`, `ssr/` | the server bundle                                                |
| `errors/`      | `500.html` and `503.html`                                        |
| `config.json`  | what the server applies from `spark.config.ts`                   |
| `routes.json`  | the route files of the bundle                                    |
| `server`       | the application's own binary, when it has native code            |
| `prerendered/` | the [prerendered pages](rendering.md#pre-rendering), if any      |

With a `Cargo.toml`, the build runs `cargo build --release` and writes the
declarations for `spark:native/*` to `.build/types/native.d.ts`. It then
checks the route tree as the server would, and prerenders the pages that ask
for it. Only a complete, valid release
becomes current: `.build/production` is switched to it atomically, and a
failed build is removed. The five newest releases are kept.

The build lists its steps (bundling, compiling, checking the routes,
prerendering) up front and ticks them off with their durations, then shows the
routes and the release. What the tools print along the way is shown only for a
step that fails; warnings are listed after the steps, one line per kind. The
routes follow, each marked as prerendered (`○`), prerendered for some of its
parameters (`●`) or rendered on demand (`ƒ`), with the middleware.
`--verbose` prints everything as it comes. Without a terminal, in CI for
example, each step is a line once it is done.

The `.br` and `.gz` versions are compressed at the highest levels, which is
slow, so each is kept in `.build/cache/precompressed` under a hash of its file's
content and reused while the file does not change.

`.build/types/routes.d.ts` (the typed routes) and `.build/dev/` belong to
development; `.build/` as a whole is not committed.

## `spark start`

```sh
spark start [--host localhost] [--port 3000] [--isolates N] [--kv redis://…]
            [--tls cert.pem key.pem] [--metrics 127.0.0.1:9464] [--build .build]
```

Serves the current release. It resolves `.build/production` once at startup
and keeps that release until restarted, so building again while it runs does
not disturb it.

It shows where it answers (`Local`, and `Network` when it listens on every
interface) and which `.env` files it read. The server then logs warnings and
errors only; set `RUST_LOG` (for example `RUST_LOG=info`) to see more.

| Option             |                                                                              |
| ------------------ | ---------------------------------------------------------------------------- |
| `--host`, `--port` | Where to listen; default `localhost:3000`, or `server` in `spark.config.ts`. |
| `--isolates`       | V8 isolates rendering in parallel; default one per CPU.                      |
| `--kv`             | The Redis server instances share; default `$SPARK_KV_URL`, else memory.      |
| `--tls`            | Certificate and key: HTTPS, and HTTP/3 alongside.                            |
| `--metrics`        | Serve Prometheus metrics there; see [observability](observability.md).       |
| `--build`          | The build directory; default `.build`.                                       |

The command runs the application's own binary when the release has one, else
the prebuilt one.

## `spark prerender`

`spark prerender --directory <release>` renders the release's pages with
`export const prerender = true` into its `prerendered/` directory. `spark
build` runs it; see [rendering](rendering.md#pre-rendering).

## `spark revalidate`

```sh
spark revalidate [--tag <tag>]... [--path <path>]... [--layout <path>]... [--build <directory>] [--kv <url>]
```

Marks cached data and prerendered pages as stale on every server sharing the
key-value store, as `revalidateTag()` and `revalidatePath()` do inside the
application: `--tag` for data fetched with that tag, `--path` for the page at
a path, `--layout` for everything at and below it. Each may be given several
times. It reads the key prefix from the build (`.build` by default) and
connects to `--kv` or `SPARK_KV_URL`. Without a shared store it refuses:
servers without one keep their cache in their own memory, where no other
process reaches it.

This replaces an HTTP endpoint for revalidation: nothing to protect with a
token, and nothing the public can reach.

## `spark routes`

```sh
spark routes [--directory <release>] [--check | --json]
```

Lists the routes of the current release in the order they are matched:

```
HOST            URL                       ANSWERED BY   FILE
docs.localhost  /                         page          docs/page.tsx
*               /                         page          default/page.tsx
*               /api/stats                route (rust)  default/api/stats/route.rs
*               /blog/[id:int]            page          default/blog/[id:int]/page.tsx
*               /blog/[slug:slug]         page          default/blog/[slug:slug]/page.tsx
```

An [intercepting route](routing.md#intercepting-routes) is listed under the
URL it intercepts, as `intercepting`.

`--json` lists the same as an array of `{ host, url, kind, file, rust }`.
`--check` only validates the tree; `spark build` runs it before publishing a
release.

## `spark types`

Writes the TypeScript declarations for the modules the binary's Rust code
provides. `spark build` and `spark dev` run it.

## `spark rules`

Applies the configuration's headers, redirects and rewrites to one request.
`@jaldis/spark/testing` uses it; see [testing](testing.md).
