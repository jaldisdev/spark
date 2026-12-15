# Configuration

`spark.config.ts`, at the project root, holds what the server applies before
any JavaScript runs.

```ts
import { defineConfig } from '@jaldis/spark/config';

export default defineConfig({
  converters: {
    year: { pattern: '[0-9]{4}', rank: 5, type: 'integer' },
  },
  environment: ['SESSION_SECRET'],
  redirects: () => [
    { source: '/home', destination: '/', permanent: true },
    {
      source: '/[locale]/account',
      destination: '/login?next=/[locale]/account',
      permanent: false,
      missing: [{ type: 'cookie', key: 'session' }],
    },
  ],
  rewrites: {
    beforeFiles: [{ source: '/posts/[id:int]', destination: '/blog/[id]' }],
    afterFiles: [],
    fallback: [{ source: '/[alias]', destination: '/profiles/[alias]' }],
  },
  headers: [{ source: '/[[...path]]', headers: [{ key: 'x-frame-options', value: 'DENY' }] }],
  middleware: ['./src/middleware/session.ts'],
  kv: { prefix: 'example:' },
  fetchCache: { store: 'memory', maxMemoryBytes: 64 * 1024 * 1024 },
  server: { port: 3000, isolates: 8 },
});
```

The build evaluates the file, checks it (a mistake names the setting:
`redirects[0].permanant is not a setting Spark knows`), runs its functions,
and writes the result into the release, where the server checks it again. In
`spark dev`, changing the file restarts the dev server.

| Setting                            |                                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `hosts`                            | Sites by host: `{ docs: ['docs.example.com'] }` serves `src/app/docs` there. See [routing](routing.md#hosts).                       |
| `converters`                       | Custom converters: `pattern` (a regular expression in Rust syntax), `rank` (1–89, default 30), `type` (`text` or `integer`).        |
| `environment`                      | Variables server JavaScript may read from `process.env`; values come from the server's environment at startup.                      |
| `redirects`, `rewrites`, `headers` | Below. A value or a function returning one, which may be async.                                                                     |
| `middleware`                       | The global middleware stack; see [middleware](middleware.md).                                                                       |
| `kv`                               | `prefix` for every key, default `spark:`. Where the store is comes from the environment; see [data](data.md).                       |
| `fetchCache`                       | `store` (`memory` or `kv`) and `maxMemoryBytes`; see [data](data.md).                                                               |
| `server`                           | Defaults for `spark start`: `host`, `port`, `isolates`. Its options take precedence.                                                |
| `serverHeader`                     | `false` leaves out `Server: spark`. On by default.                                                                                  |
| `cacheHeader`                      | `false` leaves out `spark-cache` on [prerendered pages](rendering.md#revalidation). On by default.                                  |
| `reactCompiler`                    | `true` compiles components with the React Compiler, cached in `.build/cache` so a build compiles only changed files.                |
| `define`                           | Expressions replaced in the code as it is built: `{ API_URL: '…', 'process.env.REGION': 'eu' }`; values are written as JSON.        |
| `vite`                             | Vite settings for what Spark does not cover, such as `plugins` for other file types; merged into Spark's own.                       |
| `reactStrictMode`                  | `false` runs the browser's React tree outside `<StrictMode>`. On by default; it only acts in development.                           |
| `dev`                              | `restartOn`: files or directories whose changes restart the server in `spark dev`; see [the CLI](cli.md#spark-dev).                 |
| `actions`                          | `maxBodyBytes` (default 1 MiB) and `allowedOrigins`; see [actions](actions.md#limits).                                              |
| `basePath`                         | A path to serve the application under, such as `/docs`. Below.                                                                      |
| `cacheLife`                        | Profiles for `cacheLife()`: `{ blog: { stale: 60, revalidate: 900, expire: 86_400 } }`; see [data](data.md#cached-functions).       |
| `cacheComponents`                  | `true` prerenders every page as a static shell, with holes for what reads the request; see [rendering](rendering.md#static-shells). |
| `prerenderTimeout`                 | Seconds a static shell's cached functions may take while the build renders it; 50 by default.                                       |

Spark brings React's Vite plugin and takes module aliases from `paths` in
`tsconfig.json`, so an application needs no `vite.config.ts`. One that has
it keeps working: it must include `spark()`, and no `react()` of its own.

## Patterns

`source` is written like a route and may use converters: `/blog/[slug]`,
`/archive/[year:int]`, `/docs/[...rest]`, `/[[...path]]` (every path,
including `/`). `destination` refers to what the source captured as `[name]`
or `[...name]`; a destination naming something the source did not capture is
an error at startup.

The request's query string is carried to the destination, except keys the
destination sets itself.

## Conditions

`has` and `missing` test the request:

```ts
{ type: 'header', key: 'x-plan', value: '(?<plan>free|pro)' }
{ type: 'cookie', key: 'session' }
{ type: 'query', key: 'preview' }
{ type: 'host', value: '(?<tenant>[a-z]+)\\.example\\.com' }
```

`value` is a regular expression the whole value must match. Its named groups
become placeholders for the destination (`[plan]`, `[tenant]`); a `has`
condition without a value makes its key a placeholder. A rule applies when all
`has` conditions hold and no `missing` condition does.

## Redirects

`permanent: true` answers 308, `false` 307; `statusCode` chooses 301, 302,
303, 307 or 308 instead. The destination may be a path or a URL on another
site. The first matching redirect wins.

## Rewrites

A rewrite answers a URL with another route while the browser keeps the URL it
asked for. Pages see the browser's URL in `usePathname()` and `request.url`;
their route, parameters and `searchParams` come from the destination. Route
handlers see the destination's URL.

A list is the same as `{ afterFiles: list }`. The phases:

| Phase         | Applies                                                                      |
| ------------- | ---------------------------------------------------------------------------- |
| `beforeFiles` | before static files and routes                                               |
| `afterFiles`  | after static files and routes made only of fixed text, before dynamic routes |
| `fallback`    | when no route matched                                                        |

Rewrites go to paths on the same server; proxying to another server is not
supported.

## Headers

Every matching rule adds its headers to the response, later rules overriding
earlier ones for the same name. Rules match the path the browser asked for,
before rewrites. Values may use placeholders.

## Base path

With `basePath: '/docs'`, the application answers `/docs` and the paths
below it, and nothing else. Its own paths leave the base path out:
`<Link href="/pricing">`, `router.push('/pricing')`, `redirect('/pricing')`,
`usePathname()`, and the sources and destinations of redirects, rewrites and
headers. Spark adds it where URLs leave the application: links' `href`, the
router's requests, `Location` headers that are paths, built files and
`<Image>`. A plain `<a>` and absolute URLs are left as they are.

## Trailing slashes

A path ending in `/` is redirected (308) to the same path without it,
keeping the query: `/about/?tab=team` to `/about?tab=team`. This happens
before anything else, Rust middleware included.

## Order

For each request: Rust middleware, then headers are decided, then redirects,
`beforeFiles` rewrites, static files, `afterFiles` rewrites, routes (Rust
handlers, then the application, whose JavaScript middleware runs first), and
`fallback` rewrites.
