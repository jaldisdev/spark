# Changelog

Notable changes to Spark. The format follows [Keep a Changelog][keepachangelog],
and this project adheres to [Semantic Versioning][semver] — with the usual
pre-1.0 caveat that minor versions may still break things.

[keepachangelog]: https://keepachangelog.com/en/1.1.0/
[semver]: https://semver.org/spec/v2.0.0.html

## [Unreleased]

## [0.5.0] - 2026-12-30

### Added

- `export const ensureStatic` from a page or layout requires its pages to
  stay static under `cacheComponents`: `'shell'` fails the build for an
  empty static shell, `'navigation'` for any hole, naming what made it.
- Native route handlers and middleware read cookies with
  `spark::route::cookie` and set them with `spark::route::set_cookie`: the
  cookie goes out with the response, and the rest of the request, server
  components included, sees it.
- `RouteContext::url_for` and `spark::route::url_for` give the URL of a
  route from its pattern and parameters, checked against the route tree and
  under the base path.
- `spark dev` warns when a native route handler or middleware holds a worker
  thread for over 100 ms in one poll, naming its file;
  `SparkBuilder::warn_blocking` turns the warning on elsewhere.

## [0.4.0] - 2026-12-22

### Added

- The error overlay of `spark dev` copies an error to the clipboard with its
  type, message, stack, where it happened, its component stack and the Spark
  version, ready to paste into an issue.

### Fixed

- In `spark dev`, changing `spark.config.ts` no longer shows `Internal Server
  Error` until the page is reloaded by hand: the server started before the
  change keeps answering while Vite restarts, and pages reload once the
  server has the new settings.
- In `spark dev`, changes to the route tree, to routes declared in code, to
  native code and to the files in `dev.restartOn` restart the server again
  after `spark.config.ts` has changed, and `dev.restartOn` takes the paths
  it names now.

## [0.3.0] - 2026-12-20

### Added

- `spark_framework::http::conditional` gives a Rust route handler's response
  an entity tag, a hash of its body unless it has one, and answers
  `304 Not Modified` when the request's `If-None-Match` already names it.

### Changed

- A static file with a precompressed `.br` or `.gz` variant is sent without
  reading the original first.

### Fixed

- In `spark dev`, an application with Spark installed as a package (with
  pnpm, for example) no longer fails to start with `Failed to resolve import
  "@vitejs/plugin-rsc/browser"`, or with `usePathname() can only be used
  inside a Spark page`: Spark is no longer pre-bundled for the browser, so
  its client router exists once.
- A compressed response carries a weak entity tag: a strong one promised the
  exact bytes of the uncompressed body.
- A build no longer fails with `SyntaxError: Unexpected end of JSON input`
  when the same module goes through the React Compiler twice at once: cache
  entries are now written whole or not at all, and an empty or truncated
  entry is compiled again instead of failing the build.
- Output files with the same content no longer risk getting a truncated
  `.br` or `.gz`: the precompression cache is written the same way.

## [0.2.0] - 2026-12-16

### Added

- `cacheComponents: true` prerenders every page as a static shell: what does
  not read the request is rendered by the build and sent at once, what does
  is streamed into its `<Suspense>` boundaries per request. Values the build
  did not list get the shell their route's URLs share until their own page
  is kept, after their first request. Prefetching a page fetches only its
  shell, shown at once when the link is followed.
- `connection()` from `@jaldis/spark/server` waits for the request, for
  values that differ per request, and `export const instant = false` lets a
  page wait for the request without a shell.
- `'use cache'`, `'use cache: remote'` and `'use cache: private'` keep what
  functions and components return, with `cacheLife` and `cacheTag` from
  `@jaldis/spark/cache` and `cacheLife` profiles in `spark.config.ts`.
- `revalidateTag(tag, profile)` serves stale data while it is fetched again,
  until the profile's `expire`; `updateTag(tag)` invalidates at once from a
  server action.
- A prerendered page's payload says how long browsers may keep it
  (`spark-stale`), from the `stale` of the cached functions it used.
- `basePath` serves the application under a path such as `/docs`.
- `actions.maxBodyBytes` limits a server action's request body, 1 MiB by
  default; a larger one gets 413 before any JavaScript runs.
- `actions.allowedOrigins` lists hosts besides the request's own whose pages
  may call server actions, for proxies that change `Host`.
- A page open from an earlier build loads anew when it navigates or calls an
  action, instead of mixing that build's browser code with the new one.

### Changed

- `locals()`, `dimensions()` and `attributes()` return promises, as
  `headers()` and `cookies()` do: `(await dimensions()).language`.
- A path with a trailing slash redirects (308) to the path without it.
- The server checks where a server action comes from in Rust, before the
  request reaches JavaScript.
- `spark start` begins like `spark build` and `spark dev`: Spark's version, the
  local and network addresses and the environment files, then `Ready` once
  the server accepts connections.
- The server started by `spark start` logs warnings and errors only, as
  `spark dev` does; `RUST_LOG` shows more.

## [0.1.1] - 2026-12-14

### Fixed

- `spark build` checks the routes and prerenders pages with the prebuilt
  server, as `spark start` and `spark dev` run it, instead of skipping both
  for applications without native code unless `SPARK_BINARY` was set.

## [0.1.0] - 2026-12-14

The first release.

### Added

