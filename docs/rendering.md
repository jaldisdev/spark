# Rendering

Pages and layouts are React Server Components. They run in the server's V8
isolates, may be `async`, and send the browser only what they render.
Components marked `'use client'` render on the server too and then hydrate in
the browser.

```tsx
// src/app/page.tsx — a server component
import { Counter } from '../components/counter';

export default async function Home() {
  const stats = await (await fetch('https://api.example.com/stats')).json();
  return (
    <main>
      <p>{stats.visitors} visitors</p>
      <Counter initial={1} />
    </main>
  );
}
```

```tsx
// src/components/counter.tsx — a client component
'use client';

import { useState } from 'react';

export function Counter({ initial }: { initial: number }) {
  const [count, setCount] = useState(initial);
  return <button onClick={() => setCount(count + 1)}>Clicked {count} times</button>;
}
```

Props passed from server to client components must be serializable.

## Streaming

The response streams: the shell goes out first, and every `<Suspense>`
boundary follows as its content resolves. A `loading.tsx` is the boundary for
everything below its directory.

```tsx
import { Suspense } from 'react';

export default function Dashboard() {
  return (
    <Suspense fallback={<p>Loading the numbers…</p>}>
      <Numbers />
    </Suspense>
  );
}
```

Once the shell has gone out, the status is sent. An interrupt raised later
(`notFound()` inside a streaming boundary) still renders its boundary, and the
page is marked `noindex`; see [errors](errors.md).

## Pre-rendering

A page that is the same for every visitor can be rendered once, by
`spark build`, and served as a file afterwards:

```tsx
// src/app/handbook/[chapter]/page.tsx
import type { PageProps } from '@jaldis/spark/routes';

export const prerender = true;

// Needed when the path has parameters: the values to render.
export function generateStaticParams() {
  return [{ chapter: 'intro' }, { chapter: 'routing' }];
}

export default async function Chapter({ params }: PageProps<'/handbook/[chapter]'>) {
  const { chapter } = await params;
  return <h1>{chapter}</h1>;
}
```

The build renders each page through the release's own server, as HTML for
full loads and as its payload for client navigations, and stores both
compressed. Rust then answers those URLs from the files, without JavaScript;
the query plays no part. Values `generateStaticParams` did not list still
render per request.

- A prerendered page cannot read the request: `cookies()`, `headers()`,
  `locals()`, `dimensions()` and `searchParams` throw, in development too.
