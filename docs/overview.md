# Overview

Spark is a React Server Components framework whose server is compiled Rust.
Applications are written in TypeScript and React and built with Vite; the
server that answers them is one native binary.

## What runs where

```
              ┌───────────────────────── Spark (Rust) ─────────────────────────┐
request ──▶   │ HTTP/1.1 · HTTP/2 · HTTP/3   Rust middleware                   │
              │ headers · redirects · rewrites (spark.config.ts)               │
              │ static files (precompressed)   route.rs handlers               │
              │ route tree and resolution     data cache · KV · metrics        │
              │        │                                                       │
              │        ▼                                                       │
              │  pool of V8 isolates ── JS middleware ── pages · layouts ·     │
              │                         route.ts · server actions              │
              └────────────────────────────────────────────────────────────────┘
```

- **Rust** owns the connection, the protocol, everything decided from the URL
  and headers alone (redirects, rewrites, response headers, static files), the
  route tree, caching, and native code the application adds.
- **V8 isolates** run the application's JavaScript: server components, server
  actions, `route.ts` handlers and JavaScript middleware. They are a pool, one
  thread each, shared by all requests; a request's state is kept apart with
  `AsyncLocalStorage`.
- **The browser** gets server-rendered HTML that hydrates, and navigates on the
  client afterwards.

The isolates have the web platform, not Node: `fetch`, `Request`, `Response`,
streams, `URL`, `TextEncoder`, Web Crypto, `AsyncLocalStorage`. Node modules
other than `node:async_hooks` are not available on the server.

The build therefore bundles every server dependency through the builds
packages publish for web runtimes (the `workerd`, `worker`, `edge-light` and
`browser` export conditions, or the older `browser` field of
`package.json`). The isolates have no DOM either, so a package
whose `browser` build needs one is pointed at its other build with a resolve
alias or plugin in `vite.config.ts`.

Files in `public/` are served from the root (`public/robots.txt` at
`/robots.txt`). The build's own files, scripts, styles, fonts and imported
images, carry a hash in their names and are served from `/.build/`, cached
for a year as immutable; everything else is revalidated on each use.

## A first application

```sh
pnpm create @jaldis/spark my-app
cd my-app
pnpm install
pnpm dev
```

```
my-app/
├─ spark.config.ts       # redirects, rewrites, headers, converters, …
├─ vite.config.ts        # spark() plus any Vite plugins
└─ src/
   └─ app/
      ├─ layout.tsx      # <html> and <body>
      └─ page.tsx        # /
```

```tsx
// src/app/page.tsx
export default async function Home() {
  const response = await fetch('https://api.example.com/news', {
    spark: { revalidate: 60, tags: ['news'] },
  });
  const news: { title: string }[] = await response.json();
  return (
    <main>
      <h1>News</h1>
      <ul>
        {news.map((item) => (
          <li key={item.title}>{item.title}</li>
        ))}
      </ul>
    </main>
  );
}
```

`pnpm build` writes a release to `.build/`, and `pnpm start` serves it.

## Topics

- [Routing](routing.md): the route tree, converters, groups, parallel routes,
  hosts, routes in code, typed links.
- [Rendering](rendering.md): server and client components, streaming,
  metadata, fonts, scripts.
- [Navigation](navigation.md): `<Link>`, the client router, hooks.
- [Images](images.md): `<Image>`, the image endpoint and its backends.
- [Errors](errors.md): interrupts, boundaries, error pages, the development
  overlay.
- [Actions](actions.md): server actions, cookies, headers, request locals.
- [Configuration](configuration.md): `spark.config.ts`.
- [Middleware](middleware.md): JavaScript and Rust middleware.
- [Data](data.md): the `fetch` cache, revalidation, the key-value store.
- [Native code](native.md): `route.rs`, `middleware.rs`, commands, plugins.
- [CLI](cli.md): `spark dev`, `build`, `start`, `routes`.
- [Testing](testing.md): checking redirects and rewrites, end-to-end tests.
- [Deployment](deployment.md): releases, the server binary, clusters.
- [Observability](observability.md): logs, traces, metrics.