- Builds bundle every server dependency, resolved through the packages'
  builds for web runtimes (`workerd`, `worker`, `edge-light`, `browser`,
  and the older `browser` field of `package.json`), since the server runtime loads no installed packages and has no Node
  built-ins; a release's server modules are ES modules whatever the
  application's `package.json` says.
- The build's hashed files are served from `/.build/`, apart from the
  application's `public/assets`, which therefore revalidates like other
  public files.
- The CLI reads `.env` files into its environment without overriding
  variables already set.
- Configuration: `environment` lists the variables server JavaScript may
  read from `process.env`; no other variable reaches the isolates.
- Rendering: React Server Components rendered in a pool of V8 isolates inside
  a Rust server (HTTP/1.1, HTTP/2, HTTP/3), streaming with Suspense and
  `loading.tsx`, layouts, templates, metadata, fonts, scripts, client-only
  components. Timers without a delay run as soon as the current task is done
  rather than on the next tick of the timer wheel, so a streamed boundary
  reaches the network without waiting for the renderers' scheduling timers.
- Fonts: `localFont` with paths relative to the calling file and
  `googleFont`, downloaded while building and served by the application; both
  with a fallback face sized from the font's metrics.
- Routing: a route tree from the `src/app` directory, or declared in code in
  `src/routes.ts` (or `src/routes/index.ts`) instead, typed converters
  (`[id:int]`, custom ones), groups, parallel routes, a tree of its own per
  configured host, typed routes and `href()`.
- Intercepting routes: `(.)`, `(..)`, `(..)(..)` and `(...)` directories in
  a slot (or `intercept()` in `src/routes.ts`) show a URL over the page it was
  linked from; loaded directly, the URL shows its own page.
- Pre-rendering: pages with `export const prerender = true` (and
  `generateStaticParams()`) are rendered by `spark build` and served from
  files by Rust; they are rendered again in the background after
  `revalidate` seconds or when their data's tags or their path are
  invalidated; pages of a host's tree are prerendered per host name; middleware with
  `prerendered: false` leaves them alone.
- Navigation: `<Link>` and the client router keeping layouts and parallel
  routes, navigation hooks, prefetching.
- Modals: `router.dismiss(slot)` and `<Link dismiss>` close a parallel route
  back to where it was opened, or, without that history, replace the entry
  with the page behind it; a slot's page can declare its `background`, which
  is rendered behind it when its URL is opened directly.
- Errors: `notFound()`, `forbidden()`, `unauthorized()`, `httpError()`,
  `redirect()` and their boundaries, `global-error.tsx`, prerendered 500 and
  503 pages, and a development error overlay.
- Server actions with progressive enhancement, `cookies()`, `headers()`,
  request `locals()`, `route.ts` handlers.
- `spark.config.ts` is the only configuration an application needs: React,
  the React Compiler (`reactCompiler`), `define`, `tsconfig.json` paths and
  React's strict mode (`reactStrictMode`) are built in, and `vite` takes
  further Vite settings and plugins.
- `spark.config.ts`: redirects, rewrites (three phases) and headers with
  `has` / `missing` conditions, applied in Rust; `@jaldis/spark/testing`.
- Prerendered pages say how they were served in a `spark-cache` header
  (`HIT`, `STALE`, `MISS`); `cacheHeader` and `serverHeader` turn it and the
  `Server` header off.
- Middleware: a global stack and route-scoped middleware in JavaScript, with
  matchers evaluated in Rust.
- Images: `<Image>` from `@jaldis/spark/image` with `srcset`, `fill`,
  `priority`, blur placeholders, loaders and `?image` imports; `/_spark/image`
  resizes in Rust with a swappable backend (pure Rust by default, libvips as a
  feature), allowed sizes and remote patterns, and a disk cache.
- Request dimensions: values Rust middleware sets per request (such as the
  locale), read with `dimensions()`, kept apart in the data cache and by the
  client router.
- Request attributes: values Rust middleware hands to server code (such as
  the session), read with `attributes()`, without keeping anything apart.
- Rust middleware reaches the application state and store
  (`spark::route::state`, `spark::route::kv`) and rewrites requests
  (`spark::route::rewrite`).
- For applications moving over from other frameworks: `cookies().set()` takes
  the cookie as one object, `Link`, `Script` and `dynamic` are also default
  exports, and `ServerInsertedHTMLContext` is exported for libraries that
  insert HTML through it.
- Hosts only known at runtime, such as customers' own domains: a tree with an
  empty host list is assigned by Rust middleware with
  `spark::hosts::answer_with`.
- `spark revalidate --tag/--path/--layout` invalidates cached data and
  prerendered pages on every server sharing the key-value store, from outside
  the application.
- Data: `fetch` memoization, cross-isolate deduplication and a data cache
  with stale-while-revalidate, tags and paths; a key-value store in memory or
  Redis, shared by a cluster.
- Native code: `route.rs` handlers, `middleware.rs`, commands imported from
  `spark:native/*`, plugins; `spark-build` and `include_native!()`.
- The `spark` command: `dev` (Vite in front of a restarting Spark server, with
  Rust rebuilds, a request log, and restarts when files listed in
  `dev.restartOn` change), `build` (atomic releases, shown as a list of steps
  with a summary of the routes), `start`, `routes` (also as `--json`),
  `types`.
- Compression (brotli and gzip, streamed), precompressed static files; builds
  reuse the precompressed files and React Compiler output of earlier builds.
- Metrics per route, isolate pool and data cache metrics, request tracing.
- `@jaldis/create-spark`.