- Rust middleware runs as for any request. A rewrite changes what renders, so
  a rewritten URL renders per request. JavaScript middleware does too, unless
  it says `prerendered: false` in its config: then prerendered pages are
  rendered and served without it, which lets catch-all middleware leave them
  alone (see [middleware](middleware.md#prerendered-pages)). The build refuses
  to prerender a page that other JavaScript middleware applies to.
- Pages of a configured host's tree are prerendered for each of its host
  names.

### Revalidation

A prerendered page goes stale when:

- `export const revalidate = 60` says how many seconds it stays fresh, and
  they have passed;
- a tag of data it fetched is invalidated (`revalidateTag('news')` for a
  `fetch(url, { spark: { tags: ['news'] } })` it made);
- its path is (`revalidatePath('/news')`, or a layout above it with
  `revalidatePath('/', 'layout')`).

A stale page is still served while the server renders it again in the
background, once, through its own middleware and application, and replaces
the files; the next request gets the new page. If rendering fails, the old
page stays and the error is logged. Invalidations reach every instance through
a shared key-value store; each instance renders its own copy again.

The answer for a prerendered page says how it was served, in `spark-cache`:
`HIT` from the stored copy, `STALE` from the stored copy while it renders
again, `MISS` rendered for this request because no stored copy could be used.
Pages rendered for every request carry no such header. `cacheHeader: false` in
`spark.config.ts` turns it off.

## Static shells

With `cacheComponents: true` in `spark.config.ts`, every page is prerendered,
and what reads the request becomes a hole in it:

```tsx
// src/app/shop/page.tsx
import { cookies } from '@jaldis/spark/headers';
import { Suspense } from 'react';

async function catalog() {
  'use cache';
  return db.products.findMany();
}

async function Basket() {
  const jar = await cookies();
  return <p>{jar.get('basket')?.value ?? 'Empty'}</p>;
}

export default async function Shop() {
  return (
    <main>
      <ProductList products={await catalog()} />
      <Suspense fallback={<p>Loading your basket…</p>}>
        <Basket />
      </Suspense>
    </main>
  );
}
```

The build renders the page once, without a request: the catalog comes from
its cached function, and `<Basket>` waits for cookies that never arrive, so
its fallback goes into the page's static shell. Each request is answered
with that shell at once; the server then renders what the holes need and
streams it into place. The holes are what reads the request: `cookies()`,
`headers()`, `searchParams`, `locals()`, `dimensions()`, `attributes()` and
`connection()`, and data nothing caches, however fast it comes: `fetch`
without `spark: { revalidate }` or `cache: 'force-cache'`, the key-value
store, and native commands, unless a `'use cache'` function calls them (a
synchronous native command cannot wait and fails the build). A cached
`fetch` stays in the shell, which then lasts no longer than its
`revalidate`.

- A page with no holes is stored whole and served from its file, as before,
  unless JavaScript middleware applies to it: then it is resumed like any
  shell, so the middleware runs.
- Cached functions keep their results for the shell as it was built, so a
  request renders the same values the shell shows. The shell is built again
  when the shortest `revalidate` of what it cached passes, or a tag of it is
  invalidated; the old one is served meanwhile.
- `generateStaticParams` lists parameters to prerender and must list at least
  one. Other values are kept once first asked for. Until then they get the
  shell every URL of the route shares, its parameters holes like the
  request, if it shows something and the page's metadata does not read the
  parameters; otherwise their first request renders whole.
- In a shell, `useSearchParams()` waits for the request, and in a route's
  shared shell `useParams()`, `usePathname()` and the layout segment hooks
  do too: put what uses them inside `<Suspense>`.
- `export const prerender` and `export const revalidate` are build errors:
  every page is prerendered, and `'use cache'` with `cacheLife` says how long
  what it shows lasts.
- A page's metadata cannot read the request.
- Client navigations to a page with holes render its payload per request.
  Prefetching one (`<Link prefetch>`, `router.prefetch()`) fetches only its
  shell: following the link shows it at once, holes as their fallbacks,
  while the rest is rendered. `<Link prefetchFull>` and
  `router.prefetch(href, { full: true })` load the whole page instead,
  rendered for the visitor ahead of time.

What reads the request outside any `<Suspense>` leaves the shell empty: the
whole page waits for each request, and `spark build` warns. Wrap it in
`<Suspense>`, cache it, or `export const instant = false` from the page or a
layout to say it may wait.

### Requiring a page to stay static

A page or a layout can require what it renders to stay static, so that a
component that starts reading the request fails the build instead of
quietly moving the page from its file to a render per request:

```tsx
export const ensureStatic = 'navigation';
```

- `'shell'`: the page must have a static shell. An empty shell fails the
  build, where it would otherwise warn.
- `'navigation'`: the page must have no holes, so it is stored whole. Any
  hole fails the build. JavaScript middleware that applies to the page does
  not count: the page is resumed for it, but what it shows stays static.
- `'auto'`, or no export: nothing is required here; a level set elsewhere
  on the page still holds.
- `false`: nothing is required, and no segment above or below may require
  a level.

The error names what made the holes, such as `cookies()` or an uncached
`fetch`. A level holds for the whole page: a layout's level covers every
page below it, parallel routes included, and a level set in one parallel
route covers the routes rendered beside it. A segment below may make it
stricter, never weaker. Parallel routes rendered together must export the
same value or none; to give them one, export it from the layout that holds
them. `ensureStatic` cannot be combined with `export const instant = false`,
and needs `cacheComponents`. Values of a route's parameters not listed by
`generateStaticParams` are checked when their page is first kept: one that
fails is logged and rendered per request. `spark dev` shows violations in
the error overlay.

The time and random values would be the same for every visitor if kept in
a shell: `Date.now()`, `new Date()`, `Math.random()` and
`crypto.randomUUID()` fail the build there. Call them in a `'use cache'`
function to keep the value with the cached result, or after
`await connection()` (from `@jaldis/spark/server`), inside `<Suspense>`, to
have them per request. A cached function that never settles while the shell
renders (because it waits for request data passed in) fails the build after
`prerenderTimeout` seconds, 50 unless `spark.config.ts` says otherwise.

`spark dev` renders every page per request, as before; beside each page
load it builds the page's shell the way the build would, and shows in the
error overlay what would fail or empty it.

## The root layout

`src/app/layout.tsx` renders the document:

```tsx
export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
```

## Metadata

Pages and layouts export `metadata`, or `generateMetadata` when it depends on
the route. Levels merge from the root down; a title template applies to the
levels below it.

```tsx
import type { Metadata, Viewport } from '@jaldis/spark/metadata';
import type { PageProps } from '@jaldis/spark/routes';

// src/app/layout.tsx
export const metadata: Metadata = {
  title: { template: '%s · Example', default: 'Example' },
  description: 'An example application.',
};
export const viewport: Viewport = { themeColor: '#ffffff' };

// src/app/blog/[id:int]/page.tsx
export async function generateMetadata({ params }: PageProps<'/blog/[id:int]'>): Promise<Metadata> {
  const { id } = await params;
  return { title: `Post ${String(id)}`, openGraph: { type: 'article' } };
}
```

Supported: `title`, `description`, `keywords`, `applicationName`, `authors`,
`robots`, `alternates`, `openGraph`, `twitter`, `icons`, `manifest`,
`appleWebApp` and `other`; viewport `width`, `initialScale`, `themeColor` and
`colorScheme`. The tags are hoisted into `<head>`.

## Fonts

Fonts are served by the application itself, with a fallback sized to match
so text does not jump when the font arrives.

```tsx
// src/fonts.ts
import { googleFont, localFont } from '@jaldis/spark/font';

export const mona = localFont({
  src: [
    { path: './fonts/mona-regular.woff2', weight: '400' },
    { path: './fonts/mona-bold.woff2', weight: '700' },
  ],
  variable: '--font-mona',
});

export const inter = googleFont('Inter', { subsets: ['latin'], variable: '--font-inter' });
```

```tsx
// src/app/layout.tsx
import { inter, mona } from '../fonts';

export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${mona.variable} ${inter.variable}`}>
      <body className={inter.className}>{children}</body>
    </html>
  );
}
```

Each font gives `className` (sets `font-family`, and the weight and style
when there is only one), `variable` (a class defining the CSS custom
property), and `style` for inline use. Fonts defined in server modules are
added to every page's head; a client module renders `font.styles` itself.

The build reads the calls, so their options must be written out as literals.

### `localFont`

| Option               |                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `src`                | A file, or `{ path, weight?, style? }` per file. Paths are relative to the calling file, a leading `/` too; an imported file works as well. |
| `variable`           | The custom property `variable` defines, such as `--font-mona`.                                                                              |
| `weight`, `style`    | For every file that does not say.                                                                                                           |
| `display`            | `font-display`; default `swap`.                                                                                                             |
| `preload`            | Preload the files; default `true`.                                                                                                          |
| `fallback`           | Families after the font and its sized fallback, such as `['system-ui']`.                                                                    |
| `adjustFontFallback` | `'Arial'` (default), `'Times New Roman'` or `false`: the local font sized as fallback.                                                      |
| `declarations`       | Further `@font-face` descriptors: `[{ prop: 'font-feature-settings', value: '"liga" 1' }]`.                                                 |

### `googleFont`

`googleFont(family, options)` downloads the family from Google Fonts while
building, keeps it in `.build/cache/fonts` for later builds, and serves the
files like any other asset: browsers never contact Google.

| Option                                       |                                                                                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `weight`                                     | `400`, `[400, 700]`, or `'variable'`, the default for variable fonts.                                                                                         |
| `style`                                      | `'normal'` (default), `'italic'`, or both.                                                                                                                    |
| `subsets`                                    | The subsets to preload, such as `['latin']`; needed unless `preload` is `false`. Every subset is served, and browsers fetch only those the page's text needs. |
| `axes`                                       | Further axes of a variable font, such as `['opsz']`.                                                                                                          |
| `variable`, `display`, `preload`, `fallback` | As for `localFont`.                                                                                                                                           |
| `adjustFontFallback`                         | Size a fallback (Times New Roman for serif families, Arial otherwise); default `true`.                                                                        |

Unknown families, weights, styles, subsets and axes are build errors that
list what the family offers.

## Scripts

```tsx
import { Script } from '@jaldis/spark/script';

<Script src="https://analytics.example.com/a.js" strategy="lazyOnload" />;
```

Strategies: `beforeInteractive` (in the HTML), `afterInteractive` (after
hydration; the default) and `lazyOnload` (when the browser is idle).

## Client-only components

```tsx
import { dynamic } from '@jaldis/spark/dynamic';

const Map = dynamic(() => import('../components/map'), { ssr: false, loading: () => <p>…</p> });
```

`ssr: false` skips server rendering for components that need the browser.

## Inserting into the head

Client components that collect styles while rendering (CSS-in-JS) hand them
to `useServerInsertedHTML` from `@jaldis/spark/navigation`, which places them
in the HTML as it streams. Libraries that read the registering function from
`ServerInsertedHTMLContext` find it there under that name too.
